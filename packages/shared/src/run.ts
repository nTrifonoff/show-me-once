import { z } from "zod";
import {
  inputId,
  recordingSchema,
  screenshotSchema,
  stepId,
  unsupportedReasons,
} from "./recording.js";

/**
 * Run format v1: one execution of a recording. It contains no runtime input values and no text,
 * URL or title read from the page during the run: only ids, fixed vocabularies, counts and
 * timestamps, the recording as it was when the run started (screened when it was recorded), and
 * sanitized screenshots stored separately by asset id.
 */
export const runFormat = "show-me-once/run";
export const runSchemaVersion = 1;

/** Why a step or run stopped. Every non-success terminal path maps to exactly one reason. */
export const stopReasons = [
  "attach_failed",
  "target_not_foreground",
  "target_changed",
  "cdp_command_failed",
  "cdp_timeout",
  "debugger_detached",
  "cancelled",
  "target_not_found",
  "ambiguous_target",
  "target_hidden",
  "target_disabled",
  "sensitive_target",
  "unsupported_target",
  "focus_lost",
  "target_outside_viewport",
  "target_obstructed",
  "target_moving",
  "target_unstable",
  "dispatch_outcome_unknown",
  "delivery_not_verified",
  "effect_not_verified",
  // Production replay (M2)
  /** The step is a marker (sensitive field, unsupported control, …): it cannot be replayed. */
  "unsupported_step",
  /** The recording holds no evidence that could show this step worked: refused before dispatch. */
  "effect_unverifiable",
  /** The state the recorded effect starts from is not the current state: refused before dispatch. */
  "precondition_mismatch",
  /** The tab is not on the page the step was recorded on. */
  "page_mismatch",
  /** A navigation happened, but not to the recorded destination. */
  "navigation_mismatch",
  /** The page navigated when no navigation was expected. */
  "unexpected_navigation",
  /** More candidate elements than can be examined: identity cannot be established. */
  "too_many_candidates",
  "start_page_unavailable",
  "navigation_failed",
  "tab_closed",
  /** The extension stopped (service worker or browser restart) while the run was in progress. */
  "interrupted",
  /** Progress could not be saved; no further action was started. */
  "checkpoint_failed",
  "internal_error",
] as const;
export type StopReason = (typeof stopReasons)[number];

/**
 * What is known about a step's effect on the page when it stopped, from least to most:
 * none (nothing that changes page state was sent), preparatory (scroll, pointer move or focus only),
 * dispatched (the action was delivered), in_flight_unknown (an action was sent but its completion
 * was not observed; it may or may not have taken effect).
 */
export const dispatchStates = [
  "none",
  "preparatory",
  "dispatched",
  "in_flight_unknown",
] as const;
export type DispatchState = (typeof dispatchStates)[number];

export const verificationKinds = [
  "value",
  "checked",
  "selected",
  "navigation",
  "state",
  "removed",
  "text_appeared",
  "field_cleared",
  "already_in_state",
] as const;
export type VerificationKind = (typeof verificationKinds)[number];

const count = z.number().int().nonnegative();
const ms = count.max(7 * 24 * 3600 * 1000);

/** What was established after the step, without page data. */
export const verificationSchema = z.strictObject({
  kind: z.enum(verificationKinds),
  /** text_appeared: the input whose value appeared. */
  inputId: inputId.optional(),
});
export type Verification = z.infer<typeof verificationSchema>;

export const stopDetailSchema = z.strictObject({
  marker: z.enum(unsupportedReasons).optional(),
  /** Elements matching role, name and attributes. */
  identity: count.optional(),
  /** Of those, elements also matching the recorded context. */
  matches: count.optional(),
  /** The evidence that could not be established. */
  evidence: z.enum(verificationKinds).optional(),
  component: z
    .enum(["unverifiable", "origin", "path", "query", "fragment"])
    .optional(),
});
export type StopDetail = z.infer<typeof stopDetailSchema>;

export const runStepStatuses = [
  "pending",
  "running",
  "passed",
  "stopped",
  "not_run",
] as const;
export type RunStepStatus = (typeof runStepStatuses)[number];

export const runStepSchema = z.strictObject({
  stepId,
  status: z.enum(runStepStatuses),
  /** Milliseconds since the run started. */
  startedMs: ms.nullable(),
  endedMs: ms.nullable(),
  dispatch: z.enum(dispatchStates),
  resolution: z.strictObject({ identity: count, matches: count }).nullable(),
  verification: z.array(verificationSchema).max(12),
  screenshot: screenshotSchema,
});
export type RunStep = z.infer<typeof runStepSchema>;

export const runStatuses = [
  "running",
  "completed",
  "stopped",
  "cancelled",
  "interrupted",
] as const;
export type RunStatus = (typeof runStatuses)[number];

export const runStopSchema = z.strictObject({
  /** -1: outside the steps: before the first (start page, foreground, attach) or, when every step
   *  passed, after the last (the final save failed, or the run was interrupted). */
  stepIndex: z.number().int().min(-1),
  reason: z.enum(stopReasons),
  dispatch: z.enum(dispatchStates),
  detail: stopDetailSchema.nullable(),
});
export type RunStop = z.infer<typeof runStopSchema>;

export const runSchema = z
  .strictObject({
    format: z.literal(runFormat),
    schemaVersion: z.literal(runSchemaVersion),
    id: z.uuid(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
    runner: z.strictObject({
      extensionVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    }),
    /** new_tab: opened at the recorded start page; current_tab: chosen by the user, verified. */
    target: z.enum(["new_tab", "current_tab"]),
    recording: recordingSchema,
    status: z.enum(runStatuses),
    start: z.strictObject({
      status: z.enum(["pending", "passed", "stopped"]),
      endedMs: ms.nullable(),
    }),
    stop: runStopSchema.nullable(),
    steps: z.array(runStepSchema),
  })
  .superRefine((run, ctx) => {
    const fail = (message: string): void => {
      ctx.addIssue({ code: "custom", message });
    };
    const ids = run.recording.steps.map((step) => step.id);
    if (
      run.steps.length !== ids.length ||
      run.steps.some((step, index) => step.stepId !== ids[index])
    )
      fail("run steps must follow the recording's steps");
    const running = run.steps.filter((step) => step.status === "running");
    if (run.status === "running") {
      if (run.endedAt !== null || run.stop !== null) fail("running run ended");
      if (running.length > 1) fail("more than one running step");
    } else {
      if (run.endedAt === null) fail("terminal run without end time");
      if (running.length > 0 || run.steps.some((s) => s.status === "pending"))
        fail("terminal run with unfinished steps");
    }
    if (run.status === "completed") {
      if (run.stop !== null) fail("completed run with a stop");
      if (run.steps.some((step) => step.status !== "passed"))
        fail("completed run with steps not passed");
    }
    if (
      run.status !== "completed" &&
      run.status !== "running" &&
      run.stop === null
    )
      fail("stopped run without a stop");
    if (run.stop !== null && run.stop.stepIndex >= run.steps.length)
      fail("stop outside the steps");
    if (run.status !== "running") {
      const problem = terminalInconsistency(
        run.status,
        run.start.status,
        run.stop,
        run.steps,
      );
      if (problem !== undefined) fail(problem);
    }
  });

/**
 * Consistency of a finished run's evidence, as the run-state transitions produce it: steps run in
 * order, so the steps before the stop passed, the stop step is the only stopped one and the steps
 * after it never ran. A stop at -1 is either before the first step (no step ran) or, when every
 * step had passed, after the last one (the completion could not be saved, or the extension stopped
 * just then). Steps that never ran carry no timing, dispatch, candidates, verification or
 * screenshot; a stopped step has no verification. The status follows the reason: "cancelled"
 * exactly for cancellations, "interrupted" exactly for interruptions.
 */
function terminalInconsistency(
  status: Exclude<RunStatus, "running">,
  start: "pending" | "passed" | "stopped",
  stop: RunStop | null,
  steps: readonly RunStep[],
): string | undefined {
  if (start === "pending") return "finished run with a pending start";
  for (const step of steps) {
    if (
      step.status === "not_run" &&
      (step.startedMs !== null ||
        step.endedMs !== null ||
        step.dispatch !== "none" ||
        step.resolution !== null ||
        step.verification.length > 0 ||
        step.screenshot.status !== "omitted")
    )
      return "evidence on a step that did not run";
    if (
      (step.status === "passed" || step.status === "stopped") &&
      (step.startedMs === null || step.endedMs === null)
    )
      return "a step that ran without its timing";
    if (step.status === "stopped" && step.verification.length > 0)
      return "verification on a stopped step";
  }
  if (stop === null) return undefined; // completed: checked above
  if ((status === "cancelled") !== (stop.reason === "cancelled"))
    return "cancelled status and reason disagree";
  if ((status === "interrupted") !== (stop.reason === "interrupted"))
    return "interrupted status and reason disagree";
  const statuses = steps.map((step) => step.status);
  if (stop.stepIndex === -1) {
    if (stop.dispatch !== "none") return "dispatch before or after the steps";
    const noneRan = statuses.every((s) => s === "not_run");
    const allPassed =
      start === "passed" && statuses.every((s) => s === "passed");
    return noneRan || allPassed
      ? undefined
      : "steps ran around a stop outside them";
  }
  if (start !== "passed") return "a step stopped without a passed start";
  const index = stop.stepIndex;
  const ordered = statuses.every((s, i) =>
    i < index
      ? s === "passed"
      : i === index
        ? s === "stopped"
        : s === "not_run",
  );
  if (!ordered) return "step outcomes disagree with the stop position";
  if (steps[index]?.dispatch !== stop.dispatch)
    return "stop dispatch differs from the stopped step";
  return undefined;
}
export type Run = z.infer<typeof runSchema>;

/**
 * A stop outside the steps (index -1) is either before the first step or, when every step passed,
 * after the last one (the final save failed, or the run was interrupted after its last step).
 */
export function stopsAfterLastStep(run: Pick<Run, "stop" | "steps">): boolean {
  return (
    run.stop?.stepIndex === -1 &&
    run.steps.length > 0 &&
    run.steps.every((step) => step.status === "passed")
  );
}

/** Validates untrusted data (storage, import). Unknown versions are rejected, not migrated. */
export function parseRun(
  value: unknown,
):
  | { ok: true; run: Run }
  | { ok: false; error: "unsupported_version" | "invalid" } {
  if (
    typeof value === "object" &&
    value !== null &&
    "schemaVersion" in value &&
    value.schemaVersion !== runSchemaVersion
  )
    return { ok: false, error: "unsupported_version" };
  const result = runSchema.safeParse(value);
  return result.success
    ? { ok: true, run: result.data }
    : { ok: false, error: "invalid" };
}
