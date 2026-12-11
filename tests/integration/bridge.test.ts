// Cross-side bridge tests: the extension's client (WebCrypto) against the server's real bridge
// (node:crypto), plus client-only lifecycle races driven through a scripted fake socket.
// Disposable tokens and fake input values only.
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  createBridgeClient,
  maxLedgerIds,
  type BridgeClient,
  type BridgeStatus,
  type OpenSocket,
  type RequestLedger,
  type SocketHandlers,
} from "../../apps/extension/src/bridge/client.js";
import {
  computeProof,
  verifyProof,
  type ExecutionOutcome,
} from "../../apps/extension/src/bridge/protocol.js";
import { createRunGate } from "../../apps/extension/src/run-gate.js";
import { createBridge, type Bridge } from "../../apps/mcp-server/src/bridge.js";
import {
  computeProof as serverProof,
  randomNonce,
} from "../../apps/mcp-server/src/protocol.js";

const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const fakeText = "FAKE-input-value-91c2";
const completed: ExecutionOutcome = {
  kind: "run",
  result: {
    status: "completed",
    steps: [{ index: 0, action: "replaceText", status: "passed" }],
    durationMs: 4,
  },
};

type Message = Record<string, unknown>;

const logs: string[] = [];
const tokensUsed: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function disposableToken(): string {
  const token = randomNonce();
  tokensUsed.push(token);
  return token;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const joined = logs.join("\n");
  for (const token of tokensUsed) expect(joined).not.toContain(token);
  expect(joined).not.toContain(fakeText);
  logs.length = 0;
  tokensUsed.length = 0;
});

function memoryLedger(delayMs = 0): RequestLedger & { ids: string[] } {
  const store = { ids: [] as string[] };
  // Timers only when asked: Windows timer resolution makes setTimeout(0) about 15 ms.
  const pause = (): Promise<void> =>
    delayMs > 0
      ? new Promise((resolve) => setTimeout(resolve, delayMs))
      : Promise.resolve();
  return Object.assign(store, {
    load: async () => {
      await pause();
      return [...store.ids];
    },
    save: async (ids: readonly string[]) => {
      await pause();
      store.ids = [...ids];
    },
  });
}

interface Harness {
  client: BridgeClient;
  statuses: BridgeStatus[];
  executions: string[];
  setToken(token: string): void;
}

function startClient(options: {
  token: string;
  port: number;
  openSocket: OpenSocket;
  execute?: (text: string, signal: AbortSignal) => Promise<ExecutionOutcome>;
  ledger?: RequestLedger;
}): Harness {
  let token = options.token;
  const statuses: BridgeStatus[] = [];
  const executions: string[] = [];
  const client = createBridgeClient({
    url: `ws://127.0.0.1:${String(options.port)}/bridge`,
    openSocket: options.openSocket,
    loadToken: () => Promise.resolve(token),
    ledger: options.ledger ?? memoryLedger(),
    execute: (text, signal) => {
      executions.push(text);
      return options.execute?.(text, signal) ?? Promise.resolve(completed);
    },
    onStatus: (status) => statuses.push(status),
    log: (message) => logs.push(message),
    timing: {
      handshakeTimeoutMs: 1000,
      pingIntervalMs: 10_000,
      pongTimeoutMs: 1000,
      retryDelaysMs: [20],
    },
  });
  cleanups.push(() => {
    client.stop();
  });
  client.connect();
  return {
    client,
    statuses,
    executions,
    setToken: (next) => {
      token = next;
    },
  };
}

const lastStatus = (harness: Harness, status: BridgeStatus): Promise<void> =>
  vi.waitFor(() => {
    expect(harness.statuses.at(-1)).toBe(status);
  });

const settle = (ms = 150): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("HMAC proofs: WebCrypto (extension) agrees with node:crypto (server)", () => {
  it("verifies role-separated proofs bound to both nonces", async () => {
    const token = disposableToken();
    const [clientNonce, serverNonce] = [randomNonce(), randomNonce()];
    const proof = serverProof(token, "server", clientNonce, serverNonce);
    expect(
      await verifyProof(token, "server", clientNonce, serverNonce, proof),
    ).toBe(true);
    expect(
      await verifyProof(token, "client", clientNonce, serverNonce, proof),
    ).toBe(false);
    expect(
      await verifyProof(token, "server", serverNonce, clientNonce, proof),
    ).toBe(false);
    expect(
      await verifyProof(
        disposableToken(),
        "server",
        clientNonce,
        serverNonce,
        proof,
      ),
    ).toBe(false);
    expect(await computeProof(token, "client", clientNonce, serverNonce)).toBe(
      serverProof(token, "client", clientNonce, serverNonce),
    );
  });
});

// --- Extension client against the real server bridge ---

const wsOpenSocket: OpenSocket = (url, handlers) => {
  const socket = new WebSocket(url, { origin });
  socket.on("open", () => {
    handlers.onOpen();
  });
  socket.on("message", (data) => {
    // ws delivers frames as a Buffer by default; the browser WebSocket delivers a string.
    handlers.onMessage((data as Buffer).toString("utf8"));
  });
  socket.on("close", (code) => {
    handlers.onClose(code);
  });
  socket.on("error", () => undefined);
  return {
    send: (data) => {
      socket.send(data);
    },
    close: (code, reason) => {
      socket.close(code, reason);
    },
    isOpen: () => socket.readyState === WebSocket.OPEN,
  };
};

async function startServer(token: string, port = 0): Promise<Bridge> {
  const bridge = createBridge({
    host: "127.0.0.1",
    port,
    token,
    allowedOrigin: origin,
    handshakeTimeoutMs: 1000,
    idleTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    connectWaitMs: 2000,
    log: (message) => logs.push(message),
  });
  cleanups.push(() => bridge.close());
  expect(await bridge.listening).toBe("listening");
  return bridge;
}

/** An executor shaped like the extension's: the shared gate held until cleanup has finished. */
function gatedExecutor() {
  const gate = createRunGate<string>();
  const state = {
    gate,
    aborted: false,
    finishCleanup: (): void => undefined,
  };
  const execute = async (
    _text: string,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome> =>
    (await gate.run(
      "agent",
      (runSignal) =>
        new Promise<ExecutionOutcome>((resolve) => {
          runSignal.addEventListener("abort", () => {
            state.aborted = true;
            state.finishCleanup = () => {
              resolve({
                kind: "run",
                result: {
                  status: "stopped",
                  steps: [],
                  stop: { stepIndex: 0, reason: "cancelled", dispatch: "none" },
                  durationMs: 1,
                },
              });
            };
          });
        }),
      signal,
    )) ?? { kind: "rejected", reason: "busy" };
  return { state, execute };
}

describe("extension client with the real server", () => {
  it("authenticates mutually and returns the executor's result", async () => {
    const token = disposableToken();
    const bridge = await startServer(token);
    const harness = startClient({
      token,
      port: bridge.port() ?? 0,
      openSocket: wsOpenSocket,
    });
    await lastStatus(harness, "connected");
    expect(await bridge.call(fakeText)).toEqual(completed);
    expect(harness.executions).toEqual([fakeText]);
  });

  it("refuses a server holding another token (e.g. the old token after a pairing reset); nothing executes", async () => {
    const bridge = await startServer(disposableToken());
    const harness = startClient({
      token: disposableToken(),
      port: bridge.port() ?? 0,
      openSocket: wsOpenSocket,
    });
    await vi.waitFor(() => {
      expect(harness.statuses).toContain("auth_failed");
    });
    expect(await bridge.call(fakeText)).toEqual({
      kind: "unavailable",
      reason: "extension_not_connected",
    });
    expect(harness.executions).toEqual([]);
  });

  it("a pairing reset closes the connection, aborts its run and keeps the gate until cleanup; the old token no longer authenticates", async () => {
    const oldToken = disposableToken();
    const bridge = await startServer(oldToken);
    const { state, execute } = gatedExecutor();
    const harness = startClient({
      token: oldToken,
      port: bridge.port() ?? 0,
      openSocket: wsOpenSocket,
      execute,
    });
    await lastStatus(harness, "connected");
    const call = bridge.call(fakeText);
    await vi.waitFor(() => {
      expect(harness.executions).toHaveLength(1);
    });

    harness.setToken(disposableToken());
    harness.client.reconnect();
    expect(await call).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
    await vi.waitFor(() => {
      expect(state.aborted).toBe(true);
    });
    // Aborted but not cleaned up: the gate is still held.
    expect(state.gate.active()).toBe("agent");
    state.finishCleanup();
    await vi.waitFor(() => {
      expect(state.gate.active()).toBeUndefined();
    });
    // The server still holds the old token; the client now holds the new one.
    await vi.waitFor(() => {
      expect(harness.statuses.at(-1)).toBe("auth_failed");
    });
    expect(bridge.isConnected()).toBe(false);
    expect(harness.executions).toHaveLength(1);
    expect(logs).toContain("dropped a result: its connection is closed");
  });

  it("a server restart during a run aborts it, reconnects and replays nothing", async () => {
    const token = disposableToken();
    const first = await startServer(token);
    const port = first.port() ?? 0;
    const { state, execute } = gatedExecutor();
    const harness = startClient({
      token,
      port,
      openSocket: wsOpenSocket,
      execute,
    });
    await lastStatus(harness, "connected");
    const call = first.call(fakeText);
    await vi.waitFor(() => {
      expect(harness.executions).toHaveLength(1);
    });
    await first.close();
    expect(await call).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
    await vi.waitFor(() => {
      expect(state.aborted).toBe(true);
    });
    state.finishCleanup();

    const second = await startServer(token, port);
    await vi.waitFor(() => {
      expect(second.isConnected()).toBe(true);
    });
    await lastStatus(harness, "connected");
    await settle();
    expect(harness.executions).toHaveLength(1);
  });
});

// --- Client lifecycle through a scripted socket (the test plays the server) ---

interface FakeSocket {
  sent: Message[];
  closedWith?: number;
  open(): void;
  deliver(message: unknown): void;
  /** Delivers a close event, possibly long after close() was called. */
  fireClose(code: number): void;
  nextSent(): Promise<Message>;
}

function fakeSockets(): { openSocket: OpenSocket; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  const openSocket: OpenSocket = (_url, handlers: SocketHandlers) => {
    let open = true;
    let read = 0;
    const fake: FakeSocket = {
      sent: [],
      open: () => {
        handlers.onOpen();
      },
      deliver: (message) => {
        handlers.onMessage(
          typeof message === "string" ? message : JSON.stringify(message),
        );
      },
      fireClose: (code) => {
        open = false;
        handlers.onClose(code);
      },
      nextSent: async () => {
        await vi.waitFor(() => {
          expect(fake.sent.length).toBeGreaterThan(read);
        });
        const message = fake.sent[read];
        read += 1;
        if (message === undefined) throw new Error("no message");
        return message;
      },
    };
    sockets.push(fake);
    return {
      send: (data) => fake.sent.push(JSON.parse(data) as Message),
      close: (code) => {
        open = false;
        fake.closedWith = code;
      },
      isOpen: () => open,
    };
  };
  return { openSocket, sockets };
}

async function serveHandshake(fake: FakeSocket, token: string): Promise<void> {
  fake.open();
  const hello = await fake.nextSent();
  const clientNonce = String(hello.clientNonce);
  const serverNonce = randomNonce();
  fake.deliver({
    v: 1,
    type: "challenge",
    serverNonce,
    serverProof: serverProof(token, "server", clientNonce, serverNonce),
  });
  const auth = await fake.nextSent();
  expect(auth.clientProof).toBe(
    serverProof(token, "client", clientNonce, serverNonce),
  );
  fake.deliver({ v: 1, type: "ready" });
}

const runRequest = (id: string): Message => ({
  v: 1,
  type: "run",
  id,
  tool: "spike_fill_name",
  args: { text: fakeText },
});

async function connectedFake(
  options: Partial<Parameters<typeof startClient>[0]> = {},
) {
  const token = disposableToken();
  const { openSocket, sockets } = fakeSockets();
  const harness = startClient({ token, port: 1, openSocket, ...options });
  await vi.waitFor(() => {
    expect(sockets).toHaveLength(1);
  });
  const fake = sockets[0];
  if (fake === undefined) throw new Error("no socket");
  await serveHandshake(fake, token);
  await lastStatus(harness, "connected");
  return { harness, fake, sockets, token };
}

describe("client lifecycle races", () => {
  it("late messages and close events from a replaced socket cannot affect the new connection", async () => {
    let release = (): void => undefined;
    let started = 0;
    const {
      harness,
      fake: old,
      sockets,
      token,
    } = await connectedFake({
      // Only the old connection's run is held open.
      execute: () =>
        new Promise((resolve) => {
          started += 1;
          if (started > 1) resolve(completed);
          release = () => {
            resolve(completed);
          };
        }),
    });
    old.deliver(runRequest(crypto.randomUUID()));
    await vi.waitFor(() => {
      expect(harness.executions).toHaveLength(1);
    });

    harness.client.reconnect();
    expect(old.closedWith).toBeDefined();
    old.fireClose(1006);
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const replacement = sockets[1];
    if (replacement === undefined) throw new Error("no socket");
    await serveHandshake(replacement, token);
    await lastStatus(harness, "connected");

    // Delayed callbacks from the old socket.
    old.deliver(runRequest(crypto.randomUUID()));
    old.fireClose(1006);
    release(); // the old connection's run finishes after the switch
    await settle();
    expect(harness.executions).toHaveLength(1);
    expect(harness.statuses.at(-1)).toBe("connected");
    expect(replacement.sent.filter((m) => m.type === "result")).toEqual([]);

    replacement.deliver(runRequest(crypto.randomUUID()));
    await vi.waitFor(() => {
      expect(replacement.sent.some((m) => m.type === "result")).toBe(true);
    });
    expect(harness.executions).toHaveLength(2);
  });

  it("a close during execution aborts the run; its result is dropped, never sent later", async () => {
    let aborted = false;
    let release = (): void => undefined;
    const { harness, fake, sockets, token } = await connectedFake({
      execute: (_text, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          release = () => {
            resolve(completed);
          };
        }),
    });
    fake.deliver(runRequest(crypto.randomUUID()));
    await vi.waitFor(() => {
      expect(harness.executions).toHaveLength(1);
    });
    fake.fireClose(1006);
    expect(aborted).toBe(true);
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const next = sockets[1];
    if (next === undefined) throw new Error("no socket");
    await serveHandshake(next, token);
    release();
    await settle();
    expect(next.sent.filter((m) => m.type === "result")).toEqual([]);
    expect(fake.sent.filter((m) => m.type === "result")).toEqual([]);
  });

  it("closes on malformed, unsupported, oversized or out-of-phase server messages without executing", async () => {
    const cases: [unknown, number][] = [
      ["not json", 4400],
      [{ v: 2, type: "pong" }, 4426],
      ["x".repeat(65 * 1024), 4400],
      [
        {
          v: 1,
          type: "challenge",
          serverNonce: randomNonce(),
          serverProof: randomNonce(),
        },
        4400,
      ],
    ];
    for (const [message, code] of cases) {
      const { harness, fake } = await connectedFake();
      fake.deliver(message);
      await vi.waitFor(() => {
        expect(fake.closedWith).toBe(code);
      });
      expect(harness.executions).toEqual([]);
      harness.client.stop();
    }
    // A run request before the handshake completes.
    const { openSocket, sockets } = fakeSockets();
    const harness = startClient({
      token: disposableToken(),
      port: 1,
      openSocket,
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const fake = sockets[0];
    if (fake === undefined) throw new Error("no socket");
    fake.open();
    fake.deliver(runRequest(crypto.randomUUID()));
    await vi.waitFor(() => {
      expect(fake.closedWith).toBe(4401);
    });
    expect(harness.executions).toEqual([]);
  });

  it("a forged server proof is refused before the client proves anything", async () => {
    const { openSocket, sockets } = fakeSockets();
    const harness = startClient({
      token: disposableToken(),
      port: 1,
      openSocket,
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const fake = sockets[0];
    if (fake === undefined) throw new Error("no socket");
    fake.open();
    const hello = await fake.nextSent();
    const serverNonce = randomNonce();
    fake.deliver({
      v: 1,
      type: "challenge",
      serverNonce,
      serverProof: serverProof(
        disposableToken(),
        "server",
        String(hello.clientNonce),
        serverNonce,
      ),
    });
    await vi.waitFor(() => {
      expect(fake.closedWith).toBe(4401);
    });
    expect(fake.sent.map((m) => m.type)).toEqual(["hello"]);
    expect(harness.statuses).toContain("auth_failed");
  });
});

describe("request deduplication", () => {
  it("reserves ids atomically across slow asynchronous storage, also after a service-worker restart", async () => {
    const ledger = memoryLedger(15);
    const { harness, fake } = await connectedFake({ ledger });
    const id = crypto.randomUUID();
    fake.deliver(runRequest(id));
    fake.deliver(runRequest(id));
    await vi.waitFor(() => {
      expect(fake.sent.filter((m) => m.type === "result")).toHaveLength(2);
    });
    expect(harness.executions).toHaveLength(1);
    expect(fake.sent.filter((m) => m.type === "result")).toContainEqual({
      v: 1,
      type: "result",
      id,
      outcome: { kind: "rejected", reason: "duplicate_request" },
    });
    harness.client.stop();

    // A new client instance with the same (storage.session-like) ledger.
    const restarted = await connectedFake({ ledger });
    restarted.fake.deliver(runRequest(id));
    await vi.waitFor(() => {
      expect(restarted.fake.sent.some((m) => m.type === "result")).toBe(true);
    });
    expect(restarted.harness.executions).toEqual([]);
  });

  it("keeps only the most recent ids", async () => {
    const ledger = memoryLedger();
    const { fake } = await connectedFake({ ledger });
    const ids = Array.from({ length: maxLedgerIds + 1 }, () =>
      crypto.randomUUID(),
    );
    for (const id of ids) fake.deliver(runRequest(id));
    await vi.waitFor(() => {
      expect(fake.sent.filter((m) => m.type === "result")).toHaveLength(
        ids.length,
      );
    });
    expect(ledger.ids).toHaveLength(maxLedgerIds);
    expect(ledger.ids).not.toContain(ids[0]);
    expect(ledger.ids.at(-1)).toBe(ids.at(-1));
  });
});
