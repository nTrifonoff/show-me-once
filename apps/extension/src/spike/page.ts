// M0 spike only: minimal manual-validation page. Deliberately unpolished.
import type { SpikeResponse } from "./messages.js";
import { scenarios } from "./scenarios.js";

const tabId = Number(new URLSearchParams(location.search).get("tabId"));
const select = document.querySelector("select");
const output = document.querySelector("pre");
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
