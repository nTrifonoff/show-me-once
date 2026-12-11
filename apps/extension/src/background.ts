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
} from "./cdp/run.js";
import {
  appendDiagnostic,
  describeRun,
  summarizeRun,
  type AuthorizationEvent,
  type Diagnostic,
  type VisibilitySnapshot,
} from "./diagnostics.js";
import { createRunGate } from "./run-gate.js";
import {
  parseRequest,
  type SpikeRequest,
  type SpikeResponse,
} from "./spike/messages.js";
import { fillNameSteps, findScenario } from "./spike/scenarios.js";

const platform = navigator.userAgent.includes("Mac") ? "mac" : "other";

/** The single execution gate for the spike page and the agent bridge. */
const gate = createRunGate<{ tabId: number; source: "page" | "agent" }>();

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

/** Requires the host permission for the fixture origin; for any other page the URL is not visible. */
async function isFixturePage(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url === undefined) return false;
    const url = new URL(tab.url);
    return url.origin === fixtureOrigin && url.pathname === fixturePath;
  } catch {
    return false;
  }
}

async function authorizedTab(): Promise<number | undefined> {
  const stored = await chrome.storage.session.get(agentTabKey);
  const value = stored[agentTabKey];
  return typeof value === "number" ? value : undefined;
}

async function revokeAgentTab(
  event: AuthorizationEvent,
  tabId: number | undefined,
): Promise<void> {
  await chrome.storage.session.remove(agentTabKey);
  if (gate.active()?.source === "agent") gate.abort();
  recordAuthorization(event, tabId);
}

// Navigation (including same-document URL changes such as pushState) or closing revokes the
// authorization and stops an agent run on that tab. DOM changes without a URL change are not seen.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading" && changeInfo.url === undefined) return;
  void authorizedTab().then((authorized) => {
    if (authorized === tabId)
      return revokeAgentTab(
        changeInfo.url === undefined
          ? "revoked_loading"
          : "revoked_url_changed",
        tabId,
      );
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void authorizedTab().then((authorized) => {
    if (authorized === tabId)
      return revokeAgentTab("revoked_tab_removed", tabId);
  });
});

async function executeAgentRun(
  text: string,
  signal: AbortSignal,
): Promise<ExecutionOutcome> {
  const tabId = await authorizedTab();
  if (tabId === undefined) {
    recordAuthorization("agent_run_rejected_no_target_tab", undefined);
    return { kind: "rejected", reason: "no_target_tab" };
  }
  // Taken before the page check, so it does not widen the window between that check and the attach.
  const visibilityBefore = await visibility(tabId);
  // Checked immediately before execution; never retargeted.
  if (!(await isFixturePage(tabId))) {
    await revokeAgentTab("revoked_page_mismatch_before_run", tabId);
    return { kind: "rejected", reason: "target_page_mismatch" };
  }
  const startedAt = new Date();
  const result = await gate.run(
    { tabId, source: "agent" },
    (runSignal) =>
      runSteps(tabId, fillNameSteps(text), runSignal, agentRunOptions),
    signal,
  );
  if (result === undefined) return { kind: "rejected", reason: "busy" };
  recordRun(result, "agent", tabId, startedAt, visibilityBefore);
  return { kind: "run", result: toAgentResult(result) };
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

// --- Spike page ---

// Explicit tab selection: the tab whose toolbar action was clicked is the only tab the spike page may drive.
chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined) return;
  void chrome.tabs.create({
    url: chrome.runtime.getURL(`spike.html?tabId=${String(tab.id)}`),
  });
});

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
      const visibilityBefore = await visibility(request.tabId);
      const startedAt = new Date();
      const result = await gate.run(
        { tabId: request.tabId, source: "page" },
        (runSignal) =>
          runSteps(request.tabId, scenario.steps, runSignal, options),
      );
      if (result === undefined) return { kind: "rejected", reason: "busy" };
      recordRun(result, "page", request.tabId, startedAt, visibilityBefore);
      return { kind: "run_result", result };
    }
    case "cancel": {
      return { kind: "cancel_ack", hadActiveRun: gate.abort() };
    }
    case "status":
      return {
        kind: "status",
        running: gate.active() !== undefined,
        extensionAttached: await isExtensionAttached(request.tabId),
      };
    case "authorize_agent_tab":
      if (!(await isFixturePage(request.tabId))) {
        recordAuthorization("refused_page_mismatch", request.tabId);
        return {
          kind: "agent_tab",
          authorized: false,
          reason: "target_page_mismatch",
        };
      }
      await chrome.storage.session.set({ [agentTabKey]: request.tabId });
      recordAuthorization("granted", request.tabId);
      return { kind: "agent_tab", authorized: true };
    case "revoke_agent_tab":
      await revokeAgentTab("revoked_by_user", await authorizedTab());
      return { kind: "agent_tab", authorized: false };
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
