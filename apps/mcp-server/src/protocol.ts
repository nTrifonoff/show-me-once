// Bridge protocol v1, server side: validation of extension messages and HMAC proofs.
// The extension's counterpart is apps/extension/src/bridge/protocol.ts; a contract test runs both.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const protocolVersion = 1;
export const maxMessageBytes = 64 * 1024;
export const maxTextLength = 1000;
export const toolName = "spike_fill_name";

/** 32 random bytes, base64url without padding. Used for the pairing token and both nonces. */
const random32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** HMAC-SHA256 output, base64url without padding. */
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const requestId = z.uuid();

export const extensionIdPattern = /^[a-p]{32}$/;
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

const stopReason = z.enum([
  "attach_failed",
  "target_not_foreground",
  "target_changed",
  "cdp_command_failed",
  "cdp_timeout",
  "debugger_detached",
  "cancelled",
  "target_not_found",
  "ambiguous_target",
  "target_hidden",
  "target_disabled",
  "sensitive_target",
  "unsupported_target",
  "focus_lost",
  "target_outside_viewport",
  "target_obstructed",
  "target_moving",
  "target_unstable",
  "dispatch_outcome_unknown",
  "delivery_not_verified",
  "effect_not_verified",
]);
const dispatchState = z.enum([
  "none",
  "preparatory",
  "dispatched",
  "in_flight_unknown",
]);
const action = z.enum(["click", "replaceText", "setChecked", "selectOption"]);

/** The allowlisted run result the extension may return. Strict: unknown fields are rejected. */
export const agentRunResult = z.strictObject({
  status: z.enum(["completed", "stopped", "failed"]),
  steps: z
    .array(
      z.strictObject({
        index: z.int().nonnegative(),
        action,
        status: z.enum(["passed", "stopped"]),
        reason: stopReason.optional(),
        dispatch: dispatchState.optional(),
      }),
    )
    .max(50),
  stop: z
    .strictObject({
      stepIndex: z.int().min(-1),
      reason: stopReason,
      dispatch: dispatchState,
    })
    .optional(),
  failure: z.literal("internal_error").optional(),
  durationMs: z.int().nonnegative(),
});
export type AgentRunResult = z.infer<typeof agentRunResult>;

export const rejectionReason = z.enum([
  "busy",
  "duplicate_request",
  "no_target_tab",
  "target_page_mismatch",
  "invalid_request",
]);
export type RejectionReason = z.infer<typeof rejectionReason>;

const extensionMessage = z.discriminatedUnion("type", [
  z.strictObject({
    v: z.literal(protocolVersion),
    type: z.literal("hello"),
    clientNonce: random32,
  }),
  z.strictObject({
    v: z.literal(protocolVersion),
    type: z.literal("auth"),
    clientProof: proof,
  }),
  z.strictObject({ v: z.literal(protocolVersion), type: z.literal("ping") }),
  z.strictObject({
    v: z.literal(protocolVersion),
    type: z.literal("result"),
    id: requestId,
    outcome: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("rejected"), reason: rejectionReason }),
      z.strictObject({ kind: z.literal("run"), result: agentRunResult }),
    ]),
  }),
]);
export type ExtensionMessage = z.infer<typeof extensionMessage>;

export type ParsedMessage =
  | { ok: true; message: ExtensionMessage }
  | { ok: false; error: "malformed" | "unsupported_version" };

/** Size is bounded by the socket's maxPayload before this runs. */
export function parseExtensionMessage(raw: string): ParsedMessage {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed" };
  }
  if (typeof data !== "object" || data === null || !("v" in data))
    return { ok: false, error: "malformed" };
  if (data.v !== protocolVersion)
    return { ok: false, error: "unsupported_version" };
  const parsed = extensionMessage.safeParse(data);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : { ok: false, error: "malformed" };
}

export type ProofRole = "server" | "client";

/** Role-separated proof over both nonces, so a proof can be neither reflected nor replayed. */
export function computeProof(
  token: string,
  role: ProofRole,
  clientNonce: string,
  serverNonce: string,
): string {
  return createHmac("sha256", token)
    .update(`show-me-once-bridge-v1|${role}|${clientNonce}|${serverNonce}`)
    .digest("base64url");
}

export function proofMatches(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function randomNonce(): string {
  return randomBytes(32).toString("base64url");
}
