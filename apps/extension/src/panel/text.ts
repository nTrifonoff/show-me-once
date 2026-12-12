import type {
  EndReason,
  InputDefinition,
  OmissionReason,
  Step,
  UnsupportedReason,
} from "@show-me-once/shared";
import type { NoticeCode } from "../recording/messages.js";

/** User-facing wording. Kept in one place so the panel reads consistently. */

const quoted = (name: string): string =>
  name === "" ? "unnamed" : `“${name}”`;

const roleNoun: Record<string, string> = {
  button: "button",
  link: "link",
  tab: "tab",
  menuitem: "menu item",
  option: "option",
  checkbox: "checkbox",
  radio: "option",
  switch: "switch",
};

/** Shows `{{in_…}}` references to typed values as the input's label. */
export function withInputLabels(
  text: string,
  inputs: readonly InputDefinition[],
): string {
  return text.replace(
    /\{\{(in_[A-Za-z0-9-]{8,40})\}\}/g,
    (_match, id: string) =>
      `‹${inputs.find((input) => input.id === id)?.label ?? "typed text"}›`,
  );
}

export function describeStep(
  step: Step,
  inputs: readonly InputDefinition[],
): string {
  return withInputLabels(describeAction(step, inputs), inputs);
}

function describeAction(
  step: Step,
  inputs: readonly InputDefinition[],
): string {
  const { action } = step;
  switch (action.type) {
    case "click":
      return `Click ${roleNoun[action.target.role] ?? "element"} ${quoted(action.target.name)}`;
    case "fill": {
      const input = inputs.find((candidate) => candidate.id === action.inputId);
      return `Type ${input === undefined ? "text" : `“${input.label}”`} into ${quoted(action.target.name)}`;
    }
    case "select":
      return `Select “${action.option.label}” in ${quoted(action.target.name)}`;
    case "check":
      if (action.control === "radio")
        return `Choose ${quoted(action.target.name)}`;
      return `${action.checked ? "Check" : "Uncheck"} ${quoted(action.target.name)}`;
    case "press":
      return `Press Enter in ${quoted(action.target.name)}`;
    case "navigate":
      return `Go to ${shortUrl(action.url)}`;
    case "unsupported":
      return action.label === null
        ? unsupportedText[action.reason]
        : `${unsupportedText[action.reason]}: “${action.label}”`;
  }
}

export const unsupportedText: Record<UnsupportedReason, string> = {
  sensitive_field: "Sensitive field (not recorded)",
  frame: "Interaction inside an embedded frame",
  shadow_dom: "Interaction inside a web component",
  rich_text: "Rich-text editing",
  file_input: "File upload",
  unsupported_control: "Unsupported control",
  multi_select: "Multi-select list",
  double_click: "Double-click",
  new_tab: "A new tab was opened",
  history_navigation: "Back/forward navigation",
  unrecordable_page: "A page that cannot be recorded",
  unsafe_navigation_url: "Navigation to a URL that cannot be stored safely",
  unsupported_key: "Key not supported",
};

export const omissionText: Record<OmissionReason, string> = {
  capture_failed: "Screenshot could not be taken",
  rate_limited: "No screenshot: steps were too close together",
  superseded:
    "No screenshot: the page did not settle before the next step or page load",
  tab_not_visible: "No screenshot: the tab was not in front",
  page_changed: "No screenshot: the page changed while capturing",
  scan_incomplete:
    "No screenshot: the page could not be checked for sensitive content",
  viewport_mismatch: "No screenshot: unexpected page size",
  sanitize_failed: "No screenshot: redaction failed",
  storage_failed: "No screenshot: it could not be saved",
  sensitive_step: "No screenshot (sensitive)",
  not_applicable: "No screenshot",
  privacy_context_unavailable:
    "No screenshot: a sensitive value typed on an earlier page cannot be checked here",
  storage_limit:
    "No screenshot: this run's screenshot storage limit was reached",
  run_cancelled: "No screenshot: the run was stopped",
  session_ended: "No screenshot: the tab or its connection had ended",
  page_unresponsive: "No screenshot: the page was not responding",
};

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

export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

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
