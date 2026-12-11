// Bridge protocol v1, extension side: strict parsing of server messages, HMAC proofs (WebCrypto)
// and the allowlisted result returned to the agent. Server counterpart: apps/mcp-server/src/protocol.ts.
import { isRecord } from "../cdp/protocol.js";
import type { RunResult, Step } from "../cdp/run.js";
import type { DispatchState, StopReason } from "../cdp/stop.js";

export const protocolVersion = 1;
export const bridgeUrl = "ws://127.0.0.1:47615/bridge";
export const maxMessageBytes = 64 * 1024;
export const maxTextLength = 1000;
export const toolName = "spike_fill_name";

const random32Pattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ServerMessage =
  | { type: "challenge"; serverNonce: string; serverProof: string }
  | { type: "ready" }
  | { type: "pong" }
  | { type: "run"; id: string; text: string }
  | { type: "cancel"; id: string };

export type ParsedServerMessage =
  | { ok: true; message: ServerMessage }
  | { ok: false; error: "malformed" | "unsupported_version" };

export function parseServerMessage(raw: unknown): ParsedServerMessage {
  const malformed = { ok: false, error: "malformed" } as const;
  if (typeof raw !== "string" || raw.length > maxMessageBytes) return malformed;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return malformed;
  }
  if (!isRecord(data) || !("v" in data)) return malformed;
  if (data.v !== protocolVersion)
    return { ok: false, error: "unsupported_version" };
  const ok = (message: ServerMessage): ParsedServerMessage => ({
    ok: true,
    message,
  });
  switch (data.type) {
    case "challenge":
      return hasKeys(data, ["serverNonce", "serverProof"]) &&
        isRandom32(data.serverNonce) &&
        isRandom32(data.serverProof)
        ? ok({
            type: "challenge",
            serverNonce: data.serverNonce,
            serverProof: data.serverProof,
          })
        : malformed;
    case "ready":
    case "pong":
      return hasKeys(data, []) ? ok({ type: data.type }) : malformed;
    case "run": {
      const args = data.args;
      return hasKeys(data, ["id", "tool", "args"]) &&
        isUuid(data.id) &&
        data.tool === toolName &&
        isRecord(args) &&
        hasKeys(args, ["text"], false) &&
        typeof args.text === "string" &&
        args.text.length <= maxTextLength
        ? ok({ type: "run", id: data.id, text: args.text })
        : malformed;
    }
    case "cancel":
      return hasKeys(data, ["id"]) && isUuid(data.id)
        ? ok({ type: "cancel", id: data.id })
        : malformed;
    default:
      return malformed;
  }
}

/** Exactly the given keys (plus the envelope's v and type, unless `envelope` is false). */
function hasKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  envelope = true,
): boolean {
  const expected = envelope ? ["v", "type", ...keys] : keys;
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => actual.includes(key))
  );
}

const isRandom32 = (value: unknown): value is string =>
  typeof value === "string" && random32Pattern.test(value);
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);

export type RejectionReason =
  | "busy"
  | "duplicate_request"
  | "no_target_tab"
  | "target_page_mismatch"
  | "invalid_request";

/** What the agent may learn about a run. No input text, page data, details, logs or evidence. */
export interface AgentRunResult {
  status: RunResult["status"];
  steps: {
    index: number;
    action: Step["action"];
    status: "passed" | "stopped";
    reason?: StopReason;
    dispatch?: DispatchState;
  }[];
  stop?: { stepIndex: number; reason: StopReason; dispatch: DispatchState };
  failure?: "internal_error";
  durationMs: number;
}

export type ExecutionOutcome =
  | { kind: "rejected"; reason: RejectionReason }
  | { kind: "run"; result: AgentRunResult };

export function toAgentResult(result: RunResult): AgentRunResult {
  const agentResult: AgentRunResult = {
    status: result.status,
    steps: result.steps.map((step) =>
      step.status === "passed"
        ? { index: step.index, action: step.action, status: step.status }
        : {
            index: step.index,
            action: step.action,
            status: step.status,
            reason: step.reason,
            dispatch: step.dispatch,
          },
    ),
    durationMs: result.durationMs,
  };
  if (result.stop !== undefined)
    agentResult.stop = {
      stepIndex: result.stop.stepIndex,
      reason: result.stop.reason,
      dispatch: result.stop.dispatch,
    };
  if (result.status === "failed") agentResult.failure = "internal_error";
  return agentResult;
}

export type ProofRole = "server" | "client";

const encoder = new TextEncoder();

function proofKey(token: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

const proofInput = (
  role: ProofRole,
  clientNonce: string,
  serverNonce: string,
): Uint8Array<ArrayBuffer> =>
  encoder.encode(
    `show-me-once-bridge-v1|${role}|${clientNonce}|${serverNonce}`,
  );

export async function computeProof(
  token: string,
  role: ProofRole,
  clientNonce: string,
  serverNonce: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await proofKey(token),
    proofInput(role, clientNonce, serverNonce),
  );
  return toBase64url(new Uint8Array(signature));
}

/** WebCrypto's HMAC verify compares in constant time. */
export async function verifyProof(
  token: string,
  role: ProofRole,
  clientNonce: string,
  serverNonce: string,
  proof: string,
): Promise<boolean> {
  if (!random32Pattern.test(proof)) return false;
  return crypto.subtle.verify(
    "HMAC",
    await proofKey(token),
    fromBase64url(proof),
    proofInput(role, clientNonce, serverNonce),
  );
}

/** 32 cryptographically random bytes, base64url without padding: pairing tokens and nonces. */
export function randomToken(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

export const isToken = (value: unknown): value is string => isRandom32(value);

function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
