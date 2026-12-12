import { runSchema, type Recording } from "@show-me-once/shared";
import { describe, expect, it } from "vitest";
import { catalogEntry, toAgentOutcome } from "./agent.js";
import { applyRunEvent, createRun } from "./replay/run-state.js";

const page = {
  displayUrl: "https://shop.example.test/orders/new?ref=",
  title: "FAKE page title",
};
const recording: Recording = {
  format: "show-me-once/recording",
  schemaVersion: 1,
  id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
  name: "Place order",
  createdAt: "2026-12-12T10:00:00.000Z",
  recorder: { extensionVersion: "0.1.0" },
  start: { displayUrl: page.displayUrl, url: null, title: page.title },
  end: { reason: "stopped" },
  inputs: [
    {
      id: "in_00000001",
      name: "customer",
      label: "Customer",
      multiline: false,
      maxLength: 40,
    },
  ],
  steps: [1, 2].map((n) => ({
    id: `st_0000000${String(n)}`,
    at: 0,
    page,
    action: { type: "navigate", url: "https://shop.example.test/n" },
    screenshot: { status: "omitted", reason: "not_applicable" },
  })),
};

describe("catalog entry", () => {
  it("describes a recording by name, start origin, step count and input definitions only", () => {
    expect(catalogEntry(recording)).toEqual({
      recordingId: recording.id,
      name: "Place order",
      origin: "https://shop.example.test",
      steps: 2,
      inputs: recording.inputs,
    });
    expect(JSON.stringify(catalogEntry(recording))).not.toMatch(
      /orders|FAKE|st_0/,
    );
  });
});

describe("agent outcome", () => {
  it("keeps ids, counts and fixed vocabularies of a finished run, nothing else", () => {
    let run = createRun({
      id: "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10",
      // Valid recordings reference every input in a fill step; inputs play no part here.
      recording: { ...recording, inputs: [] },
      target: "new_tab",
      extensionVersion: "0.1.0",
      now: new Date("2026-12-12T11:00:00.000Z"),
    });
    run = applyRunEvent(run, { type: "start_passed", ms: 10 });
    run = applyRunEvent(run, { type: "step_started", index: 0, ms: 11 });
    run = applyRunEvent(run, {
      type: "step_passed",
      index: 0,
      ms: 20,
      dispatch: "dispatched",
      resolution: { identity: 1, matches: 1 },
      verification: [{ kind: "navigation" }],
    });
    run = applyRunEvent(run, { type: "step_started", index: 1, ms: 21 });
    run = applyRunEvent(run, {
      type: "stopped",
      index: 1,
      ms: 30,
      status: "stopped",
      reason: "ambiguous_target",
      dispatch: "none",
      detail: { identity: 2, matches: 2 },
      resolution: { identity: 2, matches: 2 },
      now: new Date("2026-12-12T11:00:01.000Z"),
    });
    expect(runSchema.safeParse(run).success).toBe(true);
    const outcome = toAgentOutcome({ kind: "finished", run, saved: true });
    expect(outcome).toEqual({
      kind: "run",
      run: {
        runId: run.id,
        status: "stopped",
        steps: { total: 2, passed: 1 },
        saved: true,
        stop: {
          stepIndex: 1,
          reason: "ambiguous_target",
          dispatch: "none",
          detail: { identity: 2, matches: 2 },
        },
      },
    });
    expect(JSON.stringify(outcome)).not.toMatch(
      /FAKE|Place order|example|verification|screenshot|startedAt/,
    );
  });

  it("keeps a verified outcome whose final state could not be saved, marked unsaved", () => {
    let run = createRun({
      id: "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10",
      recording,
      target: "new_tab",
      extensionVersion: "0.1.0",
      now: new Date("2026-12-12T11:00:00.000Z"),
    });
    run = applyRunEvent(run, { type: "start_passed", ms: 10 });
    for (const index of [0, 1]) {
      run = applyRunEvent(run, { type: "step_started", index, ms: 11 });
      run = applyRunEvent(run, {
        type: "step_passed",
        index,
        ms: 20,
        dispatch: "dispatched",
        resolution: { identity: 1, matches: 1 },
        verification: [{ kind: "navigation" }],
      });
    }
    run = applyRunEvent(run, {
      type: "completed",
      now: new Date("2026-12-12T11:00:01.000Z"),
    });
    const outcome = toAgentOutcome({ kind: "finished", run, saved: false });
    // The steps ran and were verified: not turned into "nothing happened", only marked unsaved.
    expect(outcome).toEqual({
      kind: "run",
      run: {
        runId: run.id,
        status: "completed",
        steps: { total: 2, passed: 2 },
        saved: false,
        stop: null,
      },
    });
  });

  it("passes rejections with input names and error codes only, bounded", () => {
    const errors = Array.from({ length: 150 }, (_, i) => ({
      name: `field_${String(i)}`,
      error: "missing" as const,
    }));
    const outcome = toAgentOutcome({
      kind: "rejected",
      reason: "invalid_inputs",
      inputErrors: errors,
      unexpected: true,
      tooLarge: false,
    });
    expect(outcome).toMatchObject({
      kind: "rejected",
      reason: "invalid_inputs",
      unexpectedArguments: true,
    });
    expect(outcome.kind === "rejected" && outcome.inputErrors).toHaveLength(
      100,
    );
  });

  it("never reports a run still in progress", () => {
    const running = createRun({
      id: "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10",
      recording,
      target: "new_tab",
      extensionVersion: "0.1.0",
      now: new Date(),
    });
    expect(
      toAgentOutcome({ kind: "finished", run: running, saved: true }),
    ).toEqual({
      kind: "error",
    });
  });
});
