// Test helper (not part of the server bundle): plays the extension's side of the bridge.
import { once } from "node:events";
import { expect } from "vitest";
import WebSocket from "ws";
import type { Bridge } from "./bridge.js";
import { computeProof, randomNonce } from "./protocol.js";

/** Disposable credentials only. */
export const token = randomNonce();
export const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

export type Message = Record<string, unknown>;

export interface Peer {
  socket: WebSocket;
  next(): Promise<Message>;
  /** Messages received but not yet taken with next(). */
  unread(): Message[];
  send(message: unknown): void;
  closeCode: Promise<number>;
}

export function connect(
  bridge: Bridge,
  options: { origin?: string | null; path?: string; host?: string } = {},
): WebSocket {
  const headers: Record<string, string> = {};
  if (options.host !== undefined) headers.host = options.host;
  const requestOrigin =
    options.origin === undefined ? origin : (options.origin ?? undefined);
  return new WebSocket(
    `ws://127.0.0.1:${String(bridge.port())}${options.path ?? "/bridge"}`,
    requestOrigin === undefined
      ? { headers }
      : { headers, origin: requestOrigin },
  );
}

export function peer(socket: WebSocket): Peer {
  const queue: Message[] = [];
  const waiters: ((message: Message) => void)[] = [];
  socket.on("message", (data) => {
    // ws delivers frames as a Buffer by default.
    const message = JSON.parse((data as Buffer).toString("utf8")) as Message;
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(message);
    else waiter(message);
  });
  socket.on("error", () => undefined);
  const closeCode = new Promise<number>((resolve) => {
    socket.on("close", (code) => {
      resolve(code);
    });
  });
  return {
    socket,
    next: () => {
      const message = queue.shift();
      return message === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(message);
    },
    unread: () => [...queue],
    send: (message) => {
      socket.send(
        typeof message === "string" ? message : JSON.stringify(message),
      );
    },
    closeCode,
  };
}

export const field = (message: Message, key: string): string => {
  const value = message[key];
  if (typeof value !== "string") throw new Error(`missing ${key}`);
  return value;
};

/** Plays the extension's side of the handshake with `clientToken`. */
export async function handshake(
  bridge: Bridge,
  clientToken = token,
): Promise<{ peer: Peer; ready: Message }> {
  const p = peer(connect(bridge));
  await once(p.socket, "open");
  const clientNonce = randomNonce();
  p.send({ v: 2, type: "hello", clientNonce });
  const challenge = await p.next();
  const serverNonce = field(challenge, "serverNonce");
  // The server proves it holds the token before the client reveals anything.
  expect(field(challenge, "serverProof")).toBe(
    computeProof(token, "server", clientNonce, serverNonce),
  );
  p.send({
    v: 2,
    type: "auth",
    clientProof: computeProof(clientToken, "client", clientNonce, serverNonce),
  });
  const ready = await Promise.race([
    p.next(),
    p.closeCode.then((code) => ({ closed: code })),
  ]);
  return { peer: p, ready };
}

export async function authenticated(bridge: Bridge): Promise<Peer> {
  const { peer: p, ready } = await handshake(bridge);
  expect(ready).toEqual({ v: 2, type: "ready" });
  return p;
}

export const settle = (ms = 150): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
