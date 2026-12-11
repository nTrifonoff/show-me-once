// M0/M0b spike only: minimal manual-validation page. Deliberately unpolished.
import { isToken, randomToken } from "../bridge/protocol.js";
import type { SpikeResponse } from "./messages.js";
import { scenarios } from "./scenarios.js";

const tabId = Number(new URLSearchParams(location.search).get("tabId"));
const select = document.querySelector("select");
const output = document.querySelector("#output");
const fixtureHint = document.querySelector("#fixture");
const runButton = document.querySelector("#run");
const cancelButton = document.querySelector("#cancel");
const statusButton = document.querySelector("#status");

if (
  select === null ||
  output === null ||
  fixtureHint === null ||
  runButton === null ||
  cancelButton === null ||
  statusButton === null
) {
  throw new Error("spike.html is missing expected elements");
}

document.title = `Spike — tab ${String(tabId)}`;
for (const scenario of scenarios)
  select.add(
    new Option(`${scenario.id} — ${scenario.description}`, scenario.id),
  );

const showFixtureHint = (): void => {
  const scenario = scenarios.find((s) => s.id === select.value);
  fixtureHint.textContent = `Fixture URL: http://127.0.0.1:4178/cdp-spike.html${scenario?.fixtureQuery ? `?${scenario.fixtureQuery}` : ""}`;
};
select.addEventListener("change", showFixtureHint);
showFixtureHint();

const send = async (message: object): Promise<void> => {
  const response = await chrome.runtime.sendMessage<object, SpikeResponse>(
    message,
  );
  output.textContent = JSON.stringify(response, null, 2);
};
const report = (error: unknown): void => {
  output.textContent = String(error);
};

runButton.addEventListener("click", () => {
  output.textContent = "running…";
  send({ type: "run", tabId, scenarioId: select.value }).catch(report);
});
cancelButton.addEventListener("click", () => {
  void chrome.runtime.sendMessage({ type: "cancel" }).catch(report);
});
statusButton.addEventListener("click", () => {
  send({ type: "status", tabId }).catch(report);
});

// --- Agent bridge (M0b) ---

const element = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`spike.html is missing ${selector}`);
  return found;
};
const bridgeStatus = element("#bridge-status");
const agentTab = element("#agent-tab");
const pairing = element("#pairing");

const showSession = async (): Promise<void> => {
  const stored = await chrome.storage.session.get([
    "bridgeStatus",
    "agentTabId",
  ]);
  const status: unknown = stored.bridgeStatus;
  const allowedTab: unknown = stored.agentTabId;
  bridgeStatus.textContent = typeof status === "string" ? status : "unknown";
  agentTab.textContent =
    allowedTab === tabId
      ? "allowed on this tab"
      : typeof allowedTab === "number"
        ? `allowed on another tab (${String(allowedTab)})`
        : "not allowed on any tab";
};
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "session") showSession().catch(report);
});
showSession().catch(report);

element("#authorize").addEventListener("click", () => {
  send({ type: "authorize_agent_tab", tabId }).catch(report);
});
element("#revoke").addEventListener("click", () => {
  send({ type: "revoke_agent_tab" }).catch(report);
});

/** Creates the pairing token on first use. It is shown only on request and never logged. */
async function pairingToken(): Promise<string> {
  const stored = await chrome.storage.local.get("pairingToken");
  const existing: unknown = stored.pairingToken;
  if (isToken(existing)) return existing;
  const token = randomToken();
  await chrome.storage.local.set({ pairingToken: token });
  return token;
}

const showPairing = async (): Promise<void> => {
  const token = await pairingToken();
  pairing.textContent = [
    "Run once from the repository root (PowerShell or Git Bash) after pnpm build, then start a new Claude Code session:",
    "",
    `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=${chrome.runtime.id} -e SHOW_ME_ONCE_TOKEN=${token} -- node "$PWD/dist/mcp-server/index.js"`,
    "",
    String.raw`In cmd.exe, use "%CD%\dist\mcp-server\index.js" as the last argument instead.`,
    "After a pairing reset, run: claude mcp remove show-me-once",
    "The token remains in your shell history and in Claude Code's local configuration (~/.claude.json). Do not share or commit it.",
  ].join("\n");
  pairing.hidden = false;
};
element("#show-pairing").addEventListener("click", () => {
  showPairing().catch(report);
});
element("#hide-pairing").addEventListener("click", () => {
  pairing.hidden = true;
  pairing.textContent = "";
});
element("#reset-pairing").addEventListener("click", () => {
  if (
    !confirm(
      "Create a new pairing token? The current MCP server entry stops working until you re-add it.",
    )
  )
    return;
  pairing.hidden = true;
  pairing.textContent = "";
  chrome.storage.local.set({ pairingToken: randomToken() }).catch(report);
});

// --- Local diagnostics (sanitized; see src/diagnostics.ts) ---

const diagnostics = element("#diagnostics");
const showDiagnostics = async (): Promise<void> => {
  const stored = await chrome.storage.session.get("diagnostics");
  const entries: unknown = stored.diagnostics;
  diagnostics.textContent = Array.isArray(entries)
    ? entries.map((entry) => JSON.stringify(entry)).join("\n")
    : "no diagnostics";
  diagnostics.hidden = false;
};
element("#show-diagnostics").addEventListener("click", () => {
  showDiagnostics().catch(report);
});
element("#clear-diagnostics").addEventListener("click", () => {
  chrome.storage.session
    .remove("diagnostics")
    .then(showDiagnostics)
    .catch(report);
});
