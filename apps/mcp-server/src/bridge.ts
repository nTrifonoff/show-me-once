// Loopback WebSocket bridge to the extension: upgrade checks, mutual HMAC handshake, heartbeat
// timeout, the extension's current tool catalog and exactly one pending request. Never resends a
// request.
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  computeProof,
  maxMessageBytes,
  parseExtensionMessage,
  proofMatches,
  protocolVersion,
  randomNonce,
  type AgentOutcome,
  type CatalogEntry,
} from "./protocol.js";

export const bridgePath = "/bridge";

export interface BridgeOptions {
  host: string;
  /** 0 picks a free port (tests). */
  port: number;
  token: string;
  allowedOrigin: string;
  handshakeTimeoutMs: number;
  idleTimeoutMs: number;
  /** How long a call waits for the extension's catalog after a (re)connect before giving up. */
  connectWaitMs: number;
  /** Fixed diagnostic strings only; never tokens, input text or page data. */
  log: (message: string) => void;
  /** The catalog was replaced or dropped (connection closed). */
  onCatalogChange?: () => void;
}

export const defaultTimeouts = {
  handshakeTimeoutMs: 5000,
  // The extension pings every 20 s.
  idleTimeoutMs: 60_000,
  // Covers the extension's reconnect backoff (at most 10 s while its service worker runs).
  connectWaitMs: 15_000,
} as const;

export type ListenState = "listening" | "port_in_use" | "listen_failed";
export type UnavailableReason =
  | Exclude<ListenState, "listening">
  | "not_paired"
  | "extension_not_connected"
  | "busy"
  | "cancelled"
  | "catalog_too_large";

/**
 * - unavailable: nothing was sent to the extension.
 * - the extension's outcome (rejected, run or error), as validated.
 * - interrupted: the request was sent, but its outcome was not observed. The run may or may not
 *   have started, and may still be finishing in the extension.
 */
export type CallOutcome =
  | { kind: "unavailable"; reason: UnavailableReason }
  | AgentOutcome
  | {
      kind: "interrupted";
      reason: "bridge_disconnected" | "timeout" | "cancelled";
    };

/** The connected extension's catalog; null when its library does not fit into one message. */
export type Catalog = readonly CatalogEntry[] | null;

export interface Bridge {
  readonly listening: Promise<ListenState>;
  readonly port: () => number | undefined;
  isConnected(): boolean;
  /** The current catalog; undefined while no extension is connected. Never stale. */
  catalog(): Catalog | undefined;
  /** Waits (up to connectWaitMs, or until aborted) for a catalog when there is none yet. */
  waitForCatalog(signal?: AbortSignal): Promise<Catalog | undefined>;
  call(
    recordingId: string,
    args: Readonly<Record<string, string>>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<CallOutcome>;
  close(): Promise<void>;
}

export const closeCodes = {
  malformed: 4400,
  authFailed: 4401,
  handshakeTimeout: 4408,
  replaced: 4409,
  idle: 4410,
  unsupportedVersion: 4426,
} as const;

interface Pending {
  id: string;
  socket: WebSocket;
  finish: (outcome: CallOutcome) => void;
}

export function createBridge(options: BridgeOptions): Bridge {
  const { log } = options;
  let boundPort: number | undefined;
  let active: WebSocket | undefined;
  let pending: Pending | undefined;
  /** Belongs to `active`; dropped with it, so a closed connection's catalog is never offered. */
  let catalog: Catalog | undefined;
  const catalogWaiters = new Set<() => void>();
  const setCatalog = (next: Catalog | undefined): void => {
    if (JSON.stringify(next) === JSON.stringify(catalog)) return;
    catalog = next;
    options.onCatalogChange?.();
  };

  const wss = new WebSocketServer({
    host: options.host,
    port: options.port,
    maxPayload: maxMessageBytes,
    verifyClient: (info: { origin: string; req: IncomingMessage }, done) => {
      // Origin is an additional check; authentication is the handshake.
      const allowed =
        info.origin === options.allowedOrigin &&
        info.req.headers.host === `${options.host}:${String(boundPort)}` &&
        info.req.url === bridgePath;
      if (!allowed) log("rejected upgrade: origin, host or path not allowed");
      done(allowed, 403);
    },
  });

  const listening = new Promise<ListenState>((resolve) => {
    wss.once("listening", () => {
      const address = wss.address();
      boundPort =
        typeof address === "object" && address !== null
          ? address.port
          : undefined;
      resolve("listening");
    });
    wss.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code === "EADDRINUSE" ? "port_in_use" : "listen_failed");
    });
  });
  // Keep later server errors from crashing the MCP process.
  wss.on("error", () => undefined);

  const send = (socket: WebSocket, message: object): void => {
    socket.send(JSON.stringify({ v: protocolVersion, ...message }));
  };

  wss.on("connection", (socket) => {
    let phase:
      | { name: "hello" }
      | { name: "auth"; clientNonce: string; serverNonce: string }
      | { name: "ready" } = { name: "hello" };
    const handshakeTimer = setTimeout(() => {
      log("closed connection: handshake timeout");
      socket.close(closeCodes.handshakeTimeout, "handshake timeout");
    }, options.handshakeTimeoutMs);
    let idleTimer: NodeJS.Timeout | undefined;
    const refreshIdle = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        log("closed connection: no heartbeat");
        socket.close(closeCodes.idle, "idle");
      }, options.idleTimeoutMs);
    };
    const reject = (code: number, reason: string): void => {
      log(`closed connection: ${reason}`);
      socket.close(code, reason);
    };

    socket.on("message", (data: RawData, isBinary) => {
      if (isBinary) {
        reject(closeCodes.malformed, "binary frame");
        return;
      }
      const parsed = parseExtensionMessage(rawText(data));
      if (!parsed.ok) {
        reject(
          parsed.error === "unsupported_version"
            ? closeCodes.unsupportedVersion
            : closeCodes.malformed,
          parsed.error,
        );
        return;
      }
      const message = parsed.message;
      switch (phase.name) {
        case "hello": {
          if (message.type !== "hello") {
            reject(closeCodes.authFailed, "expected hello");
            return;
          }
          const serverNonce = randomNonce();
          phase = {
            name: "auth",
            clientNonce: message.clientNonce,
            serverNonce,
          };
          send(socket, {
            type: "challenge",
            serverNonce,
            serverProof: computeProof(
              options.token,
              "server",
              message.clientNonce,
              serverNonce,
            ),
          });
          return;
        }
        case "auth": {
          const expected = computeProof(
            options.token,
            "client",
            phase.clientNonce,
            phase.serverNonce,
          );
          if (
            message.type !== "auth" ||
            !proofMatches(expected, message.clientProof)
          ) {
            reject(closeCodes.authFailed, "authentication failed");
            return;
          }
          clearTimeout(handshakeTimer);
          phase = { name: "ready" };
          const previous = active;
          active = socket;
          if (previous !== undefined) {
            log("replaced previous extension connection");
            previous.close(closeCodes.replaced, "replaced");
          }
          setCatalog(undefined);
          refreshIdle();
          send(socket, { type: "ready" });
          log("extension connected");
          return;
        }
        case "ready":
          refreshIdle();
          switch (message.type) {
            case "ping":
              send(socket, { type: "pong" });
              return;
            case "catalog":
              if (active !== socket) return;
              if (message.recordings === null)
                log("the extension's library is too large to offer as tools");
              setCatalog(message.recordings);
              for (const notify of catalogWaiters) notify();
              return;
            case "result":
              if (pending?.id === message.id && pending.socket === socket)
                pending.finish(message.outcome);
              else log("ignored result for an unknown or finished request");
              return;
            case "hello":
            case "auth":
              reject(closeCodes.malformed, "unexpected handshake message");
              return;
          }
      }
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      clearTimeout(idleTimer);
      if (active === socket) {
        active = undefined;
        setCatalog(undefined);
        log("extension disconnected");
      }
      if (pending?.socket === socket)
        pending.finish({ kind: "interrupted", reason: "bridge_disconnected" });
    });
    socket.on("error", () => undefined);
  });

  /** Sends only to the connection the caller's catalog came from (callers wait for it first). */
  async function call(
    recordingId: string,
    args: Readonly<Record<string, string>>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<CallOutcome> {
    const state = await listening;
    if (state !== "listening") return { kind: "unavailable", reason: state };
    // Checked first: a call cancelled while waiting must never be sent once a connection appears.
    if (signal?.aborted === true)
      return { kind: "unavailable", reason: "cancelled" };
    const socket = active;
    if (socket === undefined)
      return { kind: "unavailable", reason: "extension_not_connected" };
    if (pending !== undefined) return { kind: "unavailable", reason: "busy" };

    const id = randomUUID();
    return new Promise<CallOutcome>((resolve) => {
      const cancelRemote = (): void => {
        if (socket.readyState === socket.OPEN)
          send(socket, { type: "cancel", id });
      };
      const onAbort = (): void => {
        cancelRemote();
        finish({ kind: "interrupted", reason: "cancelled" });
      };
      const timer = setTimeout(() => {
        cancelRemote();
        finish({ kind: "interrupted", reason: "timeout" });
      }, timeoutMs);
      const finish = (outcome: CallOutcome): void => {
        if (pending?.id !== id) return;
        pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      pending = { id, socket, finish };
      signal?.addEventListener("abort", onAbort, { once: true });
      send(socket, { type: "run", id, recordingId, args });
    });
  }

  /** Nothing is sent while waiting. */
  async function waitForCatalog(
    signal?: AbortSignal,
  ): Promise<Catalog | undefined> {
    if (
      (await listening) !== "listening" ||
      catalog !== undefined ||
      signal?.aborted === true
    )
      return catalog;
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        catalogWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve(catalog);
      };
      const timer = setTimeout(done, options.connectWaitMs);
      catalogWaiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  async function close(): Promise<void> {
    for (const notify of catalogWaiters) notify();
    pending?.finish({ kind: "interrupted", reason: "bridge_disconnected" });
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        resolve();
      });
    });
  }

  return {
    listening,
    port: () => boundPort,
    isConnected: () => active !== undefined,
    catalog: () => catalog,
    waitForCatalog,
    call,
    close,
  };
}

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}
