import type { DispatchState, StopReason } from "@show-me-once/shared";

/** Stop reasons and dispatch states are shared contracts (packages/shared/src/run.ts). */
export type { DispatchState, StopReason };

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
