import {
  click,
  replaceText,
  selectOption,
  setChecked,
  verifyExpectation,
  type ActionContext,
  type ActionEvidence,
  type Expectation,
  type TextMethod,
} from "./input.js";
import { createIsolatedWorld } from "./protocol.js";
import {
  attachSession,
  type CdpSession,
  type CleanupReport,
  type CommandLogEntry,
  type DebuggerTransport,
} from "./session.js";
import {
  StopError,
  escalate,
  type DispatchState,
  type StopReason,
} from "./stop.js";
import type { Locator } from "./target.js";

export type Step =
  | { action: "click"; target: Locator; expect?: Expectation }
  | {
      action: "replaceText";
      target: Locator;
      text: string;
      method?: TextMethod;
      expect?: Expectation;
    }
  | {
      action: "setChecked";
      target: Locator;
      checked: boolean;
      expect?: Expectation;
    }
  | {
      action: "selectOption";
      target: Locator;
      optionLabel: string;
      expect?: Expectation;
    };

export interface RunOptions {
  stepTimeoutMs: number;
  commandTimeoutMs: number;
  cleanupTimeoutMs: number;
  pollIntervalMs: number;
  platform: ActionContext["platform"];
  transport?: DebuggerTransport;
}

export const defaultRunOptions: RunOptions = {
  stepTimeoutMs: 5000,
  commandTimeoutMs: 5000,
  cleanupTimeoutMs: 1000,
  pollIntervalMs: 100,
  platform: "other",
};

export type StepResult =
  | {
      index: number;
      action: Step["action"];
      status: "passed";
      evidence: ActionEvidence;
    }
  | {
      index: number;
      action: Step["action"];
      status: "stopped";
      reason: StopReason;
      dispatch: DispatchState;
      detail?: string;
    };

export interface RunStop {
  /** -1 when the run stopped before the first step (attach or world creation). */
  stepIndex: number;
  reason: StopReason;
  dispatch: DispatchState;
  detail?: string;
}

export interface RunResult {
  status: "completed" | "stopped" | "failed";
  steps: StepResult[];
  stop?: RunStop;
  /** Programming errors only; never page data. */
  error?: string;
  commandLog: CommandLogEntry[];
  cleanup?: CleanupReport;
  durationMs: number;
}

export async function runSteps(
  tabId: number,
  steps: readonly Step[],
  signal: AbortSignal,
  options: RunOptions = defaultRunOptions,
): Promise<RunResult> {
  const startedAt = Date.now();
  const results: StepResult[] = [];
  let session: CdpSession | undefined;
  let status: RunResult["status"] = "completed";
  let stop: RunStop | undefined;
  let error: string | undefined;
  let currentIndex = -1;

  try {
    const sessionOptions = {
      commandTimeoutMs: options.commandTimeoutMs,
      cleanupTimeoutMs: options.cleanupTimeoutMs,
    };
    session = await attachSession(
      tabId,
      signal,
      options.transport
        ? { ...sessionOptions, transport: options.transport }
        : sessionOptions,
    );
    const contextId = await createIsolatedWorld(session);
    for (const [index, step] of steps.entries()) {
      currentIndex = index;
      const ctx: ActionContext = {
        session,
        contextId,
        signal,
        deadline: Date.now() + options.stepTimeoutMs,
        pollIntervalMs: options.pollIntervalMs,
        platform: options.platform,
      };
      results.push({
        index,
        action: step.action,
        status: "passed",
        evidence: await executeStep(ctx, step),
      });
    }
  } catch (caught) {
    if (caught instanceof StopError) {
      status = "stopped";
      stop = {
        stepIndex: currentIndex,
        reason: caught.reason,
        dispatch: caught.dispatch,
      };
      if (caught.detail !== undefined) stop.detail = caught.detail;
      const step = steps[currentIndex];
      if (step !== undefined) {
        const stopped: StepResult = {
          index: currentIndex,
          action: step.action,
          status: "stopped",
          reason: stop.reason,
          dispatch: stop.dispatch,
        };
        if (stop.detail !== undefined) stopped.detail = stop.detail;
        results.push(stopped);
      }
    } else {
      status = "failed";
      error =
        caught instanceof Error
          ? `${caught.name}: ${caught.message}`
          : "non-error thrown";
    }
  }

  const cleanup = session ? await session.close() : undefined;
  const result: RunResult = {
    status,
    steps: results,
    commandLog: session ? [...session.commandLog] : [],
    durationMs: Date.now() - startedAt,
  };
  if (stop !== undefined) result.stop = stop;
  if (error !== undefined) result.error = error;
  if (cleanup !== undefined) result.cleanup = cleanup;
  return result;
}

async function executeStep(
  ctx: ActionContext,
  step: Step,
): Promise<ActionEvidence> {
  let evidence: ActionEvidence;
  switch (step.action) {
    case "click": {
      const { delivery, replacements } = await click(ctx, step.target);
      evidence = { delivery, replacements };
      break;
    }
    case "replaceText":
      evidence = await replaceText(ctx, step.target, step.text, step.method);
      break;
    case "setChecked":
      evidence = await setChecked(ctx, step.target, step.checked);
      break;
    case "selectOption":
      evidence = await selectOption(ctx, step.target, step.optionLabel);
      break;
    default:
      return assertNever(step);
  }
  if (step.expect !== undefined) {
    try {
      await verifyExpectation(ctx, step.expect);
    } catch (caught) {
      // Never report a verification failure as less dispatched than what was sent.
      throw escalate(
        caught,
        evidence.alreadyInState === true ? "preparatory" : "dispatched",
      );
    }
  }
  return evidence;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled step: ${JSON.stringify(value)}`);
}
