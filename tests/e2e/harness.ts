import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import path from "node:path";

/**
 * Shared harness for extension tests: a persistent context with the production extension build
 * (dist/extension, or the extracted distribution: `extensionPath`), and a "panel" port opened from
 * the extension's side panel page, as the side panel itself does. Fake values only.
 */
export const origin = "http://127.0.0.1:4178";
export const fixtureUrl = `${origin}/recording.html`;

export interface PanelStep {
  id: string;
  action: {
    type: string;
    reason?: string;
    label?: string | null;
    inputId?: string;
    checked?: boolean;
    option?: { label: string };
    url?: string;
    target?: {
      name: string;
      role: string;
      context: {
        section: string | null;
        landmark: { name: string } | null;
        container: string | null;
      };
      evidence: { sameRoleName: number; sameRoleNameContext: number };
    };
  };
  effects?: {
    navigation?: { kind: string; displayUrl: string; inputDependent: boolean };
    targetRemoved?: true;
    stateChanges?: { property: string; after: string | null }[];
  };
  screenshot: { status: string; reason?: string };
  page: { displayUrl: string };
}

export interface PanelState {
  phase: string;
  end?: string | null;
  page?: string;
  steps?: PanelStep[];
  inputs?: { id: string; name: string; label: string }[];
}

export interface Notice {
  code: string;
  recordingId?: string;
}

interface PanelHarness {
  states: PanelState[];
  notices: Notice[];
  /** Run messages (type "run", "run_rejected", "run_notice"). */
  runs: { type: string }[];
  port: chrome.runtime.Port;
}

export interface Recorder {
  extensionId: string;
  panel: Page;
  open(url?: string): Promise<{ tabId: number; page: Page }>;
  command(command: object): Promise<void>;
  state(): Promise<PanelState>;
  waitFor(predicate: (state: PanelState) => boolean): Promise<PanelState>;
  notices(): Promise<Notice[]>;
  start(tabId: number): Promise<void>;
  stop(): Promise<PanelState>;
  sessionStorage(): Promise<string>;
}

export const test = base.extend<{
  extensionPath: string;
  context: BrowserContext;
  recorder: Recorder;
}>({
  extensionPath: [path.resolve("dist/extension"), { option: true }],
  context: async ({ playwright, extensionPath }, use) => {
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
  recorder: async ({ context }, use) => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await panel.evaluate(() => {
      const harness = {
        states: [] as unknown[],
        notices: [] as unknown[],
        runs: [] as unknown[],
        port: chrome.runtime.connect({ name: "panel" }),
      };
      harness.port.onMessage.addListener(
        (message: { type: string; state?: unknown }) => {
          if (message.type === "state") harness.states.push(message.state);
          else if (message.type.startsWith("run")) harness.runs.push(message);
          else harness.notices.push(message);
        },
      );
      (window as unknown as { harness: typeof harness }).harness = harness;
    });
    const state = (): Promise<PanelState> =>
      panel.evaluate(() => {
        const { states } = (window as unknown as { harness: PanelHarness })
          .harness;
        return states.at(-1) ?? { phase: "unknown" };
      });
    const recorder: Recorder = {
      extensionId,
      panel,
      open: async (url = fixtureUrl) => {
        const [page, tabId] = await Promise.all([
          context.waitForEvent("page"),
          panel.evaluate(
            async (u) => (await chrome.tabs.create({ url: u })).id,
            url,
          ),
        ]);
        await page.waitForLoadState("load");
        if (tabId === undefined) throw new Error("tab id missing");
        return { tabId, page };
      },
      command: (command) =>
        panel.evaluate((c) => {
          (
            window as unknown as { harness: PanelHarness }
          ).harness.port.postMessage(c);
        }, command),
      state,
      waitFor: async (predicate) => {
        let latest: PanelState = { phase: "unknown" };
        await expect
          .poll(async () => {
            latest = await state();
            return predicate(latest);
          })
          .toBe(true);
        return latest;
      },
      notices: () =>
        panel.evaluate(
          () =>
            (window as unknown as { harness: PanelHarness }).harness.notices,
        ),
      start: async (tabId) => {
        await recorder.command({ type: "start", tabId });
        await recorder.waitFor(
          (s) => s.phase === "recording" && s.page === "attached",
        );
      },
      stop: async () => {
        await recorder.command({ type: "stop" });
        return recorder.waitFor((s) => s.phase === "review");
      },
      sessionStorage: () =>
        panel.evaluate(async () =>
          JSON.stringify(await chrome.storage.session.get(null)),
        ),
    };
    await recorder.waitFor((s) => s.phase === "idle");
    await use(recorder);
  },
});

/** Re-opens the harness port after the worker restarted. */
export async function reconnectHarness(recorder: Recorder): Promise<void> {
  await recorder.panel.evaluate(() => {
    const harness = (
      window as unknown as {
        harness: {
          states: unknown[];
          notices: unknown[];
          runs: unknown[];
          port: chrome.runtime.Port;
        };
      }
    ).harness;
    harness.port = chrome.runtime.connect({ name: "panel" });
    harness.port.onMessage.addListener(
      (message: { type: string; state?: unknown }) => {
        if (message.type === "state") harness.states.push(message.state);
        else if (message.type.startsWith("run")) harness.runs.push(message);
        else harness.notices.push(message);
      },
    );
  });
}

export async function stopWorker(context: BrowserContext, recorder: Recorder) {
  const cdp = await context.newCDPSession(recorder.panel);
  const stopped = new Promise<void>((resolve) => {
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
      if (versions.some((version) => version.runningStatus === "stopped"))
        resolve();
    });
  });
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await stopped;
}

/**
 * Rect of the value the fixture renders split across adjacent elements in #echo-split, after
 * checking that no single text node holds the whole value.
 */
export function splitEchoRect(
  page: Page,
  value: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  return page.evaluate((needle) => {
    const parts = Array.from(document.querySelectorAll("#echo-split .part"));
    const first = parts[0]?.firstChild;
    const last = parts.at(-1)?.firstChild;
    if (first == null || last == null) throw new Error("echo-split");
    if (parts.map((part) => part.textContent).join("") !== needle)
      throw new Error("echo-split does not render the value");
    if (parts.some((part) => part.textContent.includes(needle)))
      throw new Error("a single node holds the value");
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.textContent?.length ?? 0);
    const r = range.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, value);
}
