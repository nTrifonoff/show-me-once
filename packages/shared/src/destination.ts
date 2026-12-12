import { containsSecret, sanitizeUrl } from "./sanitize.js";
import {
  inputReference,
  referencedInputs,
  typedPlaceholder,
  valueForms,
  type TypedValue,
} from "./typed.js";

/**
 * Display form of a page or navigation destination, for people (and page preconditions, which
 * compare only origin and path). Built from the sanitized URL (credentials, sensitive parameters
 * and secret-like parts removed), then:
 * - a path segment, fragment-route segment or query value that is exactly one typed value (decoded,
 *   case-insensitive, spaces `_ + -` equivalent) becomes `{{in_…}}` of its input;
 * - one that merely contains a typed value, or equals several inputs' values, becomes `[typed]`;
 * - every other query value stays blank (names are kept), other segments stay as they are.
 * Blank values make it insufficient to verify a destination: see `destinationEvidence`.
 */
export function destinationDisplay(
  raw: string,
  values: readonly TypedValue[],
): string | undefined {
  return destinationForm(raw, values, false) ?? undefined;
}

/**
 * Verification form of a destination: as the display form, but every query and fragment
 * parameter value that holds no typed value is kept (percent-encoded, so page text can never
 * forge a reference), and parameters are ordered by name. Recording stores it; replay computes it
 * for the actual destination with the run's values and requires it to equal the recorded one
 * component by component.
 *
 * Null when the destination cannot be established safely: sanitization removed a part
 * (credentials, a secret-like path, a sensitive or secret-like parameter), or the form would
 * look secret-like or exceed `maxLength`. Undefined when the URL is not an http(s) URL.
 */
export function destinationEvidence(
  raw: string,
  values: readonly TypedValue[],
  maxLength = 2048,
): string | null | undefined {
  const form = destinationForm(raw, values, true);
  if (form === undefined || form === null) return form;
  return form.length > maxLength || containsSecret(form) ? null : form;
}

function destinationForm(
  raw: string,
  values: readonly TypedValue[],
  keepValues: boolean,
): string | null | undefined {
  const sanitized = sanitizeUrl(raw);
  if (sanitized === undefined) return undefined;
  if (keepValues && sanitized.executable === null) return null;
  let display: URL;
  let source: URL;
  try {
    display = new URL(sanitized.display);
    source = new URL(raw);
  } catch {
    return undefined;
  }
  const forms = values.flatMap((typed) =>
    valueForms(typed.value).map((form) => ({
      form: normalizePart(form),
      inputId: typed.inputId,
    })),
  );

  /** Replacement for one decoded part, or undefined when it holds no typed value. */
  const screen = (decoded: string): string | undefined => {
    const part = normalizePart(decoded);
    if (part === "") return undefined;
    const exact = new Set<string | null>();
    let contains = false;
    for (const { form, inputId } of forms) {
      if (form === "") continue;
      if (part === form) exact.add(inputId);
      else if (containsToken(part, form)) contains = true;
    }
    if (exact.size === 0 && !contains) return undefined;
    const [only] = exact;
    return !contains && exact.size === 1 && typeof only === "string"
      ? inputReference(only)
      : typedPlaceholder;
  };
  const segments = (encoded: string): string =>
    encoded
      .split("/")
      .map((segment) => screen(decode(segment)) ?? neutralize(segment))
      .join("/");
  const queryValue = (all: readonly string[]): string => {
    if (all.length === 1 && all[0] !== undefined) return screen(all[0]) ?? "";
    return all.some((value) => screen(value) !== undefined)
      ? typedPlaceholder
      : "";
  };
  /** `name=value` pairs: values blank (display) or kept (evidence), typed ones referenced. */
  const parameters = (
    keys: Iterable<string>,
    all: (name: string) => string[],
  ): string => {
    const names = [...new Set(keys)];
    if (!keepValues)
      return names
        .map((name) => `${encodeURIComponent(name)}=${queryValue(all(name))}`)
        .join("&");
    return names
      .sort()
      .flatMap((name) =>
        all(name).map(
          (value) =>
            `${encodeURIComponent(name)}=${screen(value) ?? encodeURIComponent(value)}`,
        ),
      )
      .join("&");
  };

  const path =
    display.pathname === source.pathname
      ? segments(display.pathname)
      : neutralize(display.pathname);
  const query = parameters(display.searchParams.keys(), (name) =>
    source.searchParams.getAll(name),
  );
  const search = query === "" ? "" : `?${query}`;

  let hash = "";
  if (display.hash !== "") {
    const fragment = display.hash.slice(1);
    const sourceFragment = source.hash.slice(1);
    if (!fragment.includes("=")) {
      hash = `#${segments(fragment)}`;
    } else {
      const queryAt = fragment.indexOf("?");
      const route = queryAt >= 0 ? fragment.slice(0, queryAt) : "";
      const sourceAt = sourceFragment.indexOf("?");
      const sourceParams = new URLSearchParams(
        sourceAt >= 0
          ? sourceFragment.slice(sourceAt + 1)
          : sourceFragment.includes("=")
            ? sourceFragment
            : "",
      );
      const params = parameters(
        new URLSearchParams(
          queryAt >= 0 ? fragment.slice(queryAt + 1) : fragment,
        ).keys(),
        (name) => sourceParams.getAll(name),
      );
      hash = `#${segments(route)}${params === "" ? "" : `?${params}`}`;
    }
  }
  return `${display.origin}${path}${search}${hash}`;
}

export type DestinationCheck =
  | { ok: true }
  | {
      ok: false;
      /** `unverifiable`: the recorded destination holds parts no run value can establish. */
      component: "unverifiable" | "origin" | "path" | "query" | "fragment";
    };

/**
 * Compares the form of an actual destination, computed with the run's values, with the recorded
 * form of the same kind (evidence with evidence, display with display). Exact string equality per
 * component; `[typed]` is never matched, and an actual destination whose evidence could not be
 * established (null) never matches.
 */
export function compareDestination(
  recorded: string,
  actual: string | null | undefined,
): DestinationCheck {
  if (recorded.includes(typedPlaceholder) || actual === null)
    return { ok: false, component: "unverifiable" };
  if (actual === undefined) return { ok: false, component: "origin" };
  const a = splitDisplay(recorded);
  const b = splitDisplay(actual);
  if (a.origin !== b.origin) return { ok: false, component: "origin" };
  if (a.path !== b.path) return { ok: false, component: "path" };
  if (a.query !== b.query) return { ok: false, component: "query" };
  if (a.fragment !== b.fragment) return { ok: false, component: "fragment" };
  return { ok: true };
}

/** Origin and path of a display form (page preconditions compare only these). */
export function displayPath(display: string): string {
  const { origin, path } = splitDisplay(display);
  return `${origin}${path}`;
}

/**
 * Inputs a recorded destination depends on, and whether run values can establish it: each
 * referenced value must be non-empty and differ from every other input's value (equal values
 * would be indistinguishable in the actual destination).
 */
export function destinationVerifiable(
  recorded: string,
  values: ReadonlyMap<string, string>,
): boolean {
  if (recorded.includes(typedPlaceholder)) return false;
  for (const inputId of new Set(referencedInputs(recorded))) {
    const value = values.get(inputId);
    if (value === undefined) return false;
    const form = normalizePart(value);
    if (form === "") return false;
    for (const [otherId, other] of values)
      if (otherId !== inputId && normalizePart(other) === form) return false;
  }
  return true;
}

function splitDisplay(display: string): {
  origin: string;
  path: string;
  query: string;
  fragment: string;
} {
  const hashAt = display.indexOf("#");
  const beforeHash = hashAt >= 0 ? display.slice(0, hashAt) : display;
  const fragment = hashAt >= 0 ? display.slice(hashAt) : "";
  const queryAt = beforeHash.indexOf("?");
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt) : "";
  const pathAt = base.indexOf("/", base.indexOf("//") + 2);
  return {
    origin: pathAt >= 0 ? base.slice(0, pathAt) : base,
    path: pathAt >= 0 ? base.slice(pathAt) : "/",
    query,
    fragment,
  };
}

/** Decoded parts are compared case-insensitively, with spaces, `_`, `+` and `-` equivalent. */
function normalizePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s_+-]+/g, " ")
    .trim();
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Containment as recording screens it: short forms only as whole tokens. */
function containsToken(haystack: string, needle: string): boolean {
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + 1)
  ) {
    if (needle.length >= 3) return true;
    if (
      !isWordChar(haystack[at - 1]) &&
      !isWordChar(haystack[at + needle.length])
    )
      return true;
  }
  return false;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** Page URLs cannot forge a reference or placeholder: braces and brackets stay encoded. */
function neutralize(value: string): string {
  return value
    .replaceAll("{", "%7B")
    .replaceAll("}", "%7D")
    .replaceAll("[", "%5B")
    .replaceAll("]", "%5D");
}
