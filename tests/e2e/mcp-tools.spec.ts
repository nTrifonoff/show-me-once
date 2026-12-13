// M3: saved recordings as MCP tools. The built MCP server is driven by the official MCP SDK client
// over stdio (a real MCP client, not Claude) and forwards to the extension in Playwright's
// Chromium, whose runner replays the recording exactly as for the side panel. Disposable token,
// fake values. Port 47615 must be free (close Claude sessions that run this server).
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ToolListChangedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { toolNameFor } from "../../packages/shared/src/bridge.js";
import { test as base, type Recorder } from "./harness.js";
import { recordOrder, recordTodo, save, setReplayMode } from "./recordings.js";

const serverPath = path.resolve("dist/mcp-server/index.mjs");

interface Server {
  client: Client;
  stderr(): string;
  /** tools/list_changed notifications received. */
  listChanges(): number;
  /** Polls the tool list until `predicate` holds. */
  tools(predicate: (tools: Tool[]) => boolean): Promise<Tool[]>;
  call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

interface Mcp extends Server {
  token: string;
  /** Another server process with the same pairing. */
  start(): Promise<Server>;
}

async function startServer(
  extensionId: string,
  token: string,
): Promise<Server> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      ...getDefaultEnvironment(),
      SHOW_ME_ONCE_EXTENSION_ID: extensionId,
      SHOW_ME_ONCE_TOKEN: token,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "m3-e2e", version: "0.0.0" });
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changes += 1;
  });
  await client.connect(transport);
  return {
    client,
    stderr: () => stderr,
    listChanges: () => changes,
    tools: async (predicate) => {
      let tools: Tool[] = [];
      await expect
        .poll(
          async () => {
            tools = (await client.listTools()).tools;
            return predicate(tools);
          },
          { timeout: 40_000 },
        )
        .toBe(true);
      return tools;
    },
    call: async (name, args, signal) => {
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        signal === undefined ? {} : { signal },
      );
      const structured = result.structuredContent;
      if (structured === undefined) throw new Error("no structured result");
      return { ...structured, isError: result.isError };
    },
    close: () => client.close(),
  };
}

const test = base.extend<{ mcp: Mcp }>({
  mcp: async ({ recorder }, use) => {
    const token = randomBytes(32).toString("base64url"); // disposable
    await recorder.panel.evaluate(
      (t) =>
        chrome.storage.local.set({ pairingToken: t, agentRunsAllowed: true }),
      token,
    );
    const servers: Server[] = [];
    const start = async (): Promise<Server> => {
      const server = await startServer(recorder.extensionId, token);
      servers.push(server);
      return server;
    };
    const first = await start();
    await use({ ...first, token, start });
    for (const server of servers) await server.close().catch(() => undefined);
  },
});

/** The saved run record, read from IndexedDB as the side panel's history does. */
const savedRun = (
  recorder: Recorder,
  runId: string,
): Promise<{
  status: string;
  recording: { id: string };
  steps: { status: string }[];
}> =>
  recorder.panel.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("show-me-once");
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(new Error("open"));
      };
    });
    const run = await new Promise<never>((resolve) => {
      const request = db.transaction("runs").objectStore("runs").get(id);
      request.onsuccess = () => {
        resolve(request.result as never);
      };
    });
    db.close();
    return run;
  }, runId);

interface LiveMessage {
  type: string;
  reason?: string;
  run?: { id: string; status: string; steps: { status: string }[] };
}

/** Run messages the panel port received (live progress). */
const liveRuns = (recorder: Recorder): Promise<LiveMessage[]> =>
  recorder.panel.evaluate(
    () =>
      (window as unknown as { harness: { runs: LiveMessage[] } }).harness.runs,
  );

/** Waits until a run not in `seen` is running its first step; returns its id (added to `seen`). */
async function runningFirstStep(
  recorder: Recorder,
  seen: Set<string>,
): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(async () => {
      const run = (await liveRuns(recorder)).findLast(
        (m) => m.run !== undefined && !seen.has(m.run.id),
      )?.run;
      id = run?.steps[0]?.status === "running" ? run.id : undefined;
      return id !== undefined;
    })
    .toBe(true);
  if (id === undefined) throw new Error("no run");
  seen.add(id);
  return id;
}

/** Ids and statuses of every saved run. */
const savedRuns = (
  recorder: Recorder,
): Promise<{ id: string; status: string }[]> =>
  recorder.panel.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("show-me-once");
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(new Error("open"));
      };
    });
    const runs = await new Promise<{ id: string; status: string }[]>(
      (resolve) => {
        const request = db.transaction("runs").objectStore("runs").getAll();
        request.onsuccess = () => {
          resolve(request.result as { id: string; status: string }[]);
        };
      },
    );
    db.close();
    return runs.map((run) => ({ id: run.id, status: run.status }));
  });

const setAgentRuns = (recorder: Recorder, allowed: boolean): Promise<void> =>
  recorder.panel.evaluate(
    (value) => chrome.storage.local.set({ agentRunsAllowed: value }),
    allowed,
  );

const bridgeStatus = (recorder: Recorder): Promise<unknown> =>
  recorder.panel.evaluate(
    async () => (await chrome.storage.session.get("bridgeStatus")).bridgeStatus,
  );

/** One click with a recorded aria-expanded change: a recording without inputs. */
async function recordToggle(recorder: Recorder): Promise<string> {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await recorder.waitFor(
    (state) => state.steps?.[0]?.effects?.stateChanges !== undefined,
  );
  await recorder.stop();
  const id = await save(recorder, "Toggle");
  await page.close();
  return id;
}

/** One text input, then the toggle. Returns the id and the input's parameter name. */
async function recordGreeting(
  recorder: Recorder,
): Promise<{ id: string; input: string }> {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#greet").pressSequentially("Ada");
  await page.locator("#toggle").click();
  await recorder.waitFor(
    (state) => state.steps?.[1]?.effects?.stateChanges !== undefined,
  );
  const state = await recorder.stop();
  const id = await save(recorder, "Greeting");
  await page.close();
  return { id, input: state.inputs?.[0]?.name ?? "missing" };
}

const values = { customer_name: "Grace Hopper", email: "grace@example.test" };

const cancelledAtFirstStep = {
  outcome: "cancelled",
  steps: { total: 6, passed: 0 },
  stop: { stepIndex: 0, reason: "cancelled", dispatch: "none" },
  isError: true,
};

const lastPage = (context: BrowserContext): Page => {
  const page = context.pages().at(-1);
  if (page === undefined) throw new Error("no page");
  return page;
};

test("an agent discovers saved recordings as tools and runs one with new values through the panel's runner", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  const orderId = await recordOrder(recorder);
  const tasks = await recordTodo(recorder);
  const orderTool = toolNameFor(orderId, "Place order");
  const tasksTool = toolNameFor(tasks.recordingId, "Tasks");

  const tools = await mcp.tools((list) => list.length === 2);
  expect(tools.map((tool) => tool.name).sort()).toEqual(
    [orderTool, tasksTool].sort(),
  );
  const order = tools.find((tool) => tool.name === orderTool);
  expect(order?.title).toBe("Place order");
  expect(order?.inputSchema).toMatchObject({
    type: "object",
    required: ["customer_name", "email"],
    additionalProperties: false,
  });
  expect(Object.keys(order?.inputSchema.properties ?? {}).sort()).toEqual([
    "customer_name",
    "email",
  ]);

  const result = await mcp.call(orderTool, values);
  expect(result).toMatchObject({
    outcome: "completed",
    steps: { total: 6, passed: 6 },
    isError: false,
  });
  expect(Object.keys(result).sort()).toEqual([
    "isError",
    "message",
    "outcome",
    "runId",
    "steps",
  ]);
  const runId = String(result.runId);

  // Executed in a new tab with the new values.
  const url = new URL(lastPage(context).url());
  expect(url.pathname).toBe("/recording-next.html");
  expect(url.searchParams.get("custname")).toBe("Grace Hopper");
  expect(url.searchParams.get("email")).toBe("grace@example.test");

  // Shown live to the panel and saved in the same history as manual runs.
  const live = await liveRuns(recorder);
  expect(
    live.some((m) => m.run?.id === runId && m.run.status === "running"),
  ).toBe(true);
  const saved = await savedRun(recorder, runId);
  expect(saved.status).toBe("completed");
  expect(saved.recording.id).toBe(orderId);

  // An ambiguous target stops the run; nothing is guessed.
  const stopped = await mcp.call(
    tasksTool,
    tasks.values("Same task", "Same task"),
  );
  expect(stopped).toMatchObject({
    outcome: "stopped",
    steps: { total: 6, passed: 4 },
    stop: {
      stepIndex: 4,
      reason: "ambiguous_target",
      dispatch: "none",
      detail: { identity: 2, matches: 2 },
    },
    isError: true,
  });
  await expect(
    lastPage(context).locator(".todo-list li.completed"),
  ).toHaveCount(0);

  // No value or token in results or server diagnostics.
  const exposed = JSON.stringify([result, stopped]) + mcp.stderr();
  for (const secret of [
    mcp.token,
    "Grace Hopper",
    "grace@example.test",
    "Same task",
  ])
    expect(exposed).not.toContain(secret);
});

test("discovery follows the library: save and delete change the tools with a list change; zero inputs and empty strings run", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  // Connected with an empty library: no tools yet.
  await expect
    .poll(() => bridgeStatus(recorder), { timeout: 40_000 })
    .toBe("connected");
  await recorder.panel.waitForTimeout(500);
  expect((await mcp.client.listTools()).tools).toEqual([]);
  const changes = mcp.listChanges();

  const toggleId = await recordToggle(recorder);
  const toggleTool = toolNameFor(toggleId, "Toggle");
  await mcp.tools((list) => list.map((t) => t.name).join() === toggleTool);
  expect(mcp.listChanges()).toBeGreaterThan(changes);
  const afterSave = mcp.listChanges();
  expect(await mcp.call(toggleTool, {})).toMatchObject({
    outcome: "completed",
    steps: { total: 1, passed: 1 },
    isError: false,
  });

  const greeting = await recordGreeting(recorder);
  const greetingTool = toolNameFor(greeting.id, "Greeting");
  const tools = await mcp.tools((list) => list.length === 2);
  expect(
    tools.find((tool) => tool.name === greetingTool)?.inputSchema.required,
  ).toEqual([greeting.input]);
  expect(await mcp.call(greetingTool, { [greeting.input]: "" })).toMatchObject({
    outcome: "completed",
    steps: { total: 2, passed: 2 },
  });
  await expect(lastPage(context).locator("#greet")).toHaveValue("");

  // Deleted: gone from the list; a call by its old name is a protocol error and runs nothing.
  await recorder.command({ type: "delete", recordingId: toggleId });
  await mcp.tools((list) => list.map((t) => t.name).join() === greetingTool);
  expect(mcp.listChanges()).toBeGreaterThan(afterSave);
  const runs = (await savedRuns(recorder)).length;
  await expect(mcp.call(toggleTool, {})).rejects.toThrow(/Unknown tool/);
  expect((await savedRuns(recorder)).length).toBe(runs);
});

test("arguments that do not fit, and agent runs switched off, are refused before any browser interaction", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(60_000);
  const orderTool = toolNameFor(await recordOrder(recorder), "Place order");
  await mcp.tools((list) => list.length === 1);
  const pages = context.pages().length;
  const runs = (await savedRuns(recorder)).length;

  for (const [args, error] of [
    [{ customer_name: "Grace Hopper" }, { name: "email", error: "missing" }],
    [
      { ...values, email: "a\nb" },
      { name: "email", error: "multiline" },
    ],
    [
      { ...values, email: 42 },
      { name: "email", error: "not_string" },
    ],
  ] as const)
    expect(await mcp.call(orderTool, args)).toMatchObject({
      outcome: "rejected",
      reason: "invalid_inputs",
      inputErrors: [error],
      isError: true,
    });
  // An argument the recording does not define: refused, its (secret-like) name never repeated.
  const unexpected = await mcp.call(orderTool, {
    ...values,
    sk_live_FAKE_coupon_3e1d: "FREE",
  });
  expect(unexpected).toEqual({
    outcome: "rejected",
    reason: "invalid_inputs",
    unexpectedArguments: true,
    message: expect.stringContaining("Nothing was executed.") as unknown,
    isError: true,
  });
  expect(JSON.stringify(unexpected)).not.toMatch(/sk_live|FAKE_coupon/);

  // Off: refused by the extension before the runner opens anything.
  await setAgentRuns(recorder, false);
  expect(await mcp.call(orderTool, values)).toMatchObject({
    outcome: "rejected",
    reason: "agent_runs_off",
    isError: true,
  });
  expect(context.pages()).toHaveLength(pages);
  expect((await savedRuns(recorder)).length).toBe(runs);
  expect(mcp.stderr()).not.toMatch(/Grace|FREE|grace@|sk_live/);
});

test("an agent run is cancelled by the panel's Stop, by switching agent runs off and by the MCP client; each frees the gate", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  const orderTool = toolNameFor(await recordOrder(recorder), "Place order");
  await mcp.tools((list) => list.length === 1);
  // The form never appears: each run waits at its first step, with nothing sent.
  await setReplayMode(context, "no-form");
  const seen = new Set<string>();

  const stoppedByPanel = mcp.call(orderTool, values);
  const first = await runningFirstStep(recorder, seen);
  await recorder.command({ type: "run_stop" });
  expect(await stoppedByPanel).toMatchObject({
    ...cancelledAtFirstStep,
    runId: first,
  });

  const stoppedBySwitch = mcp.call(orderTool, values);
  const second = await runningFirstStep(recorder, seen);
  await setAgentRuns(recorder, false);
  expect(await stoppedBySwitch).toMatchObject({
    ...cancelledAtFirstStep,
    runId: second,
  });
  await setAgentRuns(recorder, true);

  // MCP cancellation: the client gets no result (the protocol drops it); the run is cancelled.
  const controller = new AbortController();
  const cancelledByClient = mcp.call(orderTool, values, controller.signal);
  const third = await runningFirstStep(recorder, seen);
  controller.abort();
  await expect(cancelledByClient).rejects.toThrow();
  await expect
    .poll(async () => (await savedRuns(recorder)).find((r) => r.id === third))
    .toEqual({ id: third, status: "cancelled" });

  // The gate is free again: the next call starts a run.
  const again = mcp.call(orderTool, values);
  await runningFirstStep(recorder, seen);
  await recorder.command({ type: "run_stop" });
  expect(await again).toMatchObject(cancelledAtFirstStep);
  expect(await savedRuns(recorder)).toHaveLength(4);
});

test("resetting the pairing in the side panel stops the agent run and turns agent runs off; a server paired anew must be allowed again", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  const orderTool = toolNameFor(await recordOrder(recorder), "Place order");
  await mcp.tools((list) => list.length === 1);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${recorder.extensionId}/sidepanel.html`);
  await expect(panel.getByLabel(/Allow agent runs/)).toBeChecked();
  await setReplayMode(context, "no-form");
  const seen = new Set<string>();

  const pending = mcp.call(orderTool, values);
  const runId = await runningFirstStep(recorder, seen);
  // Reset is reachable without revealing the setup command and its token.
  await panel.getByRole("button", { name: "Reset pairing…" }).click();
  await expect(panel.locator(".command")).toHaveCount(0);
  await expect(panel.locator("body")).not.toContainText(mcp.token);
  await panel.getByRole("button", { name: "Reset", exact: true }).click();

  // The old connection is dropped with its request: the caller learns nothing more than that.
  expect(await pending).toMatchObject({
    outcome: "unknown",
    reason: "bridge_disconnected",
    isError: true,
  });
  await expect
    .poll(async () => (await savedRuns(recorder)).find((r) => r.id === runId))
    .toEqual({ id: runId, status: "cancelled" });
  const run = await savedRun(recorder, runId);
  expect(run.steps[0]?.status).not.toBe("passed");
  const stored = await panel.evaluate(() =>
    chrome.storage.local.get(["pairingToken", "agentRunsAllowed"]),
  );
  expect(stored.agentRunsAllowed).toBe(false);
  expect(typeof stored.pairingToken).toBe("string");
  expect(stored.pairingToken).not.toBe(mcp.token);
  await expect(panel.getByLabel(/Allow agent runs/)).not.toBeChecked();

  // A server with the new token connects and lists the tools, but runs nothing until allowed.
  await mcp.close();
  const paired = await startServer(
    recorder.extensionId,
    String(stored.pairingToken),
  );
  try {
    await paired.tools((list) => list.length === 1);
    const pages = context.pages().length;
    const runs = (await savedRuns(recorder)).length;
    expect(await paired.call(orderTool, values)).toMatchObject({
      outcome: "rejected",
      reason: "agent_runs_off",
      isError: true,
    });
    expect(context.pages()).toHaveLength(pages);
    expect(await savedRuns(recorder)).toHaveLength(runs);
    expect(paired.stderr()).not.toContain(String(stored.pairingToken));
  } finally {
    await paired.close();
  }
  await panel.close();
});

test("one operation at a time: agent calls are refused while recording or during a panel run, panel runs during an agent run", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  const recordingId = await recordOrder(recorder);
  const orderTool = toolNameFor(recordingId, "Place order");
  await mcp.tools((list) => list.length === 1);
  const busy = { outcome: "rejected", reason: "busy", isError: true };

  const { tabId, page } = await recorder.open();
  await recorder.start(tabId);
  expect(await mcp.call(orderTool, values)).toMatchObject(busy);
  await recorder.stop();
  await recorder.command({ type: "discard" });
  await recorder.waitFor((state) => state.phase === "idle");
  await page.close();

  await setReplayMode(context, "no-form");
  const seen = new Set<string>();
  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  await recorder.command({ type: "run_start", recordingId, values, windowId });
  await runningFirstStep(recorder, seen);
  expect(await mcp.call(orderTool, values)).toMatchObject(busy);
  await recorder.command({ type: "run_stop" });

  await expect
    .poll(async () =>
      (await savedRuns(recorder)).every((r) => r.status !== "running"),
    )
    .toBe(true);
  const agentRun = mcp.call(orderTool, values);
  await runningFirstStep(recorder, seen);
  const rejectedBefore = (await liveRuns(recorder)).filter(
    (m) => m.type === "run_rejected",
  ).length;
  await recorder.command({ type: "run_start", recordingId, values, windowId });
  await expect
    .poll(
      async () =>
        (await liveRuns(recorder)).filter(
          (m) => m.type === "run_rejected" && m.reason === "busy",
        ).length,
    )
    .toBe(rejectedBefore + 1);
  await recorder.command({ type: "run_stop" });
  expect(await agentRun).toMatchObject(cancelledAtFirstStep);
  expect(await savedRuns(recorder)).toHaveLength(2);
});

test("the MCP server going away mid-run stops the run; a restarted server gets the tools again and nothing is replayed", async ({
  recorder,
  mcp,
  context,
}) => {
  test.setTimeout(120_000);
  const orderTool = toolNameFor(await recordOrder(recorder), "Place order");
  await mcp.tools((list) => list.length === 1);
  await setReplayMode(context, "no-form");
  const pending = mcp.call(orderTool, values).then(
    () => "result",
    () => "closed",
  );
  const runId = await runningFirstStep(recorder, new Set());
  await mcp.close(); // the server exits when its stdin ends
  expect(await pending).toBe("closed");
  await expect
    .poll(async () => (await savedRuns(recorder)).find((r) => r.id === runId))
    .toEqual({ id: runId, status: "cancelled" });

  const restarted = await mcp.start();
  await restarted.tools((list) => list.map((t) => t.name).join() === orderTool);
  await lastPage(context).waitForTimeout(1000);
  expect(await savedRuns(recorder)).toHaveLength(1);
  expect(restarted.stderr()).toContain("extension connected");
});

test("a second server on the same port reports an actionable collision; the first keeps working", async ({
  recorder,
  mcp,
}) => {
  await expect
    .poll(() => bridgeStatus(recorder), { timeout: 40_000 })
    .toBe("connected");
  const second = await mcp.start();
  const result = await second.call("any_tool", {});
  expect(result).toMatchObject({
    outcome: "rejected",
    reason: "port_in_use",
    isError: true,
  });
  expect(String(result.message)).toContain("47615");
  expect(await bridgeStatus(recorder)).toBe("connected");
  expect(mcp.stderr()).not.toContain(mcp.token);
  expect(second.stderr()).not.toContain(mcp.token);
});

test("Playwright only: an idle connection outlives 30 s and still runs a tool", async ({
  recorder,
  mcp,
}) => {
  test.setTimeout(120_000);
  const toggleTool = toolNameFor(await recordToggle(recorder), "Toggle");
  await mcp.tools((list) => list.length === 1);
  await recorder.panel.waitForTimeout(35_000);
  expect(await mcp.call(toggleTool, {})).toMatchObject({
    outcome: "completed",
  });
  expect(mcp.stderr().split("extension connected").length - 1).toBe(1);
});
