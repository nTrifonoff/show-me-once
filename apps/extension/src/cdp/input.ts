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
  hitTestContains,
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
): Promise<{
  objectId: string;
  delivery: DeliveryRecord[];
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
        // The hover can synchronously redraw the page; re-check before the press.
        if (!(await hitTestContains(ctx, target.objectId, target.point))) {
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
        const delivery = await readProbe(ctx, probe);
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
        return { objectId: target.objectId, delivery, replacements };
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
    if (!(await callForBoolean(ctx.session, target, isFocused))) {
      throw new StopError(
        "delivery_not_verified",
        "dispatched",
        "target did not receive focus",
      );
    }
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
      if (text === "") {
        if (length > 0)
          await keyGesture(ctx, namedKey("Backspace", "Backspace", 8));
      } else if (method === "insertText") {
        await ctx.session.input("Input.insertText", { text });
      } else {
        for (const character of text)
          await keyGesture(ctx, characterKey(character));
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

/** Sets a native checkbox/radio to the requested state with a trusted click; no input if already there. */
export async function setChecked(
  ctx: ActionContext,
  locator: Locator,
  checked: boolean,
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
  const { objectId, delivery, replacements } = await click(ctx, locator, [
    "change",
  ]);
  try {
    await waitUntil(ctx, "effect_not_verified", () =>
      callForBoolean(ctx.session, { objectId }, checkedEquals, [
        { value: checked },
      ]),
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
  optionLabel: string,
): Promise<ActionEvidence> {
  const { objectId } = await prepareTarget(ctx, locator);
  let state: DispatchState = "preparatory";
  try {
    const target = { objectId };
    const plan = parseSelectPlan(
      await callForValue(ctx.session, target, planSelectKeys, [
        { value: optionLabel },
      ]),
    );
    if (plan.presses === 0) return { delivery: [], alreadyInState: true };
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
        callForBoolean(ctx.session, target, selectedLabelEquals, [
          { value: optionLabel },
        ]),
      );
      const delivery = await readProbe(ctx, probe);
      requireTrusted(delivery, "change", true);
      return { delivery };
    } finally {
      await removeProbe(ctx, probe);
    }
  } catch (error) {
    throw escalate(error, state);
  }
}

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
async function gesture(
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

interface SelectPlan {
  presses: number;
  key: "ArrowDown" | "ArrowUp";
}

function parseSelectPlan(value: unknown): SelectPlan {
  if (value === "unsupported")
    throw new StopError(
      "unsupported_target",
      "preparatory",
      "not a single-select",
    );
  if (value === "missing")
    throw new StopError("target_not_found", "preparatory", "option not found");
  if (value === "disabled")
    throw new StopError("target_disabled", "preparatory", "option is disabled");
  if (
    isRecord(value) &&
    typeof value.presses === "number" &&
    (value.key === "ArrowDown" || value.key === "ArrowUp")
  ) {
    return { presses: value.presses, key: value.key };
  }
  throw new StopError(
    "cdp_command_failed",
    "preparatory",
    "malformed select plan",
  );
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

/** Counts enabled options between the current and requested option, in arrow-key order. */
function planSelectKeys(this: Element, label: string): SelectPlan | string {
  if (!(this instanceof HTMLSelectElement) || this.multiple || this.size > 1)
    return "unsupported";
  const options = Array.from(this.options);
  const targetIndex = options.findIndex((option) => option.label === label);
  if (targetIndex < 0) return "missing";
  if (options[targetIndex]?.disabled === true) return "disabled";
  const from = this.selectedIndex;
  const between =
    targetIndex > from
      ? options.slice(from + 1, targetIndex + 1)
      : options.slice(targetIndex, from);
  return {
    presses: between.filter((option) => !option.disabled).length,
    key: targetIndex > from ? "ArrowDown" : "ArrowUp",
  };
}

function selectedLabelEquals(this: HTMLSelectElement, label: string): boolean {
  return this.selectedOptions[0]?.label === label;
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
