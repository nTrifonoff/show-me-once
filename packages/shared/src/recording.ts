import { z } from "zod";
import { containsSecret } from "./sanitize.js";
import { referencedInputs } from "./typed.js";

/**
 * Recording format v1. Persisted in IndexedDB and, later, exported. It never contains text-field
 * values: every typed value is an input definition whose value is supplied at run time.
 */
export const recordingFormat = "show-me-once/recording";
export const recordingSchemaVersion = 1;

export const limits = {
  steps: 300,
  inputs: 100,
  text: 200,
  name: 120,
  url: 2048,
} as const;

/** Text that is safe to persist: bounded and free of secret-looking runs (screened at capture). */
export const safeText = (max: number = limits.text) =>
  z
    .string()
    .max(max)
    .refine((value) => !containsSecret(value), "secret-like text");

const safeUrl = z
  .string()
  .max(limits.url)
  .refine((value) => /^https?:\/\//.test(value), "http(s) URL")
  .refine((value) => !containsSecret(value), "secret-like text");

const prefixedId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9-]{8,40}$`));

export const stepId = prefixedId("st");
export const inputId = prefixedId("in");
export const assetId = prefixedId("sc");

/** MCP tool parameter name (M3). */
export const inputNamePattern = /^[a-z][a-z0-9_]{0,63}$/;

const count = z.number().int().nonnegative();
const size = z.strictObject({
  width: z.number().int().positive().max(100_000),
  height: z.number().int().positive().max(100_000),
});
export const rectSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type Rect = z.infer<typeof rectSchema>;

// ---- Element fingerprint ----

export const nameSources = [
  "aria-labelledby",
  "aria-label",
  "label",
  "content",
  "title",
  "alt",
  "placeholder",
  "value",
  "none",
] as const;

/**
 * What the recorder observed about the element, to find it again in M2. Identity comes from
 * semantic evidence (role, name, stable attributes, form/landmark/section/container context).
 * `selector` and `evidence.ordinal` are diagnostics only: neither may resolve an ambiguity alone,
 * and indistinguishable candidates stay ambiguous.
 */
export const fingerprintSchema = z.strictObject({
  v: z.literal(1),
  tag: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  type: z
    .string()
    .regex(/^[a-z-]{1,20}$/)
    .nullable(),
  role: z.string().regex(/^[a-z]{1,40}$/),
  name: safeText(),
  nameSource: z.enum(nameSources),
  attributes: z.strictObject({
    id: safeText().optional(),
    name: safeText().optional(),
    testId: safeText().optional(),
    href: safeText(limits.url).optional(),
    placeholder: safeText().optional(),
    autocomplete: safeText(100).optional(),
  }),
  context: z.strictObject({
    form: z
      .strictObject({
        id: safeText().nullable(),
        name: safeText().nullable(),
        label: safeText().nullable(),
      })
      .nullable(),
    landmark: z
      .strictObject({
        role: z.string().regex(/^[a-z]{1,40}$/),
        name: safeText(),
      })
      .nullable(),
    /** Nearest preceding heading or fieldset legend. */
    section: safeText().nullable(),
    /** Label of the enclosing row, list item, card or article. */
    container: safeText().nullable(),
  }),
  selector: safeText(500),
  evidence: z.strictObject({
    /** Elements in the document with the same role and name at capture time (including this one). */
    sameRoleName: count,
    /** Of those, how many also share this element's context. */
    sameRoleNameContext: count,
    /** Position among `sameRoleName` matches in document order. Diagnostic only. */
    ordinal: count,
  }),
  frame: z.literal("top"),
});
export type Fingerprint = z.infer<typeof fingerprintSchema>;

// ---- Screenshots ----

export const omissionReasons = [
  "capture_failed",
  "rate_limited",
  "superseded",
  "tab_not_visible",
  "page_changed",
  "scan_incomplete",
  "viewport_mismatch",
  "sanitize_failed",
  "storage_failed",
  "sensitive_step",
  "not_applicable",
  /** Values typed earlier (a sensitive field, or values no longer known) cannot be checked here. */
  "privacy_context_unavailable",
] as const;
export type OmissionReason = (typeof omissionReasons)[number];

export const screenshotSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("captured"),
    assetId,
    mime: z.enum(["image/webp", "image/jpeg"]),
    /** Image size in pixels. */
    image: size,
    /** Layout viewport in CSS pixels when captured; `highlight` is relative to it. */
    viewport: size,
    highlight: rectSchema.nullable(),
    redactions: count,
  }),
  z.strictObject({
    status: z.literal("omitted"),
    reason: z.enum(omissionReasons),
  }),
]);
export type Screenshot = z.infer<typeof screenshotSchema>;

// ---- Steps ----

export const unsupportedReasons = [
  "sensitive_field",
  "frame",
  "shadow_dom",
  "rich_text",
  "file_input",
  "unsupported_control",
  "multi_select",
  "double_click",
  "new_tab",
  "history_navigation",
  "unrecordable_page",
  "unsafe_navigation_url",
  "unsupported_key",
] as const;
export type UnsupportedReason = (typeof unsupportedReasons)[number];

export const effectsSchema = z.strictObject({
  navigation: z
    .strictObject({
      kind: z.enum(["document", "same_document"]),
      /** Typed values appear as `{{in_…}}` or `[typed]`; query values are always blank. */
      displayUrl: safeUrl,
      /**
       * The destination contained a typed value: it differs when the input differs, so replay may
       * compare it only after substituting the run's values, never with the recorded destination.
       */
      inputDependent: z.boolean(),
    })
    .optional(),
  targetRemoved: z.literal(true).optional(),
  stateChanges: z
    .array(
      z.strictObject({
        property: z.enum([
          "aria-expanded",
          "aria-pressed",
          "aria-selected",
          "aria-checked",
          "open",
        ]),
        before: z.string().max(20).nullable(),
        after: z.string().max(20).nullable(),
      }),
    )
    .max(5)
    .optional(),
});
export type Effects = z.infer<typeof effectsSchema>;

export const actionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("click"), target: fingerprintSchema }),
  z.strictObject({
    type: z.literal("fill"),
    target: fingerprintSchema,
    inputId,
  }),
  z.strictObject({
    type: z.literal("select"),
    target: fingerprintSchema,
    option: z.strictObject({ label: safeText(), index: count }),
  }),
  z.strictObject({
    type: z.literal("check"),
    target: fingerprintSchema,
    control: z.enum(["checkbox", "radio"]),
    checked: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("press"),
    target: fingerprintSchema,
    key: z.literal("Enter"),
  }),
  /** A navigation the user started directly (typed URL, reload). `url` is replayable as stored. */
  z.strictObject({ type: z.literal("navigate"), url: safeUrl }),
  /**
   * An interaction that was observed but cannot be replayed. Replay stops here. `label` is a short
   * description and is always null for sensitive fields.
   */
  z.strictObject({
    type: z.literal("unsupported"),
    reason: z.enum(unsupportedReasons),
    label: safeText().nullable(),
  }),
]);
export type Action = z.infer<typeof actionSchema>;

export const stepSchema = z
  .strictObject({
    id: stepId,
    /** Milliseconds since the recording started. */
    at: count,
    page: z.strictObject({ displayUrl: safeUrl, title: safeText().nullable() }),
    action: actionSchema,
    effects: effectsSchema.optional(),
    screenshot: screenshotSchema,
  })
  .superRefine((step, ctx) => {
    if (
      step.action.type === "unsupported" &&
      step.action.reason === "sensitive_field" &&
      (step.action.label !== null ||
        step.screenshot.status !== "omitted" ||
        step.effects !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "sensitive markers carry no label, effects or screenshot",
      });
    }
  });
export type Step = z.infer<typeof stepSchema>;

export const inputDefinitionSchema = z.strictObject({
  id: inputId,
  /** Parameter name for the run form and the MCP tool. Unique within the recording. */
  name: z.string().regex(inputNamePattern),
  label: safeText(limits.name),
  multiline: z.boolean(),
  maxLength: z.number().int().positive().nullable(),
});
export type InputDefinition = z.infer<typeof inputDefinitionSchema>;

/**
 * `privacy_stop`: recording stopped because what came next could not be screened for a typed value
 * (a sensitive value typed on an earlier page, or more typed text than can be tracked).
 */
export const endReasons = [
  "stopped",
  "tab_closed",
  "interrupted",
  "privacy_stop",
] as const;
export type EndReason = (typeof endReasons)[number];

export const recordingSchema = z
  .strictObject({
    format: z.literal(recordingFormat),
    schemaVersion: z.literal(recordingSchemaVersion),
    id: z.uuid(),
    name: safeText(limits.name).refine((value) => value.trim() !== "", "name"),
    createdAt: z.iso.datetime(),
    recorder: z.strictObject({
      extensionVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    }),
    start: z.strictObject({
      displayUrl: safeUrl,
      /** Null when the start page could not be stored without removing parts of its URL. */
      url: safeUrl.nullable(),
      title: safeText().nullable(),
    }),
    end: z.strictObject({ reason: z.enum(endReasons) }),
    inputs: z.array(inputDefinitionSchema).max(limits.inputs),
    steps: z.array(stepSchema).min(1).max(limits.steps),
  })
  .superRefine((recording, ctx) => {
    const fail = (message: string): void => {
      ctx.addIssue({ code: "custom", message });
    };
    const unique = (values: string[]): boolean =>
      new Set(values).size === values.length;
    if (!unique(recording.steps.map((step) => step.id)))
      fail("duplicate step id");
    if (!unique(recording.inputs.map((input) => input.id)))
      fail("duplicate input id");
    if (!unique(recording.inputs.map((input) => input.name)))
      fail("duplicate input name");
    const fills = recording.steps.flatMap((step) =>
      step.action.type === "fill" ? [step.action.inputId] : [],
    );
    const defined = new Set(recording.inputs.map((input) => input.id));
    if (fills.some((id) => !defined.has(id)))
      fail("fill step references an unknown input");
    // Every typed value is its own input: one fill step per input definition.
    if (fills.length !== defined.size || !unique(fills))
      fail("each input must belong to exactly one fill step");
    if (
      referencedInputs(JSON.stringify(recording.steps)).some(
        (id) => !defined.has(id),
      )
    )
      fail("a step references an unknown input");
  });
export type Recording = z.infer<typeof recordingSchema>;

/** Validates untrusted data (storage, import). Unknown versions are rejected, not migrated. */
export function parseRecording(
  value: unknown,
):
  | { ok: true; recording: Recording }
  | { ok: false; error: "unsupported_version" | "invalid" } {
  if (
    typeof value === "object" &&
    value !== null &&
    "schemaVersion" in value &&
    value.schemaVersion !== recordingSchemaVersion
  )
    return { ok: false, error: "unsupported_version" };
  const result = recordingSchema.safeParse(value);
  return result.success
    ? { ok: true, recording: result.data }
    : { ok: false, error: "invalid" };
}
