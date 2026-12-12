import {
  validateRunInputs,
  type Recording,
  type RunInputError,
  type Run,
  type Screenshot,
} from "@show-me-once/shared";
import type { ActionContext } from "../cdp/input.js";
import { StopError } from "../cdp/stop.js";
import {
  prepareForeground,
  type ForegroundDeps,
  type PendingForeground,
} from "../foreground.js";
import type { GateMeta } from "../recording/session.js";
import type { RunGate } from "../run-gate.js";
import {
  StorageError,
  deleteOrphanRunScreenshots,
  deleteRun,
  getRecording,
  listRuns,
  putRun,
  putRunScreenshot,
} from "../storage/db.js";
import {
  currentDocument,
  defaultTiming,
  executeRun,
  type ExecuteRunOptions,
  type ScreenshotRequest,
} from "./executor.js";
import { captureRunScreenshot } from "./screenshot.js";
import {
  runCommandSchema,
  type RunCommand,
  type RunRejection,
  type RunToPanel,
} from "./messages.js";
import { recoverRuns, type RunAttachment } from "./recovery.js";
import {
  applyRunEvent,
  createRun,
  saveFinalState,
  type RunEvent,
} from "./run-state.js";

/**
 * The worker side of runs: validates the request, holds the shared gate (one operation at a time,
 * recording included), opens the run's tab, brings it to the front, runs the executor and saves
 * every step before the next one starts. Used by the side panel and by agent tools alike.
 *
 * Run values live in this module's memory for the duration of one run and are dropped when it
 * ends; they are never checkpointed, saved, logged or sent back. A worker restart therefore ends
 * a run as interrupted; it is never resumed.
 */

export interface RunRequest {
  recordingId: string;
  /** Values by input name, untrusted. */
  values: unknown;
  /** Window to open the run's tab in. */
  windowId: number;
  /** Who asked: the side panel ("run") or an agent through the MCP bridge ("agent"). */
  source: "run" | "agent";
}

export type RunOutcome =
  | {
      kind: "rejected";
      reason: RunRejection;
      inputErrors: { name: string; error: RunInputError }[];
      /** Arguments the recording does not define were supplied (never named). */
      unexpected: boolean;
      tooLarge: boolean;
    }
  | {
      kind: "finished";
      run: Run;
      /** False: the run history does not hold this final state (the outcome itself stands). */
      saved: boolean;
    };

export interface Runner {
  /** Resolves once runs left running by a previous worker have been marked interrupted. */
  ready: Promise<void>;
  /** An aborted `signal` stops the run like the panel's Stop. */
  run(request: RunRequest, signal?: AbortSignal): Promise<RunOutcome>;
  /** Stops the active run (panel or agent), if any. */
  stop(): boolean;
}

export interface RunnerDeps {
  gate: RunGate<GateMeta>;
  /** A recording restored after a restart holds the gate first. */
  recorderReady: Promise<void>;
  platform: ActionContext["platform"];
  foreground: ForegroundDeps;
  foregroundTimeoutMs: number;
  pendingForeground: PendingForeground;
}

/** chrome.storage.session: the tab whose debugger session belongs to the run in progress. */
const attachmentKey = "runAttachment";
/** Screenshot bytes one run may store; later steps get a "storage_limit" omission. */
const maxRunScreenshotBytes = 8 * 1024 * 1024;
const keepAliveMs = 20_000;

export function createRunner(deps: RunnerDeps): Runner {
  const panels = new Set<chrome.runtime.Port>();
  /** The run being executed; it cannot be deleted. */
  let activeRunId: string | undefined;

  const send = (message: RunToPanel): void => {
    for (const port of panels) port.postMessage(message);
  };

  const rejected = (reason: RunRejection): RunOutcome => ({
    kind: "rejected",
    reason,
    inputErrors: [],
    unexpected: false,
    tooLarge: false,
  });

  async function run(
    request: RunRequest,
    signal?: AbortSignal,
  ): Promise<RunOutcome> {
    await deps.recorderReady;
    await ready;
    let recording: Recording | "unreadable" | undefined;
    try {
      recording = await getRecording(request.recordingId);
    } catch {
      return rejected("storage_failed");
    }
    if (recording === undefined) return rejected("recording_not_found");
    if (recording === "unreadable") return rejected("recording_unreadable");
    const validation = validateRunInputs(recording.inputs, request.values);
    if (!validation.ok)
      return {
        kind: "rejected",
        reason: "invalid_inputs",
        inputErrors: [...validation.errors].map(([name, error]) => ({
          name,
          error,
        })),
        unexpected: validation.unexpected,
        tooLarge: validation.tooLarge,
      };
    const startUrl = recording.start.url;
    if (startUrl === null) return rejected("no_start_url");
    const target = recording;
    // A copy this module owns, so it can be cleared when the run ends.
    const values = new Map(validation.values);
    try {
      const outcome = await deps.gate.run(
        { tabId: -1, source: request.source },
        (runSignal) =>
          execute(target, startUrl, values, request.windowId, runSignal),
        signal,
      );
      return outcome ?? rejected("busy");
    } finally {
      values.clear();
    }
  }

  async function execute(
    recording: Recording,
    startUrl: string,
    values: Map<string, string>,
    windowId: number,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    let current = createRun({
      id: crypto.randomUUID(),
      recording,
      target: "new_tab",
      extensionVersion: chrome.runtime.getManifest().version,
      now: new Date(),
    });
    // Saved before any tab is opened: a run that cannot be saved does not start.
    try {
      await putRun(current);
    } catch (caught) {
      return rejected(
        caught instanceof StorageError && caught.code === "quota_exceeded"
          ? "storage_full"
          : "storage_failed",
      );
    }
    send({ type: "run", run: current });
    activeRunId = current.id;

    /** Whether the latest state is saved (set by `record`). */
    const persistence = { saved: true };
    const finished = async (): Promise<RunOutcome> => {
      // The last state could not be saved: one more attempt, then tell the panel and the caller.
      const final = await saveFinalState(persistence.saved, () =>
        putRun(current),
      );
      if (final !== "saved")
        send({
          type: "run_notice",
          code: final === "saved_late" ? "run_saved_late" : "run_save_failed",
          runId: current.id,
        });
      return { kind: "finished", run: current, saved: final !== "save_failed" };
    };
    const record = async (event: RunEvent): Promise<void> => {
      current = applyRunEvent(current, event);
      send({ type: "run", run: current });
      try {
        await putRun(current);
        persistence.saved = true;
      } catch (caught) {
        persistence.saved = false;
        throw caught;
      }
    };

    const budget = { bytes: maxRunScreenshotBytes };
    const keepAlive = setInterval(() => {
      void chrome.runtime.getPlatformInfo();
    }, keepAliveMs);
    let tabId: number | undefined;
    try {
      // Stopped before it started (an agent request cancelled meanwhile): no tab is opened.
      if (signal.aborted) {
        await stopBeforeStart(record, "cancelled");
        return await finished();
      }
      try {
        const tab = await chrome.tabs.create({
          windowId,
          url: startUrl,
          active: true,
        });
        tabId = tab.id;
      } catch {
        tabId = undefined;
      }
      if (tabId === undefined) {
        await stopBeforeStart(record, "start_page_unavailable");
        return await finished();
      }
      const runTab = tabId;
      try {
        const attachment: RunAttachment = { runId: current.id, tabId: runTab };
        await chrome.storage.session.set({ [attachmentKey]: attachment });
        await prepareForeground(runTab, signal, deps.foreground, {
          timeoutMs: deps.foregroundTimeoutMs,
          pending: deps.pendingForeground,
        });
      } catch (caught) {
        await stopBeforeStart(
          record,
          caught instanceof StopError ? caught.reason : "internal_error",
        );
        return await finished();
      }
      const options: ExecuteRunOptions = {
        recording,
        values,
        tabId: runTab,
        signal,
        timing: defaultTiming,
        platform: deps.platform,
        record,
        assertForeground: () => assertForeground(runTab),
        screenshot: (request) =>
          screenshotFor(current.id, runTab, request, budget),
      };
      await executeRun(options);
    } finally {
      activeRunId = undefined;
      clearInterval(keepAlive);
      await chrome.storage.session.remove(attachmentKey).catch(() => undefined);
    }
    return finished();
  }

  async function stopBeforeStart(
    record: (event: RunEvent) => Promise<void>,
    reason: StopError["reason"],
  ): Promise<void> {
    await record({
      type: "stopped",
      index: -1,
      ms: 0,
      status: reason === "cancelled" ? "cancelled" : "stopped",
      reason,
      dispatch: "none",
      detail: null,
      resolution: null,
      now: new Date(),
    }).catch(() => undefined);
  }

  /** The run's tab is the active tab of a focused, not minimized window. */
  async function inFront(tabId: number): Promise<boolean> {
    const result = await withTimeout(
      (async () => {
        const tab = await deps.foreground.getTab(tabId);
        return (
          tab !== undefined &&
          tab.active &&
          (await deps.foreground.isWindowFocused(tab.windowId))
        );
      })(),
      deps.foregroundTimeoutMs,
    );
    return result === true;
  }

  /** Before every new input. */
  async function assertForeground(tabId: number): Promise<void> {
    if (!(await inFront(tabId)))
      throw new StopError("target_not_foreground", "none", "not in front");
  }

  /** A sanitized screenshot saved for the run, or an explicit omission; never throws. */
  async function screenshotFor(
    runId: string,
    tabId: number,
    request: ScreenshotRequest,
    budget: { bytes: number },
  ): Promise<Screenshot> {
    try {
      const capture = await captureRunScreenshot({
        ...request,
        isForeground: () => inFront(tabId),
        currentLoaderId: async () =>
          (await currentDocument(request.session)).loaderId,
        newAssetId: () => `sc_${crypto.randomUUID()}`,
      });
      if (!("asset" in capture)) return capture.screenshot;
      const size = capture.asset.blob.size;
      if (size > budget.bytes)
        return { status: "omitted", reason: "storage_limit" };
      try {
        await putRunScreenshot(runId, capture.asset);
      } catch {
        return { status: "omitted", reason: "storage_failed" };
      }
      budget.bytes -= size;
      return capture.screenshot;
    } catch {
      return { status: "omitted", reason: "capture_failed" };
    }
  }

  function stop(): boolean {
    const source = deps.gate.active()?.source;
    return (source === "run" || source === "agent") && deps.gate.abort();
  }

  async function handleCommand(command: RunCommand): Promise<void> {
    switch (command.type) {
      case "run_start": {
        const outcome = await run({
          recordingId: command.recordingId,
          values: command.values,
          windowId: command.windowId,
          source: "run",
        });
        if (outcome.kind === "rejected")
          send({
            type: "run_rejected",
            reason: outcome.reason,
            inputErrors: outcome.inputErrors.map((entry) => ({
              name: entry.name,
              error: entry.error,
            })),
            unexpected: outcome.unexpected,
            tooLarge: outcome.tooLarge,
          });
        return;
      }
      case "run_stop":
        stop();
        return;
      case "run_delete":
        if (activeRunId === command.runId) return;
        try {
          await deleteRun(command.runId);
          send({
            type: "run_notice",
            code: "run_deleted",
            runId: command.runId,
          });
        } catch {
          send({
            type: "run_notice",
            code: "run_delete_failed",
            runId: command.runId,
          });
        }
        return;
    }
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (
      port.name !== "panel" ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url?.startsWith(chrome.runtime.getURL("")) !== true
    )
      return;
    panels.add(port);
    port.onDisconnect.addListener(() => panels.delete(port));
    port.onMessage.addListener((raw: unknown) => {
      const parsed = runCommandSchema.safeParse(raw);
      if (!parsed.success) return;
      void handleCommand(parsed.data);
    });
  });

  // ---- Recovery after a service-worker restart ----

  const ready = (async () => {
    try {
      await recoverRuns({
        loadAttachment: async () =>
          (await chrome.storage.session.get(attachmentKey))[attachmentKey],
        clearAttachment: () => chrome.storage.session.remove(attachmentKey),
        detach: (tabId) => chrome.debugger.detach({ tabId }),
        listRunning: async () =>
          (await listRuns()).runs.filter((entry) => entry.status === "running"),
        save: putRun,
        now: () => new Date(),
      });
      await deleteOrphanRunScreenshots();
    } catch {
      // Storage unavailable: such runs stay "running" and are recovered on the next start.
    }
  })();

  return { ready, run, stop };
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
