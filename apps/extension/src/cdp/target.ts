import {
  callForBoolean,
  callForHandle,
  callForValue,
  isRecord,
} from "./protocol.js";
import type { CdpSession } from "./session.js";
import { StopError, delay, escalate, type StopReason } from "./stop.js";

/** Spike locator: CSS selector plus optional exact accessible-ish name. Not the production locator engine. */
export interface Locator {
  selector: string;
  name?: string;
}

export interface CandidateInfo {
  visible: boolean;
  disabled: boolean;
  sensitive: boolean;
}

export type Classification =
  | { kind: "ready" }
  | { kind: "wait"; reason: StopReason }
  | { kind: "stop"; reason: StopReason };

export interface Point {
  x: number;
  y: number;
}

export interface Viewport {
  width: number;
  height: number;
}

/** An 8-number content quad (x1,y1 … x4,y4) in CSS pixels relative to the layout viewport. */
export type Quad = readonly number[];

export interface PreparedTarget {
  objectId: string;
  point: Point;
}

export interface TargetContext {
  session: CdpSession;
  contextId: number;
  signal: AbortSignal;
  /** Absolute Date.now() deadline for the current step. */
  deadline: number;
  pollIntervalMs: number;
}

/**
 * Identity first, interactability second: every locator match counts toward ambiguity, even hidden or
 * disabled ones. Non-ready states that may resolve on their own (loading, redraw) are "wait"; the caller
 * stops with the last reason when the deadline passes.
 */
export function classifyCandidates(
  candidates: readonly CandidateInfo[],
): Classification {
  if (candidates.some((candidate) => candidate.sensitive))
    return { kind: "stop", reason: "sensitive_target" };
  const [only, ...rest] = candidates;
  if (only === undefined) return { kind: "wait", reason: "target_not_found" };
  if (rest.length > 0) return { kind: "wait", reason: "ambiguous_target" };
  if (!only.visible) return { kind: "wait", reason: "target_hidden" };
  if (only.disabled) return { kind: "wait", reason: "target_disabled" };
  return { kind: "ready" };
}

export function sameQuads(
  a: readonly Quad[],
  b: readonly Quad[],
  tolerance = 0.5,
): boolean {
  return (
    a.length === b.length &&
    a.every((quad, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        quad.length === other.length &&
        quad.every((v, j) => Math.abs(v - (other[j] ?? NaN)) <= tolerance)
      );
    })
  );
}

/** Center of the quad's bounding box clipped to the viewport, rounded to integer CSS pixels. */
export function clippedCenter(
  quad: Quad,
  viewport: Viewport,
): Point | undefined {
  const xs = quad.filter((_, i) => i % 2 === 0);
  const ys = quad.filter((_, i) => i % 2 === 1);
  const left = Math.max(0, Math.min(...xs));
  const right = Math.min(viewport.width, Math.max(...xs));
  const top = Math.max(0, Math.min(...ys));
  const bottom = Math.min(viewport.height, Math.max(...ys));
  if (right - left < 1 || bottom - top < 1) return undefined;
  return {
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2),
  };
}

/**
 * Polls until exactly one interactable, stable, unobstructed match exists, or the deadline passes.
 * Geometry and hit-test are recomputed on every attempt, immediately before returning.
 */
export async function prepareTarget(
  ctx: TargetContext,
  locator: Locator,
): Promise<PreparedTarget> {
  const progress = { scrolled: false };
  try {
    for (;;) {
      const outcome = await inspectOnce(ctx, locator, progress);
      if (outcome.kind === "ready") return outcome.target;
      if (outcome.kind === "stop") throw new StopError(outcome.reason);
      if (Date.now() >= ctx.deadline)
        throw new StopError(outcome.reason, "none", "deadline reached");
      await delay(ctx.pollIntervalMs, ctx.signal);
    }
  } catch (error) {
    throw progress.scrolled ? escalate(error, "preparatory") : error;
  }
}

type Inspection =
  | { kind: "ready"; target: PreparedTarget }
  | { kind: "wait" | "stop"; reason: StopReason };

async function inspectOnce(
  ctx: TargetContext,
  locator: Locator,
  progress: { scrolled: boolean },
): Promise<Inspection> {
  const { session } = ctx;
  const list = await callForHandle(
    session,
    { executionContextId: ctx.contextId },
    findCandidates,
    [{ value: locator.selector }, { value: locator.name ?? null }],
  );
  if (list === undefined)
    throw new StopError("cdp_command_failed", "none", "candidate list missing");
  const classification = classifyCandidates(
    parseCandidates(
      await callForValue(session, { objectId: list }, describeCandidates),
    ),
  );
  if (classification.kind !== "ready") return classification;

  const objectId = await callForHandle(
    session,
    { objectId: list },
    firstElement,
  );
  if (objectId === undefined)
    return { kind: "wait", reason: "target_not_found" };
  progress.scrolled = true;
  await session.query("DOM.scrollIntoViewIfNeeded", { objectId });
  // Three samples: two can coincide at the turning point of an oscillating animation (observed).
  // Stable geometry does not mean the application finished loading; verification covers that.
  const samples: (Quad[] | undefined)[] = [];
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) await delay(ctx.pollIntervalMs, ctx.signal);
    samples.push(await contentQuads(session, objectId));
  }
  const [first, ...rest] = samples;
  const quad = first?.[0];
  if (first === undefined || quad === undefined)
    return { kind: "wait", reason: "target_hidden" };
  if (!rest.every((sample) => sample !== undefined && sameQuads(first, sample)))
    return { kind: "wait", reason: "target_moving" };
  const point = clippedCenter(quad, await layoutViewport(session));
  if (point === undefined)
    return { kind: "wait", reason: "target_outside_viewport" };
  if (!(await hitTestContains(ctx, objectId, point)))
    return { kind: "wait", reason: "target_obstructed" };
  return { kind: "ready", target: { objectId, point } };
}

/**
 * True when the topmost node at the viewport point (as Chrome hit-tests it) is the target or inside it.
 * DOM.getNodeForLocation takes document coordinates (observed in Chromium 159), unlike content quads and
 * Input events, so the current scroll offset is read immediately before the hit-test.
 */
export async function hitTestContains(
  ctx: TargetContext,
  objectId: string,
  point: Point,
): Promise<boolean> {
  const { session } = ctx;
  const viewport = await layoutViewport(session);
  let hit: unknown;
  try {
    hit = await session.query("DOM.getNodeForLocation", {
      x: point.x + viewport.pageX,
      y: point.y + viewport.pageY,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    });
  } catch (error) {
    // "No node found at given location" means nothing is hit there, not a protocol failure.
    if (error instanceof StopError && error.reason === "cdp_command_failed")
      return false;
    throw error;
  }
  const backendNodeId = isRecord(hit) ? hit.backendNodeId : undefined;
  if (typeof backendNodeId !== "number") return false;
  const resolved = await session.query("DOM.resolveNode", {
    backendNodeId,
    executionContextId: ctx.contextId,
    objectGroup: session.objectGroup,
  });
  const hitObjectId =
    isRecord(resolved) && isRecord(resolved.object)
      ? resolved.object.objectId
      : undefined;
  if (typeof hitObjectId !== "string") return false;
  return callForBoolean(session, { objectId }, containsNode, [
    { objectId: hitObjectId },
  ]);
}

async function contentQuads(
  session: CdpSession,
  objectId: string,
): Promise<Quad[] | undefined> {
  try {
    const response = await session.query("DOM.getContentQuads", { objectId });
    const quads = isRecord(response) ? response.quads : undefined;
    if (!Array.isArray(quads)) return undefined;
    return quads.filter(
      (quad): quad is number[] =>
        Array.isArray(quad) &&
        quad.length === 8 &&
        quad.every((v) => typeof v === "number"),
    );
  } catch (error) {
    // Chrome reports unrendered nodes as a command error; treat as not yet visible.
    if (error instanceof StopError && error.reason === "cdp_command_failed")
      return undefined;
    throw error;
  }
}

async function layoutViewport(
  session: CdpSession,
): Promise<Viewport & { pageX: number; pageY: number }> {
  const metrics = await session.query("Page.getLayoutMetrics");
  const viewport = isRecord(metrics) ? metrics.cssLayoutViewport : undefined;
  if (
    isRecord(viewport) &&
    typeof viewport.clientWidth === "number" &&
    typeof viewport.clientHeight === "number" &&
    typeof viewport.pageX === "number" &&
    typeof viewport.pageY === "number"
  ) {
    return {
      width: viewport.clientWidth,
      height: viewport.clientHeight,
      pageX: viewport.pageX,
      pageY: viewport.pageY,
    };
  }
  throw new StopError("cdp_command_failed", "none", "layout viewport missing");
}

/** Re-classifies one already resolved element with the same rules used during resolution. */
export async function describeElement(
  session: CdpSession,
  objectId: string,
): Promise<CandidateInfo> {
  const list = await callForHandle(session, { objectId }, asList);
  if (list === undefined)
    throw new StopError("cdp_command_failed", "none", "element list missing");
  const [info] = parseCandidates(
    await callForValue(session, { objectId: list }, describeCandidates),
  );
  if (info === undefined)
    throw new StopError(
      "cdp_command_failed",
      "none",
      "element description missing",
    );
  return info;
}

function parseCandidates(value: unknown): CandidateInfo[] {
  if (!Array.isArray(value))
    throw new StopError(
      "cdp_command_failed",
      "none",
      "candidate description missing",
    );
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.visible !== "boolean" ||
      typeof item.disabled !== "boolean" ||
      typeof item.sensitive !== "boolean"
    ) {
      throw new StopError(
        "cdp_command_failed",
        "none",
        "malformed candidate description",
      );
    }
    return {
      visible: item.visible,
      disabled: item.disabled,
      sensitive: item.sensitive,
    };
  });
}

// ---- Page functions (run in the isolated world; must be self-contained) ----

function findCandidates(selector: string, name: string | null): Element[] {
  const accessibleName = (element: Element): string => {
    const labelled =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement
        ? element.labels?.[0]?.textContent
        : undefined;
    return (
      element.getAttribute("aria-label") ??
      labelled ??
      element.textContent
    )
      .replace(/\s+/g, " ")
      .trim();
  };
  return Array.from(document.querySelectorAll(selector)).filter(
    (element) => name === null || accessibleName(element) === name,
  );
}

function describeCandidates(this: Element[]): CandidateInfo[] {
  const sensitiveName =
    /pass(word)?|otp|one.?time|secret|token|cvv|cvc|card.?number|security.?code/i;
  return this.map((element) => {
    const rect = element.getBoundingClientRect();
    const autocomplete = element.getAttribute("autocomplete") ?? "";
    const sensitive =
      (element instanceof HTMLInputElement && element.type === "password") ||
      /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/.test(
        autocomplete,
      ) ||
      sensitiveName.test(`${element.id} ${element.getAttribute("name") ?? ""}`);
    return {
      visible:
        element.checkVisibility({ visibilityProperty: true }) &&
        rect.width > 0 &&
        rect.height > 0,
      disabled:
        element.matches(":disabled") ||
        element.getAttribute("aria-disabled") === "true",
      sensitive,
    };
  });
}

function asList(this: Element): Element[] {
  return [this];
}

function firstElement(this: Element[]): Element | undefined {
  return this[0];
}

function containsNode(this: Node, other: Node): boolean {
  return this === other || this.contains(other);
}
