import { runSchema, type Recording, type Run } from "@show-me-once/shared";
import { describe, expect, it, vi } from "vitest";
import { recoverRuns, type RecoveryDeps } from "./recovery.js";
import { applyRunEvent, createRun } from "./run-state.js";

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
  steps: [1, 2].map((n) => ({
    id: `st_0000000${String(n)}`,
    at: 0,
    page,
    action: { type: "navigate", url: "https://example.com/n" },
    screenshot: { status: "omitted", reason: "not_applicable" },
  })),
};

const runId = "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10";

/** A run whose first step was in progress when the worker stopped. */
function runningRun(id = runId): Run {
  let run = createRun({
    id,
    recording,
    target: "new_tab",
    extensionVersion: "0.1.0",
    now: new Date("2026-12-12T11:00:00.000Z"),
  });
  run = applyRunEvent(run, { type: "start_passed", ms: 10 });
  return applyRunEvent(run, { type: "step_started", index: 0, ms: 20 });
}

function deps(running: Run[], attachment: unknown) {
  const saved: Run[] = [];
  const detach = vi.fn(() => Promise.resolve());
  const clearAttachment = vi.fn(() => Promise.resolve());
  const recovery: RecoveryDeps = {
    loadAttachment: () => Promise.resolve(attachment),
    clearAttachment,
    detach,
    listRunning: () => Promise.resolve(running),
    save: (run) => {
      saved.push(run);
      return Promise.resolve();
    },
    now: () => new Date("2026-12-12T11:00:05.000Z"),
  };
  return { recovery, saved, detach, clearAttachment };
}

describe("recovery after a service-worker restart", () => {
  it("detaches only the tab recorded for the interrupted run, and ends the run as interrupted with an unknown outcome", async () => {
    const { recovery, saved, detach, clearAttachment } = deps([runningRun()], {
      runId,
      tabId: 42,
    });
    const report = await recoverRuns(recovery);
    expect(report).toEqual({ detachedTabId: 42, interrupted: 1 });
    expect(detach.mock.calls).toEqual([[42]]);
    expect(clearAttachment).toHaveBeenCalledOnce();
    const [run] = saved;
    expect(run?.status).toBe("interrupted");
    expect(run?.stop).toEqual({
      stepIndex: 0,
      reason: "interrupted",
      dispatch: "in_flight_unknown",
      detail: null,
    });
    expect(run?.steps.map((step) => step.status)).toEqual([
      "stopped",
      "not_run",
    ]);
    expect(runSchema.safeParse(run).success).toBe(true);
  });

  it("never detaches a session it cannot attribute to an interrupted run", async () => {
    // The record names a run that is not running (it ended before the record was cleared).
    const ended = deps([], { runId, tabId: 42 });
    expect(await recoverRuns(ended.recovery)).toEqual({
      detachedTabId: undefined,
      interrupted: 0,
    });
    expect(ended.detach).not.toHaveBeenCalled();
    expect(ended.clearAttachment).toHaveBeenCalledOnce();

    // The record names another run than the one left running.
    const other = deps([runningRun("0d7f6c1e-2b3a-4c5d-8e9f-a0b1c2d3e4f5")], {
      runId,
      tabId: 42,
    });
    expect((await recoverRuns(other.recovery)).detachedTabId).toBeUndefined();
    expect(other.detach).not.toHaveBeenCalled();
    expect(other.saved).toHaveLength(1);

    // A malformed record, and no record at all.
    for (const attachment of [{ tabId: 42 }, "42", undefined]) {
      const malformed = deps([runningRun()], attachment);
      await recoverRuns(malformed.recovery);
      expect(malformed.detach).not.toHaveBeenCalled();
      expect(malformed.saved[0]?.status).toBe("interrupted");
    }
  });

  it("a run that was between steps is interrupted with nothing in flight", async () => {
    const between = applyRunEvent(runningRun(), {
      type: "step_passed",
      index: 0,
      ms: 30,
      dispatch: "dispatched",
      resolution: null,
      verification: [{ kind: "navigation" }],
    });
    const { recovery, saved } = deps([between], undefined);
    await recoverRuns(recovery);
    expect(saved[0]?.stop).toMatchObject({ stepIndex: 1, dispatch: "none" });
    expect(saved[0]?.steps.map((step) => step.status)).toEqual([
      "passed",
      "stopped",
    ]);
  });
});
