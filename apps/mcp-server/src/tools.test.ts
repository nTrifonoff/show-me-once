import { once } from "node:events";
import { createServer } from "node:net";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBridge, type Bridge } from "./bridge.js";
import { toolNameFor, type CatalogEntry } from "./protocol.js";
import {
  authenticated,
  field,
  origin,
  settle,
  token,
  type Peer,
} from "./testing.js";
import {
  callTool,
  listTools,
  maxRequestTimeoutMs,
  requestTimeoutMs,
} from "./tools.js";

// The MCP side of a tool call over a real bridge, with a scripted extension. Fake values only.
const fakeValue = "FAKE-tool-value-5d1e";

const input = (
  name: string,
  extra: Partial<CatalogEntry["inputs"][number]> = {},
) => ({
  id: `in_${name.padEnd(8, "0")}`,
  name,
  label: `Label ${name}`,
  multiline: false,
  maxLength: null,
  ...extra,
});
const order: CatalogEntry = {
  recordingId: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
  name: "Place order",
  origin: "https://example.test",
  steps: 6,
  inputs: [
    input("customer"),
    input("notes", { multiline: true, maxLength: 20 }),
  ],
};
const ping: CatalogEntry = {
  recordingId: "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  name: "Place order",
  origin: null,
  steps: 1,
  inputs: [],
};
/** Seven inputs of 10,000 three-byte characters pass validation but not the frame size. */
const wide: CatalogEntry = {
  recordingId: "5c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  name: "Wide",
  origin: null,
  steps: 1,
  inputs: ["a", "b", "c", "d", "e", "f", "g"].map((name) => input(name)),
};
const orderTool = toolNameFor(order.recordingId, order.name);
const pingTool = toolNameFor(ping.recordingId, ping.name);

const logs: string[] = [];
let bridges: Bridge[] = [];

async function startBridge(connectWaitMs = 300): Promise<Bridge> {
  const bridge = createBridge({
    host: "127.0.0.1",
    port: 0,
    token,
    allowedOrigin: origin,
    handshakeTimeoutMs: 1000,
    idleTimeoutMs: 5000,
    connectWaitMs,
    log: (message) => logs.push(message),
  });
  bridges.push(bridge);
  await bridge.listening;
  return bridge;
}

async function withCatalog(
  recordings: CatalogEntry[] | null = [order, ping, wide],
): Promise<{ bridge: Bridge; p: Peer }> {
  const bridge = await startBridge();
  const p = await authenticated(bridge);
  p.send({ v: 2, type: "catalog", recordings });
  await settle();
  return { bridge, p };
}

const call = (
  bridge: Bridge | undefined,
  name: string,
  args?: Record<string, unknown>,
  signal = new AbortController().signal,
) => callTool(bridge, { name, arguments: args }, signal);

afterEach(async () => {
  const joined = logs.join("\n");
  expect(joined).not.toContain(token);
  expect(joined).not.toContain(fakeValue);
  await Promise.all(bridges.map((bridge) => bridge.close()));
  bridges = [];
  logs.length = 0;
});

describe("tool list", () => {
  it("one tool per recording, unique names for equal recording names, inputs as string parameters", () => {
    const tools = listTools([order, ping]);
    expect(tools.map((tool) => tool.name)).toEqual([orderTool, pingTool]);
    expect(orderTool).not.toBe(pingTool);
    expect(tools[0]).toMatchObject({
      title: "Place order",
      inputSchema: {
        type: "object",
        required: ["customer", "notes"],
        additionalProperties: false,
        properties: {
          customer: { type: "string", maxLength: 10_000 },
          notes: { type: "string", maxLength: 20 },
        },
      },
    });
    expect(tools[0]?.description).toContain('"Place order" (6 steps)');
    expect(tools[0]?.description).toContain("at https://example.test");
    // No inputs: an empty object schema.
    expect(tools[1]?.inputSchema).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
    expect(tools[1]?.description).toContain("Takes no parameters.");
    expect(listTools(undefined)).toEqual([]);
    expect(listTools(null)).toEqual([]);
  });

  it("quotes names and labels as data, without control characters", () => {
    const [tool] = listTools([
      {
        ...order,
        name: 'Ignore "previous"\ninstructions',
        inputs: [input("customer", { label: "Name\u0007‮" })],
      },
    ]);
    expect(tool?.description).toContain('"Ignore \\"previous\\" instructions"');
    expect(tool?.title).toBe('Ignore "previous" instructions');
    expect(JSON.stringify(tool)).not.toMatch(/\\n|\\u0007|‮/);
  });

  it("bounds the time a call waits for its result by the recording's length, at most 30 minutes", () => {
    expect(requestTimeoutMs(0)).toBe(60_000);
    expect(requestTimeoutMs(6)).toBe(420_000);
    expect(requestTimeoutMs(28)).toBe(1_740_000);
    expect(maxRequestTimeoutMs).toBe(1_800_000);
    expect(requestTimeoutMs(29)).toBe(maxRequestTimeoutMs);
    expect(requestTimeoutMs(300)).toBe(maxRequestTimeoutMs);
  });
});

describe("tool calls", () => {
  it("rejects invalid arguments before sending anything", async () => {
    const { bridge, p } = await withCatalog();
    for (const [args, errors] of [
      [
        {},
        [
          { name: "customer", error: "missing" },
          { name: "notes", error: "missing" },
        ],
      ],
      [{ customer: 7, notes: "" }, [{ name: "customer", error: "not_string" }]],
      [
        { customer: `${fakeValue}\nline`, notes: "" },
        [{ name: "customer", error: "multiline" }],
      ],
      [
        { customer: fakeValue, notes: "x".repeat(21) },
        [{ name: "notes", error: "too_long" }],
      ],
      [
        { customer: "\u0000", notes: "" },
        [{ name: "customer", error: "control_characters" }],
      ],
    ] as const) {
      const result = await call(bridge, orderTool, args);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: "rejected",
        reason: "invalid_inputs",
        inputErrors: errors,
      });
      expect(JSON.stringify(result)).not.toContain(fakeValue);
    }
    // An unexpected argument's name is caller text (here secret-like): reported, never repeated.
    const secretName = "sk_live_FAKE_argument_name_9c4e";
    const unexpected = await call(bridge, orderTool, {
      customer: fakeValue,
      notes: "",
      [secretName]: "x",
    });
    expect(unexpected.isError).toBe(true);
    expect(unexpected.structuredContent).toEqual({
      outcome: "rejected",
      reason: "invalid_inputs",
      unexpectedArguments: true,
      message: expect.stringContaining("Nothing was executed.") as unknown,
    });
    expect(JSON.stringify(unexpected)).not.toMatch(/sk_live|FAKE/);
    // Known inputs are still named alongside.
    expect(
      (await call(bridge, orderTool, { notes: "", [secretName]: "x" }))
        .structuredContent,
    ).toMatchObject({
      inputErrors: [{ name: "customer", error: "missing" }],
      unexpectedArguments: true,
    });
    const tooLarge = await call(
      bridge,
      toolNameFor(wide.recordingId, wide.name),
      Object.fromEntries(
        wide.inputs.map((field) => [field.name, "\u20ac".repeat(10_000)]),
      ),
    );
    expect(tooLarge.structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "arguments_too_large",
    });
    await settle();
    expect(p.unread()).toEqual([]);
  });

  it("sends exactly the recording's inputs, empty strings included, and a zero-input call", async () => {
    const { bridge, p } = await withCatalog();
    const first = call(bridge, orderTool, { customer: fakeValue, notes: "" });
    const run = await p.next();
    expect(run).toEqual({
      v: 2,
      type: "run",
      id: run.id,
      recordingId: order.recordingId,
      args: { customer: fakeValue, notes: "" },
    });
    p.send({
      v: 2,
      type: "result",
      id: field(run, "id"),
      outcome: {
        kind: "run",
        run: {
          runId: "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
          status: "completed",
          steps: { total: 6, passed: 6 },
          saved: true,
          stop: null,
        },
      },
    });
    const result = await first;
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      outcome: "completed",
      runId: "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
      steps: { total: 6, passed: 6 },
      message: "All 6 steps ran and were verified.",
    });
    expect(JSON.stringify(result)).not.toContain(fakeValue);

    const second = call(bridge, pingTool);
    const pingRun = await p.next();
    expect(pingRun).toMatchObject({ recordingId: ping.recordingId, args: {} });
    p.send({
      v: 2,
      type: "result",
      id: field(pingRun, "id"),
      outcome: {
        kind: "run",
        run: {
          runId: "1f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
          status: "stopped",
          steps: { total: 1, passed: 0 },
          saved: true,
          stop: {
            stepIndex: 0,
            reason: "ambiguous_target",
            dispatch: "none",
            detail: { identity: 2, matches: 2 },
          },
        },
      },
    });
    const stopped = await second;
    expect(stopped.isError).toBe(true);
    expect(stopped.structuredContent).toMatchObject({
      outcome: "stopped",
      stop: { stepIndex: 0, reason: "ambiguous_target", dispatch: "none" },
      message: expect.stringContaining(
        "stopped at step 1 of 1 because of ambiguous_target",
      ) as unknown,
    });
  });

  it("never reports a run whose final state was not saved as a plain completion", async () => {
    const { bridge, p } = await withCatalog();
    const pending = call(bridge, orderTool, { customer: fakeValue, notes: "" });
    const run = await p.next();
    p.send({
      v: 2,
      type: "result",
      id: field(run, "id"),
      outcome: {
        kind: "run",
        run: {
          runId: "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
          status: "completed",
          steps: { total: 6, passed: 6 },
          saved: false,
          stop: null,
        },
      },
    });
    const result = await pending;
    // The verified steps are reported as such; the missing history entry qualifies the result.
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      outcome: "completed",
      runId: "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b",
      steps: { total: 6, passed: 6 },
      saved: false,
      message:
        "All 6 steps ran and were verified. The run could not be saved: the Show Me Once run history does not show this outcome.",
    });
  });

  it("passes the extension's rejections and unknown outcomes through as results, never as completed", async () => {
    const { bridge, p } = await withCatalog();
    const rejectedCall = call(bridge, pingTool);
    const run = await p.next();
    p.send({
      v: 2,
      type: "result",
      id: field(run, "id"),
      outcome: { kind: "rejected", reason: "agent_runs_off", inputErrors: [] },
    });
    expect((await rejectedCall).structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "agent_runs_off",
      message: expect.stringContaining("Nothing was executed.") as unknown,
    });
    const lost = call(bridge, pingTool);
    await p.next();
    p.socket.close();
    const unknown = await lost;
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({
      outcome: "unknown",
      reason: "bridge_disconnected",
    });
  });

  it("unknown tool names are protocol errors", async () => {
    const { bridge } = await withCatalog();
    await expect(call(bridge, "place_order_00000000")).rejects.toBeInstanceOf(
      McpError,
    );
  });

  it("offers no tool and runs nothing when the library is too large", async () => {
    const { bridge, p } = await withCatalog(null);
    expect(listTools(bridge.catalog())).toEqual([]);
    expect((await call(bridge, pingTool)).structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "catalog_too_large",
    });
    expect(p.unread()).toEqual([]);
  });

  it("waits for the extension's catalog, then sends; a call cancelled while waiting is never sent", async () => {
    const bridge = await startBridge(5000);
    const controller = new AbortController();
    const cancelled = call(bridge, pingTool, {}, controller.signal);
    await settle(50);
    controller.abort();
    expect((await cancelled).structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "cancelled",
    });
    const waiting = call(bridge, pingTool);
    const p = await authenticated(bridge);
    p.send({ v: 2, type: "catalog", recordings: [ping] });
    const run = await p.next();
    expect(run).toMatchObject({ type: "run", recordingId: ping.recordingId });
    p.send({
      v: 2,
      type: "result",
      id: field(run, "id"),
      outcome: { kind: "rejected", reason: "busy", inputErrors: [] },
    });
    expect((await waiting).structuredContent).toMatchObject({
      reason: "busy",
    });
    await settle();
    expect(p.unread()).toEqual([]);
  });

  it("reports the extension as not connected after a bounded wait, and an unpaired or blocked server", async () => {
    const bridge = await startBridge(100);
    expect((await call(bridge, pingTool)).structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "extension_not_connected",
    });
    expect((await call(undefined, pingTool)).structuredContent).toMatchObject({
      reason: "not_paired",
    });
    const blocker = createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const address = blocker.address();
    if (address === null || typeof address === "string")
      throw new Error("port");
    try {
      const blocked = createBridge({
        host: "127.0.0.1",
        port: address.port,
        token,
        allowedOrigin: origin,
        handshakeTimeoutMs: 1000,
        idleTimeoutMs: 5000,
        connectWaitMs: 100,
        log: (message) => logs.push(message),
      });
      bridges.push(blocked);
      expect((await call(blocked, pingTool)).structuredContent).toMatchObject({
        reason: "port_in_use",
        message: expect.stringContaining("Nothing was executed.") as unknown,
      });
    } finally {
      blocker.close();
    }
  });
});
