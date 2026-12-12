import type { TextScope } from "@show-me-once/shared";
import { measure } from "../content/measure.js";
import { exactTextElements, findScopes, readState } from "../page/effects.js";

/**
 * Effect observations for replay verification, evaluated in the isolated world. They return
 * counts and booleans only; no page text or value leaves the page this way.
 */

export interface TextCount {
  /** Elements matching the recorded scope description. */
  scopes: number;
  /** Elements whose whole text is the value inside the one scope; null when not established. */
  count: number | null;
}

/** `scopeJson`: the recorded TextScope as JSON (nulls survive; see resolveJson in page.ts). */
function textCount(
  scopeJson: string,
  values: [string, string][],
  inputId: string,
): TextCount {
  const scope = JSON.parse(scopeJson) as TextScope;
  const map = new Map(values);
  const value = map.get(inputId);
  const scopes = findScopes(scope, map);
  const [only] = scopes;
  if (value === undefined || scopes.length > 1)
    return { scopes: scopes.length, count: null };
  if (only === undefined) return { scopes: 0, count: 0 };
  const found = exactTextElements(only, value);
  return { scopes: 1, count: found === undefined ? null : found.length };
}

/** True when the element is a text field whose value is empty. */
function fieldEmpty(element: Element): boolean | null {
  return element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
    ? element.value === ""
    : null;
}

export const pageEffects = {
  textCount,
  fieldEmpty,
  readState,
  measure,
};
