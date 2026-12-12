import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeCodes,
  createBridge,
  type Bridge,
  type BridgeOptions,
} from "./bridge.js";
import { randomNonce } from "./protocol.js";
import {
  authenticated,
  connect,
  field,
  handshake,
  origin,
  peer,
  settle,
  token,
} from "./testing.js";

// Disposable credentials and fake input values only.
const fakeText = "FAKE-input-value-7f3a";
const recordingId = "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b";
const completed = {
  kind: "run",
  run: {
    runId: "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
    status: "completed",
    steps: { total: 1, passed: 1 },
    saved: true,
    stop: null,
  },
} as const;
const entry = {
  recordingId,
  name: "Greeting",
  origin: "http://127.0.0.1:4178",
  steps: 1,
  inputs: [
    {
      id: "in_00000001",
      name: "greeting",
      label: "Greeting",
      multiline: false,
      maxLength: null,
    },
  ],
};

const logs: string[] = [];
let bridges: Bridge[] = [];
let catalogChanges = 0;

/** A call for the fake recording with a fake value. */
const call = (bridge: Bridge, signal?: AbortSignal, timeoutMs = 2000) =>
  bridge.call(recordingId, { greeting: fakeText }, timeoutMs, signal);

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
    connectWaitMs: 300,
    log: (message) => logs.push(message),
    onCatalogChange: () => {
      catalogChanges += 1;
    },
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
  catalogChanges = 0;
});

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
      { v: 2, type: "ping" },
      { v: 2, type: "auth", clientProof: randomNonce() },
      {
        v: 2,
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
      [{ v: 1, type: "ping" }, closeCodes.unsupportedVersion],
      [{ v: 3, type: "ping" }, closeCodes.unsupportedVersion],
      [{ type: "ping" }, closeCodes.malformed],
      [{ v: 2, type: "ping", extra: true }, closeCodes.malformed],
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
    for (const outcome of [
      { kind: "run", run: { ...completed.run, detail: "page data" } },
      { kind: "run", run: { ...completed.run, status: "running" } },
      {
        kind: "run",
        run: {
          ...completed.run,
          status: "stopped",
          stop: {
            stepIndex: 0,
            reason: "ambiguous_target",
            dispatch: "none",
            detail: { message: "Error: raw" },
          },
        },
      },
      {
        kind: "rejected",
        reason: "invalid_inputs",
        inputErrors: [{ name: "greeting", error: "missing", value: fakeText }],
      },
      {
        kind: "rejected",
        reason: "invalid_inputs",
        inputErrors: [{ name: "Not an input name!", error: "missing" }],
      },
      {
        kind: "rejected",
        reason: "invalid_inputs",
        inputErrors: [{ name: "greeting", error: "unexpected" }],
      },
      { kind: "error", message: "Error: raw" },
    ]) {
      const bridge = await startBridge();
      const p = await authenticated(bridge);
      const pending = call(bridge);
      const run = await p.next();
      p.send({ v: 2, type: "result", id: field(run, "id"), outcome });
      expect(await p.closeCode).toBe(closeCodes.malformed);
      expect(await pending).toEqual({
        kind: "interrupted",
        reason: "bridge_disconnected",
      });
      await bridge.close();
    }
  });

  it("rejects catalogs that carry unknown fields, bad entries or invalid input names", async () => {
    for (const recordings of [
      [{ ...entry, steps: [] }],
      [{ ...entry, url: "http://127.0.0.1:4178/form?q=1" }],
      [{ ...entry, origin: "http://127.0.0.1:4178/path" }],
      [{ ...entry, inputs: [{ ...entry.inputs[0], name: "Not A Name" }] }],
      [{ ...entry, inputs: [{ ...entry.inputs[0], value: fakeText }] }],
      [{ ...entry, recordingId: "not-a-uuid" }],
    ]) {
      const bridge = await startBridge();
      const p = await authenticated(bridge);
      p.send({ v: 2, type: "catalog", recordings });
      expect(await p.closeCode).toBe(closeCodes.malformed);
      expect(bridge.catalog()).toBeUndefined();
      await bridge.close();
    }
  });
});

describe("request correlation", () => {
  it("resolves only the matching id; unknown and repeated results are ignored", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    let settled = false;
    const pending = call(bridge).finally(() => {
      settled = true;
    });
    const run = await p.next();
    expect(run).toMatchObject({
      type: "run",
      recordingId,
      args: { greeting: fakeText },
    });
    const id = field(run, "id");
    p.send({
      v: 2,
      type: "result",
      id: crypto.randomUUID(),
      outcome: completed,
    });
    await settle();
    expect(settled).toBe(false);
    p.send({ v: 2, type: "result", id, outcome: completed });
    expect(await pending).toEqual(completed);
    p.send({ v: 2, type: "result", id, outcome: completed });
    await settle();
    expect(logs.filter((line) => line.includes("ignored result"))).toHaveLength(
      2,
    );
    expect(bridge.isConnected()).toBe(true);
  });

  it("rejects a concurrent call without sending it", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const first = call(bridge);
    const run = await p.next();
    expect(await call(bridge)).toEqual({
      kind: "unavailable",
      reason: "busy",
    });
    p.send({ v: 2, type: "result", id: field(run, "id"), outcome: completed });
    expect(await first).toEqual(completed);
    await settle();
    expect(p.unread()).toEqual([]);
  });
});

describe("timeouts, cancellation and disconnection", () => {
  it("times out as an unknown outcome, sends a cancel, frees the request and never resends", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const pending = call(bridge, undefined, 150);
    const run = await p.next();
    expect(await pending).toEqual({ kind: "interrupted", reason: "timeout" });
    expect(await p.next()).toEqual({ v: 2, type: "cancel", id: run.id });
    await settle(300);
    expect(p.unread()).toEqual([]);
    // A late result is ignored; the next call is not busy.
    p.send({ v: 2, type: "result", id: run.id, outcome: completed });
    const next = call(bridge);
    const second = await p.next();
    expect(second.id).not.toBe(run.id);
    p.send({ v: 2, type: "result", id: second.id, outcome: completed });
    expect(await next).toEqual(completed);
  });

  it("forwards client cancellation of a sent call", async () => {
    const bridge = await startBridge();
    const p = await authenticated(bridge);
    const controller = new AbortController();
    const pending = call(bridge, controller.signal);
    const run = await p.next();
    controller.abort();
    expect(await pending).toEqual({ kind: "interrupted", reason: "cancelled" });
    expect(await p.next()).toEqual({ v: 2, type: "cancel", id: run.id });
  });

  it("never sends a call that was already cancelled, or when no extension is connected", async () => {
    const bridge = await startBridge();
    expect(await call(bridge)).toEqual({
      kind: "unavailable",
      reason: "extension_not_connected",
    });
    const p = await authenticated(bridge);
    expect(await call(bridge, AbortSignal.abort())).toEqual({
      kind: "unavailable",
      reason: "cancelled",
    });
    await settle(300);
    expect(p.unread()).toEqual([]);
  });

  it("reports a disconnect during a call as an unknown outcome and never resends it", async () => {
    const bridge = await startBridge();
    const first = await authenticated(bridge);
    const pending = call(bridge);
    await first.next();
    first.socket.close();
    expect(await pending).toEqual({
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
    const oldCall = call(bridge);
    await old.next();
    const replacement = await authenticated(bridge);
    expect(await old.closeCode).toBe(closeCodes.replaced);
    expect(await oldCall).toEqual({
      kind: "interrupted",
      reason: "bridge_disconnected",
    });
    expect(bridge.isConnected()).toBe(true);
    const pending = call(bridge);
    const run = await replacement.next();
    replacement.send({
      v: 2,
      type: "result",
      id: field(run, "id"),
      outcome: completed,
    });
    expect(await pending).toEqual(completed);
  });

  it("closes a connection without heartbeat; pings keep it open", async () => {
    const bridge = await startBridge({ idleTimeoutMs: 200 });
    const silent = await authenticated(bridge);
    expect(await silent.closeCode).toBe(closeCodes.idle);
    expect(bridge.isConnected()).toBe(false);

    const kept = await authenticated(bridge);
    const keepalive = setInterval(() => {
      kept.send({ v: 2, type: "ping" });
    }, 50);
    await settle(500);
    clearInterval(keepalive);
    expect(bridge.isConnected()).toBe(true);
    expect(kept.unread().every((message) => message.type === "pong")).toBe(
      true,
    );
  });
});

describe("catalog", () => {
  it("offers the connected extension's catalog, replaces it on change and drops it on disconnect", async () => {
    const bridge = await startBridge({ connectWaitMs: 3000 });
    const waiting = bridge.waitForCatalog();
    const p = await authenticated(bridge);
    expect(bridge.catalog()).toBeUndefined();
    p.send({ v: 2, type: "catalog", recordings: [entry] });
    expect(await waiting).toEqual([entry]);
    expect(catalogChanges).toBe(1);
    // An identical catalog is no change; a different one is.
    p.send({ v: 2, type: "catalog", recordings: [entry] });
    p.send({ v: 2, type: "catalog", recordings: [] });
    await settle();
    expect(bridge.catalog()).toEqual([]);
    expect(catalogChanges).toBe(2);
    // A library too large for one message is offered as no tools, never a truncated list.
    p.send({ v: 2, type: "catalog", recordings: null });
    await settle();
    expect(bridge.catalog()).toBeNull();
    // Never stale: a closed connection's catalog is gone.
    p.socket.close();
    await settle();
    expect(bridge.catalog()).toBeUndefined();
    expect(catalogChanges).toBe(4);
  });

  it("waits only up to connectWaitMs, or until aborted, and returns at once when there is one", async () => {
    const bridge = await startBridge({ connectWaitMs: 100 });
    expect(await bridge.waitForCatalog()).toBeUndefined();
    const slow = await startBridge({ connectWaitMs: 5000 });
    const controller = new AbortController();
    const waiting = slow.waitForCatalog(controller.signal);
    controller.abort();
    expect(await waiting).toBeUndefined();
    const p = await authenticated(bridge);
    p.send({ v: 2, type: "catalog", recordings: [entry] });
    await settle();
    expect(await bridge.waitForCatalog()).toEqual([entry]);
  });

  it("a replacing connection drops the old catalog until the new one sends its own", async () => {
    const bridge = await startBridge();
    const old = await authenticated(bridge);
    old.send({ v: 2, type: "catalog", recordings: [entry] });
    await settle();
    expect(bridge.catalog()).toEqual([entry]);
    const replacement = await authenticated(bridge);
    expect(await old.closeCode).toBe(closeCodes.replaced);
    expect(bridge.catalog()).toBeUndefined();
    replacement.send({ v: 2, type: "catalog", recordings: [] });
    await settle();
    expect(bridge.catalog()).toEqual([]);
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
      expect(await call(bridge)).toEqual({
        kind: "unavailable",
        reason: "port_in_use",
      });
    } finally {
      blocker.close();
    }
  });
});
