import {
  matchTemplate,
  screenText,
  valueForms,
  type TextScope,
} from "@show-me-once/shared";
import { isStableToken, sectionOf, textOf } from "./semantics.js";

/**
 * Text evidence shared by the recorder and replay: an element whose whole text is a typed value,
 * and the list, table or landmark it appeared in. Exact text only (case-insensitive, whitespace
 * normalized), so a longer sentence that merely contains the value is not evidence.
 */

const scopeSelector = [
  "ul",
  "ol",
  "table",
  "dl",
  "main",
  "form",
  "section",
  "article",
  "aside",
  "nav",
  "dialog",
  "[role=list]",
  "[role=listbox]",
  "[role=table]",
  "[role=grid]",
  "[role=tree]",
  "[role=log]",
  "[role=feed]",
  "[role=status]",
  "[role=alert]",
  "[role=region]",
  "[role=main]",
  "[role=dialog]",
].join(",");

const maxTextNodes = 20_000;
const maxAncestors = 4;

const explicitRole = (element: Element): string | null => {
  const role = element
    .getAttribute("role")
    ?.trim()
    .split(/\s+/)[0]
    ?.toLowerCase();
  return role !== undefined && /^[a-z]{1,40}$/.test(role) ? role : null;
};

const screenedOrNull = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const screened = screenText(value);
  return screened === "" ? null : screened;
};

function labelOf(element: Element): string | null {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy !== null) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => {
        const referenced =
          id === "" ? null : element.ownerDocument.getElementById(id);
        return referenced === null ? "" : textOf(referenced);
      })
      .join(" ")
      .trim();
    if (text !== "") return screenedOrNull(text);
  }
  return screenedOrNull(element.getAttribute("aria-label"));
}

function testIdOf(element: Element): string | null {
  for (const attribute of [
    "data-testid",
    "data-test",
    "data-test-id",
    "data-cy",
    "data-qa",
  ]) {
    const value = element.getAttribute(attribute);
    if (value !== null && value !== "") return screenText(value, 100);
  }
  return null;
}

/** Structural description of the scope around `element`; null when there is none. */
export function scopeOf(element: Element): TextScope | null {
  const scope = element.parentElement?.closest(scopeSelector);
  if (scope === null || scope === undefined) return null;
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(scope.localName)) return null;
  const classes = Array.from(scope.classList)
    .filter((name) => /^[A-Za-z][\w-]{0,59}$/.test(name) && isStableToken(name))
    .slice(0, 3)
    .map((name) => screenText(name, 60));
  return {
    tag: scope.localName,
    role: explicitRole(scope),
    id: isStableToken(scope.id) ? screenText(scope.id, 100) : null,
    testId: testIdOf(scope),
    classes,
    label: labelOf(scope),
    section: screenedOrNull(sectionOf(scope)),
  };
}

const fieldMatches = (
  template: string | null,
  current: string | null,
  values: ReadonlyMap<string, string>,
): boolean =>
  template === null || current === null
    ? template === current
    : matchTemplate(template, current, values) !== "mismatch";

/** Every element matching the scope description exactly (no selector built from page data). */
export function findScopes(
  scope: TextScope,
  values: ReadonlyMap<string, string>,
): Element[] {
  return Array.from(document.getElementsByTagName(scope.tag)).filter(
    (element) =>
      explicitRole(element) === scope.role &&
      scope.classes.every((name) => element.classList.contains(name)) &&
      fieldMatches(
        scope.id,
        isStableToken(element.id) ? screenText(element.id, 100) : null,
        values,
      ) &&
      fieldMatches(scope.testId, testIdOf(element), values) &&
      fieldMatches(scope.label, labelOf(element), values) &&
      fieldMatches(scope.section, screenedOrNull(sectionOf(element)), values),
  );
}

/**
 * Innermost elements under `root` whose whole text equals a form of `value`. Bounded; returns
 * undefined when the bound is reached (the evidence is then not established).
 */
export function exactTextElements(
  root: Node,
  value: string,
): Element[] | undefined {
  const forms = valueForms(value).map((form) =>
    form.replace(/\s+/g, " ").toLowerCase(),
  );
  if (forms.length === 0) return [];
  const found = new Set<Element>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let visited = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    visited += 1;
    if (visited > maxTextNodes) return undefined;
    const text = (node.textContent ?? "").replace(/\s+/g, " ").toLowerCase();
    if (!forms.some((form) => text.includes(form))) continue;
    let element = node.parentElement;
    for (let depth = 0; element !== null && depth < maxAncestors; depth += 1) {
      if (forms.includes(textOf(element).toLowerCase())) {
        found.add(element);
        break;
      }
      if (element === root) break;
      element = element.parentElement;
    }
  }
  return [...found];
}

/** Recorded aria/open state of an element, as the recorder reads it. */
export const stateProperties = [
  "aria-expanded",
  "aria-pressed",
  "aria-selected",
  "aria-checked",
  "open",
] as const;

export function readState(element: Element, property: string): string | null {
  const value = element.getAttribute(property);
  return value === null ? null : value.slice(0, 20);
}
