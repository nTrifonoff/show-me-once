import {
  screenText,
  screenTyped,
  screenTypedUrl,
  valueForms,
  type TextScope,
  type TypedValue,
} from "@show-me-once/shared";
import {
  describeForMarker,
  fingerprint,
  isContentEditable,
  isMasked,
  isSensitiveField,
  roleOf,
  textFieldKind,
} from "../page/semantics.js";
import {
  contentEventSchema,
  helloReplySchema,
  structuralKeys,
  typedLimits,
  workerToContentSchema,
  type ContentEvent,
  type ContentMessage,
  type Measurement,
  type NavigationType,
} from "../recording/messages.js";
import {
  exactTextElements,
  readState,
  scopeOf,
  stateProperties,
} from "../page/effects.js";
import { measure } from "./measure.js";
import { sameMeasurement } from "../recording/screenshot.js";

/**
 * Recording content script (top frame of the recorded tab only). Turns trusted user interactions
 * into semantic events. A fill event says which field was edited, not what was typed. Typed values
 * are kept in memory only, to keep them out of screenshots and metadata: values of ordinary text
 * fields also go to the worker's memory (`recorder/value`), values of sensitive fields never leave
 * this page. Events carry a session id and a per-document sequence number so the service worker
 * can reject stale, duplicate or out-of-order events and detect lost ones.
 */

const installed = Symbol.for("show-me-once.recorder");
type RecorderGlobal = typeof globalThis & { [installed]?: boolean };
const recorderGlobal = globalThis as RecorderGlobal;

if (recorderGlobal[installed] !== true) {
  recorderGlobal[installed] = true;
  void start();
}

function navigationType(): NavigationType {
  const entry = performance.getEntriesByType("navigation")[0];
  const type =
    entry instanceof PerformanceNavigationTiming ? entry.type : undefined;
  switch (type) {
    case "navigate":
    case "reload":
    case "back_forward":
      return type;
    default:
      return "unknown";
  }
}

async function hello(
  seq: number,
): Promise<{ sessionId: string; typed: string[] } | undefined> {
  try {
    const message: ContentMessage = {
      type: "recorder/hello",
      navigationType: navigationType(),
      seq,
    };
    const reply = helloReplySchema.safeParse(
      await chrome.runtime.sendMessage(message),
    );
    return reply.success && reply.data.active
      ? { sessionId: reply.data.sessionId, typed: reply.data.typed }
      : undefined;
  } catch {
    return undefined;
  }
}

async function start(): Promise<void> {
  const session = await hello(0);
  if (session === undefined) {
    recorderGlobal[installed] = false;
    return;
  }
  const recorder = createRecorder(session.sessionId, session.typed);
  recorder.install();
}

const interactiveSelector = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "label",
  "option",
  "[role=button]",
  "[role=link]",
  "[role=menuitem]",
  "[role=menuitemcheckbox]",
  "[role=menuitemradio]",
  "[role=tab]",
  "[role=option]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=switch]",
  "[role=treeitem]",
  "[role=combobox]",
  "[role=gridcell]",
  "[onclick]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

const widgetRoles = new Set([
  "combobox",
  "listbox",
  "menu",
  "menubar",
  "menuitem",
  "option",
  "tab",
  "tablist",
  "slider",
  "tree",
  "treeitem",
  "grid",
  "gridcell",
  "spinbutton",
]);

const handledByChange = new Set([
  "checkbox",
  "radio",
  "file",
  "range",
  "color",
  "date",
  "datetime-local",
  "month",
  "week",
  "time",
]);

/** Inputs whose value the recorder cannot replay as text (reported as unsupported controls). */
const unsupportedInputTypes = new Set([
  "range",
  "color",
  "date",
  "datetime-local",
  "month",
  "week",
  "time",
]);

function elementsOf(path: readonly EventTarget[]): Element[] {
  return path.filter((target): target is Element => target instanceof Element);
}

const inShadowTree = (element: Element): boolean =>
  element.getRootNode() instanceof ShadowRoot;

/** The element a click means: closest interactive ancestor, else the outermost of a pointer-cursor chain. */
function clickTarget(path: readonly EventTarget[]): Element | undefined {
  const elements = elementsOf(path).slice(0, 25);
  const interactive = elements.find((element) =>
    element.matches(interactiveSelector),
  );
  if (interactive !== undefined) return interactive;
  let pointer: Element | undefined;
  for (const element of elements) {
    const isPointer = getComputedStyle(element).cursor === "pointer";
    if (isPointer) pointer = element;
    else if (pointer !== undefined) break;
  }
  return pointer;
}

/** Clicks that another event records (change for controls, fill for fields) or that only focus. */
function clickIsCoveredElsewhere(element: Element): boolean {
  if (textFieldKind(element) !== undefined) return true;
  if (element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLOptionElement) return true;
  if (element instanceof HTMLInputElement && handledByChange.has(element.type))
    return true;
  if (element instanceof HTMLInputElement && element.type === "password")
    return true;
  if (element instanceof HTMLLabelElement && element.control !== null)
    return true;
  if (isContentEditable(element)) return true;
  return element === document.body || element === document.documentElement;
}

const isSubmitButton = (element: Element): boolean =>
  (element instanceof HTMLButtonElement && element.type === "submit") ||
  (element instanceof HTMLInputElement &&
    (element.type === "submit" || element.type === "image"));

/** Lets the page's handlers for an interaction run before the screenshot is measured. */
const captureDelayMs = 50;
/** Frames to wait for a measurement that is stable, i.e. painted (no screenshot otherwise). */
const maxSettleFrames = 4;
/** Longest capture window the page vouches for; a later re-measure is refused. */
const maxWatchMs = 2000;

function safeMeasure(
  target: Element,
  echoes: readonly string[],
): Measurement | null {
  try {
    return measure(target, echoes);
  } catch {
    return null;
  }
}

/** Upper bound of an effect observation when no further interaction ends it first. */
const observationBoundMs = 2500;
/** Typed values (latest editing sessions) looked for as new page text after an interaction. */
const maxObservedValues = 10;

function createRecorder(sessionId: string, inheritedTyped: string[]) {
  let seq = 0;
  let active = true;
  let lostReported = false;
  const fieldKeys = new WeakMap<Element, number>();
  let nextFieldKey = 1;
  /** The element of the open editing session (fill, sensitive or rich-text marker already sent). */
  let editing: { element: Element; seq: number } | undefined;
  /**
   * Navigation causes, from structural evidence only (never from elapsed time):
   * - the step whose handling is in progress in this task (link activation, pushState in a handler);
   * - the step a trusted submit event belongs to (form submissions navigate in a later task);
   * - the element the Navigation API reports as the source, if it is the latest step's element.
   * With no evidence the cause is null and the navigation is not attributed to any step.
   */
  let currentCause: number | null = null;
  let submitCause: number | undefined;
  /** Latest step-producing events and their elements (bounded). */
  const recentSteps: { seq: number; element: Element }[] = [];
  /** Form of a recorded Enter press until its submit or keyup: its synthetic button click is skipped. */
  let enterSubmitForm: HTMLFormElement | null | undefined;
  let interceptedCause: { cause: number | null } | undefined;
  let frameReported = false;
  let lastMarker: string | undefined;
  /** The latest event measured for a screenshot; only it can be re-measured. */
  let lastMeasured: { seq: number; target: Element } | undefined;
  /** The effect observation of the latest click or Enter, until it is finished. */
  let observing: { finish: () => void } | undefined;
  /**
   * Values typed during the recording, kept so that screenshots cover page text that repeats them
   * and metadata never contains them. Memory only, never stored or logged:
   * - `inherited`: typed in earlier documents (from the worker);
   * - `typedHere`: typed here into ordinary text fields, latest value per editing session (also sent
   *   to the worker, which screens metadata with them);
   * - `sensitiveHere`: typed here into sensitive fields; never leave this page.
   * Beyond the bounds the recording is reported lost: dropping values would expose them.
   */
  const inherited = inheritedTyped;
  const typedHere = new Map<number, string>();
  const sensitiveHere = new Map<Element, string>();

  /**
   * What the user entered: field values, including controls the recorder does not support (date,
   * time, range, color: replay stops at their marker, but their values can still be echoed), the
   * text of a rich-text editor, and chosen file names.
   */
  function enteredValue(element: Element): string | undefined {
    if (element instanceof HTMLInputElement && element.type === "file")
      return Array.from(element.files ?? [], (file) => file.name).join("\n");
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement
    )
      return element.value;
    if (isContentEditable(element)) return element.textContent;
    return undefined;
  }

  /** Recording must stop: typed values could no longer be kept out of what is sent. */
  function stopForPrivacy(): void {
    if (lostReported) return;
    lostReported = true;
    const message: ContentMessage = { type: "recorder/privacy", sessionId };
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  /** `editSeq`: the event that opened the editing session (or reported the control). */
  function trackValue(
    element: Element,
    editSeq = editing?.element === element ? editing.seq : undefined,
  ): void {
    const value = enteredValue(element);
    if (value === undefined || editSeq === undefined) return;
    if (value.length > typedLimits.valueLength) {
      stopForPrivacy();
      return;
    }
    if (isSensitiveField(element)) sensitiveHere.set(element, value);
    else {
      typedHere.set(editSeq, value);
      send({ type: "recorder/value", sessionId, seq: editSeq, value });
    }
    if (
      inherited.length + typedHere.size + sensitiveHere.size >
      typedLimits.values
    )
      stopForPrivacy();
  }

  /** Forms of every known typed value, for screenshot redaction. */
  function echoes(): string[] {
    return [
      ...new Set(
        [
          ...inherited,
          ...typedHere.values(),
          ...sensitiveHere.values(),
        ].flatMap(valueForms),
      ),
    ];
  }

  /** Sensitive values must not leave the page, not even inside page text or a URL. */
  function sensitiveValues(): TypedValue[] {
    return [...sensitiveHere.values()].map((value) => ({
      value,
      inputId: null,
    }));
  }

  /** Undefined when the redacted event no longer validates: then nothing is sent. */
  function redactSensitive(event: ContentEvent): ContentEvent | undefined {
    const values = sensitiveValues();
    if (values.length === 0) return event;
    if (event.kind === "navigation") {
      if (event.url === null) return event;
      // A URL that contains a sensitive value is not sent at all.
      return screenTypedUrl(event.url, values).changed
        ? { ...event, url: null }
        : event;
    }
    const screen = (value: unknown, key?: string): unknown => {
      if (typeof value === "string")
        return key !== undefined && structuralKeys.has(key)
          ? value
          : screenTyped(value, values).text;
      if (Array.isArray(value)) return value.map((item) => screen(item));
      if (typeof value === "object" && value !== null)
        return Object.fromEntries(
          Object.entries(value).map(([name, item]) => [
            name,
            screen(item, name),
          ]),
        );
      return value;
    };
    const parsed = contentEventSchema.safeParse(screen(event));
    return parsed.success ? parsed.data : undefined;
  }

  function openEditing(element: Element, editSeq: number): void {
    editing = { element, seq: editSeq };
  }

  function closeEditing(): void {
    editing = undefined;
  }

  const listeners: [EventTarget, string, EventListener][] = [];
  const listen = (
    target: EventTarget,
    type: string,
    handler: (event: Event) => void,
  ): void => {
    const wrapped: EventListener = (event) => {
      if (!active) return;
      try {
        handler(event);
      } catch {
        // A recorder bug must never break the page; the interaction is reported as lost.
        reportLost();
      }
    };
    target.addEventListener(type, wrapped, { capture: true, passive: true });
    listeners.push([target, type, wrapped]);
  };

  function reportLost(): void {
    if (lostReported) return;
    lostReported = true;
    const message: ContentMessage = { type: "recorder/lost", sessionId };
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  function send(message: ContentMessage): void {
    try {
      chrome.runtime.sendMessage(message).catch(() => {
        reportLost();
      });
    } catch {
      // Extension context invalidated (extension reloaded): stop recording in this page.
      teardown();
    }
  }

  /**
   * Sends one event. With a target, a screenshot is requested: immediately for clicks and Enter
   * (they may navigate away), otherwise once the page's own handlers have run, unless another
   * measured interaction happens first. The service worker re-measures after capturing.
   */
  function emit(
    event: ContentEvent,
    target?: Element,
    capture: "now" | "settled" = "settled",
  ): number {
    seq += 1;
    const ownSeq = seq;
    // The worker reads this page's URL from every message: it must not hold a sensitive value.
    if (
      sensitiveHere.size > 0 &&
      screenTypedUrl(location.href, sensitiveValues()).changed
    ) {
      stopForPrivacy();
      return ownSeq;
    }
    const safe = redactSensitive(event);
    // Not sent: the worker sees a gap in the sequence and ends the recording as interrupted.
    if (safe === undefined) reportLost();
    else send({ type: "recorder/event", sessionId, seq: ownSeq, event: safe });
    if (target === undefined) return ownSeq;
    lastMeasured = { seq: ownSeq, target };
    // Layout reads reflect the DOM at once, but captureVisibleTab captures the last painted frame.
    // A measurement is sent only when two consecutive animation frames measure the same, so what
    // was measured has been painted; any later change fails the worker's re-measure after capture.
    let previous: Measurement | null = null;
    let frames = 0;
    const onFrame = (): void => {
      if (!active || lastMeasured?.seq !== ownSeq) return;
      const measurement = safeMeasure(target, echoes());
      if (measurement === null) return;
      if (previous !== null && sameMeasurement(previous, measurement)) {
        watchUntilRemeasured(ownSeq, target, measurement);
        send({ type: "recorder/capture", sessionId, seq: ownSeq, measurement });
        return;
      }
      previous = measurement;
      frames += 1;
      if (frames < maxSettleFrames) requestAnimationFrame(onFrame);
    };
    const requestCapture = (): void => {
      requestAnimationFrame(onFrame);
    };
    // "now": at the end of this task, after the page's own handlers for the event have run but
    // before a navigation can commit. If the document unloads first, nothing is sent and the
    // step keeps its explicit omission.
    setTimeout(requestCapture, capture === "now" ? 0 : captureDelayMs);
    return ownSeq;
  }

  function remember(ownSeq: number, element: Element): void {
    recentSteps.push({ seq: ownSeq, element });
    if (recentSteps.length > 20) recentSteps.shift();
    submitCause = undefined;
  }

  const formOf = (element: Element): HTMLFormElement | null =>
    (element instanceof HTMLInputElement ||
    element instanceof HTMLButtonElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
      ? element.form
      : null) ?? element.closest("form");

  function causeOf(
    source: Element | null,
    formData: FormData | null,
  ): number | null {
    const last = recentSteps.at(-1);
    if (source !== null && last !== undefined) {
      const sourceForm =
        source instanceof HTMLFormElement ? source : formOf(source);
      if (
        last.element === source ||
        (sourceForm !== null && formOf(last.element) === sourceForm)
      )
        return last.seq;
    }
    if (formData !== null && submitCause !== undefined) return submitCause;
    return currentCause;
  }

  /** Marks `seq` as the cause of navigations started in the current task. */
  function causing(ownSeq: number): void {
    currentCause = ownSeq;
    setTimeout(() => {
      if (currentCause === ownSeq) currentCause = null;
    }, 0);
  }

  /** A recorded step-producing event: closes the open editing session first. */
  function step(
    event: ContentEvent,
    target: Element,
    capture: "now" | "settled" = "settled",
  ): number {
    closeEditing();
    lastMarker = undefined;
    const ownSeq = emit(event, target, capture);
    remember(ownSeq, target);
    causing(ownSeq);
    return ownSeq;
  }

  function marker(
    reason: Extract<ContentEvent, { kind: "unsupported" }>["reason"],
    label: string | null,
    key: string,
  ): void {
    if (lastMarker === key) return;
    closeEditing();
    lastMarker = key;
    emit({ kind: "unsupported", reason, label });
  }

  function sensitive(element: Element): void {
    // No label, no fingerprint and no measurement: nothing about the field leaves the page.
    if (editing?.element === element) return;
    lastMarker = undefined;
    const ownSeq = emit({
      kind: "unsupported",
      reason: "sensitive_field",
      label: null,
    });
    openEditing(element, ownSeq);
    remember(ownSeq, element);
    causing(ownSeq);
  }

  const firstElement = (event: Event): Element | undefined =>
    elementsOf(event.composedPath())[0];

  // Registered before the step listeners: the next interaction ends the observation of the previous
  // click or Enter before anything of the new interaction is handled, so its effects are never
  // attributed to the previous step.
  for (const type of ["pointerdown", "mousedown", "keydown", "input", "change"])
    listen(window, type, (event) => {
      if (event.isTrusted) observing?.finish();
    });
  listen(window, "pagehide", () => {
    observing?.finish();
  });

  listen(window, "input", (event) => {
    if (!event.isTrusted) return;
    const element = firstElement(event);
    if (element === undefined) return;
    if (editing?.element === element) {
      causing(editing.seq);
      trackValue(element);
      return;
    }
    if (inShadowTree(element)) {
      marker("shadow_dom", describeForMarker(element), "shadow:input");
      return;
    }
    if (isSensitiveField(element)) {
      sensitive(element);
      trackValue(element);
      return;
    }
    const kind = textFieldKind(element);
    if (kind !== undefined) {
      let fieldKey = fieldKeys.get(element);
      if (fieldKey === undefined) {
        fieldKey = nextFieldKey;
        nextFieldKey += 1;
        fieldKeys.set(element, fieldKey);
      }
      const maxLength =
        (element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement) &&
        element.maxLength > 0
          ? element.maxLength
          : null;
      lastMarker = undefined;
      const ownSeq = emit(
        {
          kind: "fill",
          target: fingerprint(element),
          fieldKey,
          multiline: kind === "multi",
          maxLength,
        },
        element,
      );
      openEditing(element, ownSeq);
      causing(ownSeq);
      trackValue(element);
      return;
    }
    if (
      element instanceof HTMLInputElement &&
      unsupportedInputTypes.has(element.type)
    ) {
      marker(
        "unsupported_control",
        describeForMarker(element),
        `control:${String(seq)}`,
      );
      openEditing(element, seq);
      trackValue(element);
      return;
    }
    if (isContentEditable(element)) {
      marker("rich_text", describeForMarker(element), "rich_text");
      openEditing(element, seq);
      trackValue(element);
    }
  });

  listen(window, "change", (event) => {
    if (!event.isTrusted) return;
    const element = firstElement(event);
    if (element === undefined) return;
    if (isSensitiveField(element)) {
      sensitive(element);
      return;
    }
    if (element instanceof HTMLSelectElement) {
      if (element.multiple) {
        marker("multi_select", describeForMarker(element), "multi_select");
        return;
      }
      const option = element.selectedOptions[0];
      if (option === undefined) return;
      step(
        {
          kind: "select",
          target: fingerprint(element),
          option: { label: screenText(option.label), index: option.index },
        },
        element,
      );
      return;
    }
    if (!(element instanceof HTMLInputElement)) return;
    if (element.type === "checkbox" || element.type === "radio") {
      step(
        {
          kind: "check",
          target: fingerprint(element),
          control: element.type,
          checked: element.checked,
        },
        element,
      );
      return;
    }
    if (element.type === "file") {
      marker("file_input", describeForMarker(element), `file:${String(seq)}`);
      trackValue(element, seq);
      return;
    }
    if (editing?.element === element) {
      trackValue(element); // Already reported by its input events; keep the final value.
      return;
    }
    if (textFieldKind(element) === undefined && element.type !== "password") {
      marker(
        "unsupported_control",
        describeForMarker(element),
        `control:${String(seq)}`,
      );
      trackValue(element, seq);
    }
  });

  listen(window, "click", (event) => {
    if (!event.isTrusted || !(event instanceof MouseEvent)) return;
    const path = event.composedPath();
    const element = clickTarget(path);
    if (element === undefined) return;
    if (
      event.detail === 0 &&
      enterSubmitForm !== undefined &&
      isSubmitButton(element) &&
      (element as HTMLButtonElement | HTMLInputElement).form === enterSubmitForm
    )
      return; // Implicit submission caused by the recorded Enter press.
    if (inShadowTree(element)) {
      marker("shadow_dom", describeForMarker(element), `shadow:${String(seq)}`);
      return;
    }
    if (clickIsCoveredElsewhere(element)) return;
    if (isMasked(element) || isSensitiveField(element)) {
      sensitive(element);
      return;
    }
    const ownSeq = step(
      { kind: "click", target: fingerprint(element) },
      element,
      "now",
    );
    observeEffects(element, ownSeq);
  });

  listen(window, "dblclick", (event) => {
    if (!event.isTrusted) return;
    const element = clickTarget(event.composedPath());
    if (element === undefined || clickIsCoveredElsewhere(element)) return;
    marker(
      "double_click",
      isMasked(element) ? null : describeForMarker(element),
      `dblclick:${String(seq)}`,
    );
  });

  listen(window, "keydown", (event) => {
    if (!event.isTrusted || !(event instanceof KeyboardEvent)) return;
    if (event.isComposing) return;
    const element = firstElement(event);
    if (element === undefined) return;
    const modified = event.ctrlKey || event.metaKey || event.altKey;
    if (event.key === "Enter" && !modified && !event.shiftKey) {
      if (textFieldKind(element) !== "single" && !isSensitiveField(element))
        return; // Enter on buttons and links produces a click, recorded as such.
      const form = element instanceof HTMLInputElement ? element.form : null;
      enterSubmitForm = form;
      if (isSensitiveField(element) || inShadowTree(element)) {
        if (isSensitiveField(element)) sensitive(element);
        else marker("shadow_dom", null, `shadow:${String(seq)}`);
        return;
      }
      const ownSeq = step(
        { kind: "press", target: fingerprint(element), key: "Enter" },
        element,
        "now",
      );
      observeEffects(element, ownSeq, true);
      return;
    }
    if (event.key === "Escape") {
      marker("unsupported_key", "Escape", `key:Escape:${String(seq)}`);
      return;
    }
    if (
      event.key.startsWith("Arrow") &&
      widgetRoles.has(roleOf(element)) &&
      !(element instanceof HTMLSelectElement)
    )
      marker("unsupported_key", "Arrow keys", "key:arrows");
  });

  listen(window, "keyup", (event) => {
    if (event instanceof KeyboardEvent && event.key === "Enter")
      enterSubmitForm = undefined;
  });

  // A trusted submit belongs to the latest step only if that step is in the submitted form.
  listen(window, "submit", (event) => {
    enterSubmitForm = undefined;
    const form = event.target;
    const last = recentSteps.at(-1);
    submitCause =
      event.isTrusted &&
      form instanceof HTMLFormElement &&
      last !== undefined &&
      formOf(last.element) === form
        ? last.seq
        : undefined;
  });

  listen(window, "focusout", (event) => {
    if (editing?.element === firstElement(event)) closeEditing();
  });

  listen(window, "blur", (event) => {
    if (event.target !== window || !event.isTrusted) return;
    // Focus moved into a frame of this page: interactions there are not recorded.
    setTimeout(() => {
      const focused = document.activeElement;
      if (
        !frameReported &&
        (focused instanceof HTMLIFrameElement || focused?.localName === "frame")
      ) {
        frameReported = true;
        marker(
          "frame",
          screenText(focused.getAttribute("title") ?? "", 80) || null,
          `frame:${String(seq)}`,
        );
      }
    }, 0);
  });
  listen(window, "focus", (event) => {
    if (event.target === window) frameReported = false;
  });

  // Navigation API: tells whether a navigation started while a recorded interaction was handled.
  const navigation = (
    globalThis as { navigation?: EventTarget & { currentEntry?: unknown } }
  ).navigation;
  if (navigation !== undefined) {
    listen(navigation, "navigate", (event) => {
      const navigate = event as Event & {
        destination?: { url: string; sameDocument: boolean };
        sourceElement?: Element | null;
        formData?: FormData | null;
      };
      const destination = navigate.destination;
      if (destination === undefined) return;
      const cause = causeOf(
        navigate.sourceElement ?? null,
        navigate.formData ?? null,
      );
      submitCause = undefined;
      const url = destination.url.length <= 8192 ? destination.url : null;
      if (destination.sameDocument) {
        emit({ kind: "navigation", cause, sameDocument: true, url });
        return;
      }
      // May still be intercepted by the page and become a same-document navigation.
      interceptedCause = { cause };
      emit({ kind: "navigation", cause, sameDocument: false, url });
    });
    listen(navigation, "navigatesuccess", () => {
      if (interceptedCause === undefined) return;
      const { cause } = interceptedCause;
      interceptedCause = undefined;
      emit({
        kind: "navigation",
        cause,
        sameDocument: true,
        url: location.href.length <= 8192 ? location.href : null,
      });
    });
  }

  // Back/forward cache: a restored page announces itself again with its sequence number.
  listen(window, "pageshow", (event) => {
    if (!(event instanceof PageTransitionEvent) || !event.persisted) return;
    void hello(seq).then((current) => {
      if (current?.sessionId !== sessionId) teardown();
    });
  });

  /**
   * Evidence for replay verification of a click or Enter, observed from just before the page
   * handles it until the next user interaction, the page unloading, or `observationBoundMs`:
   * - state attributes of the target that changed, and whether the target was removed;
   * - text typed in this document that appears as an element's whole text more often than before,
   *   when every occurrence is in one list, table or landmark (its scope). Counts, not element
   *   identity: a redraw replaces elements without adding any. Text elsewhere is not evidence;
   * - for Enter, that the field held text and was empty afterwards (supporting evidence only).
   * Nothing is reported when no such change was seen: replay then refuses the step.
   */
  function observeEffects(element: Element, ref: number, field = false): void {
    observing?.finish();
    const root = document.documentElement;
    const read = (): (string | null)[] =>
      stateProperties.map((property) => readState(element, property));
    const before = read();
    const fieldBefore = field ? enteredValue(element) : undefined;
    // The latest editing sessions only: bounded work per interaction.
    const occurrences = (value: string): Element[] | undefined =>
      exactTextElements(root, value)?.filter(
        (candidate) => !element.contains(candidate),
      );
    const textBefore = new Map<number, number>();
    for (const [edit, value] of [...typedHere].slice(-maxObservedValues)) {
      if (value.trim() === "") continue;
      const found = occurrences(value);
      if (found !== undefined) textBefore.set(edit, found.length);
    }
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (observing?.finish === finish) observing = undefined;
      if (!active) return;
      const removed = !element.isConnected;
      const after = removed ? before : read();
      const stateChanges = stateProperties.flatMap((property, i) =>
        before[i] !== after[i]
          ? [{ property, before: before[i] ?? null, after: after[i] ?? null }]
          : [],
      );
      const textAppeared: { edit: number; scope: TextScope }[] = [];
      for (const [edit, previous] of textBefore) {
        const value = typedHere.get(edit);
        if (value === undefined) continue;
        const found = occurrences(value);
        if (found === undefined || found.length <= previous) continue;
        const [first, ...rest] = found.map(scopeOf);
        if (first === undefined || first === null) continue;
        const key = JSON.stringify(first);
        if (rest.some((scope) => JSON.stringify(scope) !== key)) continue;
        textAppeared.push({ edit, scope: first });
        if (textAppeared.length >= 5) break;
      }
      const fieldCleared =
        fieldBefore !== undefined &&
        fieldBefore !== "" &&
        element.isConnected &&
        enteredValue(element) === "";
      if (
        !removed &&
        stateChanges.length === 0 &&
        textAppeared.length === 0 &&
        !fieldCleared
      )
        return;
      emit({
        kind: "effects",
        ref,
        effects: {
          ...(removed ? { targetRemoved: true as const } : {}),
          ...(stateChanges.length > 0 ? { stateChanges } : {}),
          ...(textAppeared.length > 0 ? { textAppeared } : {}),
          ...(fieldCleared ? { fieldCleared: true as const } : {}),
        },
      });
    };
    const timer = setTimeout(finish, observationBoundMs);
    observing = { finish };
  }

  function teardown(): void {
    active = false;
    // Typed values are not needed once this page stops recording.
    inherited.length = 0;
    typedHere.clear();
    sensitiveHere.clear();
    for (const [target, type, handler] of listeners)
      target.removeEventListener(type, handler, { capture: true });
    listeners.length = 0;
    chrome.runtime.onMessage.removeListener(onMessage);
    recorderGlobal[installed] = false;
  }

  function onMessage(
    raw: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: unknown) => void,
  ): boolean {
    if (sender.id !== chrome.runtime.id) return false;
    const parsed = workerToContentSchema.safeParse(raw);
    if (!parsed.success || parsed.data.sessionId !== sessionId) return false;
    switch (parsed.data.type) {
      case "recorder/stop":
        teardown();
        sendResponse({ stopped: true });
        return false;
      case "recorder/measure":
        sendResponse(remeasure(parsed.data.seq));
        return false;
    }
  }

  /**
   * The capture happens at an unknown frame between the capture request and the worker's
   * re-measure, so every frame in between is measured: comparing only before and after would miss
   * a page that moves and returns (animations, oscillating layout).
   */
  let watch:
    | { seq: number; before: Measurement; stable: boolean; open: boolean }
    | undefined;

  function watchUntilRemeasured(
    forSeq: number,
    target: Element,
    before: Measurement,
  ): void {
    const current = { seq: forSeq, before, stable: true, open: true };
    watch = current;
    const started = performance.now();
    const onFrame = (): void => {
      if (watch !== current || !current.open || !active) return;
      if (performance.now() - started > maxWatchMs) {
        current.stable = false; // can no longer vouch for the frames that follow
        current.open = false;
        return;
      }
      const measurement = safeMeasure(target, echoes());
      if (measurement === null || !sameMeasurement(before, measurement)) {
        current.stable = false;
        current.open = false;
        return;
      }
      requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);
  }

  /**
   * After-capture measurement for the event `forSeq`. Null, so the screenshot is not used, when a
   * later event was measured since or any frame since the capture request measured differently.
   */
  function remeasure(forSeq: number): Measurement | null {
    if (lastMeasured?.seq !== forSeq) return null;
    const current = watch;
    if (current?.seq !== forSeq || !current.stable) return null;
    current.open = false;
    return safeMeasure(lastMeasured.target, echoes());
  }

  return {
    install(): void {
      chrome.runtime.onMessage.addListener(onMessage);
    },
  };
}
