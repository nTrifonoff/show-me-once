import {
  compareDestination,
  destinationDisplay,
  destinationEvidence,
  displayPath,
  matchTemplate,
  screenText,
  typedPlaceholder,
  type OmissionReason,
  type Recording,
  type RunStep,
  type Screenshot,
  type StopDetail,
  type StopReason,
  type TextScope,
  type TypedValue,
  type Verification,
} from "@show-me-once/shared";
import {
  click,
  pressEnter,
  replaceText,
  selectOption,
  setChecked,
  type ActionContext,
} from "../cdp/input.js";
import {
  callForBoolean,
  callForValue,
  createIsolatedWorld,
  isRecord,
} from "../cdp/protocol.js";
import {
  attachSession,
  type CdpSession,
  type CommandLogEntry,
  type DebuggerTransport,
} from "../cdp/session.js";
import { StopError, delay, type DispatchState } from "../cdp/stop.js";
import {
  countMatches,
  findUnique,
  prepareTarget,
  type SemanticLocator,
} from "../cdp/target.js";
import type { ReplayPageApi, ResolveSpec } from "./page.js";
import {
  knownValues,
  planStep,
  typedValuesOf,
  type Expectation,
  type StepPlan,
} from "./plan.js";
import type { RunEvent } from "./run-state.js";

/**
 * The production replay engine, shared by the side panel and (M3) agent runs. Per step:
 * plan (refuse what cannot be verified) -> page precondition -> resolve the recorded target ->
 * capture the before-state of every recorded effect -> dispatch once (trusted CDP input, foreground
 * checked before every new input) -> verify every recorded effect -> record progress -> screenshot.
 * Never retries an action that was sent; every stop carries a typed reason and dispatch state.
 */

export interface ExecutorTiming {
  /** Bound for waiting on a page, a target or an effect, per phase of a step. */
  stepTimeoutMs: number;
  commandTimeoutMs: number;
  cleanupTimeoutMs: number;
  pollIntervalMs: number;
}

export const defaultTiming: ExecutorTiming = {
  stepTimeoutMs: 10_000,
  commandTimeoutMs: 5000,
  cleanupTimeoutMs: 1000,
  pollIntervalMs: 100,
};

/** What a screenshot of the current state needs; see replay/screenshot.ts. */
export interface ScreenshotRequest {
  session: CdpSession;
  contextId: number;
  loaderId: string;
  /** Target element to highlight, if it is still there. */
  objectId: string | undefined;
  /** Run values to cover wherever the page repeats them. */
  echoes: readonly string[];
}

export interface ExecuteRunOptions {
  recording: Recording;
  /** Run values by input id. Memory only; never recorded, logged or returned. */
  values: ReadonlyMap<string, string>;
  tabId: number;
  signal: AbortSignal;
  timing: ExecutorTiming;
  platform: ActionContext["platform"];
  /** Applies a run event (show, persist). A rejection stops the run before the next action. */
  record: (event: RunEvent) => Promise<void>;
  /** Throws a StopError unless the run's tab is still in front; checked before every new input. */
  assertForeground: () => Promise<void>;
  /** A sanitized screenshot or an explicit omission. Must not throw. */
  screenshot?: (request: ScreenshotRequest) => Promise<Screenshot>;
  transport?: DebuggerTransport;
}

export interface ExecutionReport {
  /** Commands sent, without parameters (diagnostics). */
  commandLog: readonly CommandLogEntry[];
}

/** A stop with structured, value-free detail for the run record. */
class RunStopError extends StopError {
  constructor(
    reason: StopReason,
    dispatch: DispatchState,
    readonly runDetail: StopDetail | null,
  ) {
    super(reason, dispatch);
  }
}

export interface DocumentState {
  loaderId: string;
  /** Full URL, memory only. */
  url: string;
}

/** The main frame's current document and the isolated world created in it. */
class World {
  private constructor(
    private readonly session: CdpSession,
    public loaderId: string,
    public contextId: number,
  ) {}

  static async create(session: CdpSession): Promise<World> {
    const state = await currentDocument(session);
    return new World(
      session,
      state.loaderId,
      await createIsolatedWorld(session),
    );
  }

  /** Creates the isolated world again for the document now in the frame. */
  async renew(): Promise<void> {
    const state = await currentDocument(this.session);
    this.contextId = await createIsolatedWorld(this.session);
    this.loaderId = state.loaderId;
  }
}

/** The main frame's current document (loaderId and full URL; the URL stays in memory). */
export async function currentDocument(
  session: CdpSession,
): Promise<DocumentState> {
  const tree = await session.query("Page.getFrameTree");
  const frame =
    isRecord(tree) && isRecord(tree.frameTree)
      ? tree.frameTree.frame
      : undefined;
  if (
    !isRecord(frame) ||
    typeof frame.loaderId !== "string" ||
    typeof frame.url !== "string"
  )
    throw new StopError("cdp_command_failed", "none", "main frame missing");
  const fragment =
    typeof frame.urlFragment === "string" ? frame.urlFragment : "";
  return { loaderId: frame.loaderId, url: `${frame.url}${fragment}` };
}

/** Every new input first checks that the run's tab is still in front. Gesture ends are not refused. */
export function guarded(
  session: CdpSession,
  assertForeground: () => Promise<void>,
): CdpSession {
  return {
    ...session,
    input: async (method, params) => {
      await assertForeground();
      await session.input(method, params);
    },
  };
}

export async function executeRun(
  options: ExecuteRunOptions,
): Promise<ExecutionReport> {
  const { recording, values, signal, timing } = options;
  const startedAt = Date.now();
  const elapsed = (): number => Date.now() - startedAt;
  /** Run values that screenshots cover wherever the page repeats them. Memory only. */
  const echoes = [...values.values()].filter((value) => value.trim() !== "");
  let index = -1;
  let session: CdpSession | undefined;
  let world: World | undefined;
  /** The step in progress; its locator and what it has sent describe a stop. */
  let current: StepRunner | undefined;

  const checkpoint = async (event: RunEvent): Promise<void> => {
    try {
      await options.record(event);
    } catch {
      throw new RunStopError("checkpoint_failed", "none", null);
    }
  };

  try {
    const raw = await attachSession(options.tabId, signal, {
      commandTimeoutMs: timing.commandTimeoutMs,
      cleanupTimeoutMs: timing.cleanupTimeoutMs,
      ...(options.transport === undefined
        ? {}
        : { transport: options.transport }),
    });
    session = guarded(raw, options.assertForeground);
    world = await waitForStart(session, recording, timing, signal);
    await checkpoint({ type: "start_passed", ms: elapsed() });

    for (index = 0; index < recording.steps.length; index += 1) {
      current = undefined;
      if (signal.aborted)
        throw new StopError("cancelled", "none", "before step");
      await checkpoint({ type: "step_started", index, ms: elapsed() });
      const plan = planStep(recording, index, values);
      const known = knownValues(recording, values, index);
      current = new StepRunner(
        session,
        world,
        recording,
        index,
        known,
        options,
      );
      const step = current;
      const outcome = await step.run(plan);
      const passed: RunEvent = {
        type: "step_passed",
        index,
        ms: elapsed(),
        dispatch: outcome.dispatch,
        resolution: resolutionOf(step.locator),
        verification: outcome.verification,
      };
      try {
        await options.record(passed);
      } catch {
        // The step passed; the next one is not started without a saved checkpoint.
        index += 1;
        current = undefined;
        throw new RunStopError("checkpoint_failed", "none", null);
      }
      current = undefined;
      // The step is saved as passed: nothing below can change that. A failed save of the
      // screenshot is not fatal here: the next step saves a checkpoint before sending anything.
      if (options.screenshot !== undefined) {
        const screenshot = await capture(
          options.screenshot,
          session,
          world,
          await step.screenshotTarget(outcome.highlight),
          echoes,
        );
        try {
          await options.record({ type: "step_screenshot", index, screenshot });
        } catch {
          // See above.
        }
      }
    }
    await checkpoint({ type: "completed", now: new Date() });
  } catch (caught) {
    const stop = toRunStop(caught, current?.sent ?? "none", current?.locator);
    const stepIndex = index >= recording.steps.length ? -1 : index;
    // The page as the run left it, when that is safe: only reads, through the session still
    // attached; never another attach, focus change or input.
    const screenshot =
      stepIndex < 0 || options.screenshot === undefined
        ? undefined
        : session === undefined || world === undefined
          ? omitted("session_ended")
          : (() => {
              const skipped = noStopScreenshot(stop.reason);
              return skipped !== undefined
                ? omitted(skipped)
                : capture(
                    options.screenshot,
                    session,
                    world,
                    undefined,
                    echoes,
                  );
            })();
    try {
      await options.record({
        type: "stopped",
        ...(screenshot === undefined ? {} : { screenshot: await screenshot }),
        index: stepIndex,
        ms: elapsed(),
        status: stop.reason === "cancelled" ? "cancelled" : "stopped",
        reason: stop.reason,
        dispatch: stop.dispatch,
        detail: stop.detail,
        resolution: resolutionOf(current?.locator),
        now: new Date(),
      });
    } catch {
      // The service keeps the stop in memory and reports that it could not be saved.
    }
  } finally {
    if (session !== undefined) await session.close();
  }
  return { commandLog: session === undefined ? [] : [...session.commandLog] };
}

const omitted = (reason: OmissionReason): Promise<Screenshot> =>
  Promise.resolve({ status: "omitted", reason });

/** Stops after which nothing more is read from the page, and why. */
function noStopScreenshot(reason: StopReason): OmissionReason | undefined {
  switch (reason) {
    case "cancelled":
      // The session refuses further commands once the run is cancelled.
      return "run_cancelled";
    case "tab_closed":
    case "debugger_detached":
    case "attach_failed":
      return "session_ended";
    case "cdp_timeout":
      return "page_unresponsive";
    default:
      return undefined;
  }
}

/** A screenshot or an explicit omission; never throws (the callback must not, either). */
async function capture(
  screenshot: NonNullable<ExecuteRunOptions["screenshot"]>,
  session: CdpSession,
  world: World,
  objectId: string | undefined,
  echoes: readonly string[],
): Promise<Screenshot> {
  try {
    return await screenshot({
      session,
      contextId: world.contextId,
      loaderId: world.loaderId,
      objectId,
      echoes,
    });
  } catch {
    return { status: "omitted", reason: "capture_failed" };
  }
}

function resolutionOf(
  locator: SemanticLocator | undefined,
): RunStep["resolution"] {
  return locator === undefined ? null : { ...locator.observed };
}

const resolutionReasons = new Set<StopReason>([
  "target_not_found",
  "ambiguous_target",
  "target_hidden",
  "target_disabled",
  "target_unstable",
  "too_many_candidates",
  "sensitive_target",
]);

function toRunStop(
  caught: unknown,
  sent: DispatchState,
  locator: SemanticLocator | undefined,
): { reason: StopReason; dispatch: DispatchState; detail: StopDetail | null } {
  if (!(caught instanceof StopError))
    return {
      reason: "internal_error",
      dispatch: worst(sent, "none"),
      detail: null,
    };
  let reason: StopReason = caught.reason;
  // Chrome ends the debugger session with "target_closed" when the tab is closed.
  if (reason === "debugger_detached" && caught.detail === "target_closed")
    reason = "tab_closed";
  const dispatch = worst(caught.dispatch, sent);
  if (caught instanceof RunStopError)
    return { reason, dispatch, detail: caught.runDetail };
  if (locator !== undefined && resolutionReasons.has(reason))
    return {
      reason,
      dispatch,
      detail: {
        identity: locator.observed.identity,
        matches: locator.observed.matches,
      },
    };
  return { reason, dispatch, detail: null };
}

const rank: Record<DispatchState, number> = {
  none: 0,
  preparatory: 1,
  dispatched: 2,
  in_flight_unknown: 3,
};
const worst = (a: DispatchState, b: DispatchState): DispatchState =>
  rank[a] >= rank[b] ? a : b;

/** Waits until the tab shows the recording's start page, then creates the isolated world. */
async function waitForStart(
  session: CdpSession,
  recording: Recording,
  timing: ExecutorTiming,
  signal: AbortSignal,
): Promise<World> {
  const deadline = Date.now() + timing.stepTimeoutMs;
  for (;;) {
    const state = await currentDocument(session);
    const display = destinationDisplay(state.url, []);
    if (compareDestination(recording.start.displayUrl, display).ok) {
      const world = await World.create(session);
      // The document must not have been replaced while the world was created.
      if (world.loaderId === state.loaderId) return world;
    }
    if (Date.now() >= deadline)
      throw new RunStopError("start_page_unavailable", "none", null);
    await delay(timing.pollIntervalMs, signal);
  }
}

interface StepOutcome {
  dispatch: DispatchState;
  verification: Verification[];
  /** Target to highlight in the screenshot: a handle, one to look up then, or none. */
  highlight: Highlight;
}

type Highlight =
  | { kind: "handle"; objectId: string }
  | { kind: "relocate" }
  | { kind: "none" };

/** The recorded verification form. Plans without one are refused before anything is sent. */
function recordedDestination(
  navigation: NonNullable<Expectation["navigation"]>,
): string {
  if (navigation.verifyUrl === null)
    throw new RunStopError("effect_unverifiable", "none", {
      evidence: "navigation",
    });
  return navigation.verifyUrl;
}

/** Before-state of the recorded effects, captured before dispatch. */
interface Before {
  document: DocumentState;
  textCounts: Map<string, number>;
}

class StepRunner {
  locator: SemanticLocator | undefined;
  /** Raised once an action function returns: its input was sent. */
  sent: DispatchState = "none";
  private readonly typed: TypedValue[];

  constructor(
    private readonly session: CdpSession,
    private readonly world: World,
    private readonly recording: Recording,
    private readonly index: number,
    private readonly known: ReadonlyMap<string, string>,
    private readonly options: ExecuteRunOptions,
  ) {
    this.typed = typedValuesOf(known);
  }

  private context(): ActionContext {
    return {
      session: this.session,
      contextId: this.world.contextId,
      signal: this.options.signal,
      deadline: Date.now() + this.options.timing.stepTimeoutMs,
      pollIntervalMs: this.options.timing.pollIntervalMs,
      platform: this.options.platform,
    };
  }

  async run(plan: StepPlan): Promise<StepOutcome> {
    if (plan.kind === "refuse")
      throw new RunStopError(plan.reason, "none", plan.detail);
    await this.ensureSameDocument();
    if (plan.kind === "navigate") return this.navigate(plan.url);
    const expectsDocument =
      "expect" in plan && plan.expect.navigation?.kind === "document";
    try {
      return await this.act(plan);
    } catch (caught) {
      // A failure while the page was replaced by a navigation nobody recorded (a lost execution
      // context, a target gone) is reported as that navigation; what was sent is kept.
      if (
        caught instanceof StopError &&
        !(caught instanceof RunStopError) &&
        caught.reason !== "cancelled" &&
        !expectsDocument &&
        (await this.documentChanged())
      )
        throw new RunStopError(
          "unexpected_navigation",
          worst(caught.dispatch, this.sent),
          null,
        );
      throw caught;
    }
  }

  private async documentChanged(): Promise<boolean> {
    try {
      return (
        (await currentDocument(this.session)).loaderId !== this.world.loaderId
      );
    } catch {
      return false;
    }
  }

  private async act(
    plan: Exclude<StepPlan, { kind: "refuse" | "navigate" }>,
  ): Promise<StepOutcome> {
    await this.waitForPage();
    const spec: ResolveSpec = {
      target: plan.target,
      values: [...this.known],
      typed: this.typed,
    };
    this.locator = {
      kind: "semantic",
      spec,
      observed: { identity: 0, matches: 0 },
    };
    const locator = this.locator;
    switch (plan.kind) {
      case "fill": {
        const value = this.options.values.get(plan.inputId);
        if (value === undefined)
          throw new RunStopError("internal_error", "none", null);
        const before = await this.before(plan.expect, undefined);
        await replaceText(this.context(), locator, value);
        this.sent = "dispatched";
        const verification = await this.verify(plan.expect, before, undefined);
        return {
          dispatch: "dispatched",
          verification: [{ kind: "value" }, ...verification],
          highlight: { kind: "relocate" },
        };
      }
      case "select":
      case "check": {
        // The before-state is read only once input is needed: an already-correct control is not
        // touched, and its recorded effects are then checked as final state instead.
        let before: Before | undefined;
        const beforeInput = async (): Promise<void> => {
          // The target was scrolled into view to read its state.
          this.sent = "preparatory";
          before = await this.before(plan.expect, undefined);
        };
        const evidence =
          plan.kind === "select"
            ? await selectOption(
                this.context(),
                locator,
                (label) =>
                  matchTemplate(plan.label, screenText(label), this.known) ===
                  "match",
                beforeInput,
              )
            : await setChecked(
                this.context(),
                locator,
                plan.checked,
                beforeInput,
              );
        if (evidence.alreadyInState === true)
          return {
            dispatch: "none",
            verification: [
              { kind: "already_in_state" },
              ...(await this.finalState(plan.expect)),
            ],
            highlight: { kind: "relocate" },
          };
        this.sent = "dispatched";
        if (before === undefined)
          throw new RunStopError("internal_error", "dispatched", null);
        const verification = await this.verify(plan.expect, before, undefined);
        return {
          dispatch: "dispatched",
          verification: [
            { kind: plan.kind === "select" ? "selected" : "checked" },
            ...verification,
          ],
          highlight: { kind: "relocate" },
        };
      }
      case "click":
      case "press":
        return this.activate(plan.kind, plan.expect, locator);
    }
  }

  /** A document change between steps is never expected (navigations are verified in their step). */
  private async ensureSameDocument(): Promise<void> {
    const state = await currentDocument(this.session);
    if (state.loaderId !== this.world.loaderId)
      throw new RunStopError("unexpected_navigation", "none", null);
  }

  /** The tab must be on the page (origin and path) the step was recorded on. */
  private async waitForPage(): Promise<void> {
    const step = this.recording.steps[this.index];
    if (step === undefined) return;
    const expected = displayPath(step.page.displayUrl);
    if (expected.includes(typedPlaceholder))
      throw new RunStopError("page_mismatch", "none", {
        component: "unverifiable",
      });
    const deadline = Date.now() + this.options.timing.stepTimeoutMs;
    for (;;) {
      const state = await currentDocument(this.session);
      if (state.loaderId !== this.world.loaderId)
        throw new RunStopError("unexpected_navigation", "none", null);
      const actual = destinationDisplay(state.url, this.typed);
      if (actual !== undefined && displayPath(actual) === expected) return;
      if (Date.now() >= deadline)
        throw new RunStopError("page_mismatch", "none", { component: "path" });
      await delay(this.options.timing.pollIntervalMs, this.options.signal);
    }
  }

  private async navigate(url: string): Promise<StepOutcome> {
    const before: Before = {
      document: await currentDocument(this.session),
      textCounts: new Map(),
    };
    const evidence = destinationEvidence(url, this.typed);
    if (evidence === undefined)
      throw new RunStopError("navigation_failed", "none", null);
    if (evidence === null)
      throw new RunStopError("effect_unverifiable", "none", {
        evidence: "navigation",
      });
    // A failure of the command itself carries its own dispatch state (see cdp/session.ts).
    await this.session.input("Page.navigate", { url });
    this.sent = "dispatched";
    const verification = await this.verify(
      {
        navigation: { kind: "document", verifyUrl: evidence },
      },
      before,
      undefined,
    );
    return {
      dispatch: "dispatched",
      verification,
      highlight: { kind: "none" },
    };
  }

  /** Click or Enter: the before-state is read on the resolved target, then the action is sent once. */
  private async activate(
    kind: "click" | "press",
    expect: Expectation,
    locator: SemanticLocator,
  ): Promise<StepOutcome> {
    const prepared = await prepareTarget(this.context(), locator);
    const before = await this.before(expect, prepared.objectId);
    const navigates = expect.navigation?.kind === "document";
    const evidence =
      kind === "click"
        ? await click(this.context(), locator, [], navigates)
        : await pressEnter(this.context(), locator, navigates);
    this.sent = "dispatched";
    if (!evidence.deliveryObserved && !navigates)
      throw new StopError(
        "delivery_not_verified",
        "dispatched",
        "no delivery records",
      );
    const verification = await this.verify(expect, before, evidence.objectId);
    return {
      dispatch: "dispatched",
      verification,
      highlight: navigates
        ? { kind: "none" }
        : { kind: "handle", objectId: evidence.objectId },
    };
  }

  /**
   * The control was already in the requested state, so nothing was sent and the recorded
   * transition cannot be observed now. Only evidence that describes a final state is checked: the
   * page is already at the recorded destination, and state attributes already hold their recorded
   * values. A recorded effect that only a transition shows (removal, appeared text, cleared field)
   * stops the step; nothing was sent.
   */
  private async finalState(expect: Expectation): Promise<Verification[]> {
    const unmet = (evidence: Verification["kind"]): RunStopError =>
      new RunStopError("precondition_mismatch", "none", { evidence });
    if (expect.targetRemoved === true) throw unmet("removed");
    if (expect.textAppeared !== undefined) throw unmet("text_appeared");
    if (expect.fieldCleared === true) throw unmet("field_cleared");
    const verification: Verification[] = [];
    if (expect.navigation !== undefined) {
      const state = await currentDocument(this.session);
      const check = compareDestination(
        recordedDestination(expect.navigation),
        destinationEvidence(state.url, this.typed),
      );
      if (!check.ok) throw unmet("navigation");
      verification.push({ kind: "navigation" });
    }
    if (expect.stateChanges !== undefined) {
      const element =
        this.locator === undefined
          ? undefined
          : await findUnique(this.context(), this.locator);
      if (element === undefined) throw unmet("state");
      for (const change of expect.stateChanges)
        if ((await this.readState(element, change.property)) !== change.after)
          throw unmet("state");
      verification.push({ kind: "state" });
    }
    return verification;
  }

  /**
   * The target to highlight in the screenshot of a passed step, looked up after the step was saved
   * as passed. Never throws: a target that is gone, ambiguous or unreachable has no highlight.
   */
  async screenshotTarget(highlight: Highlight): Promise<string | undefined> {
    if (highlight.kind === "handle") return highlight.objectId;
    if (highlight.kind === "none") return undefined;
    if (this.locator === undefined) return undefined;
    try {
      return await findUnique(this.context(), this.locator);
    } catch {
      return undefined;
    }
  }

  /**
   * Reads the state each recorded effect starts from. A state the recording did not start from,
   * or evidence that cannot be established here, refuses the step before anything is sent.
   */
  private async before(
    expect: Expectation,
    objectId: string | undefined,
  ): Promise<Before> {
    const before: Before = {
      document: await currentDocument(this.session),
      textCounts: new Map(),
    };
    if (expect.navigation?.kind === "same_document") {
      const now = destinationEvidence(before.document.url, this.typed);
      // Already at the destination: a navigation there could not be observed.
      if (compareDestination(recordedDestination(expect.navigation), now).ok)
        throw new RunStopError("precondition_mismatch", "none", {
          evidence: "navigation",
        });
    }
    if (expect.navigation?.kind === "document") return before;
    for (const entry of expect.textAppeared ?? []) {
      const counted = await this.textCount(entry.scope, entry.inputId);
      if (counted === undefined)
        throw new RunStopError("effect_unverifiable", "none", {
          evidence: "text_appeared",
        });
      before.textCounts.set(entry.inputId, counted);
    }
    if (objectId !== undefined) {
      for (const change of expect.stateChanges ?? []) {
        const value = await this.readState(objectId, change.property);
        if (value !== change.before)
          throw new RunStopError("precondition_mismatch", "none", {
            evidence: "state",
          });
      }
      if (
        expect.fieldCleared === true &&
        (await this.fieldEmpty(objectId)) !== false
      )
        throw new RunStopError("precondition_mismatch", "none", {
          evidence: "field_cleared",
        });
    }
    return before;
  }

  /**
   * Waits until every recorded effect is observed. A document navigation replaces the page, so it
   * is then the only effect checked, and the isolated world is created again for the new document.
   */
  private async verify(
    expect: Expectation,
    before: Before,
    objectId: string | undefined,
  ): Promise<Verification[]> {
    const ctx = this.context();
    for (;;) {
      const result = await this.check(expect, before, objectId);
      if (result.kind === "ok") {
        if (expect.navigation?.kind === "document") await this.world.renew();
        return result.verification;
      }
      if (result.kind === "fail" || Date.now() >= ctx.deadline)
        throw new RunStopError(result.reason, "dispatched", result.detail);
      await delay(ctx.pollIntervalMs, ctx.signal);
    }
  }

  private async check(
    expect: Expectation,
    before: Before,
    objectId: string | undefined,
  ): Promise<
    | { kind: "ok"; verification: Verification[] }
    | { kind: "pending" | "fail"; reason: StopReason; detail: StopDetail }
  > {
    const state = await currentDocument(this.session);
    const navigated = state.loaderId !== before.document.loaderId;
    const navigation = expect.navigation;
    if (navigation?.kind === "document") {
      if (!navigated)
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "navigation" },
        };
      const check = compareDestination(
        recordedDestination(navigation),
        destinationEvidence(state.url, this.typed),
      );
      return check.ok
        ? { kind: "ok", verification: [{ kind: "navigation" }] }
        : {
            kind: "pending",
            reason: "navigation_mismatch",
            detail: { component: check.component },
          };
    }
    if (navigated)
      return { kind: "fail", reason: "unexpected_navigation", detail: {} };
    const verification: Verification[] = [];
    if (navigation !== undefined) {
      const check = compareDestination(
        recordedDestination(navigation),
        destinationEvidence(state.url, this.typed),
      );
      if (state.url === before.document.url)
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "navigation" },
        };
      if (!check.ok)
        return {
          kind: "pending",
          reason: "navigation_mismatch",
          detail: { component: check.component },
        };
      verification.push({ kind: "navigation" });
    }
    const locator = this.locator;
    if (expect.stateChanges !== undefined && locator !== undefined) {
      const element =
        objectId !== undefined && (await this.connected(objectId))
          ? objectId
          : await findUnique(this.context(), locator);
      if (element === undefined)
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "state" },
        };
      for (const change of expect.stateChanges)
        if ((await this.readState(element, change.property)) !== change.after)
          return {
            kind: "pending",
            reason: "effect_not_verified",
            detail: { evidence: "state" },
          };
      verification.push({ kind: "state" });
    }
    if (expect.targetRemoved === true && locator !== undefined) {
      const gone =
        (objectId === undefined || !(await this.connected(objectId))) &&
        (await countMatches(this.context(), locator)) === 0;
      if (!gone)
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "removed" },
        };
      verification.push({ kind: "removed" });
    }
    for (const entry of expect.textAppeared ?? []) {
      const counted = await this.textCount(entry.scope, entry.inputId);
      const previous = before.textCounts.get(entry.inputId);
      if (
        counted === undefined ||
        previous === undefined ||
        counted <= previous
      )
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "text_appeared" },
        };
      verification.push({ kind: "text_appeared", inputId: entry.inputId });
    }
    if (expect.fieldCleared === true) {
      if (objectId === undefined || (await this.fieldEmpty(objectId)) !== true)
        return {
          kind: "pending",
          reason: "effect_not_verified",
          detail: { evidence: "field_cleared" },
        };
      verification.push({ kind: "field_cleared" });
    }
    return { kind: "ok", verification };
  }

  // ---- Page reads (counts and booleans only) ----

  private async textCount(
    scope: TextScope,
    inputId: string,
  ): Promise<number | undefined> {
    const result = await callForValue(
      this.session,
      { executionContextId: this.world.contextId },
      pageTextCount,
      [
        { value: JSON.stringify(scope) },
        { value: [...this.known] },
        { value: inputId },
      ],
    );
    if (!isRecord(result) || result.scopes === undefined) return undefined;
    return typeof result.count === "number" &&
      typeof result.scopes === "number" &&
      result.scopes <= 1
      ? result.count
      : undefined;
  }

  private async readState(
    objectId: string,
    property: string,
  ): Promise<string | null> {
    const value = await callForValue(
      this.session,
      { objectId },
      pageReadState,
      [{ value: property }],
    );
    return typeof value === "string" ? value : null;
  }

  private async fieldEmpty(objectId: string): Promise<boolean | null> {
    const value = await callForValue(
      this.session,
      { objectId },
      pageFieldEmpty,
    );
    return typeof value === "boolean" ? value : null;
  }

  private connected(objectId: string): Promise<boolean> {
    return callForBoolean(this.session, { objectId }, pageConnected);
  }
}

// ---- Page functions (isolated world; self-contained, use the replay helpers) ----

function pageTextCount(
  scope: string,
  values: [string, string][],
  inputId: string,
): unknown {
  const api = (globalThis as { __showMeOnceReplay?: ReplayPageApi })
    .__showMeOnceReplay;
  if (api === undefined) throw new Error("replay helpers missing");
  return api.textCount(scope, values, inputId);
}

function pageReadState(this: Element, property: string): string | null {
  const api = (globalThis as { __showMeOnceReplay?: ReplayPageApi })
    .__showMeOnceReplay;
  if (api === undefined) throw new Error("replay helpers missing");
  return api.readState(this, property);
}

function pageFieldEmpty(this: Element): boolean | null {
  const api = (globalThis as { __showMeOnceReplay?: ReplayPageApi })
    .__showMeOnceReplay;
  if (api === undefined) throw new Error("replay helpers missing");
  return api.fieldEmpty(this);
}

function pageConnected(this: Element): boolean {
  return this.isConnected;
}
