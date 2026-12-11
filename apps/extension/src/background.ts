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
import { defaultRunOptions, runSteps, type RunOptions } from "./cdp/run.js";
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

async function revokeAgentTab(): Promise<void> {
  await chrome.storage.session.remove(agentTabKey);
  if (gate.active()?.source === "agent") gate.abort();
}

// Navigation (including same-document URL changes such as pushState) or closing revokes the
// authorization and stops an agent run on that tab. DOM changes without a URL change are not seen.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading" && changeInfo.url === undefined) return;
  void authorizedTab().then((authorized) => {
    if (authorized === tabId) return revokeAgentTab();
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void authorizedTab().then((authorized) => {
    if (authorized === tabId) return revokeAgentTab();
  });
});

async function executeAgentRun(
  text: string,
  signal: AbortSignal,
): Promise<ExecutionOutcome> {
  const tabId = await authorizedTab();
  if (tabId === undefined) return { kind: "rejected", reason: "no_target_tab" };
  // Checked immediately before execution; never retargeted.
  if (!(await isFixturePage(tabId))) {
    await revokeAgentTab();
    return { kind: "rejected", reason: "target_page_mismatch" };
  }
  const result = await gate.run(
    { tabId, source: "agent" },
    (runSignal) =>
      runSteps(tabId, fillNameSteps(text), runSignal, agentRunOptions),
    signal,
  );
  return result === undefined
    ? { kind: "rejected", reason: "busy" }
    : { kind: "run", result: toAgentResult(result) };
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
      const result = await gate.run(
        { tabId: request.tabId, source: "page" },
        (runSignal) =>
          runSteps(request.tabId, scenario.steps, runSignal, options),
      );
      return result === undefined
        ? { kind: "rejected", reason: "busy" }
        : { kind: "run_result", result };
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
      if (!(await isFixturePage(request.tabId)))
        return {
          kind: "agent_tab",
          authorized: false,
          reason: "target_page_mismatch",
        };
      await chrome.storage.session.set({ [agentTabKey]: request.tabId });
      return { kind: "agent_tab", authorized: true };
    case "revoke_agent_tab":
      await revokeAgentTab();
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
