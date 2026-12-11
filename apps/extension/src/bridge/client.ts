// Extension side of the loopback bridge: connects out to the local MCP server, authenticates it and
// itself (mutual HMAC), keeps the connection alive, and hands run requests to the injected executor.
// A closed connection aborts its run; results of a closed connection are dropped, never resent.
import {
  computeProof,
  parseServerMessage,
  protocolVersion,
  randomToken,
  verifyProof,
  type ExecutionOutcome,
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

export interface BridgeClientDeps {
  url: string;
  openSocket: OpenSocket;
  loadToken(): Promise<string | undefined>;
  /** Request ids already accepted; bounded. Survives service-worker restarts when backed by storage.session. */
  ledger: RequestLedger;
  /** Must not resolve before the run has finished its cancellation and cleanup path. */
  execute(text: string, signal: AbortSignal): Promise<ExecutionOutcome>;
  onStatus(status: BridgeStatus): void;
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
  stopped: 4000,
} as const;

export interface BridgeClient {
  /** Idempotent: does nothing while a connection exists or is being opened. */
  connect(): void;
  /** Drops the current connection (aborting its run) and connects again, e.g. after a token change. */
  reconnect(): void;
  stop(): void;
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
        return;
      case "ready":
        switch (message.type) {
          case "pong":
            clearTimeout(connection.pongTimer);
            return;
          case "run":
            await acceptRun(connection, message.id, message.text);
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
    text: string,
  ): Promise<void> {
    const reply = (outcome: ExecutionOutcome): void => {
      if (current === connection)
        send(connection, { type: "result", id, outcome });
      else deps.log("dropped a result: its connection is closed");
    };
    if (!(await reserve(id))) {
      reply({ kind: "rejected", reason: "duplicate_request" });
      return;
    }
    // The connection may have closed while the id was being reserved: never run for a gone requester.
    if (current !== connection || !connection.socket.isOpen()) {
      deps.log("dropped a request: its connection closed before execution");
      return;
    }
    if (connection.run !== undefined) {
      reply({ kind: "rejected", reason: "busy" });
      return;
    }
    const controller = new AbortController();
    connection.run = { id, controller };
    void deps
      .execute(text, controller.signal)
      .catch((): ExecutionOutcome => ({
        kind: "run",
        result: {
          status: "failed",
          steps: [],
          failure: "internal_error",
          durationMs: 0,
        },
      }))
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
  };
}
