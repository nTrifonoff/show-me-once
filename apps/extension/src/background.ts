import type { AgentOutcome, AgentRejection } from "@show-me-once/shared";
import { catalogEntry, toAgentOutcome } from "./agent.js";
import {
  createBridgeClient,
  defaultTiming,
  type AgentRunRequest,
  type BridgeStatus,
  type OpenSocket,
} from "./bridge/client.js";
import { bridgeUrl, isToken } from "./bridge/protocol.js";
import {
  defaultRunOptions,
  runSteps,
  type RunOptions,
  type RunResult,
  type Step,
} from "./cdp/run.js";
import {
  appendDiagnostic,
  describeRun,
  summarizeRun,
  type Diagnostic,
  type VisibilitySnapshot,
} from "./diagnostics.js";
import {
  createPendingForeground,
  prepareForeground,
  runPrepared,
  type ForegroundDeps,
} from "./foreground.js";
import { createRecorder, type GateMeta } from "./recording/session.js";
import { createRunGate } from "./run-gate.js";
import { createRunner } from "./replay/service.js";
import {
  parseRequest,
  type SpikeRequest,
  type SpikeResponse,
} from "./spike/messages.js";
import { findScenario } from "./spike/scenarios.js";
import { listRecordings } from "./storage/db.js";

const platform = navigator.userAgent.includes("Mac") ? "mac" : "other";

/** The single execution gate for recording, replay (panel and agent) and the spike page. */
const gate = createRunGate<GateMeta>();

/** Recording holds the gate while active, so runs and recordings exclude each other. */
const recorder = createRecorder(gate, () => {
  bridge.publishCatalog();
});

// --- Agent runs (MCP): saved recordings through the same runner as the side panel ---

/** chrome.storage.local: true once the user allowed agent runs in the side panel (off by default). */
const agentRunsKey = "agentRunsAllowed";
/** Agent requests in progress; turning agent runs off aborts them, and with them an active run. */
const agentRequests = new Set<AbortController>();

const rejectAgent = (reason: AgentRejection): AgentOutcome => ({
  kind: "rejected",
  reason,
  inputErrors: [],
});

async function executeAgentRequest(
  request: AgentRunRequest,
  signal: AbortSignal,
): Promise<AgentOutcome> {
  // Registered before the setting is read, so switching off at any point from here on stops it.
  const access = new AbortController();
  agentRequests.add(access);
  try {
    const stored = await chrome.storage.local.get(agentRunsKey);
    if (stored[agentRunsKey] !== true || access.signal.aborted)
      return rejectAgent("agent_runs_off");
    const windowId = await lastFocusedWindow();
    if (windowId === undefined) return rejectAgent("no_browser_window");
    return toAgentOutcome(
      await runner.run(
        {
          recordingId: request.recordingId,
          values: request.args,
          windowId,
          source: "agent",
        },
        AbortSignal.any([signal, access.signal]),
      ),
    );
  } finally {
    agentRequests.delete(access);
  }
}

/** The run's tab opens in the normal window the user used last, as the panel's runs open in its window. */
async function lastFocusedWindow(): Promise<number | undefined> {
  try {
    return (await chrome.windows.getLastFocused({ windowTypes: ["normal"] }))
      .id;
  } catch {
    return undefined;
  }
}

// --- Foreground execution (spike page; replays use the same contract in the runner) ---

const foregroundTimeoutMs = 2000;
/** Timed-out activation and focus requests of any operation (spike page, agent, replay). */
const pendingForeground = createPendingForeground();

const foregroundDeps: ForegroundDeps = {
  getTab: async (tabId) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      return { windowId: tab.windowId, active: tab.active };
    } catch {
      return undefined;
    }
  },
  activateTab: async (tabId) => {
    await chrome.tabs.update(tabId, { active: true });
  },
  focusWindow: async (windowId) => {
    await chrome.windows.update(windowId, { focused: true });
  },
  isWindowFocused: async (windowId) => {
    const browserWindow = await chrome.windows.get(windowId);
    return browserWindow.focused && browserWindow.state !== "minimized";
  },
  onFocusChanged: chrome.windows.onFocusChanged,
};

/** Replay of saved recordings (side panel and agent tools); shares the gate. */
const runner = createRunner({
  gate,
  recorderReady: recorder.ready,
  platform,
  foreground: foregroundDeps,
  foregroundTimeoutMs,
  pendingForeground,
});

/**
 * Spike page (developer use): brings the exact target tab to the foreground (active tab, focused
 * window), verifies it, then runs an M0 scenario.
 */
function runInForeground(
  tabId: number,
  steps: readonly Step[],
  signal: AbortSignal,
  options: RunOptions,
): Promise<RunResult> {
  return runPrepared(
    () =>
      prepareForeground(tabId, signal, foregroundDeps, {
        timeoutMs: foregroundTimeoutMs,
        pending: pendingForeground,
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

// --- Bridge connection to the local MCP server ---

const tokenKey = "pairingToken";
const ledgerKey = "bridgeRequestIds";
const reconnectAlarm = "bridge-reconnect";

const openBrowserSocket: OpenSocket = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () => {
    handlers.onOpen();
  });
  socket.addEventListener("message", (event) => {
    handlers.onMessage(event.data);
  });
  socket.addEventListener("close", (event) => {
    handlers.onClose(event.code);
  });
  return {
    send: (data) => {
      socket.send(data);
    },
    close: (code, reason) => {
      socket.close(code, reason);
    },
    isOpen: () => socket.readyState === WebSocket.OPEN,
  };
};

const bridge = createBridgeClient({
  url: bridgeUrl,
  openSocket: openBrowserSocket,
  loadToken: async () => {
    const stored = await chrome.storage.local.get(tokenKey);
    const token = stored[tokenKey];
    return isToken(token) ? token : undefined;
  },
  ledger: {
    load: async () => {
      const stored = await chrome.storage.session.get(ledgerKey);
      const ids = stored[ledgerKey];
      return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [];
    },
    save: (ids) => chrome.storage.session.set({ [ledgerKey]: ids }),
  },
  execute: executeAgentRequest,
  loadCatalog: async () =>
    (await listRecordings()).recordings.map(catalogEntry),
  onStatus: (status: BridgeStatus) => {
    void chrome.storage.session.set({ bridgeStatus: status });
  },
  onCatalog: (state) => {
    void chrome.storage.session.set({ agentCatalog: state });
  },
  log: (message) => {
    console.info(`[show-me-once bridge] ${message}`);
  },
  timing: defaultTiming,
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (tokenKey in changes) bridge.reconnect();
  if (agentRunsKey in changes && changes[agentRunsKey].newValue !== true)
    for (const request of agentRequests) request.abort();
});
// Wakes a stopped service worker so it reconnects after a server or service-worker restart.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === reconnectAlarm) bridge.connect();
});
void chrome.alarms.get(reconnectAlarm).then((alarm) => {
  if (alarm === undefined)
    return chrome.alarms.create(reconnectAlarm, { periodInMinutes: 0.5 });
});
bridge.connect();

// --- Side panel and spike page ---

// The toolbar button opens the side panel. The spike page (spike.html?tabId=…) remains a developer
// page for the M0 CDP scenarios and the browser tests.
void chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => undefined);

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

async function handle(request: SpikeRequest): Promise<SpikeResponse> {
  switch (request.type) {
    case "run": {
      const scenario = findScenario(request.scenarioId);
      if (scenario === undefined)
        return { kind: "rejected", reason: "unknown_scenario" };
      const options: RunOptions = {
        ...defaultRunOptions,
        ...scenario.options,
        platform,
      };
      await recorder.ready;
      await runner.ready;
      const visibilityBefore = await visibility(request.tabId);
      const startedAt = new Date();
      const result = await gate.run(
        { tabId: request.tabId, source: "page" },
        (runSignal) =>
          runInForeground(request.tabId, scenario.steps, runSignal, options),
      );
      if (result === undefined) return { kind: "rejected", reason: "busy" };
      recordRun(result, "page", request.tabId, startedAt, visibilityBefore);
      return { kind: "run_result", result };
    }
    case "cancel": {
      // Cancel stops spike runs only; recordings and replays are stopped from the side panel.
      const hadActiveRun = gate.active()?.source === "page" && gate.abort();
      return { kind: "cancel_ack", hadActiveRun };
    }
    case "status":
      return {
        kind: "status",
        running: gate.active() !== undefined,
        extensionAttached: await isExtensionAttached(request.tabId),
      };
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
