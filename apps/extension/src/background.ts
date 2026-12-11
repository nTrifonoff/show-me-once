import { defaultRunOptions, runSteps } from "./cdp/run.js";
import {
  parseRequest,
  type SpikeRequest,
  type SpikeResponse,
} from "./spike/messages.js";
import { findScenario } from "./spike/scenarios.js";

const platform = navigator.userAgent.includes("Mac") ? "mac" : "other";
let activeRun: AbortController | undefined;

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
      if (activeRun !== undefined) return { kind: "rejected", reason: "busy" };
      const scenario = findScenario(request.scenarioId);
      if (scenario === undefined)
        return { kind: "rejected", reason: "unknown_scenario" };
      const controller = new AbortController();
      activeRun = controller;
      try {
        const options = {
          ...defaultRunOptions,
          ...scenario.options,
          platform,
        } as const;
        return {
          kind: "run_result",
          result: await runSteps(
            request.tabId,
            scenario.steps,
            controller.signal,
            options,
          ),
        };
      } finally {
        activeRun = undefined;
      }
    }
    case "cancel": {
      const hadActiveRun = activeRun !== undefined;
      activeRun?.abort();
      return { kind: "cancel_ack", hadActiveRun };
    }
    case "status":
      return {
        kind: "status",
        running: activeRun !== undefined,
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
