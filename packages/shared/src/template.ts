import { typedPlaceholder, valueForms } from "./typed.js";

/**
 * Matching recorded page text against current page text at replay. Recorded text is a template:
 * literal text plus `{{in_…}}` references to inputs (recording replaced typed values with them).
 * A reference matches only a form of the run's value for that input (case-insensitively, as
 * recording matched it), at the same place; literal text must match exactly. A reference whose
 * value is missing or empty matches nothing: it never acts as a wildcard. Values are compared as
 * text only; they never become patterns or selectors.
 */

export type TemplateMatch =
  /** The template matches the text. */
  | "match"
  | "mismatch"
  /** The template holds `[typed]` (text not attributable to one input): it is not evidence. */
  | "unknown";

const referencePattern = /\{\{(in_[A-Za-z0-9-]{8,40})\}\}/g;

type Token = { literal: string } | { inputId: string };

function tokenize(template: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  for (const match of template.matchAll(referencePattern)) {
    if (match.index > at)
      tokens.push({ literal: template.slice(at, match.index) });
    if (match[1] !== undefined) tokens.push({ inputId: match[1] });
    at = match.index + match[0].length;
  }
  if (at < template.length) tokens.push({ literal: template.slice(at) });
  return tokens;
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/**
 * `text` is the current page text after the same screening recording applied before replacing
 * typed values (normalized whitespace, secret-like runs replaced). With `prefix`, the template may
 * match the start of a longer text (recorded text was clipped).
 */
export function matchTemplate(
  template: string,
  text: string,
  values: ReadonlyMap<string, string>,
  options: { prefix?: boolean } = {},
): TemplateMatch {
  if (template.includes(typedPlaceholder)) return "unknown";
  // Recording rewrote "{{" in page text so it could not forge a reference; do the same here.
  const source = text.replaceAll("{{", "{ {");
  const prefix = options.prefix === true;
  // A clipped template ends where the recorded text was cut; the current text may be cut elsewhere.
  const tokens = tokenize(
    prefix && template.endsWith("…") ? template.slice(0, -1) : template,
  );

  const matchFrom = (
    index: number,
    at: number,
    budget: { steps: number },
  ): boolean => {
    budget.steps -= 1;
    if (budget.steps < 0) return false;
    const token = tokens[index];
    if (token === undefined) return prefix || at === source.length;
    if ("literal" in token)
      return (
        source.startsWith(token.literal, at) &&
        matchFrom(index + 1, at + token.literal.length, budget)
      );
    const value = values.get(token.inputId);
    if (value === undefined) return false;
    for (const form of valueForms(value)) {
      const candidate = source.slice(at, at + form.length);
      if (candidate.length !== form.length) continue;
      if (candidate.toLowerCase() !== form.toLowerCase()) continue;
      if (
        form.length < 3 &&
        (isWordChar(source[at - 1]) || isWordChar(source[at + form.length]))
      )
        continue;
      if (matchFrom(index + 1, at + form.length, budget)) return true;
    }
    return false;
  };
  return matchFrom(0, 0, { steps: 10_000 }) ? "match" : "mismatch";
}

/** Recorded text at or near its length limit was clipped: match it as a prefix. */
export function clippedAt(template: string, limit: number): boolean {
  return template.length >= limit - 12 || template.endsWith("…");
}
