import { runSchema, type Recording } from "@show-me-once/shared";
import { describe, expect, it } from "vitest";
import {
  applyRunEvent,
  createRun,
  interruptRun,
  saveFinalState,
} from "./run-state.js";

const page = { displayUrl: "https://example.com/", title: null };
const recording: Recording = {
  format: "show-me-once/recording",
  schemaVersion: 1,
  id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
  name: "x",
  createdAt: "2026-12-12T10:00:00.000Z",
  recorder: { extensionVersion: "0.1.0" },
  start: { displayUrl: page.displayUrl, url: page.displayUrl, title: null },
  end: { reason: "stopped" },
  inputs: [],
  steps: [1, 2, 3].map((n) => ({
    id: `st_0000000${String(n)}`,
    at: 0,
    page,
    action: { type: "navigate", url: "https://example.com/n" },
    screenshot: { status: "omitted", reason: "not_applicable" },
  })),
};

const fresh = () =>
  createRun({
    id: "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10",
    recording,
    target: "new_tab",
    extensionVersion: "0.1.0",
    now: new Date("2026-12-12T11:00:00.000Z"),
  });

describe("run state", () => {
  it("records progress and a valid completed run", () => {
    let run = applyRunEvent(fresh(), { type: "start_passed", ms: 10 });
    for (const index of [0, 1, 2]) {
      run = applyRunEvent(run, { type: "step_started", index, ms: 20 });
      expect(runSchema.safeParse(run).success).toBe(true);
      run = applyRunEvent(run, {
        type: "step_passed",
        index,
        ms: 30,
        dispatch: "dispatched",
        resolution: null,
        verification: [{ kind: "navigation" }],
      });
    }
    run = applyRunEvent(run, { type: "completed", now: new Date() });
    expect(run.status).toBe("completed");
    expect(runSchema.safeParse(run).success).toBe(true);
  });

  it("marks later steps not run when a run stops, and ignores events afterwards", () => {
    let run = applyRunEvent(fresh(), { type: "start_passed", ms: 10 });
    run = applyRunEvent(run, { type: "step_started", index: 0, ms: 20 });
    run = applyRunEvent(run, {
      type: "stopped",
      index: 0,
      ms: 25,
      status: "cancelled",
      reason: "cancelled",
      dispatch: "none",
      detail: null,
      resolution: { identity: 1, matches: 1 },
      screenshot: { status: "omitted", reason: "run_cancelled" },
      now: new Date(),
    });
    expect(run.steps.map((step) => step.status)).toEqual([
      "stopped",
      "not_run",
      "not_run",
    ]);
    // The stopped step holds the stop screenshot (here its explicit omission).
    expect(run.steps[0]?.screenshot).toEqual({
      status: "omitted",
      reason: "run_cancelled",
    });
    expect(runSchema.safeParse(run).success).toBe(true);
    const after = applyRunEvent(run, {
      type: "step_started",
      index: 1,
      ms: 30,
    });
    expect(after).toBe(run);
  });

  it("interrupts a step in progress as possibly dispatched, a step not started as not sent", () => {
    let run = applyRunEvent(fresh(), { type: "start_passed", ms: 10 });
    run = applyRunEvent(run, { type: "step_started", index: 0, ms: 20 });
    const during = interruptRun(run, new Date("2026-12-12T11:00:05.000Z"));
    expect(during.stop).toEqual({
      stepIndex: 0,
      reason: "interrupted",
      dispatch: "in_flight_unknown",
      detail: null,
    });
    expect(runSchema.safeParse(during).success).toBe(true);
    expect(during.steps[0]?.screenshot).toEqual({
      status: "omitted",
      reason: "session_ended",
    });

    run = applyRunEvent(run, {
      type: "step_passed",
      index: 0,
      ms: 30,
      dispatch: "dispatched",
      resolution: null,
      verification: [],
    });
    const between = interruptRun(run, new Date("2026-12-12T11:00:05.000Z"));
    expect(between.stop).toMatchObject({ stepIndex: 1, dispatch: "none" });
    expect(between.steps.map((step) => step.status)).toEqual([
      "passed",
      "stopped",
      "not_run",
    ]);
  });
});

describe("every way a run ends gives consistent evidence", () => {
  const passStep = (run: ReturnType<typeof fresh>, index: number) =>
    applyRunEvent(
      applyRunEvent(run, { type: "step_started", index, ms: 20 + index }),
      {
        type: "step_passed",
        index,
        ms: 30 + index,
        dispatch: "dispatched",
        resolution: { identity: 1, matches: 1 },
        verification: [{ kind: "navigation" }],
      },
    );
  const stop = (
    run: ReturnType<typeof fresh>,
    index: number,
    reason:
      | "cancelled"
      | "checkpoint_failed"
      | "start_page_unavailable"
      | "target_not_found",
    dispatch: "none" | "preparatory" = "none",
  ) =>
    applyRunEvent(run, {
      type: "stopped",
      index,
      ms: 90,
      status: reason === "cancelled" ? "cancelled" : "stopped",
      reason,
      dispatch,
      detail: null,
      resolution: null,
      ...(index >= 0
        ? {
            screenshot: { status: "omitted", reason: "run_cancelled" } as const,
          }
        : {}),
      now: new Date("2026-12-12T11:00:05.000Z"),
    });
  const started = () =>
    applyRunEvent(fresh(), { type: "start_passed", ms: 10 });
  const later = new Date("2026-12-12T11:00:09.000Z");

  it.each([
    ["cancelled before the start page", () => stop(fresh(), -1, "cancelled")],
    [
      "start page unavailable",
      () => stop(fresh(), -1, "start_page_unavailable"),
    ],
    // The start_passed checkpoint is applied in memory, then its save fails.
    [
      "start saved late, then a checkpoint failure",
      () => stop(started(), -1, "checkpoint_failed"),
    ],
    ["cancelled before step 1", () => stop(started(), 0, "cancelled")],
    [
      "target not found at step 2 after preparing",
      () =>
        stop(
          applyRunEvent(passStep(started(), 0), {
            type: "step_started",
            index: 1,
            ms: 40,
          }),
          1,
          "target_not_found",
          "preparatory",
        ),
    ],
    // step_passed of step 1 applied, its save failed: the executor stops at the next step.
    [
      "checkpoint failure after a passed step",
      () => stop(passStep(started(), 0), 1, "checkpoint_failed"),
    ],
    // Every step passed; the completion (or the last step's) save failed: index -1 after the last.
    [
      "checkpoint failure after the last step",
      () =>
        stop(
          passStep(passStep(passStep(started(), 0), 1), 2),
          -1,
          "checkpoint_failed",
        ),
    ],
    ["interrupted before the start", () => interruptRun(fresh(), later)],
    [
      "interrupted between steps",
      () => interruptRun(passStep(started(), 0), later),
    ],
    [
      "interrupted during a step",
      () =>
        interruptRun(
          applyRunEvent(started(), { type: "step_started", index: 0, ms: 15 }),
          later,
        ),
    ],
    [
      "interrupted after every step passed",
      () =>
        interruptRun(passStep(passStep(passStep(started(), 0), 1), 2), later),
    ],
  ])("%s", (_name, make) => {
    const run = make();
    expect(run.status).not.toBe("running");
    expect(runSchema.safeParse(run).success).toBe(true);
  });
});

describe("saving the final state", () => {
  it("does not save again when the last state is saved", async () => {
    let calls = 0;
    const save = (): Promise<void> => {
      calls += 1;
      return Promise.resolve();
    };
    expect(await saveFinalState(true, save)).toBe("saved");
    expect(calls).toBe(0);
  });

  it("retries once and reports whether the history holds the final state", async () => {
    let calls = 0;
    expect(
      await saveFinalState(false, () => {
        calls += 1;
        return Promise.resolve();
      }),
    ).toBe("saved_late");
    expect(
      await saveFinalState(false, () => {
        calls += 1;
        return Promise.reject(new Error("quota"));
      }),
    ).toBe("save_failed");
    expect(calls).toBe(2);
  });
});
