// M0b: the built MCP server, driven by the official MCP SDK client over stdio (a real MCP client,
// not Claude), forwards to the extension in Playwright's Chromium. Disposable token, fake text.
// Service-worker lifetime results here are Playwright evidence only: automation may keep the
// worker alive. Installed-Chrome lifecycle evidence is manual (docs/M0B_BRIDGE_SPIKE.md).
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { SpikeResponse } from "../../apps/extension/src/spike/messages.js";

const extensionPath = path.resolve("dist/extension");
const serverPath = path.resolve("dist/mcp-server/index.js");
const fixtureUrl = "http://127.0.0.1:4178/cdp-spike.html";
const toolName = "spike_fill_name";

interface FixtureEvent {
  type: string;
  target: string;
  trusted: boolean;
  inputType?: string;
}

interface McpServer {
  client: Client;
  stderr(): string;
  call(text: string): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

interface Bridge {
  token: string;
  spikePage: Page;
  startServer(): Promise<McpServer>;
  openFixture(query?: string): Promise<{ tabId: number; page: Page }>;
  send(message: object): Promise<SpikeResponse>;
  connected(server: McpServer, times?: number): Promise<void>;
}

const test = base.extend<{ context: BrowserContext; bridge: Bridge }>({
  context: async ({ playwright }, use) => {
    const context = await playwright.chromium.launchPersistentContext("", {
      channel: "chromium",
      headless: process.env.HEADED !== "1",
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    await use(context);
    await context.close();
  },
  bridge: async ({ context }, use) => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;
    const spikePage = await context.newPage();
    await spikePage.goto(`chrome-extension://${extensionId}/spike.html`);
    const token = randomBytes(32).toString("base64url"); // disposable
    await spikePage.evaluate(
      (t) => chrome.storage.local.set({ pairingToken: t }),
      token,
    );
    const servers: McpServer[] = [];
    const send = (message: object): Promise<SpikeResponse> =>
      spikePage.evaluate(
        (m) => chrome.runtime.sendMessage<object, SpikeResponse>(m),
        message,
      );
    await use({
      token,
      spikePage,
      send,
      startServer: async () => {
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
        const client = new Client({ name: "m0b-e2e", version: "0.0.0" });
        await client.connect(transport);
        const server: McpServer = {
          client,
          stderr: () => stderr,
          call: async (text) => {
            const result = await client.callTool({
              name: toolName,
              arguments: { text },
            });
            const structured = result.structuredContent;
            if (structured === undefined)
              throw new Error("no structured result");
            return { ...structured, isError: result.isError };
          },
          close: () => client.close(),
        };
        servers.push(server);
        return server;
      },
      openFixture: async (query = "") => {
        const url = query === "" ? fixtureUrl : `${fixtureUrl}?${query}`;
        const [page, tabId] = await Promise.all([
          context.waitForEvent("page"),
          spikePage.evaluate(
            async (u) => (await chrome.tabs.create({ url: u })).id,
            url,
          ),
        ]);
        await page.waitForLoadState("load");
        if (tabId === undefined) throw new Error("tab id missing");
        return { tabId, page };
      },
      connected: async (server, times = 1) => {
        await expect
          .poll(() => server.stderr().split("extension connected").length - 1, {
            timeout: 20_000,
          })
          .toBe(times);
      },
    });
    for (const server of servers) await server.close().catch(() => undefined);
  },
});

const nameState = (page: Page) =>
  page.evaluate(() => {
    const field = document.querySelector<HTMLInputElement>("#name");
    const events = (
      window as unknown as { __fixtureEvents: FixtureEvent[] }
    ).__fixtureEvents.filter((event) => event.target === "name");
    return {
      value: field?.value,
      type: field?.type,
      echo: document.querySelector("#name-echo")?.textContent,
      inserts: events.filter((event) => event.type === "input").length,
      allTrusted: events.every((event) => event.trusted),
    };
  });

/** Nothing secret may reach MCP results or server diagnostics. */
function expectNoLeaks(
  server: McpServer,
  token: string,
  text: string,
  results: object[],
): void {
  expect(server.stderr()).not.toContain(token);
  expect(server.stderr()).not.toContain(text);
  const serialized = JSON.stringify(results);
  expect(serialized).not.toContain(token);
  expect(serialized).not.toContain(text);
  expect(serialized).not.toMatch(/commandLog|evidence|delivery|detail|Error:/);
}

test("an MCP client discovers the tool and fills the authorized fixture with trusted input", async ({
  bridge,
}) => {
  const { tabId, page } = await bridge.openFixture();
  expect(await bridge.send({ type: "authorize_agent_tab", tabId })).toEqual({
    kind: "agent_tab",
    authorized: true,
  });
  const server = await bridge.startServer();
  const { tools } = await server.client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([toolName]);
  await bridge.connected(server);

  const text = "FAKE Grace Hopper";
  const result = await server.call(text);
  expect(result).toMatchObject({
    outcome: "completed",
    run: {
      status: "completed",
      steps: [{ index: 0, action: "replaceText", status: "passed" }],
    },
    isError: false,
  });
  // Exactly the allowlisted fields.
  expect(Object.keys(result).sort()).toEqual(["isError", "outcome", "run"]);
  expect(Object.keys(result.run as object).sort()).toEqual([
    "durationMs",
    "status",
    "steps",
  ]);
  // Verified independently, in the page.
  expect(await nameState(page)).toEqual({
    value: text,
    type: "text",
    echo: text,
    inserts: 1,
    allTrusted: true,
  });

  const stopped = await bridge.openFixture("steal=password");
  await bridge.send({ type: "authorize_agent_tab", tabId: stopped.tabId });
  const stop = await server.call(text);
  expect(stop).toMatchObject({
    outcome: "stopped",
    run: { stop: { reason: "sensitive_target" } },
    isError: true,
  });
  expect(await nameState(stopped.page)).toMatchObject({
    value: "Prefilled value",
    inserts: 0,
    allTrusted: true,
  });
  expectNoLeaks(server, bridge.token, text, [result, stop]);
});

test("authorization: only the fixture page, revoked by navigation; nothing is typed otherwise", async ({
  bridge,
}) => {
  const server = await bridge.startServer();
  await bridge.connected(server);
  expect(await server.call("FAKE one")).toMatchObject({
    outcome: "rejected",
    reason: "no_target_tab",
    executed: false,
  });

  const other = await bridge.openFixture();
  await other.page.goto("http://127.0.0.1:4178/");
  expect(
    await bridge.send({ type: "authorize_agent_tab", tabId: other.tabId }),
  ).toEqual({
    kind: "agent_tab",
    authorized: false,
    reason: "target_page_mismatch",
  });

  const { tabId, page } = await bridge.openFixture();
  await bridge.send({ type: "authorize_agent_tab", tabId });
  // Same-document URL change (SPA-style) and a reload both revoke.
  await page.evaluate(() => {
    history.pushState({}, "", "?spa=1");
  });
  await expect
    .poll(async () => (await server.call("FAKE two")).reason)
    .toBe("no_target_tab");
  await bridge.send({ type: "authorize_agent_tab", tabId });
  await page.reload();
  expect(await server.call("FAKE three")).toMatchObject({
    reason: "no_target_tab",
  });
  expect((await nameState(page)).inserts).toBe(0);
});

/** Counts every kind of input the executor can send, including hover, in the current document. */
const watchAllInput = (page: Page) =>
  page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __allInput: string[] }).__allInput = seen;
    for (const type of [
      "pointermove",
      "mousemove",
      "pointerdown",
      "mousedown",
      "keydown",
      "beforeinput",
      "input",
      "focusin",
    ])
      window.addEventListener(type, () => seen.push(type), { capture: true });
  });
const allInput = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __allInput: string[] }).__allInput,
  );

const authorizationEvents = (bridge: Bridge) =>
  bridge.spikePage.evaluate(async () => {
    const stored = await chrome.storage.session.get("diagnostics");
    const entries = (stored.diagnostics ?? []) as {
      type: string;
      event?: string;
      tabId?: number;
    }[];
    return entries
      .filter((entry) => entry.type === "authorization")
      .map((entry) => `${entry.event ?? ""}:${String(entry.tabId)}`);
  });
const storedAgentTab = (bridge: Bridge) =>
  bridge.spikePage.evaluate(
    async () => (await chrome.storage.session.get("agentTabId")).agentTabId,
  );

/** The agent call is refused, and nothing reached the page or attached to it. */
async function expectRefusedWithoutInput(
  bridge: Bridge,
  server: McpServer,
  tabId: number,
  page: Page | undefined,
): Promise<void> {
  expect(await server.call("FAKE must not be typed")).toMatchObject({
    outcome: "rejected",
    reason: "no_target_tab",
    executed: false,
  });
  if (page === undefined) return;
  expect(await allInput(page)).toEqual([]);
  expect(await nameState(page)).toMatchObject({
    value: "Prefilled value",
    echo: "Prefilled value",
    inserts: 0,
  });
  expect(await bridge.send({ type: "status", tabId })).toMatchObject({
    running: false,
    extensionAttached: false,
  });
}

test("authorization: reloading the authorized tab revokes it, also after a completed run; the tool types nothing", async ({
  bridge,
}) => {
  const server = await bridge.startServer();
  await bridge.connected(server);
  const { tabId, page } = await bridge.openFixture();

  // Authorize, reload that exact tab, call: no re-authorization in between.
  await bridge.send({ type: "authorize_agent_tab", tabId });
  await page.reload();
  expect(await storedAgentTab(bridge)).toBeUndefined();
  await expect(bridge.spikePage.locator("#agent-tab")).toHaveText(
    "not allowed on any tab",
  );
  await watchAllInput(page);
  await expectRefusedWithoutInput(bridge, server, tabId, page);

  // Same after the debugger has already been used on that tab.
  await bridge.send({ type: "authorize_agent_tab", tabId });
  expect(await server.call("FAKE first")).toMatchObject({
    outcome: "completed",
  });
  // A local, sanitized run diagnostic was recorded; it holds no input text or token.
  const diagnostics = await bridge.spikePage.evaluate(
    async () => (await chrome.storage.session.get("diagnostics")).diagnostics,
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      type: "run",
      source: "agent",
      tabId,
      status: "completed",
      commands: expect.arrayContaining([
        expect.objectContaining({ method: "Input.insertText", outcome: "ok" }),
      ]),
    }),
  );
  expect(JSON.stringify(diagnostics)).not.toMatch(
    new RegExp(`FAKE|${bridge.token}|Prefilled|detail`),
  );
  await page.reload();
  await watchAllInput(page);
  await expectRefusedWithoutInput(bridge, server, tabId, page);

  expect(await authorizationEvents(bridge)).toEqual([
    `granted:${String(tabId)}`,
    `revoked_loading:${String(tabId)}`,
    "agent_run_rejected_no_target_tab:undefined",
    `granted:${String(tabId)}`,
    `revoked_loading:${String(tabId)}`,
    "agent_run_rejected_no_target_tab:undefined",
  ]);
});

test("authorization: cross-document navigation to the same fixture path, and closing the tab, revoke it", async ({
  bridge,
}) => {
  const server = await bridge.startServer();
  await bridge.connected(server);

  // Same origin and path, so the pre-run page check would pass: only revocation can refuse this.
  const navigated = await bridge.openFixture();
  await bridge.send({ type: "authorize_agent_tab", tabId: navigated.tabId });
  await navigated.page.goto(`${fixtureUrl}?navigated=1`);
  expect(await storedAgentTab(bridge)).toBeUndefined();
  await watchAllInput(navigated.page);
  await expectRefusedWithoutInput(
    bridge,
    server,
    navigated.tabId,
    navigated.page,
  );

  const closed = await bridge.openFixture();
  await bridge.send({ type: "authorize_agent_tab", tabId: closed.tabId });
  await closed.page.close();
  await expect.poll(() => storedAgentTab(bridge)).toBeUndefined();
  await expectRefusedWithoutInput(bridge, server, closed.tabId, undefined);

  expect(await authorizationEvents(bridge)).toEqual([
    `granted:${String(navigated.tabId)}`,
    `revoked_url_changed:${String(navigated.tabId)}`,
    "agent_run_rejected_no_target_tab:undefined",
    `granted:${String(closed.tabId)}`,
    `revoked_tab_removed:${String(closed.tabId)}`,
    "agent_run_rejected_no_target_tab:undefined",
  ]);
});

test("foreground contract: the agent run activates exactly the authorized tab and focuses its window; decoys get no input", async ({
  context,
  bridge,
}) => {
  const target = await bridge.openFixture();
  await bridge.send({ type: "authorize_agent_tab", tabId: target.tabId });
  // A decoy fixture tab becomes active in the target's window; another window holds a third fixture tab.
  const decoy = await bridge.openFixture();
  const [otherPage, otherTabId] = await Promise.all([
    context.waitForEvent("page"),
    bridge.spikePage.evaluate(async (u) => {
      const created = await chrome.windows.create({ url: u, focused: true });
      return created?.tabs?.[0]?.id;
    }, fixtureUrl),
  ]);
  await otherPage.waitForLoadState("load");
  const state = () =>
    bridge.spikePage.evaluate(
      async (ids) =>
        Promise.all(
          ids.map(async (id) => {
            const tab = await chrome.tabs.get(id);
            const browserWindow = await chrome.windows.get(tab.windowId);
            return { active: tab.active, windowFocused: browserWindow.focused };
          }),
        ),
      [target.tabId, decoy.tabId, otherTabId ?? -1],
    );
  expect((await state())[0]?.active).toBe(false);

  const server = await bridge.startServer();
  await bridge.connected(server);
  expect(await server.call("FAKE foreground")).toMatchObject({
    outcome: "completed",
  });
  const [targetAfter, decoyAfter, otherAfter] = await state();
  // Headless Chromium does not model OS window focus between windows; real focus is a manual check.
  expect(targetAfter).toEqual({ active: true, windowFocused: true });
  expect(decoyAfter?.active).toBe(false);
  expect(otherAfter?.active).toBe(true);
  expect((await nameState(target.page)).value).toBe("FAKE foreground");
  for (const page of [decoy.page, otherPage])
    expect(await nameState(page)).toMatchObject({
      value: "Prefilled value",
      inserts: 0,
    });
});

test("a server that goes away mid-run stops the run; the restarted server reconnects and nothing is replayed", async ({
  bridge,
}) => {
  const { tabId, page } = await bridge.openFixture("nameDelay=3000");
  await bridge.send({ type: "authorize_agent_tab", tabId });
  const first = await bridge.startServer();
  await bridge.connected(first);
  const pending = first.call("FAKE interrupted").catch(() => "client closed");
  await page.waitForTimeout(1000);
  await first.close(); // stdin ends; the server exits and frees the port
  expect(await pending).toBe("client closed");
  await page.waitForTimeout(3000); // the field is enabled by now
  expect(await nameState(page)).toMatchObject({
    value: "Prefilled value",
    inserts: 0,
  });
  expect(await bridge.send({ type: "status", tabId })).toMatchObject({
    running: false,
  });

  const second = await bridge.startServer();
  await bridge.connected(second);
  expect(await second.call("FAKE after restart")).toMatchObject({
    outcome: "completed",
  });
  expect(await nameState(page)).toMatchObject({
    value: "FAKE after restart",
    inserts: 1,
  });
});

test("a second server on the same port reports an actionable port collision", async ({
  bridge,
}) => {
  const first = await bridge.startServer();
  await bridge.connected(first);
  const second = await bridge.startServer();
  const result = await second.call("FAKE collision");
  expect(result).toMatchObject({
    outcome: "unavailable",
    reason: "port_in_use",
    executed: false,
  });
  expect(String(result.message)).toContain("47615");
  expect(second.stderr()).toContain("already in use");
});

test("Playwright only: an idle connection outlives 30 s, and one agent run longer than 30 s completes", async ({
  bridge,
}) => {
  test.setTimeout(120_000);
  const { tabId, page } = await bridge.openFixture("nameDelay=32000");
  await bridge.send({ type: "authorize_agent_tab", tabId });
  const server = await bridge.startServer();
  await bridge.connected(server);
  const result = await server.call("FAKE long run");
  expect(result).toMatchObject({ outcome: "completed" });
  const run = result.run as { durationMs: number };
  expect(run.durationMs).toBeGreaterThan(30_000);
  expect((await nameState(page)).value).toBe("FAKE long run");

  await page.waitForTimeout(35_000); // idle: heartbeats only
  await page.reload();
  await bridge.send({ type: "authorize_agent_tab", tabId });
  expect(await server.call("FAKE after idle")).toMatchObject({
    outcome: "completed",
  });
  // One connection throughout: no reconnect was needed.
  expect(server.stderr().split("extension connected").length - 1).toBe(1);
  expect(server.stderr()).not.toContain("extension disconnected");
});
