import type { CdpSession } from "./session.js";
import { StopError } from "./stop.js";

/** Where a page function runs: on a retained object, or with the isolated world's global. */
export type CallTarget = { objectId: string } | { executionContextId: number };
export type CallArgument = { value: unknown } | { objectId: string };

// Page functions are serialized with Function.prototype.toString, so they must be self-contained.
type PageFunction = (...args: never[]) => unknown;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Creates a private execution context in the main frame; page scripts cannot reach its globals. */
export async function createIsolatedWorld(
  session: CdpSession,
): Promise<number> {
  const tree = await session.query("Page.getFrameTree");
  const frame =
    isRecord(tree) && isRecord(tree.frameTree)
      ? tree.frameTree.frame
      : undefined;
  const frameId = isRecord(frame) ? frame.id : undefined;
  if (typeof frameId !== "string")
    throw new StopError("cdp_command_failed", "none", "main frame id missing");
  const world = await session.query("Page.createIsolatedWorld", {
    frameId,
    worldName: "show-me-once",
  });
  const contextId = isRecord(world) ? world.executionContextId : undefined;
  if (typeof contextId !== "number")
    throw new StopError(
      "cdp_command_failed",
      "none",
      "isolated world id missing",
    );
  return contextId;
}

async function call(
  session: CdpSession,
  target: CallTarget,
  fn: PageFunction,
  args: readonly CallArgument[],
  returnByValue: boolean,
): Promise<Record<string, unknown>> {
  const response = await session.query("Runtime.callFunctionOn", {
    ...target,
    functionDeclaration: fn.toString(),
    arguments: args,
    returnByValue,
    objectGroup: session.objectGroup,
  });
  if (!isRecord(response) || !isRecord(response.result)) {
    throw new StopError(
      "cdp_command_failed",
      "none",
      "malformed Runtime.callFunctionOn response",
    );
  }
  // Exception text can echo page content, so only the fact of the exception is reported.
  if (response.exceptionDetails !== undefined) {
    throw new StopError(
      "cdp_command_failed",
      "none",
      `page function ${fn.name || "anonymous"} threw`,
    );
  }
  return response.result;
}

export async function callForValue(
  session: CdpSession,
  target: CallTarget,
  fn: PageFunction,
  args: readonly CallArgument[] = [],
): Promise<unknown> {
  return (await call(session, target, fn, args, true)).value;
}

/** Returns a retained object id (released with the session's object group), or undefined for null/undefined. */
export async function callForHandle(
  session: CdpSession,
  target: CallTarget,
  fn: PageFunction,
  args: readonly CallArgument[] = [],
): Promise<string | undefined> {
  const objectId = (await call(session, target, fn, args, false)).objectId;
  return typeof objectId === "string" ? objectId : undefined;
}

export async function callForBoolean(
  session: CdpSession,
  target: CallTarget,
  fn: PageFunction,
  args: readonly CallArgument[] = [],
): Promise<boolean> {
  const value = await callForValue(session, target, fn, args);
  if (typeof value !== "boolean")
    throw new StopError(
      "cdp_command_failed",
      "none",
      `${fn.name} returned non-boolean`,
    );
  return value;
}
