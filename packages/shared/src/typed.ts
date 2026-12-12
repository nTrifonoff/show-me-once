import type { Span } from "./sanitize.js";

/**
 * Values the user typed during a recording exist only in memory while recording: in the recorded
 * page and in the service worker, never in storage, recordings, messages to the panel or logs.
 * These helpers find them in page-derived text and URLs so that nothing persisted repeats them.
 * Matching is literal (case-insensitive where possible); transformed echoes (truncated, reformatted,
 * translated) are not recognized.
 */

/** Below this length a value is matched only as a whole token, never inside a word. */
export const minSubstringLength = 3;

/** Replaces typed text that cannot be attributed to exactly one input. */
export const typedPlaceholder = "[typed]";

/** Reference to the value of one input, resolved with the run's value at replay (M2). */
export const inputReference = (inputId: string): string => `{{${inputId}}}`;
const inputReferencePattern = /\{\{(in_[A-Za-z0-9-]{8,40})\}\}/g;

/** Input ids referenced by `{{in_…}}` in a persisted string. */
export function referencedInputs(text: string): string[] {
  return [...text.matchAll(inputReferencePattern)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
}

export interface TypedValue {
  readonly value: string;
  /** The input it was typed into; null when unknown or shared by several inputs. */
  readonly inputId: string | null;
}

/** The forms of a typed value that are looked for: the trimmed value and each non-empty line. */
export function valueForms(value: string): string[] {
  const forms = new Set<string>();
  const trimmed = value.trim();
  if (trimmed !== "") forms.add(trimmed);
  for (const line of value.split(/\r?\n/)) {
    const form = line.trim();
    if (form !== "") forms.add(form);
  }
  return [...forms];
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Every occurrence of `needle` in `haystack`; short needles only as whole tokens. */
function occurrences(haystack: string, needle: string): Span[] {
  const spans: Span[] = [];
  if (needle === "") return spans;
  const whole = needle.length < minSubstringLength;
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    const end = at + needle.length;
    if (whole && (isWordChar(haystack[at - 1]) || isWordChar(haystack[end])))
      continue;
    spans.push([at, end]);
  }
  return spans;
}

/** [start, end) spans of `text` containing any form, case-insensitively where offsets allow. */
export function findValueSpans(text: string, forms: readonly string[]): Span[] {
  const lower = text.toLowerCase();
  const spans: Span[] = [];
  for (const form of forms) {
    const needle = form.toLowerCase();
    // Lower-casing can change length for some characters; then match exactly to keep offsets valid.
    const caseless =
      lower.length === text.length && needle.length === form.length;
    spans.push(
      ...occurrences(caseless ? lower : text, caseless ? needle : form),
    );
  }
  return spans;
}

/**
 * [start, end) spans of `text` that render a form, for screenshot redaction where `text` joins
 * adjacent text nodes: case-insensitive, any whitespace run in a form matches any run of
 * whitespace or none in the text (text split across elements often loses or gains spaces), and
 * short forms only as whole tokens. Broader than `findValueSpans` on purpose: it may cover more,
 * never less. The form is escaped; it is never treated as a pattern.
 */
export function findRenderedValueSpans(
  text: string,
  forms: readonly string[],
): Span[] {
  const spans: Span[] = [];
  for (const form of forms) {
    const words = form
      .trim()
      .split(/\s+/u)
      .filter((word) => word !== "");
    if (words.length === 0) continue;
    const body = words.map(escapePattern).join("\\s*");
    const whole = words.join(" ").length < minSubstringLength;
    const pattern = new RegExp(
      whole ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body,
      "giu",
    );
    for (const match of text.matchAll(pattern))
      if (match[0] !== "")
        spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

const escapePattern = (text: string): string =>
  // Syntax characters only: in a "u" pattern, escaping anything else is an error.
  text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");

const replacementFor = (inputIds: Set<string | null>): string => {
  const [only] = inputIds;
  return inputIds.size === 1 && typeof only === "string"
    ? inputReference(only)
    : typedPlaceholder;
};

/**
 * Replaces typed values in page-derived text with an input reference, or `[typed]` when the value
 * cannot be attributed to exactly one input. Page text can never forge a reference.
 */
export function screenTyped(
  text: string,
  values: readonly TypedValue[],
): { text: string; changed: boolean } {
  const source = text.replaceAll("{{", "{ {");
  const found: { start: number; end: number; inputId: string | null }[] = [];
  for (const typed of values)
    for (const [start, end] of findValueSpans(source, valueForms(typed.value)))
      found.push({ start, end, inputId: typed.inputId });
  if (found.length === 0) return { text: source, changed: source !== text };
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let at = 0;
  for (let i = 0; i < found.length;) {
    const first = found[i];
    if (first === undefined) break;
    let end = first.end;
    const owners = new Set<string | null>([first.inputId]);
    for (i += 1; i < found.length; i += 1) {
      const next = found[i];
      if (next === undefined || next.start >= end) break;
      end = Math.max(end, next.end);
      owners.add(next.inputId);
    }
    out += source.slice(at, first.start) + replacementFor(owners);
    at = end;
  }
  return { text: out + source.slice(at), changed: true };
}

/**
 * Shortens screened text to `max` characters without cutting a reference or placeholder in half
 * (a cut one is dropped whole).
 */
export function clipScreened(text: string, max: number): string {
  if (text.length <= max) return text;
  let clipped = text.slice(0, max);
  const open = Math.max(
    clipped.lastIndexOf("{{"),
    clipped.lastIndexOf("[typed"),
  );
  if (open !== -1) {
    const close = text.startsWith("{{", open)
      ? text.indexOf("}}", open) + 2
      : text.indexOf("]", open) + 1;
    if (close > max) clipped = clipped.slice(0, open);
  }
  return clipped;
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** URL parts are compared decoded, case-insensitively, with spaces, `_`, `+` and `-` equivalent. */
const normalizeUrlPart = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[\s_+-]+/g, " ")
    .trim();

/**
 * Replaces each path segment, query value and fragment that contains a typed value with a
 * reference or `[typed]`. Works on full and display URLs. `changed` means the URL depended on what
 * the user typed (for example `/wiki/Nikola_Tesla` after typing "Nikola Tesla").
 */
export function screenTypedUrl(
  raw: string,
  values: readonly TypedValue[],
): { url: string; changed: boolean } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { url: raw, changed: false };
  }
  const forms = values.flatMap((typed) =>
    valueForms(typed.value).map((form) => ({
      form: normalizeUrlPart(form),
      inputId: typed.inputId,
    })),
  );
  const found = { any: false };
  const screen = (part: string): string | undefined => {
    const haystack = normalizeUrlPart(part);
    const owners = new Set<string | null>();
    for (const { form, inputId } of forms)
      if (form !== "" && occurrences(haystack, form).length > 0)
        owners.add(inputId);
    if (owners.size === 0) return undefined;
    found.any = true;
    return replacementFor(owners);
  };

  const path = url.pathname
    .split("/")
    .map((segment) => screen(decodeSafely(segment)) ?? segment)
    .join("/");
  const query = [...url.searchParams].map(([name, value]) => {
    const replaced = screen(value);
    return `${encodeURIComponent(name)}=${replaced ?? encodeURIComponent(value)}`;
  });
  const fragment =
    url.hash === ""
      ? ""
      : `#${screen(decodeSafely(url.hash.slice(1)).replace(/\+/g, " ")) ?? url.hash.slice(1)}`;
  if (!found.any) return { url: raw, changed: false };
  const search = query.length === 0 ? "" : `?${query.join("&")}`;
  return { url: `${url.origin}${path}${search}${fragment}`, changed: true };
}
