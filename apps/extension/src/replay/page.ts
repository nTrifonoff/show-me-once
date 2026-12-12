import {
  clipScreened,
  limits,
  matchTemplate,
  screenText,
  screenTypedUrl,
  type Fingerprint,
  type TemplateMatch,
  type TypedValue,
} from "@show-me-once/shared";
import {
  identityOf,
  isSensitiveField,
  roleOf,
  type Identity,
} from "../page/semantics.js";
import { pageEffects } from "./page-effects.js";

/**
 * Replay helpers evaluated by the service worker into its private CDP isolated world (never into
 * the page's own world, and never as a content script). Uses the same semantics code as the
 * recorder, so both sides compute names and context identically. Run values arrive as call
 * arguments and are compared as text only; nothing here builds selectors or code from them.
 */

export interface ResolveSpec {
  target: Fingerprint;
  /** Run values of the inputs filled up to this step, by input id. */
  values: [string, string][];
  /** The same values as recording screened with them (for URL attributes). */
  typed: TypedValue[];
}

export interface Resolution {
  /** Elements matching every recorded identity field, context included (hidden ones too). */
  elements: Element[];
  /** Elements matching role, tag, type, name and attributes, before context. */
  identity: number;
  tooMany: boolean;
  /** Some element matching role, name and attributes is sensitive. */
  sensitive: boolean;
}

/** Above this many elements with the recorded tag, identity is not established. */
const maxCandidates = 20_000;

const accepts = (result: TemplateMatch): boolean => result !== "mismatch";

function textMatches(
  template: string,
  current: string,
  values: ReadonlyMap<string, string>,
  limit: number,
): boolean {
  return accepts(
    matchTemplate(template, current, values, {
      prefix: current.length >= limit - 1 || template.endsWith("…"),
    }),
  );
}

function nullableMatches(
  template: string | null,
  current: string | null,
  values: ReadonlyMap<string, string>,
  limit: number = limits.text,
): boolean {
  if (template === null || current === null) return template === current;
  return textMatches(template, current, values, limit);
}

function attributesMatch(
  recorded: Fingerprint["attributes"],
  current: Identity["attributes"],
  values: ReadonlyMap<string, string>,
  typed: readonly TypedValue[],
): boolean {
  for (const key of [
    "id",
    "name",
    "testId",
    "placeholder",
    "autocomplete",
  ] as const) {
    const template = recorded[key];
    if (template === undefined) continue;
    const value = current[key];
    if (
      value === undefined ||
      !textMatches(template, value, values, limits.text)
    )
      return false;
  }
  if (recorded.href !== undefined) {
    if (current.href === undefined) return false;
    const screened = clipScreened(
      screenTypedUrl(current.href, typed).url,
      limits.url,
    );
    if (screened !== recorded.href) return false;
  }
  return true;
}

function contextMatches(
  recorded: Fingerprint["context"],
  current: Identity["context"],
  values: ReadonlyMap<string, string>,
): boolean {
  const { form, landmark } = recorded;
  if ((form === null) !== (current.form === null)) return false;
  if (form !== null && current.form !== null) {
    if (
      !nullableMatches(form.id, current.form.id, values) ||
      !nullableMatches(form.name, current.form.name, values) ||
      !nullableMatches(form.label, current.form.label, values)
    )
      return false;
  }
  if ((landmark === null) !== (current.landmark === null)) return false;
  if (
    landmark !== null &&
    current.landmark !== null &&
    (landmark.role !== current.landmark.role ||
      !textMatches(landmark.name, current.landmark.name, values, limits.text))
  )
    return false;
  if (!nullableMatches(recorded.section, current.section, values)) return false;
  // Recording cut container text at 80 characters; longer text is compared as a prefix.
  return nullableMatches(recorded.container, current.container, values, 80);
}

/**
 * Every element whose identity matches the recorded fingerprint. No ordinal, coordinate, selector
 * or first-match rule: the caller requires exactly one, and hidden or disabled elements count.
 */
function resolve(spec: ResolveSpec): Resolution {
  const { target } = spec;
  const values = new Map(spec.values);
  const all = document.getElementsByTagName(target.tag);
  if (target.tag === "unknown" || all.length > maxCandidates)
    return { elements: [], identity: 0, tooMany: true, sensitive: false };
  const elements: Element[] = [];
  let identity = 0;
  let sensitive = false;
  for (const element of Array.from(all)) {
    if (roleOf(element) !== target.role) continue;
    const current = identityOf(element, Number.POSITIVE_INFINITY);
    if (current.type !== target.type) continue;
    if (!textMatches(target.name, current.name, values, limits.text)) continue;
    if (
      !attributesMatch(
        target.attributes,
        current.attributes,
        values,
        spec.typed,
      )
    )
      continue;
    identity += 1;
    if (isSensitiveField(element)) sensitive = true;
    if (contextMatches(target.context, current.context, values))
      elements.push(element);
  }
  return { elements, identity, tooMany: false, sensitive };
}

/**
 * Structured arguments arrive as JSON text: chrome.debugger drops null members of object arguments,
 * and a recorded null (no container, no form label) is evidence that must survive exactly.
 */
function resolveJson(json: string): Resolution {
  return resolve(JSON.parse(json) as ResolveSpec);
}

/** Normalizes page text exactly as recording does before typed values are replaced. */
function screen(text: string): string {
  return screenText(text);
}

const api = {
  version: 1,
  resolve: resolveJson,
  isSensitive: (element: Element): boolean => isSensitiveField(element),
  screen,
  ...pageEffects,
};

export type ReplayPageApi = typeof api;

(globalThis as { __showMeOnceReplay?: ReplayPageApi }).__showMeOnceReplay = api;
