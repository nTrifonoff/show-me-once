// M0 spike only (developer page and the CDP browser tests): the service worker's handlers for
// spike.html. Registered only in the spike build (`__SPIKE_PAGE__`); the production build contains
// none of this module, its scenarios or the local diagnostics.
import { isRecord } from "../cdp/protocol.js";
import {
  defaultRunOptions,
  runSteps,
  type RunOptions,
  type RunResult,
  type Step,
} from "../cdp/run.js";
import type { DebuggerTransport } from "../cdp/session.js";
import {
  appendDiagnostic,
  describeRun,
  summarizeRun,
  type Diagnostic,
  type VisibilitySnapshot,
} from "../diagnostics.js";
import {
  prepareForeground,
  runPrepared,
  type ForegroundDeps,
  type PendingForeground,
} from "../foreground.js";
import type { GateMeta } from "../recording/session.js";
import type { RunGate } from "../run-gate.js";
import {
  parseRequest,
  type SpikeRequest,
  type SpikeResponse,
} from "./messages.js";
import { findScenario } from "./scenarios.js";

export interface SpikeDeps {
  gate: RunGate<GateMeta>;
  /** Recording and replay state restored after a worker start. */
  ready: () => Promise<void>;
  platform: RunOptions["platform"];
  foreground: ForegroundDeps;
  foregroundTimeoutMs: number;
  pendingForeground: PendingForeground;
}

/**
 * Forwards every call to chrome.debugger (what a run uses without a transport) and notes the
 * commands sent, so a test can tell which phase of a run has been reached.
 */
function recordingTransport(sent: string[]): DebuggerTransport {
  return {
    attach: (target, version) => chrome.debugger.attach(target, version),
    detach: (target) => chrome.debugger.detach(target),
    sendCommand: (target, method, params) => {
      const type =
        method.startsWith("Input.") &&
        isRecord(params) &&
        typeof params.type === "string"
          ? `:${params.type}`
          : "";
      sent.push(`${method}${type}`);
      return chrome.debugger.sendCommand(target, method, params);
    },
    onDetach: chrome.debugger.onDetach,
  };
}

export function registerSpikePage(deps: SpikeDeps): void {
  /** The commands sent by the run in progress; undefined between runs. */
  let activeCommands: readonly string[] | undefined;

  /**
   * Brings the exact target tab to the foreground (active tab, focused window), verifies it, then
   * runs an M0 scenario.
   */
  function runInForeground(
    tabId: number,
    steps: readonly Step[],
    signal: AbortSignal,
    options: RunOptions,
  ): Promise<RunResult> {
    return runPrepared(
      () =>
        prepareForeground(tabId, signal, deps.foreground, {
          timeoutMs: deps.foregroundTimeoutMs,
          pending: deps.pendingForeground,
        }),
      () => runSteps(tabId, steps, signal, options),
    );
  }

  // --- Local diagnostics (sanitized; never sent to the agent or the MCP server) ---

  const diagnosticsKey = "diagnostics";
  let diagnosticWrites: Promise<void> = Promise.resolve();
  let previousRunEndedAt: number | undefined;

  /** Best-effort, serialized, never awaited by execution. */
  function recordDiagnostic(diagnostic: () => Promise<Diagnostic>): void {
    diagnosticWrites = diagnosticWrites
      .then(async () => {
        const entry = await diagnostic();
        const stored = await chrome.storage.session.get(diagnosticsKey);
        await chrome.storage.session.set({
          [diagnosticsKey]: appendDiagnostic(stored[diagnosticsKey], entry),
        });
      })
      .catch(() => {
        console.warn("[show-me-once diag] could not record a diagnostic");
      });
  }

  function recordRun(
    result: RunResult,
    source: "page",
    tabId: number,
    startedAt: Date,
    visibilityBefore: VisibilitySnapshot | undefined,
  ): void {
    const sincePreviousRunMs =
      previousRunEndedAt === undefined
        ? undefined
        : startedAt.getTime() - previousRunEndedAt;
    previousRunEndedAt = Date.now();
    recordDiagnostic(async () => {
      const visibilityAfter = await visibility(tabId);
      const diagnostic = summarizeRun(result, {
        source,
        tabId,
        at: startedAt,
        ...(sincePreviousRunMs === undefined ? {} : { sincePreviousRunMs }),
        ...(visibilityBefore === undefined ? {} : { visibilityBefore }),
        ...(visibilityAfter === undefined ? {} : { visibilityAfter }),
      });
      console.info(`[show-me-once diag] ${describeRun(diagnostic)}`);
      return diagnostic;
    });
  }

  async function handle(request: SpikeRequest): Promise<SpikeResponse> {
    switch (request.type) {
      case "run": {
        const scenario = findScenario(request.scenarioId);
        if (scenario === undefined)
          return { kind: "rejected", reason: "unknown_scenario" };
        const sent: string[] = [];
        const options: RunOptions = {
          ...defaultRunOptions,
          ...scenario.options,
          platform: deps.platform,
          transport: recordingTransport(sent),
        };
        await deps.ready();
        const visibilityBefore = await visibility(request.tabId);
        const startedAt = new Date();
        const result = await deps.gate.run(
          { tabId: request.tabId, source: "page" },
          (runSignal) => {
            activeCommands = sent;
            return runInForeground(
              request.tabId,
              scenario.steps,
              runSignal,
              options,
            ).finally(() => {
              activeCommands = undefined;
            });
          },
        );
        if (result === undefined) return { kind: "rejected", reason: "busy" };
        recordRun(result, "page", request.tabId, startedAt, visibilityBefore);
        return { kind: "run_result", result };
      }
      case "cancel": {
        // Cancel stops spike runs only; recordings and replays are stopped from the side panel.
        const hadActiveRun =
          deps.gate.active()?.source === "page" && deps.gate.abort();
        return { kind: "cancel_ack", hadActiveRun };
      }
      case "progress":
        return { kind: "progress", commands: [...(activeCommands ?? [])] };
      case "status":
        return {
          kind: "status",
          running: deps.gate.active() !== undefined,
          extensionAttached: await isExtensionAttached(request.tabId),
        };
    }
  }

  chrome.runtime.onMessage.addListener(
    (
      message: unknown,
      sender,
      sendResponse: (response: SpikeResponse) => void,
    ) => {
      if (
        sender.id !== chrome.runtime.id ||
        sender.url?.startsWith(chrome.runtime.getURL("")) !== true
      )
        return false;
      const request = parseRequest(message);
      if (request === undefined) {
        sendResponse({ kind: "rejected", reason: "invalid_request" });
        return false;
      }
      void handle(request).then(sendResponse);
      return true;
    },
  );
}

/** Browser-level state only (no page data, no debugger); undefined when the tab or window is gone. */
async function visibility(
  tabId: number,
): Promise<VisibilitySnapshot | undefined> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const browserWindow = await chrome.windows.get(tab.windowId);
    return {
      tabActive: tab.active,
      windowFocused: browserWindow.focused,
      windowState: browserWindow.state ?? "unknown",
    };
  } catch {
    return undefined;
  }
}

/** Diagnostic for cleanup checks: a command succeeds only while this extension holds a session on the tab. */
async function isExtensionAttached(tabId: number): Promise<boolean> {
  try {
    await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression: "0",
    });
    return true;
  } catch (error) {
    if (error instanceof Error && /not attached/i.test(error.message))
      return false;
    throw error;
  }
}
