import {
  callForBoolean,
  callForHandle,
  callForValue,
  isRecord,
} from "./protocol.js";
import {
  StopError,
  delay,
  escalate,
  type DispatchState,
  type StopReason,
} from "./stop.js";
import {
  describeElement,
  findUnique,
  hitTestContains,
  identityConfirmed,
  prepareTarget,
  type Locator,
  type Point,
  type TargetContext,
} from "./target.js";

export interface ActionContext extends TargetContext {
  platform: "mac" | "other";
}

/** One event observed by the temporary probe. Carries no values. */
export interface DeliveryRecord {
  type: string;
  trusted: boolean;
  onTarget: boolean;
}

export interface ActionEvidence {
  delivery: DeliveryRecord[];
  /**
   * False when the delivery records could not be read because the document was already being
   * replaced (an expected navigation); the caller must then verify the navigation itself.
   */
  deliveryObserved?: boolean;
  /** Times the target was found replaced after the hover move and re-resolved before pressing. */
  replacements?: number;
  /** The control was already in the requested state, so no action input was sent. */
  alreadyInState?: boolean;
}

/** insertText is the default; keyEvents (one keyDown/keyUp per code point) is under evaluation. */
export type TextMethod = "insertText" | "keyEvents";

interface KeyStroke {
  down: Record<string, unknown>;
  up: Record<string, unknown>;
}

const clickEvents = [
  "pointerdown",
  "mousedown",
  "pointerup",
  "mouseup",
  "click",
];
const probeExpiryMarginMs = 2000;

/**
 * Scroll and hover are preparatory input; the press/release gesture is the action. A target replaced by
 * the hover is re-resolved (the press was not sent), bounded by the step deadline.
 */
export async function click(
  ctx: ActionContext,
  locator: Locator,
  extraEvents: readonly string[] = [],
  navigates = false,
): Promise<{
  objectId: string;
  delivery: DeliveryRecord[];
  deliveryObserved: boolean;
  replacements: number;
}> {
  let state: DispatchState = "none";
  let replacements = 0;
  try {
    for (;;) {
      const target = await prepareTarget(ctx, locator);
      state = "preparatory";
      const probe = await installProbe(ctx, target.objectId, [
        ...clickEvents,
        ...extraEvents,
      ]);
      try {
        await ctx.session.input("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: target.point.x,
          y: target.point.y,
          button: "none",
        });
        // The hover can synchronously redraw the page; re-check position and identity before the
        // press (a duplicate may have appeared, or the element been replaced).
        if (
          !(await hitTestContains(ctx, target.objectId, target.point)) ||
          !(await identityConfirmed(ctx, locator, target.objectId))
        ) {
          replacements += 1;
          if (Date.now() >= ctx.deadline) {
            throw new StopError(
              "target_unstable",
              "preparatory",
              `target changed after hover ${String(replacements)} times`,
            );
          }
          continue;
        }
        await mouseGesture(ctx, target.point);
        state = "dispatched";
        const delivery = await readProbeAfter(ctx, probe, navigates);
        if (delivery === undefined)
          return {
            objectId: target.objectId,
            delivery: [],
            deliveryObserved: false,
            replacements,
          };
        const clicks = delivery.filter((record) => record.type === "click");
        if (
          clicks.length !== 1 ||
          !clicks.every((record) => record.trusted && record.onTarget)
        ) {
          throw new StopError(
            "delivery_not_verified",
            "dispatched",
            `expected one trusted click on target, saw ${describe(delivery)}`,
          );
        }
        return {
          objectId: target.objectId,
          delivery,
          deliveryObserved: true,
          replacements,
        };
      } finally {
        await removeProbe(ctx, probe);
      }
    }
  } catch (error) {
    throw escalate(error, state);
  }
}

/**
 * Replaces the whole value of a text field: trusted click to focus, select-all, then insert (or delete).
 * Never assigns .value; only reads it to verify, and never returns it.
 */
export async function replaceText(
  ctx: ActionContext,
  locator: Locator,
  text: string,
  method: TextMethod = "insertText",
): Promise<ActionEvidence> {
  const { objectId } = await click(ctx, locator);
  try {
    const target = { objectId };
    const length = await callForValue(ctx.session, target, editableValueLength);
    if (typeof length !== "number")
      throw new StopError(
        "unsupported_target",
        "dispatched",
        "not a text field",
      );
    await ensureTypingTarget(ctx, objectId);
    if (length > 0) {
      await keyGesture(ctx, selectAllKey(ctx.platform));
      if (!(await callForBoolean(ctx.session, target, isFullySelected))) {
        throw new StopError(
          "effect_not_verified",
          "dispatched",
          "select-all did not cover the value",
        );
      }
    }
    const probe = await installProbe(ctx, objectId, ["beforeinput", "input"]);
    try {
      // Keyboard input goes to whatever is focused, so focus and sensitivity are re-checked
      // immediately before each text-changing dispatch. This narrows, but cannot close, the
      // window in which the page can move focus between the check and the dispatch.
      if (text === "") {
        if (length > 0) {
          await ensureTypingTarget(ctx, objectId);
          await keyGesture(ctx, namedKey("Backspace", "Backspace", 8));
        }
      } else if (method === "insertText") {
        await ensureTypingTarget(ctx, objectId);
        await ctx.session.input("Input.insertText", { text });
      } else {
        for (const character of text) {
          await ensureTypingTarget(ctx, objectId);
          await keyGesture(ctx, characterKey(character));
        }
      }
      await waitUntil(ctx, "effect_not_verified", () =>
        callForBoolean(ctx.session, target, valueEquals, [{ value: text }]),
      );
      const delivery = await readProbe(ctx, probe);
      requireTrusted(delivery, "input", length > 0 || text !== "");
      return { delivery };
    } finally {
      await removeProbe(ctx, probe);
    }
  } catch (error) {
    throw escalate(error, "dispatched");
  }
}

/**
 * Sets a native checkbox/radio to the requested state with a trusted click; no input if already
 * there. `beforeInput` runs once input is needed, before any is sent (its error propagates as is).
 */
export async function setChecked(
  ctx: ActionContext,
  locator: Locator,
  checked: boolean,
  beforeInput?: () => Promise<void>,
): Promise<ActionEvidence> {
  const prepared = await prepareTarget(ctx, locator);
  try {
    const current = await callForValue(
      ctx.session,
      { objectId: prepared.objectId },
      checkedState,
    );
    if (typeof current !== "boolean")
      throw new StopError("unsupported_target", "none", "not a checkbox/radio");
    if (current === checked) return { delivery: [], alreadyInState: true };
  } catch (error) {
    throw escalate(error, "preparatory");
  }
  await beforeInput?.();
  const { objectId, delivery, replacements } = await click(ctx, locator, [
    "change",
  ]);
  try {
    await waitUntil(ctx, "effect_not_verified", () =>
      onConnected(ctx, locator, objectId, (element) =>
        callForBoolean(ctx.session, { objectId: element }, checkedEquals, [
          { value: checked },
        ]),
      ),
    );
    requireTrusted(delivery, "change", true);
    return { delivery, replacements };
  } catch (error) {
    throw escalate(error, "dispatched");
  }
}

/**
 * Native single-select: focus without opening the popup (DOM.focus), then trusted ArrowUp/ArrowDown key
 * gestures. The browser applies the selection and fires trusted change events; the value is never assigned.
 * Closed-select arrow behaviour is platform-specific (on macOS arrows open the popup) — validated on Windows only.
 */
export async function selectOption(
  ctx: ActionContext,
  locator: Locator,
  optionLabel: string | ((label: string) => boolean),
  beforeInput?: () => Promise<void>,
): Promise<ActionEvidence & { optionIndex: number }> {
  const { objectId } = await prepareTarget(ctx, locator);
  const target = { objectId };
  let plan: ReturnType<typeof planSelectKeys>;
  try {
    plan = planSelectKeys(
      parseSelectState(await callForValue(ctx.session, target, describeSelect)),
      optionLabel,
    );
  } catch (error) {
    throw escalate(error, "preparatory");
  }
  if (plan.presses === 0)
    return {
      delivery: [],
      alreadyInState: true,
      optionIndex: plan.targetIndex,
    };
  // Runs once input is needed, before any is sent; its error propagates as is.
  await beforeInput?.();
  let state: DispatchState = "preparatory";
  try {
    if (!(await identityConfirmed(ctx, locator, objectId)))
      throw new StopError(
        "target_unstable",
        "preparatory",
        "select changed before focus",
      );
    await ctx.session.query("DOM.focus", { objectId });
    if (!(await callForBoolean(ctx.session, target, isFocused))) {
      throw new StopError(
        "delivery_not_verified",
        "preparatory",
        "select did not receive focus",
      );
    }
    const probe = await installProbe(ctx, objectId, ["keydown", "change"]);
    try {
      const arrow =
        plan.key === "ArrowDown"
          ? namedKey("ArrowDown", "ArrowDown", 40)
          : namedKey("ArrowUp", "ArrowUp", 38);
      for (let press = 0; press < plan.presses; press += 1) {
        await keyGesture(ctx, arrow);
        state = "dispatched";
      }
      await waitUntil(ctx, "effect_not_verified", () =>
        onConnected(ctx, locator, objectId, (element) =>
          callForBoolean(
            ctx.session,
            { objectId: element },
            selectedIndexEquals,
            [{ value: plan.targetIndex }],
          ),
        ),
      );
      const delivery = await readProbe(ctx, probe);
      requireTrusted(delivery, "change", true);
      return { delivery, optionIndex: plan.targetIndex };
    } finally {
      await removeProbe(ctx, probe);
    }
  } catch (error) {
    throw escalate(error, state);
  }
}

/**
 * Presses Enter in a text field. The field is focused first with a trusted click if needed (a
 * preparatory interaction); focus, identity and sensitivity are re-checked right before the key.
 * Delivery: one trusted keydown on the field. The application effect is verified by the caller.
 */
export async function pressEnter(
  ctx: ActionContext,
  locator: Locator,
  navigates: boolean,
): Promise<ActionEvidence & { objectId: string }> {
  let state: DispatchState = "none";
  try {
    let { objectId } = await prepareTarget(ctx, locator);
    state = "preparatory";
    if (!(await callForBoolean(ctx.session, { objectId }, isFocused)))
      ({ objectId } = await click(ctx, locator));
    if (!(await identityConfirmed(ctx, locator, objectId)))
      throw new StopError("target_unstable", "preparatory", "field changed");
    await ensureTypingTarget(ctx, objectId, "preparatory");
    const probe = await installProbe(ctx, objectId, ["keydown"]);
    try {
      await keyGesture(ctx, enterKey);
      state = "dispatched";
      const delivery = await readProbeAfter(ctx, probe, navigates);
      if (delivery === undefined)
        return { objectId, delivery: [], deliveryObserved: false };
      requireTrusted(delivery, "keydown", true);
      return { objectId, delivery, deliveryObserved: true };
    } finally {
      await removeProbe(ctx, probe);
    }
  } catch (error) {
    throw escalate(error, state);
  }
}

/** keyDown with text "\r" (not rawKeyDown) so the browser also runs keypress and implicit submission. */
const enterKey: KeyStroke = {
  down: {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
  },
  up: { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
};

/** Expected application-level state, checked independently of event delivery. */
export interface Expectation {
  selector: string;
  property: "textContent" | "value" | "checked";
  equals: string | boolean;
}

export async function verifyExpectation(
  ctx: ActionContext,
  expectation: Expectation,
): Promise<void> {
  await waitUntil(ctx, "effect_not_verified", () =>
    callForBoolean(
      ctx.session,
      { executionContextId: ctx.contextId },
      matchesExpectation,
      [
        { value: expectation.selector },
        { value: expectation.property },
        { value: expectation.equals },
      ],
    ),
  );
}

// ---- Gestures ----

/**
 * The start of a gesture is a new action and is refused after cancellation. Once it may have reached the
 * page, the matching release is always sent so Chrome is not left with a held button or key. The release
 * can itself complete the action (e.g. a click), so an interrupted gesture is reported as in-flight/unknown,
 * never as safely cancelled or rolled back.
 */
export async function gesture(
  ctx: ActionContext,
  method: string,
  down: object,
  up: object,
): Promise<void> {
  try {
    await ctx.session.input(method, down);
  } catch (error) {
    if (error instanceof StopError && error.dispatch === "in_flight_unknown") {
      const release = await outcomeOf(ctx.session.endGesture(method, up));
      throw new StopError(
        error.reason,
        "in_flight_unknown",
        `${error.detail ?? ""}; gesture release: ${release}`,
      );
    }
    throw error;
  }
  await ctx.session.endGesture(method, up);
}

function mouseGesture(ctx: ActionContext, point: Point): Promise<void> {
  const base = { x: point.x, y: point.y, button: "left", clickCount: 1 };
  return gesture(
    ctx,
    "Input.dispatchMouseEvent",
    { ...base, type: "mousePressed", buttons: 1 },
    { ...base, type: "mouseReleased", buttons: 0 },
  );
}

function keyGesture(ctx: ActionContext, stroke: KeyStroke): Promise<void> {
  return gesture(ctx, "Input.dispatchKeyEvent", stroke.down, stroke.up);
}

function selectAllKey(platform: ActionContext["platform"]): KeyStroke {
  const modifiers = platform === "mac" ? 4 : 2; // Meta : Ctrl
  const key = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers };
  return {
    down: { ...key, type: "rawKeyDown", commands: ["selectAll"] },
    up: { ...key, type: "keyUp" },
  };
}

function namedKey(
  key: string,
  code: string,
  windowsVirtualKeyCode: number,
): KeyStroke {
  const base = { key, code, windowsVirtualKeyCode };
  return {
    down: { ...base, type: "rawKeyDown" },
    up: { ...base, type: "keyUp" },
  };
}

function characterKey(character: string): KeyStroke {
  return {
    down: {
      type: "keyDown",
      key: character,
      text: character,
      unmodifiedText: character,
    },
    up: { type: "keyUp", key: character },
  };
}

// ---- Probe, polling, helpers ----

async function installProbe(
  ctx: ActionContext,
  objectId: string,
  types: readonly string[],
): Promise<string> {
  // Self-expiry bounds the listener's lifetime even if removal later fails or times out.
  const ttlMs = Math.max(0, ctx.deadline - Date.now()) + probeExpiryMarginMs;
  const probe = await callForHandle(
    ctx.session,
    { objectId },
    installDeliveryProbe,
    [{ value: types }, { value: ttlMs }],
  );
  if (probe === undefined)
    throw new StopError("cdp_command_failed", "none", "delivery probe missing");
  return probe;
}

async function readProbe(
  ctx: ActionContext,
  probe: string,
): Promise<DeliveryRecord[]> {
  const value = await callForValue(
    ctx.session,
    { objectId: probe },
    readDeliveryProbe,
  );
  if (!Array.isArray(value))
    throw new StopError(
      "cdp_command_failed",
      "none",
      "delivery records missing",
    );
  return value.filter(
    (item): item is DeliveryRecord =>
      isRecord(item) &&
      typeof item.type === "string" &&
      typeof item.trusted === "boolean" &&
      typeof item.onTarget === "boolean",
  );
}

/** Best-effort and bounded; a failure here must not mask the step's own outcome. */
async function removeProbe(ctx: ActionContext, probe: string): Promise<void> {
  await ctx.session.cleanup("Runtime.callFunctionOn", {
    objectId: probe,
    functionDeclaration: removeDeliveryProbe.toString(),
    returnByValue: true,
  });
}

/** Stops unless the target is still focused (hence connected) and still not sensitive. */
async function ensureTypingTarget(
  ctx: ActionContext,
  objectId: string,
  dispatch: DispatchState = "dispatched",
): Promise<void> {
  if (!(await callForBoolean(ctx.session, { objectId }, isFocused))) {
    throw new StopError(
      "focus_lost",
      dispatch,
      "target is not focused before keyboard input",
    );
  }
  if ((await describeElement(ctx.session, objectId)).sensitive) {
    throw new StopError(
      "sensitive_target",
      dispatch,
      "target became sensitive before keyboard input",
    );
  }
}

/**
 * Runs `check` on the element, or, if the page replaced it (re-render), on the single element the
 * locator resolves to now. False when neither exists.
 */
async function onConnected(
  ctx: ActionContext,
  locator: Locator,
  objectId: string,
  check: (element: string) => Promise<boolean>,
): Promise<boolean> {
  if (await callForBoolean(ctx.session, { objectId }, isConnected))
    return check(objectId);
  const replacement = await findUnique(ctx, locator);
  return replacement !== undefined && check(replacement);
}

/**
 * Reads the delivery probe after an action. When a navigation is expected and the document is
 * already being replaced, the records cannot be read: undefined (the navigation is verified instead).
 */
async function readProbeAfter(
  ctx: ActionContext,
  probe: string,
  navigates: boolean,
): Promise<DeliveryRecord[] | undefined> {
  try {
    return await readProbe(ctx, probe);
  } catch (error) {
    if (
      navigates &&
      error instanceof StopError &&
      error.reason === "cdp_command_failed"
    )
      return undefined;
    throw error;
  }
}

function requireTrusted(
  delivery: readonly DeliveryRecord[],
  type: string,
  required: boolean,
): void {
  if (
    required &&
    !delivery.some((r) => r.type === type && r.trusted && r.onTarget)
  ) {
    throw new StopError(
      "delivery_not_verified",
      "dispatched",
      `no trusted ${type} on target, saw ${describe(delivery)}`,
    );
  }
}

async function waitUntil(
  ctx: ActionContext,
  reason: StopReason,
  check: () => Promise<boolean>,
): Promise<void> {
  for (;;) {
    if (await check()) return;
    if (Date.now() >= ctx.deadline)
      throw new StopError(reason, "dispatched", "deadline reached");
    await delay(ctx.pollIntervalMs, ctx.signal);
  }
}

async function outcomeOf(promise: Promise<void>): Promise<string> {
  try {
    await promise;
    return "sent";
  } catch (error) {
    return error instanceof StopError ? error.reason : "failed";
  }
}

function describe(records: readonly DeliveryRecord[]): string {
  return records.length === 0
    ? "no events"
    : records
        .map(
          (r) =>
            `${r.type}${r.trusted ? "" : "(untrusted)"}${r.onTarget ? "" : "(elsewhere)"}`,
        )
        .join(",");
}

export interface SelectState {
  selectedIndex: number;
  /** In DOM order; `disabled` includes options inside a disabled optgroup. */
  options: { label: string; disabled: boolean }[];
}

export interface SelectPlan {
  targetIndex: number;
  presses: number;
  key: "ArrowDown" | "ArrowUp";
}

/**
 * Arrow presses from the current option to the one with `label`, counting only enabled options
 * (the browser skips disabled ones). Stops rather than choosing when the label is not unique.
 */
export function planSelectKeys(
  state: SelectState,
  label: string | ((label: string) => boolean),
): SelectPlan {
  const matchesLabel =
    typeof label === "string"
      ? (candidate: string): boolean => candidate === label
      : label;
  const matches = state.options.flatMap((option, index) =>
    matchesLabel(option.label) ? [index] : [],
  );
  const [targetIndex, ...others] = matches;
  if (targetIndex === undefined)
    throw new StopError("target_not_found", "none", "option not found");
  if (others.length > 0)
    throw new StopError(
      "ambiguous_target",
      "none",
      `${String(matches.length)} options share the label`,
    );
  if (state.options[targetIndex]?.disabled === true)
    throw new StopError("target_disabled", "none", "option is disabled");
  const from = state.selectedIndex;
  const between =
    targetIndex > from
      ? state.options.slice(from + 1, targetIndex + 1)
      : state.options.slice(targetIndex, from);
  return {
    targetIndex,
    presses: between.filter((option) => !option.disabled).length,
    key: targetIndex > from ? "ArrowDown" : "ArrowUp",
  };
}

function parseSelectState(value: unknown): SelectState {
  if (value === null)
    throw new StopError("unsupported_target", "none", "not a single-select");
  if (
    isRecord(value) &&
    typeof value.selectedIndex === "number" &&
    Array.isArray(value.options)
  ) {
    const options = value.options.filter(
      (o): o is SelectState["options"][number] =>
        isRecord(o) &&
        typeof o.label === "string" &&
        typeof o.disabled === "boolean",
    );
    if (options.length === value.options.length)
      return { selectedIndex: value.selectedIndex, options };
  }
  throw new StopError("cdp_command_failed", "none", "malformed select state");
}

// ---- Page functions (run in the isolated world; must be self-contained) ----

interface ProbeHandle {
  read(): DeliveryRecord[];
  remove(): void;
}

function installDeliveryProbe(
  this: Element,
  types: string[],
  ttlMs: number,
): ProbeHandle {
  const records: DeliveryRecord[] = [];
  const showMeOnceDeliveryProbe = (event: Event): void => {
    const node = event.target;
    records.push({
      type: event.type,
      trusted: event.isTrusted,
      onTarget: node instanceof Node && (node === this || this.contains(node)),
    });
  };
  const remove = (): void => {
    clearTimeout(expiry);
    for (const type of types)
      window.removeEventListener(type, showMeOnceDeliveryProbe, {
        capture: true,
      });
  };
  const expiry = setTimeout(remove, ttlMs);
  for (const type of types)
    window.addEventListener(type, showMeOnceDeliveryProbe, { capture: true });
  return { read: () => records.slice(), remove };
}

function readDeliveryProbe(this: ProbeHandle): DeliveryRecord[] {
  return this.read();
}

function removeDeliveryProbe(this: ProbeHandle): void {
  this.remove();
}

function editableValueLength(this: Element): number | null {
  return this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement
    ? this.value.length
    : null;
}

function isFocused(this: Element): boolean {
  return document.activeElement === this;
}

function isConnected(this: Element): boolean {
  return this.isConnected;
}

function isFullySelected(
  this: HTMLInputElement | HTMLTextAreaElement,
): boolean {
  return this.selectionStart === 0 && this.selectionEnd === this.value.length;
}

function valueEquals(
  this: HTMLInputElement | HTMLTextAreaElement,
  expected: string,
): boolean {
  return this.value === expected;
}

function checkedState(this: Element): boolean | null {
  return this instanceof HTMLInputElement &&
    (this.type === "checkbox" || this.type === "radio")
    ? this.checked
    : null;
}

function checkedEquals(this: HTMLInputElement, expected: boolean): boolean {
  return this.checked === expected;
}

/** `:disabled` also matches options inside a disabled optgroup, unlike `option.disabled`. */
function describeSelect(this: Element): SelectState | null {
  if (!(this instanceof HTMLSelectElement) || this.multiple || this.size > 1)
    return null;
  return {
    selectedIndex: this.selectedIndex,
    options: Array.from(this.options, (option) => ({
      label: option.label,
      disabled: option.matches(":disabled"),
    })),
  };
}

function selectedIndexEquals(this: HTMLSelectElement, index: number): boolean {
  return this.selectedIndex === index;
}

function matchesExpectation(
  selector: string,
  property: "textContent" | "value" | "checked",
  expected: string | boolean,
): boolean {
  const element = document.querySelector(selector);
  if (element === null) return false;
  if (property === "textContent") return element.textContent === expected;
  if (property === "checked")
    return element instanceof HTMLInputElement && element.checked === expected;
  return (
    (element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement) &&
    element.value === expected
  );
}
