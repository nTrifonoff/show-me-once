import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunResult } from "./cdp/run.js";
import { StopError } from "./cdp/stop.js";
import {
  createPendingForeground,
  prepareForeground,
  runPrepared,
  type FocusListener,
  type ForegroundDeps,
  type ForegroundOptions,
} from "./foreground.js";

interface FakeTab {
  windowId: number;
  active: boolean;
}

/** Two windows with several tabs; records every browser call. */
function fakeBrowser() {
  const tabs = new Map<number, FakeTab>([
    [1, { windowId: 10, active: true }],
    [2, { windowId: 10, active: false }],
    [3, { windowId: 20, active: true }],
    [4, { windowId: 20, active: false }],
  ]);
  const focused = { windowId: 10 };
  const listeners = new Set<FocusListener>();
  const calls: string[] = [];
  const behaviour = {
    focusReportedImmediately: true,
    activate: (tabId: number): Promise<void> =>
      tabId > 0 ? Promise.resolve() : Promise.reject(new Error("bad id")),
    focus: (windowId: number): Promise<void> =>
      windowId > 0 ? Promise.resolve() : Promise.reject(new Error("bad id")),
  };
  const setFocus = (windowId: number): void => {
    focused.windowId = windowId;
    for (const listener of [...listeners]) listener(windowId);
  };
  const deps: ForegroundDeps = {
    getTab: (tabId) => {
      const tab = tabs.get(tabId);
      return Promise.resolve(tab === undefined ? undefined : { ...tab });
    },
    activateTab: async (tabId) => {
      calls.push(`activate ${String(tabId)}`);
      await behaviour.activate(tabId);
      const target = tabs.get(tabId);
      if (target === undefined) throw new Error("No tab");
      for (const tab of tabs.values())
        if (tab.windowId === target.windowId) tab.active = false;
      target.active = true;
    },
    focusWindow: async (windowId) => {
      calls.push(`focus ${String(windowId)}`);
      await behaviour.focus(windowId);
      if (behaviour.focusReportedImmediately) setFocus(windowId);
    },
    isWindowFocused: (windowId) =>
      Promise.resolve(focused.windowId === windowId),
    onFocusChanged: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  };
  return { deps, tabs, focused, calls, behaviour, listeners, setFocus };
}

let options: ForegroundOptions;

beforeEach(() => {
  vi.useFakeTimers();
  options = {
    timeoutMs: 2000,
    isUnchanged: () => true,
    pending: createPendingForeground(),
  };
});
afterEach(() => {
  vi.useRealTimers();
});

describe("prepareForeground", () => {
  it("activates exactly the target tab and focuses its own window, among several tabs and windows", async () => {
    const browser = fakeBrowser();
    await prepareForeground(
      4,
      new AbortController().signal,
      browser.deps,
      options,
    );
    expect(browser.calls).toEqual(["activate 4", "focus 20"]);
    expect(browser.tabs.get(4)?.active).toBe(true);
    expect(browser.tabs.get(3)?.active).toBe(false);
    // The other window's tabs are untouched.
    expect(browser.tabs.get(1)?.active).toBe(true);
    expect(browser.tabs.get(2)?.active).toBe(false);
    expect(browser.focused.windowId).toBe(20);
    expect(browser.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for Chrome to report focus (an event, not a delay) when it is not reported at once", async () => {
    const browser = fakeBrowser();
    browser.behaviour.focusReportedImmediately = false;
    const prepared = prepareForeground(
      4,
      new AbortController().signal,
      browser.deps,
      options,
    );
    await vi.advanceTimersByTimeAsync(10);
    browser.setFocus(20);
    await expect(prepared).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops as target_not_foreground when the window never becomes focused", async () => {
    const browser = fakeBrowser();
    browser.behaviour.focusReportedImmediately = false;
    const prepared = prepareForeground(
      4,
      new AbortController().signal,
      browser.deps,
      options,
    );
    const stopped = expect(prepared).rejects.toMatchObject({
      reason: "target_not_foreground",
      dispatch: "none",
      detail: "window not focused",
    });
    await vi.advanceTimersByTimeAsync(options.timeoutMs);
    await stopped;
    expect(browser.listeners.size).toBe(0);
  });

  it("stops before focusing when activation fails, and when the tab does not exist", async () => {
    const browser = fakeBrowser();
    browser.behaviour.activate = () => Promise.reject(new Error("FAKE"));
    await expect(
      prepareForeground(4, new AbortController().signal, browser.deps, options),
    ).rejects.toMatchObject({
      reason: "target_not_foreground",
      dispatch: "none",
      detail: "tab activation failed",
    });
    expect(browser.calls).toEqual(["activate 4"]);

    await expect(
      prepareForeground(
        99,
        new AbortController().signal,
        browser.deps,
        options,
      ),
    ).rejects.toMatchObject({ reason: "target_not_foreground" });
  });

  it("stops when focusing fails or never answers", async () => {
    const browser = fakeBrowser();
    browser.behaviour.focus = () => new Promise<void>(() => undefined);
    const prepared = prepareForeground(
      4,
      new AbortController().signal,
      browser.deps,
      options,
    );
    const stopped = expect(prepared).rejects.toMatchObject({
      reason: "target_not_foreground",
      detail: "window focus timed out",
    });
    await vi.advanceTimersByTimeAsync(options.timeoutMs);
    await stopped;
  });

  it("stops when the tab moved to another window during preparation", async () => {
    const browser = fakeBrowser();
    browser.behaviour.focus = (windowId) => {
      const tab = browser.tabs.get(4);
      if (tab !== undefined && windowId === 20) tab.windowId = 10;
      return Promise.resolve();
    };
    await expect(
      prepareForeground(4, new AbortController().signal, browser.deps, options),
    ).rejects.toMatchObject({
      reason: "target_not_foreground",
      detail: "tab moved to another window",
    });
  });

  it("respects cancellation during preparation: nothing further is done", async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    browser.behaviour.activate = () => {
      controller.abort();
      return Promise.resolve();
    };
    await expect(
      prepareForeground(4, controller.signal, browser.deps, options),
    ).rejects.toMatchObject({ reason: "cancelled", dispatch: "none" });
    expect(browser.calls).toEqual(["activate 4"]);

    // Cancelled while waiting for the focus event.
    const waiting = fakeBrowser();
    waiting.behaviour.focusReportedImmediately = false;
    const second = new AbortController();
    const prepared = prepareForeground(4, second.signal, waiting.deps, options);
    const stopped = expect(prepared).rejects.toMatchObject({
      reason: "cancelled",
    });
    await vi.advanceTimersByTimeAsync(10);
    second.abort();
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
    expect(waiting.listeners.size).toBe(0);

    // Already cancelled: no browser call at all.
    const idle = fakeBrowser();
    await expect(
      prepareForeground(4, AbortSignal.abort(), idle.deps, options),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(idle.calls).toEqual([]);
  });

  it("stops as target_changed when the tab navigates during preparation, also when the run was aborted for it", async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    let changed = false;
    browser.behaviour.focus = () => {
      // What the tab listener does on navigation: bump the generation and abort an agent run.
      changed = true;
      controller.abort();
      return Promise.resolve();
    };
    await expect(
      prepareForeground(4, controller.signal, browser.deps, {
        ...options,
        isUnchanged: () => !changed,
      }),
    ).rejects.toMatchObject({ reason: "target_changed", dispatch: "none" });
  });
});

describe("runPrepared", () => {
  const completed: RunResult = {
    status: "completed",
    steps: [],
    commandLog: [],
    durationMs: 1,
  };

  it("runs only after a successful preparation", async () => {
    const run = vi.fn(() => Promise.resolve(completed));
    expect(await runPrepared(() => Promise.resolve(), run)).toBe(completed);
    expect(run).toHaveBeenCalledOnce();
  });

  it("reports a preparation stop (including a failed revalidation) as a stop before the first step, without running", async () => {
    const run = vi.fn(() => Promise.resolve(completed));
    const result = await runPrepared(
      () =>
        Promise.reject(
          new StopError("target_changed", "none", "authorization changed"),
        ),
      run,
    );
    expect(run).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "stopped",
      steps: [],
      commandLog: [],
      stop: { stepIndex: -1, reason: "target_changed", dispatch: "none" },
    });
  });

  it("does not hide programming errors", async () => {
    await expect(
      runPrepared(
        () => Promise.reject(new TypeError("bug")),
        () => Promise.resolve(completed),
      ),
    ).rejects.toThrow("bug");
  });
});

describe("unsettled activation and focus requests", () => {
  it("refuses a new preparation while a timed-out focus request may still complete, and allows it once settled", async () => {
    const browser = fakeBrowser();
    let complete: () => void = () => undefined;
    browser.behaviour.focus = () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      });
    const first = prepareForeground(
      4,
      new AbortController().signal,
      browser.deps,
      options,
    );
    const firstOutcome = expect(first).rejects.toMatchObject({
      reason: "target_not_foreground",
      detail: "window focus timed out",
    });
    await vi.advanceTimersByTimeAsync(options.timeoutMs);
    await firstOutcome;
    expect(options.pending.size()).toBe(1);

    // The late request could still bring window 20 to the front: nothing new is prepared meanwhile.
    browser.calls.length = 0;
    await expect(
      prepareForeground(1, new AbortController().signal, browser.deps, options),
    ).rejects.toMatchObject({
      reason: "target_not_foreground",
      dispatch: "none",
      detail: "an earlier activation or focus request is unsettled",
    });
    expect(browser.calls).toEqual([]);

    // It completes late (focus moves to window 20); then preparation is possible again.
    complete();
    browser.setFocus(20);
    await vi.advanceTimersByTimeAsync(0);
    expect(options.pending.size()).toBe(0);
    browser.behaviour.focus = (windowId) => {
      browser.setFocus(windowId);
      return Promise.resolve();
    };
    await expect(
      prepareForeground(1, new AbortController().signal, browser.deps, options),
    ).resolves.toBeUndefined();
    expect(browser.calls).toEqual(["activate 1", "focus 10"]);
  });

  it("a request that fails (rather than times out) is not tracked", async () => {
    const browser = fakeBrowser();
    browser.behaviour.focus = () => Promise.reject(new Error("no window"));
    await expect(
      prepareForeground(4, new AbortController().signal, browser.deps, options),
    ).rejects.toMatchObject({ reason: "target_not_foreground" });
    expect(options.pending.size()).toBe(0);
  });
});
