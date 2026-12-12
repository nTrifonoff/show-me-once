import {
  runFormat,
  runSchemaVersion,
  type DispatchState,
  type Recording,
  type Run,
  type RunStatus,
  type RunStep,
  type Screenshot,
  type StopDetail,
  type StopReason,
  type Verification,
} from "@show-me-once/shared";

/**
 * The run record as pure transitions. The service applies each event, persists the result and
 * shows it in the panel. Nothing here takes a runtime input value or page text.
 */

const notCaptured: Screenshot = { status: "omitted", reason: "superseded" };

export function createRun(options: {
  id: string;
  recording: Recording;
  target: Run["target"];
  extensionVersion: string;
  now: Date;
}): Run {
  return {
    format: runFormat,
    schemaVersion: runSchemaVersion,
    id: options.id,
    startedAt: options.now.toISOString(),
    endedAt: null,
    runner: { extensionVersion: options.extensionVersion },
    target: options.target,
    recording: options.recording,
    status: "running",
    start: { status: "pending", endedMs: null },
    stop: null,
    steps: options.recording.steps.map((step) => ({
      stepId: step.id,
      status: "pending",
      startedMs: null,
      endedMs: null,
      dispatch: "none",
      resolution: null,
      verification: [],
      screenshot: notCaptured,
    })),
  };
}

export type RunEvent =
  | { type: "start_passed"; ms: number }
  | { type: "step_started"; index: number; ms: number }
  | {
      type: "step_passed";
      index: number;
      ms: number;
      dispatch: DispatchState;
      resolution: RunStep["resolution"];
      verification: Verification[];
    }
  | { type: "step_screenshot"; index: number; screenshot: Screenshot }
  | {
      type: "stopped";
      /** -1 before the first step. */
      index: number;
      ms: number;
      status: Exclude<RunStatus, "running" | "completed">;
      reason: StopReason;
      dispatch: DispatchState;
      detail: StopDetail | null;
      resolution: RunStep["resolution"];
      /** The page when the run stopped, or why there is none (steps only, not the start). */
      screenshot?: Screenshot;
      now: Date;
    }
  | { type: "completed"; now: Date };

const updateStep = (
  run: Run,
  index: number,
  change: (step: RunStep) => RunStep,
): RunStep[] => run.steps.map((step, i) => (i === index ? change(step) : step));

export function applyRunEvent(run: Run, event: RunEvent): Run {
  if (run.status !== "running") return run;
  switch (event.type) {
    case "start_passed":
      return { ...run, start: { status: "passed", endedMs: event.ms } };
    case "step_started":
      return {
        ...run,
        steps: updateStep(run, event.index, (step) => ({
          ...step,
          status: "running",
          startedMs: event.ms,
        })),
      };
    case "step_passed":
      return {
        ...run,
        steps: updateStep(run, event.index, (step) => ({
          ...step,
          status: "passed",
          endedMs: event.ms,
          dispatch: event.dispatch,
          resolution: event.resolution,
          verification: event.verification,
        })),
      };
    case "step_screenshot":
      return {
        ...run,
        steps: updateStep(run, event.index, (step) => ({
          ...step,
          screenshot: event.screenshot,
        })),
      };
    case "stopped": {
      const steps = run.steps.map((step, i): RunStep => {
        if (i === event.index)
          return {
            ...step,
            status: "stopped",
            startedMs: step.startedMs ?? event.ms,
            endedMs: event.ms,
            dispatch: event.dispatch,
            resolution: event.resolution ?? step.resolution,
            screenshot: event.screenshot ?? step.screenshot,
          };
        return step.status === "pending" || step.status === "running"
          ? { ...step, status: "not_run" }
          : step;
      });
      return {
        ...run,
        status: event.status,
        endedAt: event.now.toISOString(),
        start:
          run.start.status === "pending"
            ? { status: "stopped", endedMs: event.ms }
            : run.start,
        stop: {
          stepIndex: event.index,
          reason: event.reason,
          dispatch: event.dispatch,
          detail: event.detail,
        },
        steps,
      };
    }
    case "completed":
      return { ...run, status: "completed", endedAt: event.now.toISOString() };
  }
}

/**
 * A run found still running after the extension restarted. Its step in progress may have acted
 * (nothing tells whether its input was sent), so it is reported as in flight with an unknown
 * outcome. Never resumed.
 */
export function interruptRun(run: Run, now: Date): Run {
  if (run.status !== "running") return run;
  const running = run.steps.findIndex((step) => step.status === "running");
  // Between steps, the next step had not started: nothing of it was sent.
  const index =
    running !== -1
      ? running
      : run.start.status === "pending"
        ? -1
        : run.steps.findIndex((step) => step.status === "pending");
  const startedAt = Date.parse(run.startedAt);
  const ms = Math.max(
    0,
    Math.min(now.getTime() - startedAt, 7 * 24 * 3600 * 1000),
  );
  return applyRunEvent(run, {
    type: "stopped",
    index,
    ms,
    status: "interrupted",
    reason: "interrupted",
    dispatch: running !== -1 ? "in_flight_unknown" : "none",
    detail: null,
    resolution: null,
    screenshot: { status: "omitted", reason: "session_ended" },
    now,
  });
}

/**
 * After a run: when its last state could not be saved, one more attempt (never a browser action).
 * "save_failed" means the run history does not show how the run ended; the outcome itself stands.
 */
export async function saveFinalState(
  saved: boolean,
  save: () => Promise<void>,
): Promise<"saved" | "saved_late" | "save_failed"> {
  if (saved) return "saved";
  try {
    await save();
    return "saved_late";
  } catch {
    return "save_failed";
  }
}
