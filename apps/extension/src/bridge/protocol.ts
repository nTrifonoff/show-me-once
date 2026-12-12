// Bridge protocol, extension side: the message contracts are shared with the MCP server
// (packages/shared/src/bridge.ts); the HMAC handshake proofs use WebCrypto here and node:crypto in
// the server (apps/mcp-server/src/protocol.ts).
export {
  bridgeProtocolVersion as protocolVersion,
  maxBridgeMessageBytes as maxMessageBytes,
  parseServerMessage,
} from "@show-me-once/shared";

export const bridgeUrl = "ws://127.0.0.1:47615/bridge";

const random32Pattern = /^[A-Za-z0-9_-]{43}$/;
const isRandom32 = (value: unknown): value is string =>
  typeof value === "string" && random32Pattern.test(value);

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

/** The handshake is unchanged since protocol v1, hence its label. */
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
