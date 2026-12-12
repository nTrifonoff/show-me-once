/**
 * The single execution gate shared by recording, replays (panel and agent) and the spike page. A task runs only when
 * no other task is active; the gate is held until the task itself returns (for runSteps: after its
 * cancellation and cleanup path), never just until it is asked to stop.
 */
export interface RunGate<Meta> {
  /** Undefined when another task is active (busy). An aborted `signal` aborts the task. */
  run<T>(
    meta: Meta,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  active(): Meta | undefined;
  /** Asks the active task to stop; it stays active until it returns. */
  abort(): boolean;
}

export function createRunGate<Meta>(): RunGate<Meta> {
  let current: { meta: Meta; controller: AbortController } | undefined;
  return {
    async run(meta, task, signal) {
      if (current !== undefined) return undefined;
      const controller = new AbortController();
      current = { meta, controller };
      const forwardAbort = (): void => {
        controller.abort();
      };
      if (signal?.aborted === true) controller.abort();
      signal?.addEventListener("abort", forwardAbort, { once: true });
      try {
        return await task(controller.signal);
      } finally {
        signal?.removeEventListener("abort", forwardAbort);
        current = undefined;
      }
    },
    active: () => current?.meta,
    abort: () => {
      current?.controller.abort();
      return current !== undefined;
    },
  };
}
