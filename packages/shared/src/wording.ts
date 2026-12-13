import type {
  InputDefinition,
  OmissionReason,
  Step,
  UnsupportedReason,
} from "./recording.js";
import { stopsAfterLastStep } from "./run.js";
import type {
  DispatchState,
  Run,
  RunStatus,
  StopDetail,
  StopReason,
  VerificationKind,
} from "./run.js";

/**
 * User-facing wording for recordings and runs, shared by the side panel and the viewer so both read
 * the same. Plain strings only: callers render them as text, never as markup.
 */

/**
 * A page-derived name or label as people read it: trailing label punctuation ("Name:", "Email *")
 * and whitespace removed. Display only: recorded names stay unchanged for target identity.
 */
export function displayName(text: string): string {
  const trimmed = text.replace(/[\s:：*]+$/u, "").trim();
  return trimmed === "" ? text.trim() : trimmed;
}

const sameName = (a: string, b: string): boolean =>
  displayName(a).replace(/\s+/g, " ").toLowerCase() ===
  displayName(b).replace(/\s+/g, " ").toLowerCase();

/**
 * An input labelled like the field it is typed into ("Customer name" in “Customer name:”): its
 * step is described as "Fill in" the field, so the input is shown separately where it matters.
 */
export const inputNamedAfterField = (
  input: InputDefinition,
  field: string,
): boolean => field.trim() !== "" && sameName(input.label, field);

/** An input as a parameter: ‹label›, never its id or a value. */
const inputRef = (input: InputDefinition | undefined): string =>
  `‹${input === undefined ? "typed text" : displayName(input.label)}›`;

/** Page text in quotes. A text that is exactly one input reference reads as that input. */
const quoted = (text: string): string =>
  /^\{\{in_[A-Za-z0-9-]{8,40}\}\}$/.test(text)
    ? text
    : `“${displayName(text)}”`;

const roleNoun: Record<string, string> = {
  button: "button",
  link: "link",
  tab: "tab",
  menuitem: "menu item",
  option: "option",
  checkbox: "checkbox",
  radio: "option",
  switch: "switch",
  textbox: "field",
  searchbox: "search field",
  combobox: "field",
  listbox: "list",
  spinbutton: "field",
};

type Target = Exclude<
  Step["action"],
  { type: "navigate" } | { type: "unsupported" }
>["target"];

/**
 * An element without an accessible name, described by where it is: the row or item it belongs to,
 * else its section, else as unlabeled. Never invents a name.
 */
function unnamed(target: Target, noun: string): string {
  const { container, section } = target.context;
  if (container !== null && container.trim() !== "")
    return `the ${noun} for ${quoted(container)}`;
  if (section !== null && section.trim() !== "")
    return `the ${noun} under ${quoted(section)}`;
  return `an unlabeled ${noun}`;
}

/** “Submit order” button, or the button for …, or an unlabeled button. */
function element(target: Target, fallbackNoun: string): string {
  const noun = roleNoun[target.role] ?? fallbackNoun;
  if (target.name.trim() === "") return unnamed(target, noun);
  return roleNoun[target.role] === undefined
    ? quoted(target.name)
    : `the ${quoted(target.name)} ${noun}`;
}

/** A field or control by its name alone (“Size”), or by its place when it has none. */
function named(target: Target, fallbackNoun: string): string {
  if (target.name.trim() === "")
    return unnamed(target, roleNoun[target.role] ?? fallbackNoun);
  return quoted(target.name);
}

/** Shows `{{in_…}}` references to typed values as the input's label, never the reference. */
export function withInputLabels(
  text: string,
  inputs: readonly InputDefinition[],
): string {
  return text.replace(
    /\{\{(in_[A-Za-z0-9-]{8,40})\}\}/g,
    (_match, id: string) => inputRef(inputs.find((input) => input.id === id)),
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
      return `Click ${element(action.target, "element")}`;
    case "fill": {
      const input = inputs.find((candidate) => candidate.id === action.inputId);
      const field = action.target.name;
      // The input is named after its field: say it once. Otherwise both, kept apart.
      if (input !== undefined && inputNamedAfterField(input, field))
        return `Fill in ${quoted(field)}`;
      return `Type ${inputRef(input)} into ${field.trim() === "" ? unnamed(action.target, roleNoun[action.target.role] ?? "field") : quoted(field)}`;
    }
    case "select":
      return `Select “${displayName(action.option.label)}” in ${named(action.target, "list")}`;
    case "check":
      if (action.control === "radio")
        return `Choose ${named(action.target, "option")}`;
      return `${action.checked ? "Check" : "Uncheck"} ${named(action.target, "checkbox")}`;
    case "press":
      return `Press Enter in ${named(action.target, "field")}`;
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

/** Host and path for display, with the path decoded so input references stay recognizable. */
export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    let path = parsed.pathname === "/" ? "" : parsed.pathname;
    try {
      path = decodeURI(path);
    } catch {
      // Not decodable: shown as stored.
    }
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

// ---- Runs ----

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
  checked: "selection state confirmed",
  selected: "option selected",
  navigation: "destination confirmed",
  state: "state change confirmed",
  removed: "element removed",
  text_appeared: "text appeared in its list",
  field_cleared: "field cleared",
  already_in_state: "already in the recorded state",
};

/**
 * What one verification confirmed, worded for the step's action where the recording says more: a
 * radio button's or checkbox's confirmed state is named as such. Otherwise the generic wording.
 */
export function verificationPhrase(
  kind: VerificationKind,
  action: Step["action"],
): string {
  if (kind === "checked" && action.type === "check") {
    if (action.control === "radio") return "option chosen";
    return action.checked ? "checkbox checked" : "checkbox unchecked";
  }
  return verificationText[kind];
}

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

/** Where a finished run stopped, as a phrase that follows its status ("Stopped at step 2"). */
export function stopPositionText(run: Pick<Run, "stop" | "steps">): string {
  const stepIndex = run.stop?.stepIndex ?? -1;
  if (stepIndex >= 0) return ` at step ${String(stepIndex + 1)}`;
  return stopsAfterLastStep(run)
    ? " after the last step"
    : " before the first step";
}
