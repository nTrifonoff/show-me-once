// Local, sanitized run and authorization diagnostics (M0b investigation). Kept in the extension
// (chrome.storage.session, shown on the spike page) and never sent to the agent or the MCP server.
// Built only from fixed vocabularies: command methods and input event types (never parameters),
// outcomes, stop reasons and dispatch states. Stop details are omitted: they can carry Chrome error text.
import { isRecord } from "./cdp/protocol.js";
import type { RunResult } from "./cdp/run.js";
import type {
  CleanupReport,
  CommandKind,
  CommandLogEntry,
  CommandOutcome,
} from "./cdp/session.js";
import type { DispatchState, StopReason } from "./cdp/stop.js";

export const maxDiagnostics = 20;
/** Long agent runs poll for up to 40 s; keeps each record (and the 20-record buffer) small. */
export const maxCommandsPerRun = 200;

export interface VisibilitySnapshot {
  tabActive: boolean;
  windowFocused: boolean;
  windowState: string;
}

export interface CommandSummary {
  index: number;
  method: string;
  label?: string;
  kind: CommandKind;
  outcome: CommandOutcome;
  /** Time the command took (or was awaited before giving up). */
  ms: number;
  /** When it was sent, in ms since the attach started. */
  startMs: number;
}

export interface RunDiagnostic {
  type: "run";
  at: string;
  source: "page" | "agent";
  tabId: number;
  status: RunResult["status"];
  durationMs: number;
  stop?: { stepIndex: number; reason: StopReason; dispatch: DispatchState };
  /** setup: attach or isolated-world creation; step: while executing a step. */
  phase?: "setup" | "step";
  /** The first command that did not complete with ok: the one that stopped the run. */
  failedCommand?: CommandSummary;
  slowestCommand?: CommandSummary;
  /** Sanitized command sequence (method, event type, kind, outcome, timing): the last maxCommandsPerRun. */
  commands: CommandSummary[];
  /** Total commands sent; larger than commands.length when the sequence was truncated. */
  commandCount: number;
  cleanup?: CleanupReport;
  /** Since the previous run (any source) returned; absent after a service-worker restart. */
  sincePreviousRunMs?: number;
  visibilityBefore?: VisibilitySnapshot;
  visibilityAfter?: VisibilitySnapshot;
}

export type AuthorizationEvent =
  | "granted"
  | "refused_page_mismatch"
  | "refused_target_changed"
  | "revoked_loading"
  | "revoked_url_changed"
  | "revoked_tab_removed"
  | "revoked_by_user"
  | "revoked_page_mismatch_before_run"
  | "agent_run_rejected_no_target_tab";

export interface AuthorizationDiagnostic {
  type: "authorization";
  at: string;
  /** Absent when no tab is involved (no authorized tab). */
  tabId?: number;
  event: AuthorizationEvent;
}

export type Diagnostic = RunDiagnostic | AuthorizationDiagnostic;

export interface RunContext {
  source: RunDiagnostic["source"];
  tabId: number;
  at: Date;
  sincePreviousRunMs?: number;
  visibilityBefore?: VisibilitySnapshot;
  visibilityAfter?: VisibilitySnapshot;
}

export function summarizeRun(
  result: RunResult,
  context: RunContext,
): RunDiagnostic {
  const allCommands = result.commandLog.map(summarizeCommand);
  const diagnostic: RunDiagnostic = {
    type: "run",
    at: context.at.toISOString(),
    source: context.source,
    tabId: context.tabId,
    status: result.status,
    durationMs: result.durationMs,
    commands: allCommands.slice(-maxCommandsPerRun),
    commandCount: allCommands.length,
  };
  if (result.stop !== undefined) {
    diagnostic.stop = {
      stepIndex: result.stop.stepIndex,
      reason: result.stop.reason,
      dispatch: result.stop.dispatch,
    };
    diagnostic.phase = result.stop.stepIndex < 0 ? "setup" : "step";
  }
  const failed = allCommands.find((command) => command.outcome !== "ok");
  if (failed !== undefined) diagnostic.failedCommand = failed;
  const slowest = allCommands.reduce<CommandSummary | undefined>(
    (max, command) =>
      max === undefined || command.ms > max.ms ? command : max,
    undefined,
  );
  if (slowest !== undefined) diagnostic.slowestCommand = slowest;
  if (result.cleanup !== undefined) diagnostic.cleanup = { ...result.cleanup };
  if (context.sincePreviousRunMs !== undefined)
    diagnostic.sincePreviousRunMs = context.sincePreviousRunMs;
  if (context.visibilityBefore !== undefined)
    diagnostic.visibilityBefore = context.visibilityBefore;
  if (context.visibilityAfter !== undefined)
    diagnostic.visibilityAfter = context.visibilityAfter;
  return diagnostic;
}

function summarizeCommand(
  entry: CommandLogEntry,
  index: number,
): CommandSummary {
  const summary: CommandSummary = {
    index,
    method: entry.method,
    kind: entry.kind,
    outcome: entry.outcome,
    ms: entry.ms,
    startMs: entry.startMs,
  };
  if (entry.label !== undefined) summary.label = entry.label;
  return summary;
}

/** One fixed-format line for the service-worker console. */
export function describeRun(diagnostic: RunDiagnostic): string {
  const parts = [
    `run ${diagnostic.source} tab=${String(diagnostic.tabId)}`,
    `status=${diagnostic.status}`,
    `duration=${String(diagnostic.durationMs)}ms`,
  ];
  if (diagnostic.stop !== undefined)
    parts.push(
      `stop=${diagnostic.stop.reason}/${diagnostic.stop.dispatch} phase=${diagnostic.phase ?? "?"}`,
    );
  const failed = diagnostic.failedCommand;
  if (failed !== undefined)
    parts.push(
      `failed=#${String(failed.index)} ${commandName(failed)} (${failed.kind}) outcome=${failed.outcome} after ${String(failed.ms)}ms, sent at ${String(failed.startMs)}ms`,
    );
  const slowest = diagnostic.slowestCommand;
  if (slowest !== undefined && slowest !== failed)
    parts.push(`slowest=${commandName(slowest)} ${String(slowest.ms)}ms`);
  return parts.join(" ");
}

const commandName = (command: CommandSummary): string =>
  command.label === undefined
    ? command.method
    : `${command.method}/${command.label}`;

/** Newest last, bounded. Entries that are not diagnostics (e.g. from an older build) are dropped. */
export function appendDiagnostic(
  existing: unknown,
  diagnostic: Diagnostic,
): Diagnostic[] {
  const items: unknown[] = Array.isArray(existing) ? existing : [];
  const kept = items.filter(
    (item): item is Diagnostic =>
      isRecord(item) && (item.type === "run" || item.type === "authorization"),
  );
  return [...kept, diagnostic].slice(-maxDiagnostics);
}
