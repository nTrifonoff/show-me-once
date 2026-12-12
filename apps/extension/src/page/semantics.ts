import {
  sanitizeUrl,
  screenText,
  type Fingerprint,
} from "@show-me-once/shared";

/**
 * DOM semantics used by the recorder: role, a simplified accessible name, sensitivity, and the
 * element fingerprint. The name computation is a pragmatic subset of the accessible-name rules,
 * not the full specification; replay (M2) must use this same module so both sides agree.
 */

export type TextFieldKind = "single" | "multi";

const textInputTypes = new Set([
  "text",
  "search",
  "email",
  "url",
  "tel",
  "number",
]);

/** Single-line text inputs and textareas the recorder supports as fill steps. */
export function textFieldKind(element: Element): TextFieldKind | undefined {
  if (element instanceof HTMLTextAreaElement) return "multi";
  if (element instanceof HTMLInputElement && textInputTypes.has(element.type))
    return "single";
  return undefined;
}

export function isFormControl(element: Element): boolean {
  return (
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
  );
}

// ---- Sensitivity ----

const sensitiveWords =
  /\b(pass(word|wd|code|phrase)?|pwd|pin|otp|one time|verification code|security code|2fa|mfa|totp|secret|token|api key|apikey|private key|cvv|cvc|csc|card number|credit card|cc number|iban|ssn|social security)\b/i;
const sensitiveAutocomplete =
  /\b(current-password|new-password|one-time-code|cc-[a-z-]+|webauthn)\b/;
const maskingSelector = [
  "[data-private]",
  "[data-sensitive]",
  "[data-hj-suppress]",
  '[data-dd-privacy="mask"]',
  '[data-dd-privacy="hidden"]',
  ".fs-mask",
  ".fs-exclude",
  ".rr-block",
  ".rr-mask",
  ".ph-no-capture",
  ".sentry-mask",
  ".hj-suppress",
].join(",");

/** Fields that were a password field at any point while recording stay sensitive. */
const formerPasswordFields = new WeakSet<Element>();

/** "user_pass", "userPass" and "user-pass" all become "user pass". */
function words(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-.[\]]+/g, " ")
    .toLowerCase();
}

/** Inside page-declared masking (session-replay conventions such as data-private or .fs-mask). */
export function isMasked(element: Element): boolean {
  return element.closest(maskingSelector) !== null;
}

/**
 * Conservative: a field is sensitive when its type, autocomplete hint, identifying attributes or
 * label suggest a password, one-time code, payment or other secret, or when the page masks it.
 */
export function isSensitiveField(element: Element): boolean {
  if (element instanceof HTMLInputElement && element.type === "password") {
    formerPasswordFields.add(element);
    return true;
  }
  if (formerPasswordFields.has(element) || isMasked(element)) return true;
  if (!isFormControl(element) && !isContentEditable(element)) return false;
  const autocomplete = element.getAttribute("autocomplete") ?? "";
  if (sensitiveAutocomplete.test(autocomplete)) return true;
  const evidence = [
    element.id,
    element.getAttribute("name") ?? "",
    element.getAttribute("aria-label") ?? "",
    element.getAttribute("placeholder") ?? "",
    autocomplete,
    labelText(element),
  ];
  return evidence.some((value) => sensitiveWords.test(words(value)));
}

export function isContentEditable(element: Element): boolean {
  return element instanceof HTMLElement && element.isContentEditable;
}

// ---- Role and name ----

const roleAttribute = (element: Element): string | undefined =>
  element.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase() ||
  undefined;

export function roleOf(element: Element): string {
  const explicit = roleAttribute(element);
  if (explicit !== undefined && /^[a-z]{1,40}$/.test(explicit)) return explicit;
  if (element instanceof HTMLAnchorElement)
    return element.hasAttribute("href") ? "link" : "generic";
  if (element instanceof HTMLButtonElement) return "button";
  if (element instanceof HTMLInputElement) {
    switch (element.type) {
      case "button":
      case "submit":
      case "reset":
      case "image":
        return "button";
      case "checkbox":
        return "checkbox";
      case "radio":
        return "radio";
      case "search":
        return "searchbox";
      case "range":
        return "slider";
      case "number":
        return "spinbutton";
      default:
        return "textbox";
    }
  }
  if (element instanceof HTMLSelectElement)
    return element.multiple || element.size > 1 ? "listbox" : "combobox";
  if (element instanceof HTMLTextAreaElement) return "textbox";
  if (element instanceof HTMLOptionElement) return "option";
  if (element instanceof HTMLImageElement) return "img";
  if (/^h[1-6]$/.test(element.localName)) return "heading";
  if (element.localName === "summary") return "button";
  return "generic";
}

/** Visible-ish text of a node, skipping form controls (so a label wrapping a select excludes its options). */
export function textOf(node: Node): string {
  let text = "";
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) text += child.textContent ?? "";
    else if (child instanceof Element) {
      if (
        isFormControl(child) ||
        child.localName === "script" ||
        child.localName === "style"
      )
        continue;
      if (child instanceof HTMLImageElement) text += ` ${child.alt} `;
      else text += ` ${textOf(child)} `;
    }
  }
  return text.replace(/\s+/g, " ").trim();
}

function labelText(element: Element): string {
  const labels =
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
      ? Array.from(element.labels ?? [])
      : [];
  return labels
    .map((label) => textOf(label))
    .join(" ")
    .trim();
}

function labelledByText(element: Element): string {
  const ids = element.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
  return ids
    .map((id) => {
      const referenced =
        id === "" ? null : element.ownerDocument.getElementById(id);
      return referenced === null ? "" : textOf(referenced);
    })
    .join(" ")
    .trim();
}

export interface AccessibleName {
  name: string;
  source: Fingerprint["nameSource"];
}

/** Raw (unscreened) name; callers screen it before persisting. */
export function accessibleName(element: Element): AccessibleName {
  const candidates: [Fingerprint["nameSource"], () => string][] = [
    ["aria-labelledby", () => labelledByText(element)],
    ["aria-label", () => element.getAttribute("aria-label")?.trim() ?? ""],
    ["label", () => labelText(element)],
    [
      "value",
      () =>
        element instanceof HTMLInputElement &&
        ["button", "submit", "reset"].includes(element.type)
          ? element.value
          : "",
    ],
    [
      "alt",
      () =>
        element instanceof HTMLInputElement && element.type === "image"
          ? element.alt
          : "",
    ],
    [
      "content",
      () => (isFormControl(element) ? "" : textOf(element).slice(0, 500)),
    ],
    ["title", () => element.getAttribute("title")?.trim() ?? ""],
    ["placeholder", () => element.getAttribute("placeholder")?.trim() ?? ""],
  ];
  for (const [source, compute] of candidates) {
    const name = compute().replace(/\s+/g, " ").trim();
    if (name !== "") return { name, source };
  }
  return { name: "", source: "none" };
}

// ---- Stable attributes and context ----

/** Rejects generated identifiers (React useId, framework counters, hashes) that change between loads. */
export function isStableToken(value: string): boolean {
  if (value === "" || value.length > 100) return false;
  if (/^:[a-z0-9]+:$/i.test(value)) return false;
  if (/\d{4,}/.test(value)) return false;
  if (/[0-9a-f]{8,}/i.test(value) && /\d/.test(value)) return false;
  if (
    /^(ember|ext-gen|yui_|mui-|radix-|headlessui-|react-select-|downshift-|rc_|uid-|id-|:r)[\w-]*\d/i.test(
      value,
    )
  )
    return false;
  return true;
}

const testIdAttributes = [
  "data-testid",
  "data-test",
  "data-test-id",
  "data-cy",
  "data-qa",
];

const landmarkSelector = [
  "header",
  "nav",
  "main",
  "aside",
  "footer",
  "dialog",
  "section[aria-label]",
  "section[aria-labelledby]",
  "[role=banner]",
  "[role=navigation]",
  "[role=main]",
  "[role=complementary]",
  "[role=contentinfo]",
  "[role=region]",
  "[role=dialog]",
  "[role=alertdialog]",
  "[role=search]",
].join(",");

const implicitLandmarkRoles: Record<string, string> = {
  header: "banner",
  nav: "navigation",
  main: "main",
  aside: "complementary",
  footer: "contentinfo",
  dialog: "dialog",
  section: "region",
};

const headingSelector = "h1,h2,h3,h4,h5,h6,[role=heading]";
const containerSelector =
  "li,tr,article,[role=row],[role=listitem],[role=article],[role=gridcell]";

function nameOf(element: Element): string {
  return (
    labelledByText(element) || element.getAttribute("aria-label")?.trim() || ""
  );
}

export function sectionOf(element: Element): string | null {
  let current: Element | null = element;
  for (let depth = 0; current !== null && depth < 8; depth += 1) {
    if (current instanceof HTMLFieldSetElement) {
      const legend = current.querySelector(":scope > legend");
      if (legend !== null && textOf(legend) !== "") return textOf(legend);
    }
    let sibling = current.previousElementSibling;
    for (let i = 0; sibling !== null && i < 10; i += 1) {
      if (sibling.matches(headingSelector)) return textOf(sibling) || null;
      const nested = Array.from(sibling.querySelectorAll(headingSelector)).at(
        -1,
      );
      if (nested !== undefined && textOf(nested) !== "") return textOf(nested);
      sibling = sibling.previousElementSibling;
    }
    current = current.parentElement;
  }
  return null;
}

function containerOf(element: Element, limit: number): string | null {
  const container = element.parentElement?.closest(containerSelector);
  if (container === null || container === undefined) return null;
  const labelled = nameOf(container);
  if (labelled !== "") return labelled;
  const heading = container.querySelector(headingSelector);
  if (heading !== null && textOf(heading) !== "") return textOf(heading);
  const firstCell =
    container instanceof HTMLTableRowElement ? container.cells[0] : undefined;
  if (firstCell !== undefined && !firstCell.contains(element))
    return textOf(firstCell).slice(0, limit) || null;
  return textOf(container).slice(0, limit) || null;
}

type Context = Fingerprint["context"];

/** Recorded container text is cut at this length; replay compares longer text as a prefix. */
export const containerTextLimit = 80;

function contextOf(
  element: Element,
  containerLimit: number = containerTextLimit,
): Context {
  const ownForm =
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLButtonElement
      ? element.form
      : null;
  const form = ownForm ?? element.closest("form");
  const landmark = element.closest(landmarkSelector);
  const screenNullable = (value: string | null): string | null => {
    if (value === null) return null;
    const screened = screenText(value);
    return screened === "" ? null : screened;
  };
  return {
    form:
      form === null
        ? null
        : {
            id: isStableToken(form.id) ? screenText(form.id) : null,
            name: screenNullable(form.getAttribute("name")),
            label: screenNullable(nameOf(form) || null),
          },
    landmark:
      landmark === null
        ? null
        : {
            role:
              roleAttribute(landmark) ??
              implicitLandmarkRoles[landmark.localName] ??
              "region",
            name: screenText(nameOf(landmark)),
          },
    section: screenNullable(sectionOf(element)),
    container: screenNullable(containerOf(element, containerLimit)),
  };
}

function cssSelector(element: Element, testId: string | undefined): string {
  const doc = element.ownerDocument;
  const unique = (selector: string): boolean => {
    try {
      return doc.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };
  if (isStableToken(element.id) && unique(`#${CSS.escape(element.id)}`))
    return `#${CSS.escape(element.id)}`;
  if (testId !== undefined) {
    for (const attribute of testIdAttributes) {
      const selector = `[${attribute}="${CSS.escape(testId)}"]`;
      if (element.getAttribute(attribute) === testId && unique(selector))
        return selector;
    }
  }
  const name = element.getAttribute("name");
  if (name !== null && isStableToken(name)) {
    const selector = `${element.localName}[name="${CSS.escape(name)}"]`;
    if (unique(selector)) return selector;
  }
  const parts: string[] = [];
  let current: Element | null = element;
  while (
    current !== null &&
    current !== doc.documentElement &&
    parts.length < 6
  ) {
    if (current !== element && isStableToken(current.id)) {
      parts.unshift(`#${CSS.escape(current.id)}`);
      break;
    }
    const tag = current.localName;
    const siblings = current.parentElement
      ? Array.from(current.parentElement.children).filter(
          (sibling) => sibling.localName === tag,
        )
      : [];
    parts.unshift(
      siblings.length > 1
        ? `${tag}:nth-of-type(${String(siblings.indexOf(current) + 1)})`
        : tag,
    );
    current = current.parentElement;
  }
  return parts.join(" > ");
}

const roleCandidates: Record<string, string> = {
  link: "a[href],[role=link]",
  button:
    "button,input[type=button],input[type=submit],input[type=reset],input[type=image],summary,[role=button]",
  textbox: "input,textarea,[role=textbox]",
  searchbox: "input[type=search],[role=searchbox]",
  spinbutton: "input[type=number],[role=spinbutton]",
  checkbox: "input[type=checkbox],[role=checkbox]",
  radio: "input[type=radio],[role=radio]",
  combobox: "select,[role=combobox]",
  listbox: "select,[role=listbox]",
};

const maxEvidenceCandidates = 3000;

function evidenceOf(
  element: Element,
  role: string,
  name: string,
  context: Context,
): Fingerprint["evidence"] {
  const selector =
    roleCandidates[role] ?? `${element.localName},[role="${role}"]`;
  const candidates = Array.from(
    element.ownerDocument.querySelectorAll(selector),
  ).slice(0, maxEvidenceCandidates);
  const same = candidates.filter(
    (candidate) =>
      roleOf(candidate) === role &&
      screenText(accessibleName(candidate).name) === name,
  );
  const contextKey = JSON.stringify(context);
  return {
    sameRoleName: same.length,
    sameRoleNameContext: same.filter(
      (candidate) => JSON.stringify(contextOf(candidate)) === contextKey,
    ).length,
    ordinal: Math.max(0, same.indexOf(element)),
  };
}

/** What identifies an element: everything in a fingerprint except diagnostics. */
export type Identity = Omit<
  Fingerprint,
  "v" | "selector" | "evidence" | "frame"
>;

/**
 * Identity with every string screened for secrets (not yet for typed values). Recording persists
 * it (after the worker screens typed values); replay compares it with the recorded identity.
 * `containerLimit`: replay reads the whole container text, recording cuts it.
 */
export function identityOf(
  element: Element,
  containerLimit: number = containerTextLimit,
): Identity & { testIdRaw: string | undefined } {
  const role = roleOf(element);
  const { name: rawName, source } = accessibleName(element);
  const name = screenText(rawName);
  const testId = testIdAttributes
    .map((attribute) => element.getAttribute(attribute))
    .find((value): value is string => value !== null && value !== "");
  const attributes: Fingerprint["attributes"] = {};
  if (isStableToken(element.id)) attributes.id = screenText(element.id);
  const nameAttribute = element.getAttribute("name");
  if (nameAttribute !== null && isStableToken(nameAttribute))
    attributes.name = screenText(nameAttribute);
  if (testId !== undefined) attributes.testId = screenText(testId);
  if (element instanceof HTMLAnchorElement && element.href !== "") {
    const href = sanitizeUrl(element.href);
    if (href !== undefined) attributes.href = href.display;
  }
  const placeholder = element.getAttribute("placeholder");
  if (placeholder !== null && placeholder.trim() !== "")
    attributes.placeholder = screenText(placeholder);
  const autocomplete = element.getAttribute("autocomplete");
  if (autocomplete !== null && autocomplete.trim() !== "")
    attributes.autocomplete = screenText(autocomplete, 100);
  const type =
    element instanceof HTMLInputElement && /^[a-z-]{1,20}$/.test(element.type)
      ? element.type
      : null;
  return {
    tag: /^[a-z][a-z0-9-]{0,40}$/.test(element.localName)
      ? element.localName
      : "unknown",
    type,
    role,
    name,
    nameSource: source,
    attributes,
    context: contextOf(element, containerLimit),
    testIdRaw: testId,
  };
}

/** Fingerprint with every persisted string screened. Called synchronously in the event handler. */
export function fingerprint(element: Element): Fingerprint {
  const { testIdRaw, ...identity } = identityOf(element);
  return {
    v: 1,
    ...identity,
    selector: screenText(cssSelector(element, testIdRaw), 500),
    evidence: evidenceOf(
      element,
      identity.role,
      identity.name,
      identity.context,
    ),
    frame: "top",
  };
}

/** Short human description for markers; never used for sensitive fields. */
export function describeForMarker(element: Element): string | null {
  const { name } = accessibleName(element);
  const screened = screenText(name, 80);
  return screened === "" ? null : screened;
}
