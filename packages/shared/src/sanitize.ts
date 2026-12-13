/**
 * Conservative screening of text and URLs before anything is persisted, exported or shown in a
 * screenshot. Pattern-based: it reduces, but cannot eliminate, the chance of storing a secret.
 * Arbitrary secrets (for example a recovery phrase made of ordinary words) are not detectable.
 */

export const redactedText = "[redacted]";

const secretPatterns: readonly RegExp[] = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

const cardCandidate = /\b\d(?:[ -]?\d){12,18}\b/g;
const tokenCandidate = /[A-Za-z0-9+_=-]{24,}/g;

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function entropyPerChar(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** A long run that looks machine-generated: mixed letters and digits, high character entropy. */
function looksLikeToken(value: string): boolean {
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  const hex = /^[0-9a-fA-F]+$/.test(value);
  const mixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  if (!(mixedCase || (hex && value.length >= 32))) return false;
  return entropyPerChar(value) >= 3.5;
}

export type Span = readonly [start: number, end: number];

/** Character ranges of `text` that look like secrets, sorted and non-overlapping. */
export function findSecretSpans(text: string): Span[] {
  const spans: [number, number][] = [];
  for (const pattern of secretPatterns) {
    for (const match of text.matchAll(pattern))
      spans.push([match.index, match.index + match[0].length]);
  }
  for (const match of text.matchAll(cardCandidate)) {
    const digits = match[0].replace(/[ -]/g, "");
    if (digits.length >= 13 && luhnValid(digits))
      spans.push([match.index, match.index + match[0].length]);
  }
  for (const match of text.matchAll(tokenCandidate)) {
    if (looksLikeToken(match[0]))
      spans.push([match.index, match.index + match[0].length]);
  }
  return mergeSpans(spans);
}

function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && span[0] <= last[1])
      last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

// ---- Screenshot text ----

const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const ipv4 = new RegExp(
  `(?<![\\d.])(?:${octet}\\.){3}${octet}(?!\\.?\\d)`,
  "g",
);
/** Candidates only: `isIpv6` decides. */
const ipv6Candidate =
  /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:])/g;

function isIpv6(candidate: string): boolean {
  const halves = candidate.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
  if (!groups.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  // Without "::" all eight groups; with it, fewer, and a digit (not a word like "add::bed").
  return halves.length === 1
    ? groups.length === 8
    : groups.length >= 1 && groups.length <= 7 && /\d/.test(candidate);
}

/** An authorization scheme followed by a credential (a digit or base64 symbol in it). */
const schemeCredential =
  /(?<![A-Za-z])(?:Bearer|Basic|Digest|Negotiate|Token)[ \t]+([A-Za-z0-9._~+/-]{8,}=*)/gi;
/**
 * A credential-bearing header or field name with its value, in header, JSON or query form:
 * `Authorization: …`, `"cookie": "…"`, `access_token=…`. The value runs to its closing quote or
 * to the end of the line.
 */
const credentialField =
  /(["']?)(?<![A-Za-z])(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key|api[-_ ]?key|x-auth-token|auth[-_]token|access[-_]token|refresh[-_]token|id[-_]token|client[-_]secret|password|passwd)\1[ \t]*[:=][ \t]*(?:"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)'|([^\r\n]*))/gi;

/**
 * Character ranges of visible page text that a screenshot covers: everything `findSecretSpans`
 * finds, plus IP addresses and credential-bearing text (authorization headers, cookies, API keys,
 * tokens, passwords) in a single text run. Screenshots only: stored text and URLs are screened by
 * `findSecretSpans`, where an address such as `http://127.0.0.1/` is legitimate. Pattern-based and
 * per text run: a name and value in separate elements (a table's cells) are matched only when the
 * value itself is recognizable.
 */
export function findScreenshotTextSpans(text: string): Span[] {
  const spans: Span[] = [...findSecretSpans(text)];
  for (const match of text.matchAll(ipv4))
    spans.push([match.index, match.index + match[0].length]);
  for (const match of text.matchAll(ipv6Candidate))
    if (isIpv6(match[0]))
      spans.push([match.index, match.index + match[0].length]);
  for (const match of text.matchAll(schemeCredential)) {
    const credential = match[1] ?? "";
    if (/[\d+/=_]/.test(credential)) {
      const end = match.index + match[0].length;
      spans.push([end - credential.length, end]);
    }
  }
  for (const match of text.matchAll(credentialField)) {
    const quoted = match[2] ?? match[3];
    const value = (quoted ?? match[4] ?? "").trimEnd();
    if (value.trim() === "") continue;
    // A quoted value ends one character before the match (its closing quote).
    const end =
      match.index +
      match[0].length -
      (quoted === undefined ? match[0].length - match[0].trimEnd().length : 1);
    spans.push([end - value.length, end]);
  }
  return mergeSpans(spans);
}

export function containsSecret(text: string): boolean {
  return findSecretSpans(text).length > 0;
}

/** Normalizes whitespace, truncates, and replaces secret-looking runs with a fixed marker. */
export function screenText(text: string, maxLength = 200): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  let result = "";
  let cursor = 0;
  for (const [start, end] of findSecretSpans(normalized)) {
    result += normalized.slice(cursor, start) + redactedText;
    cursor = end;
  }
  result += normalized.slice(cursor);
  if (result.length <= maxLength) return result;
  // Truncating must not cut a marker in half (a cut secret is no longer recognizable).
  const cut = result.slice(0, maxLength - 1);
  const partialMarker = cut.lastIndexOf("[");
  return `${partialMarker > cut.length - redactedText.length ? cut.slice(0, partialMarker) : cut}…`;
}

// ---- URLs ----

const sensitiveKeyParts = new Set([
  "key",
  "code",
  "sig",
  "sid",
  "state",
  "nonce",
  "ticket",
  "hash",
  "auth",
  "pin",
]);
const sensitiveKeySubstrings = [
  "pass",
  "pwd",
  "secret",
  "token",
  "session",
  "apikey",
  "credential",
  "signature",
  "jwt",
  "bearer",
  "saml",
  "otp",
  "oauth",
  "authorization",
];

export function isSensitiveParameterName(name: string): boolean {
  const lower = name.toLowerCase();
  if (sensitiveKeySubstrings.some((part) => lower.includes(part))) return true;
  return lower
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-z0-9]+/)
    .some((part) => sensitiveKeyParts.has(part));
}

export interface SanitizedUrl {
  /**
   * Safe to show and persist as metadata. Parameter values are always dropped (names kept), because
   * pages put typed text into URLs (searches, GET forms) and typed values are never stored.
   */
  display: string;
  /**
   * The full URL, for a navigation destination the user chose, only when screening removed nothing.
   * Null means it must not be used as a destination: the stored form would be a different page.
   */
  executable: string | null;
}

function screenParams(params: URLSearchParams): {
  kept: URLSearchParams;
  removed: boolean;
} {
  const kept = new URLSearchParams();
  let removed = false;
  for (const [name, value] of params) {
    if (
      isSensitiveParameterName(name) ||
      containsSecret(name) ||
      containsSecret(value)
    )
      removed = true;
    else kept.append(name, value);
  }
  return { kept, removed };
}

/** Only http(s) URLs are kept. Credentials, sensitive parameters and secret-like values are removed. */
export function sanitizeUrl(raw: string): SanitizedUrl | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  let removed = url.username !== "" || url.password !== "";
  url.username = "";
  url.password = "";

  if (containsSecret(decodeSafely(url.pathname))) {
    url.pathname = "/";
    removed = true;
  }

  // Parts are rewritten only when something is removed, so an untouched URL stays byte-identical.
  const query = screenParams(url.searchParams);
  if (query.removed) {
    url.search = query.kept.toString();
    removed = true;
  }

  if (url.hash !== "") {
    // A fragment is a route ("#/inbox"), parameters ("#access_token=…") or both ("#/cb?code=…").
    const fragment = decodeSafely(url.hash.slice(1));
    const queryAt = fragment.indexOf("?");
    const hasParams = fragment.includes("=");
    const route = !hasParams
      ? fragment
      : queryAt >= 0
        ? fragment.slice(0, queryAt)
        : "";
    const params = !hasParams
      ? ""
      : queryAt >= 0
        ? fragment.slice(queryAt + 1)
        : fragment;
    const screened = screenParams(new URLSearchParams(params));
    const routeUnsafe = containsSecret(route);
    if (screened.removed || routeUnsafe) {
      const safeRoute = routeUnsafe ? "" : route;
      const keptParams = screened.kept.toString();
      url.hash = keptParams === "" ? safeRoute : `${safeRoute}?${keptParams}`;
      removed = true;
    }
  }

  const executable = removed ? null : url.toString();
  return { display: displayForm(url), executable };
}

/** Origin, path and parameter names only; a fragment keeps its route but no parameter values. */
function displayForm(url: URL): string {
  const display = new URL(url.toString());
  const names = (params: URLSearchParams): string =>
    [...new Set(params.keys())]
      .map((name) => `${encodeURIComponent(name)}=`)
      .join("&");
  if (display.search !== "") display.search = names(display.searchParams);
  if (display.hash.includes("=")) {
    const fragment = decodeSafely(display.hash.slice(1));
    const queryAt = fragment.indexOf("?");
    const route = queryAt >= 0 ? fragment.slice(0, queryAt) : "";
    const params = new URLSearchParams(
      queryAt >= 0 ? fragment.slice(queryAt + 1) : fragment,
    );
    const kept = names(params);
    display.hash = kept === "" ? route : `${route}?${kept}`;
  }
  return display.toString();
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
