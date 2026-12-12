// Bridge protocol, server side: the message contracts are shared with the extension
// (packages/shared/src/bridge.ts); the HMAC handshake proofs use node:crypto here and WebCrypto in
// the extension (apps/extension/src/bridge/protocol.ts). A contract test runs both.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// The server is bundled (vite.mcp.config.ts) and stays outside the pnpm workspace, so it reaches
// the shared contracts by path.
export {
  bridgeProtocolVersion as protocolVersion,
  maxBridgeMessageBytes as maxMessageBytes,
  parseExtensionMessage,
  toolNameFor,
  type AgentOutcome,
  type AgentRejection,
  type AgentRun,
  type CatalogEntry,
} from "../../../packages/shared/src/bridge.js";
export {
  maxRunValueLength,
  validateRunInputs,
} from "../../../packages/shared/src/run-inputs.js";

export const bridgeHost = "127.0.0.1";
export const bridgePort = 47615;

export const extensionIdPattern = /^[a-p]{32}$/;
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export type ProofRole = "server" | "client";

/** Role-separated proof (the handshake is unchanged since protocol v1, hence its label) over both nonces, so a proof can be neither reflected nor replayed. */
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
