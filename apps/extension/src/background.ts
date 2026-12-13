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
import { createPendingForeground, type ForegroundDeps } from "./foreground.js";
import { createRecorder, type GateMeta } from "./recording/session.js";
import { createRunGate } from "./run-gate.js";
import { createRunner } from "./replay/service.js";
import type { SpikeDeps } from "./spike/worker.js";
import { listRecordings } from "./storage/db.js";

const platform = navigator.userAgent.includes("Mac") ? "mac" : "other";

/** The single execution gate for recording and replay (panel and agent; the spike build's page too). */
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

// --- Foreground execution (replays; the spike build's page uses the same contract) ---

const foregroundTimeoutMs = 2000;
/** Timed-out activation and focus requests of any operation (replay, agent; the spike build's page). */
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

// --- Side panel ---

// The toolbar button opens the side panel.
void chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => undefined);

/**
 * What the M0 spike page's handlers share with this worker (the gate above all). Only the spike
 * build's worker entry (spike/background.ts, used by its browser tests) attaches them; the
 * production build contains no spike code.
 */
export const spikeServices: SpikeDeps = {
  gate,
  ready: async () => {
    await recorder.ready;
    await runner.ready;
  },
  platform,
  foreground: foregroundDeps,
  foregroundTimeoutMs,
  pendingForeground,
};
