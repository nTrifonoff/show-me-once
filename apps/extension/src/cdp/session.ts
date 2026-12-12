import { StopError, type StopReason } from "./stop.js";

type DetachListener = (
  source: chrome.debugger.Debuggee,
  reason: string,
) => void;

/** The subset of chrome.debugger the session uses; injectable so lifecycle semantics are unit-testable. */
export interface DebuggerTransport {
  attach(
    target: chrome.debugger.Debuggee,
    requiredVersion: string,
  ): Promise<void>;
  detach(target: chrome.debugger.Debuggee): Promise<void>;
  sendCommand(
    target: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): Promise<unknown>;
  onDetach: {
    addListener(callback: DetachListener): void;
    removeListener(callback: DetachListener): void;
  };
}

/**
 * - query: inspection/preparation; refused once cancelled.
 * - input: starts a new user-visible action; refused once cancelled.
 * - gesture-end: completes a gesture whose start was already sent (mouseReleased, keyUp); not refused by cancellation.
 * - cleanup: releases resources; not refused by cancellation; shorter timeout.
 */
export type CommandKind = "query" | "input" | "gesture-end" | "cleanup";

export type CommandOutcome =
  "pending" | "ok" | "error" | "timeout" | "cancelled" | "detached" | "refused";

/** Evidence of what was sent. Never contains command parameters, so typed values cannot leak. */
export interface CommandLogEntry {
  method: string;
  /** Input event type only (e.g. mousePressed, keyDown); never keys or text. */
  label?: string;
  kind: CommandKind;
  outcome: CommandOutcome;
  ms: number;
  /** When the command was sent, in ms since the attach started (timing evidence only). */
  startMs: number;
}

export type CleanupOutcome = "ok" | "failed" | "timeout" | "skipped_detached";

export interface CleanupReport {
  objectGroupRelease: CleanupOutcome;
  detach: CleanupOutcome;
  /** Set when Chrome detached the session (e.g. target_closed, canceled_by_user). */
  detachReason?: string;
  /** Commands still awaited when close() ran; expected 0. */
  pendingCommandsAtClose: number;
}

export interface CdpSession {
  readonly tabId: number;
  readonly objectGroup: string;
  readonly commandLog: readonly CommandLogEntry[];
  query(method: string, params?: object): Promise<unknown>;
  input(method: string, params: object): Promise<void>;
  endGesture(method: string, params: object): Promise<void>;
  cleanup(method: string, params?: object): Promise<CleanupOutcome>;
  /** Idempotent; always removes local listeners, even when Chrome-side cleanup fails or times out. */
  close(): Promise<CleanupReport>;
}

export interface SessionOptions {
  transport?: DebuggerTransport;
  commandTimeoutMs?: number;
  cleanupTimeoutMs?: number;
}

const protocolVersion = "1.3";

export async function attachSession(
  tabId: number,
  signal: AbortSignal,
  options: SessionOptions = {},
): Promise<CdpSession> {
  const transport = options.transport ?? chrome.debugger;
  const commandTimeoutMs = options.commandTimeoutMs ?? 5000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 1000;
  const debuggee: chrome.debugger.Debuggee = { tabId };
  const objectGroup = `show-me-once-${crypto.randomUUID()}`;
  const commandLog: CommandLogEntry[] = [];
  const sessionStartedAt = Date.now();
  const pendingDetachWaiters = new Set<(reason: string) => void>();
  let detachReason: string | undefined;
  let closed = false;
  let closing: Promise<CleanupReport> | undefined;

  if (signal.aborted) throw new StopError("cancelled");

  const onDetach: DetachListener = (source, reason) => {
    if (source.tabId !== tabId) return;
    detachReason = reason;
    for (const waiter of [...pendingDetachWaiters]) waiter(reason);
  };
  transport.onDetach.addListener(onDetach);

  const attaching = transport.attach(debuggee, protocolVersion);
  const attached = await bounded(attaching, commandTimeoutMs);
  if (attached.kind !== "ok") {
    transport.onDetach.removeListener(onDetach);
    if (attached.kind === "timeout") {
      // Chrome cannot cancel an attach. Detaching now would race it (and fail as "not attached"),
      // leaving the late attach orphaned, so detach only once it actually completes. Nothing awaits
      // this chain, so its outcome is reported as not observed; a late attach failure needs no cleanup.
      void attaching
        .then(() => transport.detach(debuggee))
        .catch(() => undefined);
    }
    throw new StopError(
      "attach_failed",
      "none",
      attached.kind === "failed"
        ? attached.message
        : "attach timed out; a late attach is detached when it completes (outcome not observed)",
    );
  }

  function send(
    kind: CommandKind,
    method: string,
    params?: object,
  ): Promise<unknown> {
    const startedAt = Date.now();
    const entry: CommandLogEntry = {
      method,
      kind,
      outcome: "pending",
      ms: 0,
      startMs: startedAt - sessionStartedAt,
    };
    const label = inputLabel(method, params);
    if (label !== undefined) entry.label = label;
    commandLog.push(entry);
    const sendsInput = kind === "input" || kind === "gesture-end";
    const refusedByCancel = kind === "query" || kind === "input";

    if (closed || detachReason !== undefined) {
      entry.outcome = "detached";
      return Promise.reject(
        new StopError(
          "debugger_detached",
          "none",
          detachReason ?? "session closed",
        ),
      );
    }
    if (refusedByCancel && signal.aborted) {
      entry.outcome = "refused";
      return Promise.reject(
        new StopError("cancelled", "none", `${method} not sent`),
      );
    }

    const timeoutMs = kind === "cleanup" ? cleanupTimeoutMs : commandTimeoutMs;
    return new Promise((resolve, reject) => {
      let settled = false;
      const release = (): void => {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        pendingDetachWaiters.delete(onDetached);
        entry.ms = Date.now() - startedAt;
      };
      // Rejecting here only stops waiting: Chrome cannot cancel a command that was already sent.
      const fail = (
        outcome: CommandOutcome,
        reason: StopReason,
        detail: string,
      ): void => {
        if (settled) return;
        release();
        entry.outcome = outcome;
        reject(
          new StopError(
            reason,
            sendsInput ? "in_flight_unknown" : "none",
            detail,
          ),
        );
      };
      const timer = setTimeout(() => {
        fail(
          "timeout",
          sendsInput ? "dispatch_outcome_unknown" : "cdp_timeout",
          `${method} exceeded ${String(timeoutMs)}ms`,
        );
      }, timeoutMs);
      const onAbort = (): void => {
        fail("cancelled", "cancelled", `${method} was in flight`);
      };
      const onDetached = (reason: string): void => {
        fail("detached", "debugger_detached", reason);
      };
      if (refusedByCancel)
        signal.addEventListener("abort", onAbort, { once: true });
      pendingDetachWaiters.add(onDetached);

      transport.sendCommand(debuggee, method, params).then(
        (result) => {
          if (settled) return;
          release();
          entry.outcome = "ok";
          resolve(result);
        },
        (error: unknown) => {
          const message = errorMessage(error);
          // Detached without an onDetach event (e.g. by another part of this extension): the
          // session is gone; later commands are refused like after a reported detach. Chrome
          // rejects a command that was in flight at that moment with "Detached while handling
          // command." and later ones with "Debugger is not attached to the tab …".
          if (/not attached|detached while handling/i.test(message)) {
            detachReason ??= "not attached";
            fail("detached", "debugger_detached", `${method}: ${message}`);
            return;
          }
          fail(
            "error",
            sendsInput ? "dispatch_outcome_unknown" : "cdp_command_failed",
            `${method}: ${message}`,
          );
        },
      );
    });
  }

  async function cleanup(
    method: string,
    params?: object,
  ): Promise<CleanupOutcome> {
    try {
      await send("cleanup", method, params);
      return "ok";
    } catch (error) {
      if (!(error instanceof StopError)) return "failed";
      if (error.reason === "cdp_timeout") return "timeout";
      if (error.reason === "debugger_detached") return "skipped_detached";
      return "failed";
    }
  }

  return {
    tabId,
    objectGroup,
    commandLog,
    query: (method, params) => send("query", method, params),
    input: async (method, params) => {
      await send("input", method, params);
    },
    endGesture: async (method, params) => {
      await send("gesture-end", method, params);
    },
    cleanup,
    close: () => {
      closing ??= (async (): Promise<CleanupReport> => {
        const pendingCommandsAtClose = pendingDetachWaiters.size;
        const objectGroupRelease = await cleanup("Runtime.releaseObjectGroup", {
          objectGroup,
        });
        let detach: CleanupOutcome = "skipped_detached";
        if (detachReason === undefined) {
          const detached = await bounded(
            transport.detach(debuggee),
            cleanupTimeoutMs,
          );
          detach = detached.kind === "ok" ? "ok" : detached.kind;
        }
        closed = true;
        transport.onDetach.removeListener(onDetach);
        for (const waiter of [...pendingDetachWaiters])
          waiter("session closed");
        const report: CleanupReport = {
          objectGroupRelease,
          detach,
          pendingCommandsAtClose,
        };
        if (detachReason !== undefined) report.detachReason = detachReason;
        return report;
      })();
      return closing;
    },
  };
}

type Bounded<T> =
  | { kind: "ok"; value: T }
  | { kind: "timeout" }
  | { kind: "failed"; message: string };

async function bounded<T>(
  promise: Promise<T>,
  ms: number,
): Promise<Bounded<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Bounded<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "timeout" });
    }, ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Bounded<T> => ({ kind: "ok", value }),
        (error: unknown): Bounded<T> => ({
          kind: "failed",
          message: errorMessage(error),
        }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function inputLabel(
  method: string,
  params: object | undefined,
): string | undefined {
  if (
    !method.startsWith("Input.") ||
    params === undefined ||
    !("type" in params)
  )
    return undefined;
  return typeof params.type === "string" ? params.type : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
