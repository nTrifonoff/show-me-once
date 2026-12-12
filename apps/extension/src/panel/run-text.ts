import type {
  DispatchState,
  Run,
  RunInputError,
  RunStatus,
  StopDetail,
  StopReason,
  VerificationKind,
} from "@show-me-once/shared";
import type { RunNoticeCode, RunRejection } from "../replay/messages.js";
import { unsupportedText } from "./text.js";

/** User-facing wording for runs. */

export const runStatusText: Record<RunStatus, string> = {
  running: "Running",
  completed: "Completed",
  stopped: "Stopped",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export const stopReasonText: Record<StopReason, string> = {
  attach_failed: "The extension could not take control of the tab.",
  target_not_foreground:
    "The run's tab was not in front. Runs act only on the visible tab in a focused window.",
  target_changed: "The tab changed while the run was being prepared.",
  cdp_command_failed: "A browser command failed.",
  cdp_timeout: "The browser did not answer in time.",
  debugger_detached:
    "The extension lost control of the tab (for example, the debugging banner was dismissed).",
  cancelled: "You stopped the run.",
  target_not_found: "The element for this step was not found on the page.",
  ambiguous_target:
    "Several elements match this step and nothing recorded tells them apart. Nothing was clicked.",
  target_hidden: "The element for this step stayed hidden.",
  target_disabled: "The element for this step stayed disabled.",
  sensitive_target:
    "The element for this step is a sensitive field (such as a password). Runs never type into it.",
  unsupported_target: "The element for this step cannot be operated safely.",
  focus_lost: "The field lost focus while typing.",
  target_outside_viewport: "The element could not be scrolled into view.",
  target_obstructed: "Something stayed on top of the element for this step.",
  target_moving: "The element kept moving.",
  target_unstable:
    "The element kept changing, so it could not be confirmed before acting.",
  dispatch_outcome_unknown:
    "The browser did not confirm the action. It may or may not have taken effect.",
  delivery_not_verified:
    "The action could not be confirmed as delivered to the element.",
  effect_not_verified:
    "The action was performed, but its recorded result did not appear.",
  unsupported_step:
    "This step cannot be replayed (it was recorded as a marker).",
  effect_unverifiable:
    "This step's result cannot be checked with what was recorded, so it was not performed.",
  precondition_mismatch:
    "The page was not in the state this step was recorded in, so it was not performed.",
  page_mismatch: "The tab was not on the page this step was recorded on.",
  navigation_mismatch:
    "The page went somewhere other than the recorded destination.",
  unexpected_navigation: "The page navigated when no navigation was expected.",
  too_many_candidates:
    "The page has too many elements to identify the target safely.",
  start_page_unavailable: "The start page could not be opened.",
  navigation_failed: "The page could not be opened.",
  tab_closed: "The run's tab was closed.",
  interrupted:
    "The extension stopped while the run was in progress. Runs are never resumed.",
  checkpoint_failed:
    "Progress could not be saved, so the run stopped before the next action.",
  internal_error: "An unexpected error stopped the run.",
};

export const dispatchText: Record<DispatchState, string> = {
  none: "Nothing was done on the page in this step.",
  preparatory: "Only scrolling or focus happened in this step.",
  dispatched: "The action in this step was performed.",
  in_flight_unknown:
    "The action in this step may or may not have taken effect. Check the page.",
};

export const verificationText: Record<VerificationKind, string> = {
  value: "field holds the value",
  checked: "checkbox state confirmed",
  selected: "option selected",
  navigation: "destination confirmed",
  state: "state change confirmed",
  removed: "element removed",
  text_appeared: "text appeared in its list",
  field_cleared: "field cleared",
  already_in_state: "already in the recorded state",
};

const componentText: Record<NonNullable<StopDetail["component"]>, string> = {
  unverifiable: "the destination depends on text that cannot be checked",
  origin: "different site",
  path: "different path",
  query: "different search parameters",
  fragment: "different in-page location",
};

/** One line of detail, from the structured (value-free) stop detail. */
export function stopDetailText(detail: StopDetail | null): string | undefined {
  if (detail === null) return undefined;
  if (detail.component !== undefined) return componentText[detail.component];
  if (detail.matches !== undefined && detail.matches > 1)
    return `${String(detail.matches)} matching elements.`;
  if (detail.marker !== undefined) return unsupportedText[detail.marker];
  if (detail.evidence !== undefined)
    return `Not confirmed: ${verificationText[detail.evidence]}.`;
  return undefined;
}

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
  unexpected: "Not an input of this recording.",
  not_string: "Must be text.",
  too_long: "Too long.",
  multiline: "Must be a single line.",
  control_characters: "Contains characters that cannot be typed.",
};

export const runNoticeText: Record<RunNoticeCode, string> = {
  run_saved_late: "The run's last state was saved after a retry.",
  run_save_failed:
    "The run's last state could not be saved. Storage may be full.",
  run_deleted: "Run deleted.",
  run_delete_failed: "The run could not be deleted.",
};

/** "Step 3 of 6" for a run in progress; the outcome for a finished one. */
export function progressText(run: Run): string {
  const total = run.steps.length;
  if (run.status === "running") {
    const current = run.steps.findIndex(
      (step) => step.status === "running" || step.status === "pending",
    );
    return run.start.status === "pending"
      ? "Opening the start page…"
      : `Step ${String(Math.max(current, 0) + 1)} of ${String(total)}`;
  }
  const passed = run.steps.filter((step) => step.status === "passed").length;
  return `${runStatusText[run.status]} · ${String(passed)} of ${String(total)} steps passed`;
}
