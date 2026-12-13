import {
  displayName,
  endReasons,
  inputDefinitionSchema,
  inputNamePattern,
  limits,
  recordingFormat,
  recordingSchema,
  recordingSchemaVersion,
  screenText,
  stepSchema,
  type EndReason,
  type Effects,
  type Fingerprint,
  type InputDefinition,
  type Recording,
  type Screenshot,
  type Step,
} from "@show-me-once/shared";
import { z } from "zod";
import type { ContentEvent, NavigationType } from "./messages.js";

/**
 * Recording lifecycle and draft, as pure functions over explicit state. The service worker
 * persists this state (memory-backed chrome.storage.session) after every change.
 *
 *   idle --start--> recording --stop | tab closed | lost events--> review --save | discard--> idle
 */

const sourceSchema = z.strictObject({
  documentId: z.string().min(1).max(200),
  seq: z.number().int().positive(),
});

const draftStepSchema = z.strictObject({
  step: stepSchema,
  source: sourceSchema.nullable(),
  /** Text field identity (same element instance) for fill steps; null otherwise. */
  fieldKey: z.number().int().positive().nullable(),
});
export type DraftStep = z.infer<typeof draftStepSchema>;

export interface PageInfo {
  displayUrl: string;
  title: string | null;
}

const sessionSchema = z.strictObject({
  id: z.uuid(),
  tabId: z.number().int().nonnegative(),
  windowId: z.number().int(),
  startedAt: z.number().int().nonnegative(),
  start: z.strictObject({
    displayUrl: z.string(),
    url: z.string().nullable(),
    title: z.string().nullable(),
  }),
  /** The one document whose events are accepted, and the last sequence number applied from it. */
  document: z
    .strictObject({ id: z.string().min(1).max(200), lastSeq: z.number().int() })
    .nullable(),
  /** A cross-document navigation announced by the previous document, consumed by the next hello. */
  pendingNavigation: z
    .strictObject({ cause: sourceSchema.nullable() })
    .nullable(),
  page: z.enum(["attached", "unavailable"]),
  steps: z.array(draftStepSchema).max(limits.steps),
  inputs: z.array(inputDefinitionSchema).max(limits.inputs),
});
export type Session = z.infer<typeof sessionSchema>;

export const recorderStateSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("idle") }),
  z.strictObject({ phase: z.literal("recording"), session: sessionSchema }),
  z.strictObject({
    phase: z.literal("review"),
    session: sessionSchema,
    end: z.enum(endReasons),
  }),
]);
export type RecorderState = z.infer<typeof recorderStateSchema>;

export type NewId = (prefix: "st" | "in") => string;

// ---- Events from the recorded page ----

/** A screened destination: typed values replaced, and whether the URL depended on them. */
export interface Destination {
  displayUrl: string;
  /** Verification form (destinationEvidence); null when it cannot be recorded safely. */
  verifyUrl: string | null;
  inputDependent: boolean;
}

/**
 * A content event after the worker screened it for typed values. A navigation carries the screened
 * destination instead of the page's raw URL.
 */
export type WorkerEvent =
  | Exclude<ContentEvent, { kind: "navigation" | "effects" }>
  /** Effects with new text attributed to inputs (see contentEffectsSchema). */
  | { kind: "effects"; ref: number; effects: Effects }
  | {
      kind: "navigation";
      cause: number | null;
      sameDocument: boolean;
      destination: Destination | null;
    };

export interface EventEnvelope {
  documentId: string;
  seq: number;
  event: WorkerEvent;
  at: number;
  page: PageInfo;
}

export type EventOutcome =
  /** Applied; `stepId` is set when a new step was created. */
  | { kind: "applied"; stepId?: string }
  /** Already applied (same or older sequence number): ignored. */
  | { kind: "duplicate" }
  /** From a document that is not the recorded one: ignored. */
  | { kind: "stale" }
  /** A sequence number was skipped: an interaction may have been lost. */
  | { kind: "gap" }
  | { kind: "limit" };

const noScreenshot: Screenshot = {
  status: "omitted",
  reason: "not_applicable",
};
/** Until the page asks for a capture: a later interaction came first, so none was taken. */
const awaitingCapture: Screenshot = { status: "omitted", reason: "superseded" };
const sensitiveScreenshot: Screenshot = {
  status: "omitted",
  reason: "sensitive_step",
};

export function applyEvent(
  session: Session,
  envelope: EventEnvelope,
  newId: NewId,
): { session: Session; outcome: EventOutcome } {
  const { document } = session;
  if (document?.id !== envelope.documentId)
    return { session, outcome: { kind: "stale" } };
  if (envelope.seq <= document.lastSeq)
    return { session, outcome: { kind: "duplicate" } };
  if (envelope.seq !== document.lastSeq + 1)
    return { session, outcome: { kind: "gap" } };

  const { event } = envelope;
  const isEvidence = event.kind === "effects" || event.kind === "navigation";
  const advanced: Session = {
    ...session,
    document: { ...document, lastSeq: envelope.seq },
    // A later interaction in the same document means an announced navigation did not (yet)
    // replace it; the announcement must not be attributed to whatever document comes next.
    pendingNavigation: isEvidence ? session.pendingNavigation : null,
  };
  const source = { documentId: envelope.documentId, seq: envelope.seq };

  const addStep = (
    action: Step["action"],
    fieldKey: number | null = null,
    base: Session = advanced,
  ): { session: Session; outcome: EventOutcome } => {
    if (base.steps.length >= limits.steps)
      return { session, outcome: { kind: "limit" } };
    const step: Step = {
      id: newId("st"),
      at: Math.max(0, envelope.at - session.startedAt),
      page: envelope.page,
      action,
      screenshot:
        action.type === "unsupported" && action.reason === "sensitive_field"
          ? sensitiveScreenshot
          : action.type === "unsupported"
            ? noScreenshot
            : awaitingCapture,
    };
    return {
      session: { ...base, steps: [...base.steps, { step, source, fieldKey }] },
      outcome: { kind: "applied", stepId: step.id },
    };
  };

  switch (event.kind) {
    case "click":
      return addStep({ type: "click", target: event.target });
    case "fill": {
      const last = advanced.steps.at(-1);
      // Merge only with the same element instance in the same document, never by fingerprint.
      if (
        last?.step.action.type === "fill" &&
        last.fieldKey === event.fieldKey &&
        last.source?.documentId === envelope.documentId
      )
        return { session: advanced, outcome: { kind: "applied" } };
      if (advanced.inputs.length >= limits.inputs)
        return { session, outcome: { kind: "limit" } };
      const input = createInput(
        advanced.inputs,
        event.target,
        event.multiline,
        event.maxLength,
        newId("in"),
      );
      return addStep(
        { type: "fill", target: event.target, inputId: input.id },
        event.fieldKey,
        { ...advanced, inputs: [...advanced.inputs, input] },
      );
    }
    case "select":
      return addStep({
        type: "select",
        target: event.target,
        option: event.option,
      });
    case "check":
      return addStep({
        type: "check",
        target: event.target,
        control: event.control,
        checked: event.checked,
      });
    case "press":
      return addStep({ type: "press", target: event.target, key: event.key });
    case "unsupported":
      return addStep({
        type: "unsupported",
        reason: event.reason,
        label: event.reason === "sensitive_field" ? null : event.label,
      });
    case "effects":
      return {
        session: mergeEffects(
          advanced,
          { documentId: envelope.documentId, seq: event.ref },
          event.effects,
        ),
        outcome: { kind: "applied" },
      };
    case "navigation": {
      const cause =
        event.cause === null
          ? null
          : { documentId: envelope.documentId, seq: event.cause };
      if (!event.sameDocument)
        return {
          session: { ...advanced, pendingNavigation: { cause } },
          outcome: { kind: "applied" },
        };
      // Same-document navigation is evidence only when the page started it while handling a
      // recorded interaction; otherwise later steps' page URLs record where the page went.
      if (cause === null || event.destination === null)
        return { session: advanced, outcome: { kind: "applied" } };
      return {
        session: mergeEffects(advanced, cause, {
          navigation: { kind: "same_document", ...event.destination },
        }),
        outcome: { kind: "applied" },
      };
    }
  }
}

function mergeEffects(
  session: Session,
  cause: { documentId: string; seq: number },
  effects: Effects,
): Session {
  return {
    ...session,
    steps: session.steps.map((draft) =>
      draft.source?.documentId === cause.documentId &&
      draft.source.seq === cause.seq &&
      draft.step.action.type !== "unsupported"
        ? {
            ...draft,
            step: {
              ...draft.step,
              effects: { ...draft.step.effects, ...effects },
            },
          }
        : draft,
    ),
  };
}

// ---- Documents ----

export interface DocumentHello {
  documentId: string;
  navigationType: NavigationType;
  /** Last sequence number the document already sent (bfcache restore), else 0. */
  seq: number;
  /**
   * Sanitized and screened URL of the document; undefined when it is not an http(s) page.
   * `executable` is null when screening changed anything, including typed values.
   */
  url:
    | {
        display: string;
        evidence: string | null;
        executable: string | null;
        inputDependent: boolean;
      }
    | undefined;
  page: PageInfo;
  at: number;
}

/**
 * A document in the recorded tab announced itself. It becomes the only accepted event source.
 * How it was reached decides whether a step is recorded:
 * - the previous document announced the navigation and it was caused by a recorded interaction:
 *   evidence on that step;
 * - announced but started by the page on its own (redirect, timer): nothing (later steps carry the URL);
 * - not announced (typed URL, bookmark, reload from the browser): a navigate step, or an
 *   unsupported marker when its URL cannot be stored safely;
 * - back/forward: unsupported marker.
 */
export function attachDocument(
  session: Session,
  hello: DocumentHello,
  newId: NewId,
): Session {
  if (session.document?.id === hello.documentId) {
    // Same document announcing itself again: keep the higher sequence number.
    return {
      ...session,
      page: "attached",
      document: {
        id: hello.documentId,
        lastSeq: Math.max(session.document.lastSeq, hello.seq),
      },
    };
  }
  const isFirst = session.document === null && session.steps.length === 0;
  const attached: Session = {
    ...session,
    page: "attached",
    document: { id: hello.documentId, lastSeq: hello.seq },
    pendingNavigation: null,
  };
  if (isFirst && hello.seq === 0) return attached;

  const marker = (action: Step["action"], base: Session = attached): Session =>
    base.steps.length >= limits.steps
      ? base
      : {
          ...base,
          steps: [
            ...base.steps,
            {
              step: {
                id: newId("st"),
                at: Math.max(0, hello.at - session.startedAt),
                page: hello.page,
                action,
                screenshot: noScreenshot,
              },
              source: null,
              fieldKey: null,
            },
          ],
        };

  if (hello.navigationType === "back_forward" || hello.seq > 0)
    return marker({
      type: "unsupported",
      reason: "history_navigation",
      label: null,
    });

  const pending = session.pendingNavigation;
  if (pending !== null) {
    if (pending.cause === null || hello.url === undefined) return attached;
    return mergeEffects(attached, pending.cause, {
      navigation: {
        kind: "document",
        displayUrl: hello.url.display,
        verifyUrl: hello.url.evidence,
        inputDependent: hello.url.inputDependent,
      },
    });
  }
  if (hello.url === undefined) return attached;
  return hello.url.executable === null
    ? marker({
        type: "unsupported",
        reason: "unsafe_navigation_url",
        label: null,
      })
    : marker({ type: "navigate", url: hello.url.executable });
}

/** The tab left the recorded document for a page the recorder cannot run in. */
export function markUnrecordable(
  session: Session,
  page: PageInfo,
  at: number,
  newId: NewId,
): Session {
  const last = session.steps.at(-1)?.step.action;
  const already =
    session.document === null &&
    last?.type === "unsupported" &&
    last.reason === "unrecordable_page";
  if (already || session.steps.length >= limits.steps)
    return { ...session, document: null, page: "unavailable" };
  return {
    ...session,
    document: null,
    pendingNavigation: null,
    page: "unavailable",
    steps: [
      ...session.steps,
      {
        step: {
          id: newId("st"),
          at: Math.max(0, at - session.startedAt),
          page,
          action: {
            type: "unsupported",
            reason: "unrecordable_page",
            label: null,
          },
          screenshot: noScreenshot,
        },
        source: null,
        fieldKey: null,
      },
    ],
  };
}

export function addMarker(
  session: Session,
  reason: "new_tab",
  page: PageInfo,
  at: number,
  newId: NewId,
): Session {
  if (session.steps.length >= limits.steps) return session;
  return {
    ...session,
    steps: [
      ...session.steps,
      {
        step: {
          id: newId("st"),
          at: Math.max(0, at - session.startedAt),
          page,
          action: { type: "unsupported", reason, label: null },
          screenshot: noScreenshot,
        },
        source: null,
        fieldKey: null,
      },
    ],
  };
}

export function setScreenshot(
  session: Session,
  stepId: string,
  screenshot: Screenshot,
): Session {
  return {
    ...session,
    steps: session.steps.map((draft) =>
      draft.step.id === stepId &&
      !(
        draft.step.action.type === "unsupported" &&
        draft.step.action.reason === "sensitive_field"
      )
        ? { ...draft, step: { ...draft.step, screenshot } }
        : draft,
    ),
  };
}

// ---- Inputs ----

function slug(label: string): string {
  const base = label
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
  return /^[a-z]/.test(base) ? base : `text_${base}`.replace(/_+$/, "");
}

export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i += 1) {
    const candidate = `${base}_${String(i)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * One input per typed value. Labels come from the field's name without trailing label punctuation
 * ("Customer name:" becomes "Customer name"; the target keeps its recorded name, so identity and
 * verification are unchanged); identical labels are told apart by section context when it
 * differs, otherwise by a counter. Names are unique parameter identifiers.
 */
export function createInput(
  existing: readonly InputDefinition[],
  target: Fingerprint,
  multiline: boolean,
  maxLength: number | null,
  id: string,
): InputDefinition {
  const base = displayName(
    target.name !== ""
      ? target.name
      : (target.attributes.placeholder ?? "Text"),
  );
  const labels = new Set(existing.map((input) => input.label));
  let label = base;
  if (labels.has(label)) {
    const context =
      target.context.section ?? target.context.form?.label ?? null;
    label =
      context !== null && !labels.has(`${base} (${context})`)
        ? `${base} (${context})`
        : uniqueLabel(base, labels);
  }
  label = screenText(label, limits.name);
  const names = new Set(existing.map((input) => input.name));
  return {
    id,
    name: uniqueName(slug(label), names),
    label,
    multiline,
    maxLength,
  };
}

function uniqueLabel(base: string, taken: ReadonlySet<string>): string {
  for (let i = 2; ; i += 1) {
    const candidate = `${base} ${String(i)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ---- Save ----

export interface SaveRequest {
  name: string;
  /** Label edits by input id; names are re-derived from the final labels. */
  labels: ReadonlyMap<string, string>;
  createdAt: Date;
  extensionVersion: string;
}

export type SaveOutcome =
  | { ok: true; recording: Recording }
  | { ok: false; error: "invalid_name" | "invalid_inputs" | "invalid" };

export function toRecording(
  session: Session,
  end: EndReason,
  request: SaveRequest,
): SaveOutcome {
  const name = request.name.replace(/\s+/g, " ").trim();
  if (name === "" || name.length > limits.name || name !== screenText(name))
    return { ok: false, error: "invalid_name" };
  const taken = new Set<string>();
  const inputs: InputDefinition[] = [];
  for (const input of session.inputs) {
    const label = (request.labels.get(input.id) ?? input.label)
      .replace(/\s+/g, " ")
      .trim();
    if (
      label === "" ||
      label.length > limits.name ||
      label !== screenText(label)
    )
      return { ok: false, error: "invalid_inputs" };
    const inputName = uniqueName(slug(label), taken);
    if (!inputNamePattern.test(inputName))
      return { ok: false, error: "invalid_inputs" };
    taken.add(inputName);
    inputs.push({ ...input, label, name: inputName });
  }
  const parsed = recordingSchema.safeParse({
    format: recordingFormat,
    schemaVersion: recordingSchemaVersion,
    id: session.id,
    name,
    createdAt: request.createdAt.toISOString(),
    recorder: { extensionVersion: request.extensionVersion },
    start: session.start,
    end: { reason: end },
    inputs,
    steps: session.steps.map((draft) => draft.step),
  });
  return parsed.success
    ? { ok: true, recording: parsed.data }
    : { ok: false, error: "invalid" };
}
