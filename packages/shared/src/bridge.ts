import { z } from "zod";
import {
  inputDefinitionSchema,
  inputNamePattern,
  limits,
  safeText,
} from "./recording.js";
import { runInputErrors } from "./run-inputs.js";
import {
  dispatchStates,
  runStatuses,
  stopDetailSchema,
  stopReasons,
} from "./run.js";

/**
 * Bridge protocol v2 between the extension's service worker and the local MCP server: JSON text
 * frames on an authenticated loopback WebSocket (handshake unchanged from v1, see
 * docs/M0B_BRIDGE_SPIKE.md). Both sides validate every message with these schemas; unknown fields
 * are rejected. Nothing here carries a run value back, page text, a URL path or an error message.
 */
export const bridgeProtocolVersion = 2;
export const maxBridgeMessageBytes = 64 * 1024;

const requestId = z.uuid();
/** 32 random bytes, base64url without padding (nonces); HMAC-SHA256 output has the same form. */
const random32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const count = z.number().int().nonnegative();
const envelope = { v: z.literal(bridgeProtocolVersion) };

/** One saved recording as an agent tool: what the server needs to list it and check arguments. */
export const catalogEntrySchema = z.strictObject({
  recordingId: z.uuid(),
  name: safeText(limits.name),
  /** Origin of the start page (no path or query), or null when the start URL has none. */
  origin: z
    .string()
    .max(300)
    .regex(/^https?:\/\/[^/?#\s]+$/)
    .nullable(),
  steps: count.max(limits.steps),
  inputs: z.array(inputDefinitionSchema).max(limits.inputs),
});
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

/** Why the extension did not start a run. Nothing was executed. */
export const agentRejections = [
  "busy",
  "duplicate_request",
  "agent_runs_off",
  "no_browser_window",
  "recording_not_found",
  "recording_unreadable",
  "invalid_inputs",
  "no_start_url",
  "tab_open_failed",
  "storage_full",
  "storage_failed",
] as const;
export type AgentRejection = (typeof agentRejections)[number];

/** A finished run as the agent may see it: ids, counts and fixed vocabularies only. */
export const agentRunSchema = z.strictObject({
  runId: z.uuid(),
  status: z.enum(runStatuses).exclude(["running"]),
  steps: z.strictObject({ total: count, passed: count }),
  /**
   * Whether the run's final state is in the run history. False: the browser actions (and their
   * verification) happened as reported, but the history does not show this outcome.
   */
  saved: z.boolean(),
  stop: z
    .strictObject({
      /** -1: before the first step. */
      stepIndex: z.number().int().min(-1),
      reason: z.enum(stopReasons),
      dispatch: z.enum(dispatchStates),
      detail: stopDetailSchema.nullable(),
    })
    .nullable(),
});
export type AgentRun = z.infer<typeof agentRunSchema>;

export const agentOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("rejected"),
    reason: z.enum(agentRejections),
    /** Error by input name; names come from the recording only, never values. */
    inputErrors: z
      .array(
        z.strictObject({
          name: z.string().regex(inputNamePattern),
          error: z.enum(runInputErrors),
        }),
      )
      .max(limits.inputs),
    /** Arguments the recording does not define were supplied (never named: caller text). */
    unexpectedArguments: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal("run"), run: agentRunSchema }),
  /** The extension failed internally; whether the run started is unknown. */
  z.strictObject({ kind: z.literal("error") }),
]);
export type AgentOutcome = z.infer<typeof agentOutcomeSchema>;

/** Run values by input name. Bounded by the frame size; checked against the recording on receipt. */
export const agentArgsSchema = z.record(
  z.string().max(64),
  z.string().max(maxBridgeMessageBytes),
);

export const serverMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...envelope,
    type: z.literal("challenge"),
    serverNonce: random32,
    serverProof: random32,
  }),
  z.strictObject({ ...envelope, type: z.literal("ready") }),
  z.strictObject({ ...envelope, type: z.literal("pong") }),
  z.strictObject({
    ...envelope,
    type: z.literal("run"),
    id: requestId,
    recordingId: z.uuid(),
    args: agentArgsSchema,
  }),
  z.strictObject({ ...envelope, type: z.literal("cancel"), id: requestId }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

export const extensionMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...envelope,
    type: z.literal("hello"),
    clientNonce: random32,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("auth"),
    clientProof: random32,
  }),
  z.strictObject({ ...envelope, type: z.literal("ping") }),
  /**
   * The complete catalog, sent after the handshake and after every change. Null: the library does
   * not fit into one message, so no tool is offered (never a truncated list).
   */
  z.strictObject({
    ...envelope,
    type: z.literal("catalog"),
    recordings: z.array(catalogEntrySchema).nullable(),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("result"),
    id: requestId,
    outcome: agentOutcomeSchema,
  }),
]);
export type ExtensionMessage = z.infer<typeof extensionMessageSchema>;

export type ParsedBridgeMessage<T> =
  | { ok: true; message: T }
  | { ok: false; error: "malformed" | "unsupported_version" };

function parseWith<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): ParsedBridgeMessage<T> {
  if (typeof raw !== "string" || raw.length > maxBridgeMessageBytes)
    return { ok: false, error: "malformed" };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed" };
  }
  if (typeof data !== "object" || data === null || !("v" in data))
    return { ok: false, error: "malformed" };
  if (data.v !== bridgeProtocolVersion)
    return { ok: false, error: "unsupported_version" };
  const parsed = schema.safeParse(data);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : { ok: false, error: "malformed" };
}

export const parseServerMessage = (raw: unknown) =>
  parseWith(serverMessageSchema, raw);
export const parseExtensionMessage = (raw: unknown) =>
  parseWith(extensionMessageSchema, raw);

/**
 * The MCP tool name of a recording: a short slug of its name for readability, then the whole
 * recording id, so the name is unique and depends on nothing else in the catalog. At most 45
 * characters, so a client's prefixed form (`mcp__show-me-once__…`) stays within 64. A rename
 * changes the name; the recording id stays its identity.
 */
export function toolNameFor(recordingId: string, name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+/, "")
    .slice(0, 12)
    .replace(/_+$/, "");
  return `${slug === "" ? "recording" : slug}_${recordingId.toLowerCase().replaceAll("-", "")}`;
}
