import {
  runStatusText,
  type Run,
  type RunInputError,
} from "@show-me-once/shared";
import type { RunNoticeCode, RunRejection } from "../replay/messages.js";

/** User-facing wording for runs. */

// Status, stop, dispatch and verification wording is shared with the viewer.
export {
  dispatchText,
  runStatusText,
  stopDetailText,
  stopPositionText,
  stopReasonText,
  verificationPhrase,
} from "@show-me-once/shared";

export const rejectionText: Record<RunRejection, string> = {
  busy: "Another recording or run is in progress.",
  recording_not_found: "This recording no longer exists.",
  recording_unreadable: "This recording could not be read.",
  invalid_inputs: "Check the highlighted inputs.",
  no_start_url:
    "The start page address was not stored, so a new tab cannot be opened for this recording.",
  tab_open_failed: "The run's tab could not be opened.",
  storage_full:
    "Storage is full. Delete old runs or recordings, then try again.",
  storage_failed: "The run could not be saved, so it was not started.",
};

export const inputErrorText: Record<RunInputError, string> = {
  missing: "Required.",
  not_string: "Must be text.",
  too_long: "Too long.",
  multiline: "Must be a single line.",
  control_characters: "Contains characters that cannot be typed.",
};

/** Run notices that report a failure; the others confirm something and may be cleared. */
export const runErrorNotices = new Set<RunNoticeCode>([
  "run_save_failed",
  "run_delete_failed",
]);

export const runNoticeText: Record<RunNoticeCode, string> = {
  run_saved_late: "The run's last state was saved after a retry.",
  run_save_failed:
    "The run's last state could not be saved. Storage may be full.",
  run_deleted: "Run deleted.",
  run_delete_failed: "The run could not be deleted.",
};

/** Steps passed so far. */
export const passedCount = (run: Run): number =>
  run.steps.filter((step) => step.status === "passed").length;

/** "Step 3 of 6" while running ("Opening the start page…" before it); "4 of 6 steps passed" after. */
export function countText(run: Run): string {
  const total = run.steps.length;
  if (run.status === "running") {
    const current = run.steps.findIndex(
      (step) => step.status === "running" || step.status === "pending",
    );
    return run.start.status === "pending"
      ? "Opening the start page…"
      : `Step ${String(Math.max(current, 0) + 1)} of ${String(total)}`;
  }
  return `${String(passedCount(run))} of ${String(total)} steps passed`;
}

/** "Step 3 of 6" for a run in progress; the outcome for a finished one. */
export function progressText(run: Run): string {
  return run.status === "running"
    ? countText(run)
    : `${runStatusText[run.status]} · ${countText(run)}`;
}
