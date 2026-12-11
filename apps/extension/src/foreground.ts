// Foreground execution contract (M0b): before any browser input, the exact target tab is made the active
// tab of its window and that window is focused, and both are verified. Shared by spike-page and agent runs.
// Installed Chrome 158 showed Input.dispatchMouseEvent timing out with an unfocused window; focus is a leading
// hypothesis, not a confirmed cause, so this is an execution contract rather than a fix claim.
// Focus is not restored afterwards. Focus can still be taken away after preparation; that is not detected here.
import type { RunResult } from "./cdp/run.js";
import { StopError } from "./cdp/stop.js";

export interface ForegroundTab {
  windowId: number;
  active: boolean;
}

export type FocusListener = (windowId: number) => void;

/** The subset of chrome.tabs / chrome.windows used; injectable for tests. */
export interface ForegroundDeps {
  /** Undefined when the tab does not exist. */
  getTab(tabId: number): Promise<ForegroundTab | undefined>;
  activateTab(tabId: number): Promise<void>;
  focusWindow(windowId: number): Promise<void>;
  /** Focused and not minimized. */
  isWindowFocused(windowId: number): Promise<boolean>;
  onFocusChanged: {
    addListener(listener: FocusListener): void;
    removeListener(listener: FocusListener): void;
  };
}

export interface ForegroundOptions {
  /** Bounds each browser call and the wait for the focus event. Not a delay: nothing waits when focus is reported. */
  timeoutMs: number;
  /** False once the target tab navigated, reloaded or closed since the run was requested. */
  isUnchanged(): boolean;
}

/** Throws a StopError (dispatch "none") unless the target tab is active in a focused window. */
export async function prepareForeground(
  tabId: number,
  signal: AbortSignal,
  deps: ForegroundDeps,
  options: ForegroundOptions,
): Promise<void> {
  const checkpoint = (): void => {
    // A navigation also aborts agent runs; report the more specific reason.
    if (!options.isUnchanged())
      throw new StopError("target_changed", "none", "target tab changed");
    if (signal.aborted)
      throw new StopError("cancelled", "none", "during foreground preparation");
  };
  const notForeground = (detail: string): StopError =>
    new StopError("target_not_foreground", "none", detail);
  const call = async <T>(promise: Promise<T>, what: string): Promise<T> => {
    const outcome = await bounded(promise, options.timeoutMs);
    if (outcome.kind !== "ok") throw notForeground(`${what} ${outcome.kind}`);
    return outcome.value;
  };

  checkpoint();
  const tab = await call(deps.getTab(tabId), "tab lookup");
  checkpoint();
  if (tab === undefined) throw notForeground("tab not found");
  const windowId = tab.windowId;

  // Registered before focusing, so a focus event that arrives early is not missed.
  const focus: { reported: boolean; onReported?: (() => void) | undefined } = {
    reported: false,
  };
  const onFocus: FocusListener = (focused) => {
    if (focused !== windowId) return;
    focus.reported = true;
    focus.onReported?.();
  };
  deps.onFocusChanged.addListener(onFocus);
  try {
    await call(deps.activateTab(tabId), "tab activation");
    checkpoint();
    await call(deps.focusWindow(windowId), "window focus");
    checkpoint();
    if (!(await call(deps.isWindowFocused(windowId), "focus check"))) {
      if (!focus.reported)
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            focus.onReported = undefined;
            resolve();
          };
          const timer = setTimeout(done, options.timeoutMs);
          signal.addEventListener("abort", done, { once: true });
          focus.onReported = done;
        });
      checkpoint();
      if (!(await call(deps.isWindowFocused(windowId), "focus check")))
        throw notForeground("window not focused");
    }
  } finally {
    deps.onFocusChanged.removeListener(onFocus);
  }

  // Verify the exact tab, in the window that was focused, immediately before handing over.
  const verified = await call(deps.getTab(tabId), "tab lookup");
  checkpoint();
  if (verified === undefined) throw notForeground("tab not found");
  if (verified.windowId !== windowId)
    throw notForeground("tab moved to another window");
  if (!verified.active) throw notForeground("tab not active");
}

/**
 * Runs `prepare` (foreground preparation and any revalidation), then `run`. A typed stop during
 * preparation is reported as a stopped run before the first step, with nothing dispatched.
 */
export async function runPrepared(
  prepare: () => Promise<void>,
  run: () => Promise<RunResult>,
): Promise<RunResult> {
  const startedAt = Date.now();
  try {
    await prepare();
  } catch (caught) {
    if (!(caught instanceof StopError)) throw caught;
    const stop: NonNullable<RunResult["stop"]> = {
      stepIndex: -1,
      reason: caught.reason,
      dispatch: "none",
    };
    if (caught.detail !== undefined) stop.detail = caught.detail;
    return {
      status: "stopped",
      steps: [],
      stop,
      commandLog: [],
      durationMs: Date.now() - startedAt,
    };
  }
  return run();
}

type Bounded<T> =
  { kind: "ok"; value: T } | { kind: "timed out" } | { kind: "failed" };

async function bounded<T>(
  promise: Promise<T>,
  ms: number,
): Promise<Bounded<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value): Bounded<T> => ({ kind: "ok", value }),
        (): Bounded<T> => ({ kind: "failed" }),
      ),
      new Promise<Bounded<T>>((resolve) => {
        timer = setTimeout(() => {
          resolve({ kind: "timed out" });
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
