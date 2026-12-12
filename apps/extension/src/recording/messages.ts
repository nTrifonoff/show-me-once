import {
  effectsSchema,
  endReasons,
  fingerprintSchema,
  inputDefinitionSchema,
  rectSchema,
  safeText,
  stepSchema,
  textScopeSchema,
  unsupportedReasons,
} from "@show-me-once/shared";
import { z } from "zod";

/**
 * Messages between the content script, the service worker and the side panel. Every message is
 * validated on receipt. Only `recorder/value` and the hello reply carry typed values (of
 * non-sensitive text fields), between the recorded page and the worker's memory; nothing that goes
 * to the panel, storage or a recording does.
 */

/** Bounds of the typed values kept in memory while recording; beyond them recording stops. */
export const typedLimits = {
  valueLength: 20_000,
  values: 200,
  totalLength: 200_000,
} as const;

/**
 * Event fields with fixed vocabularies (tag, role, enum values), not page text: never rewritten
 * when typed values are screened out.
 */
export const structuralKeys: ReadonlySet<string> = new Set([
  "kind",
  "reason",
  "control",
  "key",
  "tag",
  "type",
  "role",
  "nameSource",
  "frame",
  "property",
  "before",
  "after",
  "autocomplete",
]);

// ---- Content script -> service worker ----

const count = z.number().int().nonnegative();

/**
 * Effects as the content script reports them: new text refers to the editing session (fill event
 * sequence number) whose value appeared; the worker maps it to the input, never to the value.
 */
export const contentEffectsSchema = effectsSchema
  .omit({ textAppeared: true })
  .extend({
    textAppeared: z
      .array(
        z.strictObject({
          edit: z.number().int().positive(),
          scope: textScopeSchema,
        }),
      )
      .min(1)
      .max(5)
      .optional(),
  });

/** Per-document key of one text field element; equal keys mean the same element instance. */
const fieldKey = z.number().int().positive();

/** Regions (CSS px, viewport-relative) measured for screenshot redaction. */
export const measurementSchema = z.strictObject({
  viewport: z.strictObject({
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  scroll: z.strictObject({ x: z.number(), y: z.number() }),
  devicePixelRatio: z.number().positive(),
  target: rectSchema.nullable(),
  regions: z.array(rectSchema).max(2000),
  /** False when the scan hit its bounds or met content it cannot inspect safely. */
  complete: z.boolean(),
  visible: z.boolean(),
});
export type Measurement = z.infer<typeof measurementSchema>;

export const contentEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("click"), target: fingerprintSchema }),
  /** First input of an editing session on one text field. */
  z.strictObject({
    kind: z.literal("fill"),
    target: fingerprintSchema,
    fieldKey,
    multiline: z.boolean(),
    maxLength: z.number().int().positive().nullable(),
  }),
  z.strictObject({
    kind: z.literal("select"),
    target: fingerprintSchema,
    option: z.strictObject({ label: safeText(), index: count }),
  }),
  z.strictObject({
    kind: z.literal("check"),
    target: fingerprintSchema,
    control: z.enum(["checkbox", "radio"]),
    checked: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("press"),
    target: fingerprintSchema,
    key: z.literal("Enter"),
  }),
  z.strictObject({
    kind: z.literal("unsupported"),
    reason: z.enum(unsupportedReasons),
    label: safeText().nullable(),
  }),
  /** Evidence observed after the event with sequence number `ref` in the same document. */
  z.strictObject({
    kind: z.literal("effects"),
    ref: z.number().int().positive(),
    effects: contentEffectsSchema,
  }),
  /**
   * The page started a navigation. `cause` is the event (same document) whose handling started it,
   * when the navigation began in the same task as that event; otherwise null.
   */
  z.strictObject({
    kind: z.literal("navigation"),
    cause: z.number().int().positive().nullable(),
    sameDocument: z.boolean(),
    /** Raw destination, sanitized and screened by the worker; null when too long or unknown. */
    url: z.string().max(8192).nullable(),
  }),
]);
export type ContentEvent = z.infer<typeof contentEventSchema>;

export const navigationTypes = [
  "navigate",
  "reload",
  "back_forward",
  "prerender",
  "unknown",
] as const;
export type NavigationType = (typeof navigationTypes)[number];

export const contentMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("recorder/hello"),
    navigationType: z.enum(navigationTypes),
    /** Last sequence number this document sent (0 for a fresh document; >0 after a bfcache restore). */
    seq: count,
  }),
  z.strictObject({
    type: z.literal("recorder/event"),
    sessionId: z.uuid(),
    seq: z.number().int().positive(),
    event: contentEventSchema,
  }),
  /** Screenshot request for the event `seq`, with the before-capture measurement. */
  z.strictObject({
    type: z.literal("recorder/capture"),
    sessionId: z.uuid(),
    seq: z.number().int().positive(),
    measurement: measurementSchema,
  }),
  /**
   * Current value of the text field edited in the editing session opened by the fill event `seq`
   * (never of a sensitive field). Kept in the worker's memory only, to screen what is persisted.
   */
  z.strictObject({
    type: z.literal("recorder/value"),
    sessionId: z.uuid(),
    seq: z.number().int().positive(),
    value: z.string().max(typedLimits.valueLength),
  }),
  /** A previous event may not have been delivered. */
  z.strictObject({ type: z.literal("recorder/lost"), sessionId: z.uuid() }),
  /** Typed values can no longer be kept out of what would be sent: recording must stop. */
  z.strictObject({ type: z.literal("recorder/privacy"), sessionId: z.uuid() }),
]);
export type ContentMessage = z.infer<typeof contentMessageSchema>;

export const helloReplySchema = z.discriminatedUnion("active", [
  z.strictObject({ active: z.literal(false) }),
  z.strictObject({
    active: z.literal(true),
    sessionId: z.uuid(),
    /** Values typed earlier in this recording, for screenshot redaction in the new document. */
    typed: z
      .array(z.string().max(typedLimits.valueLength))
      .max(typedLimits.values),
  }),
]);
export type HelloReply = z.infer<typeof helloReplySchema>;

// ---- Service worker -> content script ----

export const workerToContentSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("recorder/stop"), sessionId: z.uuid() }),
  z.strictObject({
    type: z.literal("recorder/measure"),
    sessionId: z.uuid(),
    seq: z.number().int().positive(),
  }),
]);
export type WorkerToContent = z.infer<typeof workerToContentSchema>;

// ---- Side panel <-> service worker (Port "panel") ----

export const panelCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("start"), tabId: count }),
  z.strictObject({ type: z.literal("stop") }),
  z.strictObject({ type: z.literal("discard") }),
  z.strictObject({
    type: z.literal("save"),
    name: z.string().max(200),
    inputs: z
      .array(z.strictObject({ id: z.string(), label: z.string().max(200) }))
      .max(100),
  }),
  z.strictObject({ type: z.literal("delete"), recordingId: z.uuid() }),
  z.strictObject({ type: z.literal("show_tab") }),
]);
export type PanelCommand = z.infer<typeof panelCommandSchema>;

export const noticeCodes = [
  "busy",
  "not_recordable",
  "tab_not_found",
  "start_failed",
  "invalid_name",
  "invalid_inputs",
  "save_failed",
  "delete_failed",
  "step_limit",
  "privacy_limit",
  "saved",
  "deleted",
  "discarded",
] as const;
export type NoticeCode = (typeof noticeCodes)[number];

export const panelStateSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("idle") }),
  z.strictObject({
    phase: z.enum(["recording", "review"]),
    recordingId: z.uuid(),
    tabId: count,
    startedAt: count,
    start: z.strictObject({
      displayUrl: z.string(),
      title: z.string().nullable(),
    }),
    end: z.enum(endReasons).nullable(),
    page: z.enum(["attached", "unavailable"]),
    tabActive: z.boolean(),
    steps: z.array(stepSchema),
    inputs: z.array(inputDefinitionSchema),
  }),
]);
export type PanelState = z.infer<typeof panelStateSchema>;

export const workerToPanelSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("state"), state: panelStateSchema }),
  z.strictObject({
    type: z.literal("notice"),
    code: z.enum(noticeCodes),
    recordingId: z.uuid().optional(),
  }),
]);
export type WorkerToPanel = z.infer<typeof workerToPanelSchema>;
