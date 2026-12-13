import type { EndReason, Step } from "@show-me-once/shared";
import type { NoticeCode } from "../recording/messages.js";

/** User-facing wording. Kept in one place so the panel reads consistently. */

// Step and screenshot wording is shared with the viewer.
export {
  describeStep,
  displayName,
  omissionText,
  shortUrl,
  unsupportedText,
  withInputLabels,
} from "@show-me-once/shared";

/** "1 input", "3 inputs". */
export const plural = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

/** A stored timestamp in the user's locale, compact: "Dec 13, 2026, 9:12 AM". */
export const formatDate = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export const endText: Record<EndReason, string> = {
  stopped: "Stopped",
  tab_closed: "The recorded tab was closed. Steps up to that point were kept.",
  interrupted:
    "Recording was interrupted: interactions may be missing, or typed values could no longer be kept out of later pages. Check the steps before saving.",
  privacy_stop:
    "Recording stopped to protect what you typed: the next page could not be checked for it (for example after a password). Steps up to that point were kept.",
};

export const noticeText: Record<NoticeCode, string> = {
  busy: "Another recording or run is in progress.",
  not_recordable:
    "This page cannot be recorded. Open a regular web page (http or https).",
  tab_not_found: "The tab is no longer available.",
  start_failed: "Recording could not start.",
  invalid_name: "Enter a name (no secrets) of at most 120 characters.",
  invalid_inputs: "Every input needs a label (no secrets).",
  save_failed: "The recording could not be saved.",
  delete_failed: "The recording could not be deleted.",
  step_limit: "Recording stopped: the step limit was reached.",
  privacy_limit:
    "Recording stopped: too much text was typed to keep it out of screenshots and metadata.",
  saved: "Recording saved.",
  deleted: "Recording deleted.",
  discarded: "Recording discarded.",
};

export const errorNotices = new Set<NoticeCode>([
  "busy",
  "not_recordable",
  "tab_not_found",
  "start_failed",
  "invalid_name",
  "invalid_inputs",
  "save_failed",
  "delete_failed",
  "step_limit",
]);

/** Steps where replay will stop because the interaction cannot be replayed. */
export const isMarker = (step: Step): boolean =>
  step.action.type === "unsupported";

/** Recorded with weak identity: same role and name in the same context, no stable attribute. */
export function isWeakTarget(step: Step): boolean {
  const { action } = step;
  if (action.type === "navigate" || action.type === "unsupported") return false;
  const { evidence, attributes } = action.target;
  return (
    evidence.sameRoleNameContext > 1 &&
    attributes.id === undefined &&
    attributes.testId === undefined &&
    attributes.name === undefined
  );
}
