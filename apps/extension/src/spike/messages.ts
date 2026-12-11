// M0/M0b spike only: messages between the spike page (or tests) and the service worker.
import type { RunResult } from "../cdp/run.js";
import { isRecord } from "../cdp/protocol.js";

export type SpikeRequest =
  | { type: "run"; tabId: number; scenarioId: string }
  | { type: "cancel" }
  | { type: "status"; tabId: number }
  | { type: "authorize_agent_tab"; tabId: number }
  | { type: "revoke_agent_tab" };

/** Request rejection (nothing executed) is distinct from a run result (which carries its own stop reason). */
export type SpikeResponse =
  | {
      kind: "rejected";
      reason: "busy" | "invalid_request" | "unknown_scenario";
    }
  | { kind: "run_result"; result: RunResult }
  | { kind: "cancel_ack"; hadActiveRun: boolean }
  | { kind: "status"; running: boolean; extensionAttached: boolean }
  | {
      kind: "agent_tab";
      authorized: boolean;
      reason?: "target_page_mismatch" | "target_changed";
    };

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
    case "authorize_agent_tab":
      return tabId !== undefined
        ? { type: "authorize_agent_tab", tabId }
        : undefined;
    case "revoke_agent_tab":
      return { type: "revoke_agent_tab" };
    default:
      return undefined;
  }
}
