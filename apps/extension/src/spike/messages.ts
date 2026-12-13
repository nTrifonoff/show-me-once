// M0 spike only (developer page and browser tests): messages between the spike page (or tests) and the service worker.
import type { RunResult } from "../cdp/run.js";
import { isRecord } from "../cdp/protocol.js";

export type SpikeRequest =
  | { type: "run"; tabId: number; scenarioId: string }
  | { type: "cancel" }
  | { type: "status"; tabId: number }
  | { type: "progress" };

/** Request rejection (nothing executed) is distinct from a run result (which carries its own stop reason). */
export type SpikeResponse =
  | {
      kind: "rejected";
      reason: "busy" | "invalid_request" | "unknown_scenario";
    }
  | { kind: "run_result"; result: RunResult }
  | { kind: "cancel_ack"; hadActiveRun: boolean }
  | { kind: "status"; running: boolean; extensionAttached: boolean }
  /**
   * The debugger commands the active run has sent so far, in order (empty when no run is active):
   * the method, and for input commands the event type ("Input.dispatchMouseEvent:mousePressed").
   * Lets a test wait for the phase of a run it needs instead of for a time.
   */
  | { kind: "progress"; commands: string[] };

export function parseRequest(message: unknown): SpikeRequest | undefined {
  if (!isRecord(message)) return undefined;
  const tabId =
    typeof message.tabId === "number" &&
    Number.isSafeInteger(message.tabId) &&
    message.tabId >= 0
      ? message.tabId
      : undefined;
  switch (message.type) {
    case "run":
      return tabId !== undefined && typeof message.scenarioId === "string"
        ? { type: "run", tabId, scenarioId: message.scenarioId }
        : undefined;
    case "cancel":
      return { type: "cancel" };
    case "status":
      return tabId !== undefined ? { type: "status", tabId } : undefined;
    case "progress":
      return { type: "progress" };
    default:
      return undefined;
  }
}
