// Extension side of the loopback bridge: connects out to the local MCP server, authenticates it and
// itself (mutual HMAC), keeps the connection alive, publishes the tool catalog, and hands run
// requests to the injected executor. A closed connection aborts its run; results of a closed
// connection are dropped, never resent.
import type { AgentOutcome, CatalogEntry } from "@show-me-once/shared";
import {
  computeProof,
  maxMessageBytes,
  parseServerMessage,
  protocolVersion,
  randomToken,
  verifyProof,
} from "./protocol.js";

export interface SocketHandlers {
  onOpen(): void;
  onMessage(data: unknown): void;
  onClose(code: number): void;
}

export interface BridgeSocket {
  send(data: string): void;
  close(code: number, reason: string): void;
  isOpen(): boolean;
}

/** Must report events asynchronously, never from within the call (as WebSocket does). */
export type OpenSocket = (
  url: string,
  handlers: SocketHandlers,
) => BridgeSocket;

export type BridgeStatus =
  "not_paired" | "connecting" | "connected" | "disconnected" | "auth_failed";

export interface RequestLedger {
  load(): Promise<readonly string[]>;
  save(ids: readonly string[]): Promise<void>;
}

export interface AgentRunRequest {
  recordingId: string;
  /** Values by input name, untrusted: validated against the recording before anything runs. */
  args: Readonly<Record<string, string>>;
}

/** What the server was last told: the number of tools, or that the library did not fit. */
export type CatalogState = number | "too_large";

export interface BridgeClientDeps {
  url: string;
  openSocket: OpenSocket;
  loadToken(): Promise<string | undefined>;
  /** Request ids already accepted; bounded. Survives service-worker restarts when backed by storage.session. */
  ledger: RequestLedger;
  /** Must not resolve before the run has finished its cancellation and cleanup path. */
  execute(request: AgentRunRequest, signal: AbortSignal): Promise<AgentOutcome>;
  /** The current library as catalog entries. */
  loadCatalog(): Promise<CatalogEntry[]>;
  onStatus(status: BridgeStatus): void;
  onCatalog(state: CatalogState): void;
  /** Fixed diagnostic strings only. */
  log(message: string): void;
  timing: BridgeTiming;
}

export interface BridgeTiming {
  handshakeTimeoutMs: number;
  pingIntervalMs: number;
  pongTimeoutMs: number;
  retryDelaysMs: readonly number[];
}

export const defaultTiming: BridgeTiming = {
  handshakeTimeoutMs: 5000,
  // Below the service worker's 30 s idle limit: WebSocket traffic keeps it alive (Chrome 116+).
  pingIntervalMs: 20_000,
  pongTimeoutMs: 10_000,
  retryDelaysMs: [1000, 2000, 4000, 10_000],
};

export const maxLedgerIds = 100;

export const clientCloseCodes = {
  malformed: 4400,
  serverAuthFailed: 4401,
  handshakeTimeout: 4408,
  heartbeatTimeout: 4410,
  unsupportedVersion: 4426,
  catalogUnavailable: 4503,
  stopped: 4000,
} as const;

export interface BridgeClient {
  /** Idempotent: does nothing while a connection exists or is being opened. */
  connect(): void;
  /** Drops the current connection (aborting its run) and connects again, e.g. after a token change. */
  reconnect(): void;
  stop(): void;
  /** Sends the current catalog, if connected; call after the library changed. */
  publishCatalog(): void;
}

interface Connection {
  socket: BridgeSocket;
  token: string;
  clientNonce: string;
  phase: "challenge" | "ready-wait" | "ready";
  /** Serializes message handling, so check-and-reserve of request ids cannot interleave. */
  queue: Promise<void>;
  run?: { id: string; controller: AbortController } | undefined;
  timers: ReturnType<typeof setTimeout>[];
  pingTimer?: ReturnType<typeof setInterval>;
  pongTimer?: ReturnType<typeof setTimeout>;
}

export function createBridgeClient(deps: BridgeClientDeps): BridgeClient {
  let current: Connection | undefined;
  let opening = false;
  let stopped = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let reservations: Promise<unknown> = Promise.resolve();
  /** Publications in order, each reading the library anew, so the last one sent is current. */
  let publications: Promise<void> = Promise.resolve();

  function publishCatalog(): void {
    publications = publications.then(async () => {
      const connection = current;
      if (connection?.phase !== "ready") return;
      try {
        const recordings = await deps.loadCatalog();
        if (current !== connection) return;
        const fits =
          new TextEncoder().encode(
            JSON.stringify({ v: protocolVersion, type: "catalog", recordings }),
          ).length <= maxMessageBytes;
        // Never a truncated list: a library that does not fit is offered as no tools at all.
        send(connection, {
          type: "catalog",
          recordings: fits ? recordings : null,
        });
        deps.onCatalog(fits ? recordings.length : "too_large");
      } catch {
        // The server would keep offering the previous catalog as current. Drop the connection
        // instead: the server forgets that catalog with it, and the reconnect publishes anew.
        // An agent run on this connection is stopped like on any other disconnect.
        if (current === connection)
          close(
            connection,
            clientCloseCodes.catalogUnavailable,
            "could not publish the catalog",
          );
      }
    });
    // Keeps the chain usable for the next publication whatever happened.
    publications = publications.catch(() => undefined);
  }

  /** Check-and-reserve a request id before executing. Chained, so two requests never interleave. */
  function reserve(id: string): Promise<boolean> {
    const reserved = reservations.then(async () => {
      const seen = await deps.ledger.load();
      if (seen.includes(id)) return false;
      await deps.ledger.save([...seen, id].slice(-maxLedgerIds));
      return true;
    });
    reservations = reserved.catch(() => undefined);
    return reserved;
  }

  const send = (connection: Connection, message: object): void => {
    if (connection.socket.isOpen())
      connection.socket.send(
        JSON.stringify({ v: protocolVersion, ...message }),
      );
  };
  const close = (
    connection: Connection,
    code: number,
    reason: string,
  ): void => {
    deps.log(`closing bridge connection: ${reason}`);
    connection.socket.close(code, reason);
  };

  function connect(): void {
    stopped = false;
    if (current !== undefined || opening) return;
    opening = true;
    clearTimeout(retryTimer);
    void deps.loadToken().then(
      (token) => {
        opening = false;
        if (stopped || current !== undefined) return;
        if (token === undefined) {
          deps.onStatus("not_paired");
          return;
        }
        open(token);
      },
      () => {
        opening = false;
        deps.log("could not read the pairing token");
      },
    );
  }

  function open(token: string): void {
    deps.onStatus("connecting");
    // The handlers run only after open() returns (sockets report events asynchronously).
    const connection: Connection = {
      socket: deps.openSocket(deps.url, {
        onOpen: () => {
          send(connection, {
            type: "hello",
            clientNonce: connection.clientNonce,
          });
        },
        onMessage: (data) => {
          connection.queue = connection.queue
            .then(() => handleMessage(connection, data))
            .catch(() => {
              close(
                connection,
                clientCloseCodes.malformed,
                "message handling failed",
              );
            });
        },
        onClose: (code) => {
          onClosed(connection, code);
        },
      }),
      token,
      clientNonce: randomToken(),
      phase: "challenge",
      queue: Promise.resolve(),
      timers: [],
    };
    current = connection;
    connection.timers.push(
      setTimeout(() => {
        if (connection.phase !== "ready")
          close(
            connection,
            clientCloseCodes.handshakeTimeout,
            "handshake timeout",
          );
      }, deps.timing.handshakeTimeoutMs),
    );
  }

  async function handleMessage(
    connection: Connection,
    data: unknown,
  ): Promise<void> {
    if (current !== connection) return;
    const parsed = parseServerMessage(data);
    if (!parsed.ok) {
      close(
        connection,
        parsed.error === "unsupported_version"
          ? clientCloseCodes.unsupportedVersion
          : clientCloseCodes.malformed,
        parsed.error,
      );
      return;
    }
    const message = parsed.message;
    switch (connection.phase) {
      case "challenge": {
        if (message.type !== "challenge") {
          close(
            connection,
            clientCloseCodes.serverAuthFailed,
            "expected challenge",
          );
          return;
        }
        // The server must prove it holds the token before this extension accepts any request.
        const serverOk = await verifyProof(
          connection.token,
          "server",
          connection.clientNonce,
          message.serverNonce,
          message.serverProof,
        );
        if (current !== connection) return;
        if (!serverOk) {
          deps.onStatus("auth_failed");
          close(
            connection,
            clientCloseCodes.serverAuthFailed,
            "server authentication failed",
          );
          return;
        }
        connection.phase = "ready-wait";
        send(connection, {
          type: "auth",
          clientProof: await computeProof(
            connection.token,
            "client",
            connection.clientNonce,
            message.serverNonce,
          ),
        });
        return;
      }
      case "ready-wait":
        if (message.type !== "ready") {
          close(connection, clientCloseCodes.malformed, "expected ready");
          return;
        }
        connection.phase = "ready";
        attempt = 0;
        startHeartbeat(connection);
        deps.onStatus("connected");
        publishCatalog();
        return;
      case "ready":
        switch (message.type) {
          case "pong":
            clearTimeout(connection.pongTimer);
            return;
          case "run":
            await acceptRun(connection, message.id, {
              recordingId: message.recordingId,
              args: message.args,
            });
            return;
          case "cancel":
            if (connection.run?.id === message.id)
              connection.run.controller.abort();
            return;
          case "challenge":
          case "ready":
            close(
              connection,
              clientCloseCodes.malformed,
              "unexpected handshake message",
            );
            return;
        }
    }
  }

  async function acceptRun(
    connection: Connection,
    id: string,
    request: AgentRunRequest,
  ): Promise<void> {
    const reply = (outcome: AgentOutcome): void => {
      if (current === connection)
        send(connection, { type: "result", id, outcome });
      else deps.log("dropped a result: its connection is closed");
    };
    if (!(await reserve(id))) {
      reply({
        kind: "rejected",
        reason: "duplicate_request",
        inputErrors: [],
      });
      return;
    }
    // The connection may have closed while the id was being reserved: never run for a gone requester.
    if (current !== connection || !connection.socket.isOpen()) {
      deps.log("dropped a request: its connection closed before execution");
      return;
    }
    if (connection.run !== undefined) {
      reply({ kind: "rejected", reason: "busy", inputErrors: [] });
      return;
    }
    const controller = new AbortController();
    connection.run = { id, controller };
    void deps
      .execute(request, controller.signal)
      .catch((): AgentOutcome => ({ kind: "error" }))
      .then((outcome) => {
        if (connection.run?.id === id) connection.run = undefined;
        reply(outcome);
      });
  }

  function startHeartbeat(connection: Connection): void {
    connection.pingTimer = setInterval(() => {
      send(connection, { type: "ping" });
      clearTimeout(connection.pongTimer);
      connection.pongTimer = setTimeout(() => {
        close(
          connection,
          clientCloseCodes.heartbeatTimeout,
          "heartbeat timeout",
        );
      }, deps.timing.pongTimeoutMs);
    }, deps.timing.pingIntervalMs);
  }

  function onClosed(connection: Connection, code: number): void {
    for (const timer of connection.timers) clearTimeout(timer);
    clearInterval(connection.pingTimer);
    clearTimeout(connection.pongTimer);
    // The requester is gone: stop before any further action. An action already dispatched is not undone.
    connection.run?.controller.abort();
    if (current !== connection) return;
    current = undefined;
    deps.log(`bridge connection closed (${String(code)})`);
    if (code !== clientCloseCodes.serverAuthFailed)
      deps.onStatus("disconnected");
    if (stopped) return;
    const delays = deps.timing.retryDelaysMs;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 10_000;
    attempt += 1;
    retryTimer = setTimeout(connect, delay);
  }

  function stop(): void {
    stopped = true;
    clearTimeout(retryTimer);
    if (current !== undefined)
      close(current, clientCloseCodes.stopped, "stopped");
  }

  return {
    connect,
    reconnect: () => {
      stop();
      connect();
    },
    stop,
    publishCatalog,
  };
}
