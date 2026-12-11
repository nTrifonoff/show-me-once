import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  closeCodes,
  createBridge,
  type Bridge,
  type BridgeOptions,
} from "./bridge.js";
import { computeProof, randomNonce } from "./protocol.js";

// Disposable credentials and fake input values only.
const token = randomNonce();
const fakeText = "FAKE-input-value-7f3a";
const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const completed = {
  kind: "run",
  result: {
    status: "completed",
    steps: [{ index: 0, action: "replaceText", status: "passed" }],
    durationMs: 5,
  },
} as const;

const logs: string[] = [];
let bridges: Bridge[] = [];

async function startBridge(
  overrides: Partial<BridgeOptions> = {},
): Promise<Bridge> {
  const bridge = createBridge({
    host: "127.0.0.1",
    port: 0,
    token,
    allowedOrigin: origin,
    handshakeTimeoutMs: 1000,
    idleTimeoutMs: 5000,
    requestTimeoutMs: 2000,
    connectWaitMs: 300,
    log: (message) => logs.push(message),
    ...overrides,
  });
  bridges.push(bridge);
  await bridge.listening;
  return bridge;
}

afterEach(async () => {
  // No diagnostic may carry the token or an input value.
  const joined = logs.join("\n");
  expect(joined).not.toContain(token);
  expect(joined).not.toContain(fakeText);
  await Promise.all(bridges.map((bridge) => bridge.close()));
  bridges = [];
  logs.length = 0;
});

type Message = Record<string, unknown>;

interface Peer {
  socket: WebSocket;
  next(): Promise<Message>;
  /** Messages received but not yet taken with next(). */
  unread(): Message[];
  send(message: unknown): void;
  closeCode: Promise<number>;
}

function connect(
  bridge: Bridge,
  options: { origin?: string | null; path?: string; host?: string } = {},
): WebSocket {
  const headers: Record<string, string> = {};
  if (options.host !== undefined) headers.host = options.host;
  const requestOrigin =
    options.origin === undefined ? origin : (options.origin ?? undefined);
  return new WebSocket(
    `ws://127.0.0.1:${String(bridge.port())}${options.path ?? "/bridge"}`,
    requestOrigin === undefined
      ? { headers }
      : { headers, origin: requestOrigin },
  );
}

function peer(socket: WebSocket): Peer {
  const queue: Message[] = [];
  const waiters: ((message: Message) => void)[] = [];
  socket.on("message", (data) => {
    // ws delivers frames as a Buffer by default.
    const message = JSON.parse((data as Buffer).toString("utf8")) as Message;
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(message);
    else waiter(message);
  });
  socket.on("error", () => undefined);
  const closeCode = new Promise<number>((resolve) => {
    socket.on("close", (code) => {
      resolve(code);
    });
  });
  return {
    socket,
    next: () => {
      const message = queue.shift();
      return message === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(message);
    },
    unread: () => [...queue],
    send: (message) => {
      socket.send(
        typeof message === "string" ? message : JSON.stringify(message),
      );
    },
    closeCode,
  };
}

const field = (message: Message, key: string): string => {
  const value = message[key];
  if (typeof value !== "string") throw new Error(`missing ${key}`);
  return value;
};

/** Plays the extension's side of the handshake with `clientToken`. */
async function handshake(
  bridge: Bridge,
  clientToken = token,
): Promise<{ peer: Peer; ready: Message }> {
  const p = peer(connect(bridge));
  await once(p.socket, "open");
  const clientNonce = randomNonce();
  p.send({ v: 1, type: "hello", clientNonce });
  const challenge = await p.next();
  const serverNonce = field(challenge, "serverNonce");
  // The server proves it holds the token before the client reveals anything.
  expect(field(challenge, "serverProof")).toBe(
    computeProof(token, "server", clientNonce, serverNonce),
  );
  p.send({
    v: 1,
    type: "auth",
    clientProof: computeProof(clientToken, "client", clientNonce, serverNonce),
  });
  const ready = await Promise.race([
    p.next(),
    p.closeCode.then((code) => ({ closed: code })),
  ]);
  return { peer: p, ready };
}

async function authenticated(bridge: Bridge): Promise<Peer> {
  const { peer: p, ready } = await handshake(bridge);
  expect(ready).toEqual({ v: 1, type: "ready" });
  return p;
}

const settle = (ms = 150): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("upgrade checks", () => {
  it("rejects missing or wrong origins, other hosts and other paths before any WebSocket traffic", async () => {
    const bridge = await startBridge();
    expect(await bridge.listening).toBe("listening");
    for (const options of [
      { origin: null },
      { origin: "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba" },
      { origin: "http://127.0.0.1:4178" },
      { path: "/other" },
      { host: `localhost:${String(bridge.port())}` },
    ]) {
      const socket = connect(bridge, options);
      const [error] = (await once(socket, "error")) as [Error];
      expect(error.message).toContain("403");
    }
    expect(bridge.isConnected()).toBe(false);
  });
});

describe("mutual authentication", () => {
  it("accepts the paired extension", async () => {
    const bridge = await startBridge();
    await authenticated(bridge);
    expect(bridge.isConnected()).toBe(true);
  });

  it("rejects a client proof made with another token and never activates it", async () => {
    const bridge = await startBridge();
    const { peer: p, ready } = await handshake(bridge, randomNonce());
    expect(ready).toEqual({ closed: closeCodes.authFailed });
    expect(await p.closeCode).toBe(closeCodes.authFailed);
    expect(bridge.isConnected()).toBe(false);
  });

  it("closes a connection that does not complete the handshake in time", async () => {
    const bridge = await startBridge({ handshakeTimeoutMs: 100 });
    const p = peer(connect(bridge));
    expect(await p.closeCode).toBe(closeCodes.handshakeTimeout);
  });

  it("closes a connection that sends anything but hello and auth first", async () => {
    const bridge = await startBridge();
    for (const message of [
      { v: 1, type: "ping" },
      { v: 1, type: "auth", clientProof: randomNonce() },
      {
        v: 1,
        type: "result",
        id: crypto.randomUUID(),
        outcome: completed,
      },
    ]) {
      const p = peer(connect(bridge));
      await once(p.socket, "open");
      p.send(message);
      expect(await p.closeCode).toBe(closeCodes.authFailed);
    }
  });
});

describe("message validation", () => {
  it("closes on malformed, binary, oversized, unknown-field and unsupported-version messages", async () => {
    const bridge = await startBridge();
    const cases: [unknown, number][] = [
      ["not json", closeCodes.malformed],
      [{ v: 2, type: "ping" }, closeCodes.unsupportedVersion],
      [{ type: "ping" }, closeCodes.malformed],
      [{ v: 1, type: "ping", extra: true }, closeCodes.malformed],
      ["x".repeat(65 * 1024), 1009],
    ];
    for (const [message, code] of cases) {
      const p = await authenticated(bridge);
      p.send(message);
      expect(await p.closeCode).toBe(code);
    }
    const p = await authenticated(bridge);
    p.socket.send(Buffer.from("{}"), { binary: true });
    expect(await p.closeCode).toBe(closeCodes.malformed);
  });

  it("rejects a result that carries fields outside the allowlist", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const call = bridge.call(fakeText);
    const run = await p.next();
    p.send({
      v: 1,
      type: "result",
      id: field(run, "id"),
      outcome: {
        kind: "run",
        result: { ...completed.result, detail: "page data" },
      },
    });
    expect(await p.closeCode).toBe(closeCodes.malformed);
    expect(await call).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
  });
});

describe("request correlation", () => {
  it("resolves only the matching id; unknown and repeated results are ignored", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    let settled = false;
    const call = bridge.call(fakeText).finally(() => {
      settled = true;
    });
    const run = await p.next();
    expect(run).toMatchObject({
      type: "run",
      tool: "spike_fill_name",
      args: { text: fakeText },
    });
    const id = field(run, "id");
    p.send({
      v: 1,
      type: "result",
      id: crypto.randomUUID(),
      outcome: completed,
    });
    await settle();
    expect(settled).toBe(false);
    p.send({ v: 1, type: "result", id, outcome: completed });
    expect(await call).toEqual(completed);
    p.send({ v: 1, type: "result", id, outcome: completed });
    await settle();
    expect(logs.filter((line) => line.includes("ignored result"))).toHaveLength(
      2,
    );
    expect(bridge.isConnected()).toBe(true);
  });

  it("rejects a concurrent call without sending it", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const first = bridge.call(fakeText);
    const run = await p.next();
    expect(await bridge.call(fakeText)).toEqual({
      kind: "unavailable",
      reason: "busy",
    });
    p.send({ v: 1, type: "result", id: field(run, "id"), outcome: completed });
    expect(await first).toEqual(completed);
    await settle();
    expect(p.unread()).toEqual([]);
  });
});

describe("timeouts, cancellation and disconnection", () => {
  it("times out as an unknown outcome, sends a cancel and never resends", async () => {
    const bridge = await startBridge({ requestTimeoutMs: 150 });
    const p = await authenticated(bridge);
    const call = bridge.call(fakeText);
    const run = await p.next();
    expect(await call).toEqual({ kind: "interrupted", reason: "timeout" });
    expect(await p.next()).toEqual({ v: 1, type: "cancel", id: run.id });
    await settle(300);
    expect(p.unread()).toEqual([]);
  });

  it("forwards client cancellation of a sent call", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const controller = new AbortController();
    const call = bridge.call(fakeText, controller.signal);
    const run = await p.next();
    controller.abort();
    expect(await call).toEqual({ kind: "interrupted", reason: "cancelled" });
    expect(await p.next()).toEqual({ v: 1, type: "cancel", id: run.id });
  });

  it("never sends a call cancelled while waiting for the extension, even when it connects later", async () => {
    const bridge = await startBridge({ connectWaitMs: 5000 });
    const controller = new AbortController();
    const call = bridge.call(fakeText, controller.signal);
    await settle(50);
    controller.abort();
    expect(await call).toEqual({ kind: "unavailable", reason: "cancelled" });
    const p = await authenticated(bridge);
    await settle(300);
    expect(p.unread()).toEqual([]);
  });

  it("waits briefly for the extension, then reports it unavailable without sending", async () => {
    const bridge = await startBridge({ connectWaitMs: 100 });
    expect(await bridge.call(fakeText)).toEqual({
      kind: "unavailable",
      reason: "extension_not_connected",
    });
    const p = await authenticated(bridge);
    await settle();
    expect(p.unread()).toEqual([]);
  });

  it("sends a call once the extension connects during the wait", async () => {
    const bridge = await startBridge({ connectWaitMs: 3000 });
    const call = bridge.call(fakeText);
    const p = await authenticated(bridge);
    const run = await p.next();
    p.send({ v: 1, type: "result", id: field(run, "id"), outcome: completed });
    expect(await call).toEqual(completed);
  });

  it("reports a disconnect during a call as an unknown outcome and never resends it", async () => {
    const bridge = await startBridge();
    const first = await authenticated(bridge);
    const call = bridge.call(fakeText);
    await first.next();
    first.socket.close();
    expect(await call).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
    const second = await authenticated(bridge);
    await settle(300);
    expect(second.unread()).toEqual([]);
  });

  it("a replacing connection interrupts the old call; the old socket's close does not affect the new one", async () => {
    const bridge = await startBridge();
    const old = await authenticated(bridge);
    const oldCall = bridge.call(fakeText);
    await old.next();
    const replacement = await authenticated(bridge);
    expect(await old.closeCode).toBe(closeCodes.replaced);
    expect(await oldCall).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
    expect(bridge.isConnected()).toBe(true);
    const call = bridge.call(fakeText);
    const run = await replacement.next();
    replacement.send({
      v: 1,
      type: "result",
      id: field(run, "id"),
      outcome: completed,
    });
    expect(await call).toEqual(completed);
  });

  it("closes a connection without heartbeat; pings keep it open", async () => {
    const bridge = await startBridge({ idleTimeoutMs: 200 });
    const silent = await authenticated(bridge);
    expect(await silent.closeCode).toBe(closeCodes.idle);
    expect(bridge.isConnected()).toBe(false);

    const kept = await authenticated(bridge);
    const keepalive = setInterval(() => {
      kept.send({ v: 1, type: "ping" });
    }, 50);
    await settle(500);
    clearInterval(keepalive);
    expect(bridge.isConnected()).toBe(true);
    expect(kept.unread().every((message) => message.type === "pong")).toBe(
      true,
    );
  });
});

describe("port collision", () => {
  it("reports port_in_use and never sends", async () => {
    const blocker = createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const address = blocker.address();
    if (address === null || typeof address === "string")
      throw new Error("no port");
    try {
      const bridge = await startBridge({ port: address.port });
      expect(await bridge.listening).toBe("port_in_use");
      expect(await bridge.call(fakeText)).toEqual({
        kind: "unavailable",
        reason: "port_in_use",
      });
    } finally {
      blocker.close();
    }
  });
});
