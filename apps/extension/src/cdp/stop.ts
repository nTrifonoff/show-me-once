/** Why an execution stopped. Every non-success terminal path maps to exactly one reason. */
export type StopReason =
  | "attach_failed"
  | "target_not_foreground"
  | "target_changed"
  | "cdp_command_failed"
  | "cdp_timeout"
  | "debugger_detached"
  | "cancelled"
  | "target_not_found"
  | "ambiguous_target"
  | "target_hidden"
  | "target_disabled"
  | "sensitive_target"
  | "unsupported_target"
  | "focus_lost"
  | "target_outside_viewport"
  | "target_obstructed"
  | "target_moving"
  | "target_unstable"
  | "dispatch_outcome_unknown"
  | "delivery_not_verified"
  | "effect_not_verified";

/**
 * What is known about this step's effect on the page when it stopped, from least to most.
 * - none: nothing that changes page state was sent.
 * - preparatory: only preparation was sent (scroll into view, pointer move, focus). These are real
 *   browser interactions and can trigger page handlers (hover menus, scroll listeners); the intended
 *   action (press, key, text) was not sent.
 * - dispatched: the intended action was delivered; its effect is not undone by stopping.
 * - in_flight_unknown: an action command was sent but its completion was not observed; it may or may
 *   not have taken effect, and a gesture may have been completed to avoid a held button or key.
 */
export type DispatchState =
  "none" | "preparatory" | "dispatched" | "in_flight_unknown";

const dispatchRank: Record<DispatchState, number> = {
  none: 0,
  preparatory: 1,
  dispatched: 2,
  in_flight_unknown: 3,
};

export class StopError extends Error {
  constructor(
    readonly reason: StopReason,
    readonly dispatch: DispatchState = "none",
    readonly detail?: string,
  ) {
    super(detail === undefined ? reason : `${reason}: ${detail}`);
    this.name = "StopError";
  }
}

/** Raises a stop's dispatch state to at least `state`, so callers never under-report what was sent. */
export function escalate(error: unknown, state: DispatchState): unknown {
  if (
    error instanceof StopError &&
    dispatchRank[error.dispatch] < dispatchRank[state]
  ) {
    return new StopError(error.reason, state, error.detail);
  }
  return error;
}

/** Bounded, cancellable wait. Clears its timer on every path. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new StopError("cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new StopError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
