// Recordings as MCP tools: the tool list from the extension's catalog, argument checks before
// anything is sent, and the structured result. Results carry ids, counts and reason codes only:
// never a value, page text, URL path, screenshot or error message.
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  Bridge,
  CallOutcome,
  Catalog,
  UnavailableReason,
} from "./bridge.js";
import {
  bridgeHost,
  bridgePort,
  maxMessageBytes,
  maxRunValueLength,
  toolNameFor,
  validateRunInputs,
  type AgentRejection,
  type AgentRun,
  type CatalogEntry,
} from "./protocol.js";

/** Room for the run message around the arguments in one bridge frame. */
const maxArgumentBytes = maxMessageBytes - 4096;

/** The longest any call waits for the extension's result, however many steps the recording has. */
export const maxRequestTimeoutMs = 30 * 60_000;

/**
 * How long a call waits for the extension's result. A run is bounded by the executor's own
 * per-step deadlines (about 10 s per wait); this is a generous backstop that grows with the
 * recording, capped at 30 minutes. The connection's heartbeat detects a vanished extension much
 * sooner. On timeout the run is cancelled remotely and the outcome reported as unknown.
 */
export const requestTimeoutMs = (steps: number): number =>
  Math.min(60_000 * (steps + 1), maxRequestTimeoutMs);

type RejectedReason =
  UnavailableReason | AgentRejection | "arguments_too_large";

export const rejectionMessage: Record<RejectedReason, string> = {
  not_paired:
    "The MCP server is not paired. Copy the setup command from the Show Me Once side panel (Agent access), re-add the server and restart the session.",
  port_in_use: `Port ${String(bridgePort)} on ${bridgeHost} is already in use, probably by another Show Me Once MCP server (for example a second Claude session). Close it and restart this server.`,
  listen_failed: `The bridge could not listen on ${bridgeHost}:${String(bridgePort)}. Restart the server.`,
  extension_not_connected:
    "The extension is not connected. Make sure Chrome is running with Show Me Once loaded and paired; it reconnects within about 30 seconds.",
  busy: "Another run or recording is in progress. Nothing was queued; try again when it has finished.",
  cancelled: "The call was cancelled before anything was sent.",
  catalog_too_large:
    "The extension's library is too large to offer as tools. Delete some recordings in the side panel.",
  duplicate_request: "The extension refused a repeated request id.",
  agent_runs_off:
    "Agent runs are off. The user can turn on 'Allow agent runs' in the Show Me Once side panel.",
  no_browser_window: "No Chrome window is open to run the recording in.",
  recording_not_found: "The recording no longer exists. List the tools again.",
  recording_unreadable: "The saved recording could not be read.",
  invalid_inputs:
    "Some arguments do not fit the recording's inputs (see inputErrors and unexpectedArguments; only the tool's listed parameters are accepted).",
  arguments_too_large: "The arguments are too large to send.",
  no_start_url:
    "The recording's start page cannot be opened safely (its address was not stored).",
  tab_open_failed: "The run's tab could not be opened.",
  storage_full:
    "The browser's storage is full; the run could not be saved, so it did not start.",
  storage_failed: "The run could not be saved, so it did not start.",
};

const unknownMessage =
  "The request reached the extension but its outcome was not observed: the run may or may not have started and may still be finishing. It was not retried. Check the run history in the Show Me Once side panel before calling again.";

export function listTools(catalog: Catalog | undefined): Tool[] {
  return (catalog ?? []).map(toTool);
}

/** Recording names and labels are user- or page-provided: one line, no control characters. */
const clean = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
/** In descriptions they appear as quoted data only. */
const quote = (text: string): string => JSON.stringify(clean(text));

const stepCount = (count: number): string =>
  `${String(count)} step${count === 1 ? "" : "s"}`;

function toTool(entry: CatalogEntry): Tool {
  const where = entry.origin === null ? "" : ` at ${entry.origin}`;
  return {
    name: toolNameFor(entry.recordingId, entry.name),
    title: clean(entry.name),
    description:
      `Runs the saved browser recording ${quote(entry.name)} (${stepCount(entry.steps)}) again in a new Chrome tab${where}, with real browser input. ` +
      "Every step is checked; the run stops instead of guessing. The user sees the run in the Show Me Once side panel and can stop it. " +
      "Returns the run id, the outcome, step counts and, when it stopped, the step and a reason code." +
      (entry.inputs.length === 0 ? " Takes no parameters." : ""),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        entry.inputs.map((input) => [
          input.name,
          {
            type: "string",
            maxLength: Math.min(
              input.maxLength ?? maxRunValueLength,
              maxRunValueLength,
            ),
            description: `Text for the field labelled ${quote(input.label)}. Required; an empty string leaves the field empty.${input.multiline ? "" : " Single line."}`,
          },
        ]),
      ),
      required: entry.inputs.map((input) => input.name),
      additionalProperties: false,
    },
  };
}

export async function callTool(
  bridge: Bridge | undefined,
  params: { name: string; arguments?: Record<string, unknown> | undefined },
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (bridge === undefined) return rejected("not_paired");
  const listening = await bridge.listening;
  if (listening !== "listening") return rejected(listening);
  const catalog = await bridge.waitForCatalog(signal);
  if (signal.aborted) return rejected("cancelled");
  if (catalog === undefined) return rejected("extension_not_connected");
  if (catalog === null) return rejected("catalog_too_large");
  const entry = catalog.find(
    (candidate) =>
      toolNameFor(candidate.recordingId, candidate.name) === params.name,
  );
  // A protocol error: the client asked for a tool that is not in the list (renamed or deleted).
  if (entry === undefined)
    throw new McpError(
      ErrorCode.InvalidParams,
      "Unknown tool. The recording may have been deleted; list the tools again.",
    );

  // Checked here and again by the extension against the recording it runs; nothing is sent if
  // they do not fit.
  const validation = validateRunInputs(entry.inputs, params.arguments ?? {});
  if (!validation.ok) {
    if (validation.tooLarge && validation.errors.size === 0)
      return rejected("arguments_too_large");
    return rejected(
      "invalid_inputs",
      [...validation.errors].map(([name, error]) => ({ name, error })),
      validation.unexpected,
    );
  }
  const args = Object.fromEntries(
    entry.inputs.map((input) => [
      input.name,
      validation.values.get(input.id) ?? "",
    ]),
  );
  if (Buffer.byteLength(JSON.stringify(args)) > maxArgumentBytes)
    return rejected("arguments_too_large");

  return toResult(
    await bridge.call(
      entry.recordingId,
      args,
      requestTimeoutMs(entry.steps),
      signal,
    ),
  );
}

export function toResult(outcome: CallOutcome): CallToolResult {
  switch (outcome.kind) {
    case "unavailable":
      return rejected(outcome.reason);
    case "rejected":
      return rejected(
        outcome.reason,
        outcome.inputErrors,
        outcome.unexpectedArguments === true,
      );
    case "run":
      return result(
        {
          outcome: outcome.run.status,
          runId: outcome.run.runId,
          steps: outcome.run.steps,
          // Present only when false: the run history does not hold this outcome.
          ...(outcome.run.saved ? {} : { saved: false }),
          ...(outcome.run.stop === null ? {} : { stop: outcome.run.stop }),
          message: runMessage(outcome.run),
        },
        // A run whose outcome was not saved is never reported as a plain success.
        outcome.run.status !== "completed" || !outcome.run.saved,
      );
    case "error":
      return result(
        {
          outcome: "unknown",
          reason: "extension_error",
          message: unknownMessage,
        },
        true,
      );
    case "interrupted":
      return result(
        { outcome: "unknown", reason: outcome.reason, message: unknownMessage },
        true,
      );
    default:
      return assertNever(outcome);
  }
}

function rejected(
  reason: RejectedReason,
  inputErrors: readonly { name: string; error: string }[] = [],
  unexpectedArguments = false,
): CallToolResult {
  return result(
    {
      outcome: "rejected",
      reason,
      ...(inputErrors.length === 0 ? {} : { inputErrors }),
      // Their names are the caller's text and are never repeated.
      ...(unexpectedArguments ? { unexpectedArguments: true } : {}),
      message: `${rejectionMessage[reason]} Nothing was executed.`,
    },
    true,
  );
}

function runMessage(run: AgentRun): string {
  const unsaved = run.saved
    ? ""
    : " The run could not be saved: the Show Me Once run history does not show this outcome.";
  return outcomeMessage(run) + unsaved;
}

function outcomeMessage(run: AgentRun): string {
  const total = String(run.steps.total);
  if (run.stop === null)
    return run.steps.total === 1
      ? "The step ran and was verified."
      : `All ${total} steps ran and were verified.`;
  const where =
    run.stop.stepIndex < 0
      ? "before its first step"
      : `at step ${String(run.stop.stepIndex + 1)} of ${total}`;
  const why =
    run.status === "cancelled"
      ? "it was cancelled"
      : run.status === "interrupted"
        ? "the extension stopped while it was running"
        : `of ${run.stop.reason}`;
  const effect =
    run.stop.dispatch === "in_flight_unknown"
      ? " That step's action may or may not have taken effect."
      : run.stop.dispatch === "dispatched"
        ? " That step's action was performed but could not be confirmed."
        : run.stop.dispatch === "preparatory"
          ? " That step only scrolled, moved the pointer or focused; its action was not performed."
          : " That step's action was not performed.";
  return `The run stopped ${where} because ${why}. ${stepCount(run.steps.passed)} before it ${run.steps.passed === 1 ? "was" : "were"} verified; nothing was retried.${effect}`;
}

function result(
  summary: Record<string, unknown>,
  isError: boolean,
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(summary) }],
    structuredContent: summary,
    isError,
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled outcome: ${JSON.stringify(value)}`);
}
