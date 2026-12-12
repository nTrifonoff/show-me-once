import {
  createBridgeClient,
  defaultTiming,
  type BridgeStatus,
  type OpenSocket,
} from "./bridge/client.js";
import {
  bridgeUrl,
  isToken,
  toAgentResult,
  type ExecutionOutcome,
} from "./bridge/protocol.js";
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
  type AuthorizationEvent,
  type Diagnostic,
  type VisibilitySnapshot,
} from "./diagnostics.js";
import {
  createAgentAuthorization,
  type TabChange,
} from "./agent-authorization.js";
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
import { fillNameSteps, findScenario } from "./spike/scenarios.js";

const platform = navigator.userAgent.includes("Mac") ? "mac" : "other";

/** The single execution gate for the spike page, the agent bridge, recording and replay. */
const gate = createRunGate<GateMeta>();

/** Recording holds the gate while active, so runs and recordings exclude each other. */
const recorder = createRecorder(gate);

// Agent runs wait longer for a target than spike scenarios; below the server's 60 s request timeout.
const agentRunOptions: RunOptions = {
  ...defaultRunOptions,
  stepTimeoutMs: 40_000,
  platform,
};

// --- Agent target authorization (M0b): one explicitly authorized tab on the local fixture page. ---

const fixtureOrigin = "http://127.0.0.1:4178";
const fixturePath = "/cdp-spike.html";
const agentTabKey = "agentTabId";

const isFixtureUrl = (value: string): boolean => {
  const url = new URL(value);
  return url.origin === fixtureOrigin && url.pathname === fixturePath;
};

/** Requires the host permission for the fixture origin; for any other page the URL is not visible. */
async function isFixturePage(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.url !== undefined && isFixtureUrl(tab.url);
  } catch {
    return false;
  }
}

const revocationEvents: Record<TabChange, AuthorizationEvent> = {
  loading: "revoked_loading",
  url_changed: "revoked_url_changed",
  removed: "revoked_tab_removed",
};

const authorization = createAgentAuthorization({
  store: {
    load: async () => {
      const stored = await chrome.storage.session.get(agentTabKey);
      const value = stored[agentTabKey];
      return typeof value === "number" ? value : undefined;
    },
    save: (tabId) => chrome.storage.session.set({ [agentTabKey]: tabId }),
    clear: () => chrome.storage.session.remove(agentTabKey),
  },
  getTab: async (tabId) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      return { url: tab.url, status: tab.status };
    } catch {
      return undefined;
    }
  },
  isExpectedPage: isFixtureUrl,
  onRevokedByChange: (tabId, change) => {
    recordAuthorization(revocationEvents[change], tabId);
  },
});

const abortAgentRun = (tabId?: number): void => {
  const active = gate.active();
  if (
    active?.source === "agent" &&
    (tabId === undefined || active.tabId === tabId)
  )
    gate.abort();
};

// Navigation (including same-document URL changes such as pushState) or closing revokes the
// authorization and stops an agent run on that tab. DOM changes without a URL change are not seen.
// Both listeners call into the authorization synchronously (see agent-authorization.ts).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading" && changeInfo.url === undefined) return;
  abortAgentRun(tabId);
  void authorization.tabChanged(
    tabId,
    changeInfo.url === undefined ? "loading" : "url_changed",
  );
});
chrome.tabs.onRemoved.addListener((tabId) => {
  abortAgentRun(tabId);
  void authorization.tabChanged(tabId, "removed");
});

async function executeAgentRun(
  text: string,
  signal: AbortSignal,
): Promise<ExecutionOutcome> {
  // After a service-worker restart, a recording in progress must hold the gate first, and runs
  // left by the previous worker are closed (their debugger session detached) before anything else.
  await recorder.ready;
  await runner.ready;
  const tabId = await authorization.current();
  if (tabId === undefined) {
    recordAuthorization("agent_run_rejected_no_target_tab", undefined);
    return { kind: "rejected", reason: "no_target_tab" };
  }
  const generation = authorization.navigationGeneration(tabId);
  // Taken before the page check, so it does not widen the window between that check and the attach.
  const visibilityBefore = await visibility(tabId);
  // Checked immediately before execution; never retargeted.
  if (!(await isFixturePage(tabId))) {
    if ((await authorization.revoke(tabId)) !== undefined)
      recordAuthorization("revoked_page_mismatch_before_run", tabId);
    return { kind: "rejected", reason: "target_page_mismatch" };
  }
  const startedAt = new Date();
  const result = await gate.run(
    { tabId, source: "agent" },
    (runSignal) =>
      runInForeground(
        tabId,
        fillNameSteps(text),
        runSignal,
        agentRunOptions,
        generation,
        // Activation and focus are asynchronous: the authorization and the page are checked again after them.
        () => authorization.revalidate(tabId, generation),
      ),
    signal,
  );
  if (result === undefined) return { kind: "rejected", reason: "busy" };
  recordRun(result, "agent", tabId, startedAt, visibilityBefore);
  return { kind: "run", result: toAgentResult(result) };
}

// --- Foreground execution (shared by spike-page and agent runs) ---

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

/** Replay of saved recordings (side panel now, agent tools in M3); shares the gate. */
const runner = createRunner({
  gate,
  recorderReady: recorder.ready,
  platform,
  foreground: foregroundDeps,
  foregroundTimeoutMs,
  pendingForeground,
});

/**
 * Brings the exact target tab to the foreground (active tab, focused window), verifies it, revalidates,
 * then runs. `generation` is the tab's navigation generation when the run was requested.
 */
function runInForeground(
  tabId: number,
  steps: readonly Step[],
  signal: AbortSignal,
  options: RunOptions,
  generation: number,
  revalidate: () => Promise<void> = () => Promise.resolve(),
): Promise<RunResult> {
  return runPrepared(
    async () => {
      await prepareForeground(tabId, signal, foregroundDeps, {
        timeoutMs: foregroundTimeoutMs,
        pending: pendingForeground,
        isUnchanged: () =>
          authorization.navigationGeneration(tabId) === generation,
      });
      await revalidate();
    },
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

function recordAuthorization(
  event: AuthorizationEvent,
  tabId: number | undefined,
): void {
  const at = new Date().toISOString();
  console.info(
    `[show-me-once diag] authorization ${event}${tabId === undefined ? "" : ` tab=${String(tabId)}`}`,
  );
  recordDiagnostic(() =>
    Promise.resolve(
      tabId === undefined
        ? { type: "authorization", at, event }
        : { type: "authorization", at, tabId, event },
    ),
  );
}

function recordRun(
  result: RunResult,
  source: "page" | "agent",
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

// --- Bridge connection (M0b) ---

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
  execute: executeAgentRun,
  onStatus: (status: BridgeStatus) => {
    void chrome.storage.session.set({ bridgeStatus: status });
  },
  log: (message) => {
    console.info(`[show-me-once bridge] ${message}`);
  },
  timing: defaultTiming,
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && tokenKey in changes) bridge.reconnect();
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

// The toolbar button opens the side panel. The spike page is opened from the panel's developer link
// with the tab id of the panel window's active tab (explicit tab selection, as before).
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
      const generation = authorization.navigationGeneration(request.tabId);
      const visibilityBefore = await visibility(request.tabId);
      const startedAt = new Date();
      const result = await gate.run(
        { tabId: request.tabId, source: "page" },
        (runSignal) =>
          runInForeground(
            request.tabId,
            scenario.steps,
            runSignal,
            options,
            generation,
          ),
      );
      if (result === undefined) return { kind: "rejected", reason: "busy" };
      recordRun(result, "page", request.tabId, startedAt, visibilityBefore);
      return { kind: "run_result", result };
    }
    case "cancel": {
      // Cancel stops spike and agent runs only; recordings and replays are stopped from the side panel.
      const source = gate.active()?.source;
      const hadActiveRun =
        (source === "page" || source === "agent") && gate.abort();
      return { kind: "cancel_ack", hadActiveRun };
    }
    case "status":
      return {
        kind: "status",
        running: gate.active() !== undefined,
        extensionAttached: await isExtensionAttached(request.tabId),
      };
    case "authorize_agent_tab": {
      const outcome = await authorization.authorize(request.tabId);
      if (!outcome.authorized) {
        recordAuthorization(
          outcome.reason === "target_changed"
            ? "refused_target_changed"
            : "refused_page_mismatch",
          request.tabId,
        );
        return { kind: "agent_tab", authorized: false, reason: outcome.reason };
      }
      recordAuthorization("granted", request.tabId);
      return { kind: "agent_tab", authorized: true };
    }
    case "revoke_agent_tab": {
      abortAgentRun();
      const revoked = await authorization.revoke();
      recordAuthorization("revoked_by_user", revoked);
      return { kind: "agent_tab", authorized: false };
    }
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
