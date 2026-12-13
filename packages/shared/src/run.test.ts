import { describe, expect, it } from "vitest";
import type { InputDefinition, Recording } from "./recording.js";
import {
  parseRun,
  runSchema,
  stopsAfterLastStep,
  type Run,
  type RunStep,
} from "./run.js";
import { validateRunInputs } from "./run-inputs.js";
import { stopPositionText } from "./wording.js";

const input = (overrides: Partial<InputDefinition> = {}): InputDefinition => ({
  id: "in_00000001",
  name: "customer_name",
  label: "Customer name",
  multiline: false,
  maxLength: null,
  ...overrides,
});

describe("validateRunInputs", () => {
  const inputs = [
    input(),
    input({
      id: "in_00000002",
      name: "notes",
      label: "Notes",
      multiline: true,
    }),
  ];

  it("accepts explicit values, including empty strings, keyed by input id", () => {
    const result = validateRunInputs(inputs, {
      customer_name: "",
      notes: "a\nb",
    });
    expect(result.ok).toBe(true);
    if (result.ok)
      expect([...result.values]).toEqual([
        ["in_00000001", ""],
        ["in_00000002", "a\nb"],
      ]);
  });

  it("distinguishes missing parameters from empty values", () => {
    const result = validateRunInputs(inputs, { customer_name: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect([...result.errors]).toEqual([["notes", "missing"]]);
  });

  it("rejects unexpected, non-string, multi-line, control and over-long values", () => {
    const result = validateRunInputs(
      [input({ maxLength: 3 }), input({ id: "in_00000002", name: "b" })],
      { customer_name: "four", b: 5, extra: "x" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.fromEntries(result.errors)).toEqual({
        customer_name: "too_long",
        b: "not_string",
      });
      expect(result.unexpected).toBe(true);
    }
    const lines = validateRunInputs([input()], { customer_name: "a\nb" });
    expect(!lines.ok && lines.errors.get("customer_name")).toBe("multiline");
    const control = validateRunInputs([input()], { customer_name: "a\u0000" });
    expect(!control.ok && control.errors.get("customer_name")).toBe(
      "control_characters",
    );
    const huge = validateRunInputs([input()], {
      customer_name: "x".repeat(10_001),
    });
    expect(!huge.ok && huge.errors.get("customer_name")).toBe("too_long");
  });

  it("reports unexpected arguments without repeating their names", () => {
    // A caller-chosen name can carry anything, a secret included.
    const canary = "sk_live_CANARY_7f3a9";
    const result = validateRunInputs([input()], {
      customer_name: "Ada",
      [canary]: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unexpected).toBe(true);
      expect(result.errors.size).toBe(0);
    }
    expect(
      JSON.stringify(result, (_, v: unknown) =>
        v instanceof Map ? [...v] : v,
      ),
    ).not.toContain("CANARY");
  });

  it("rejects non-objects and does not read inherited properties", () => {
    expect(validateRunInputs(inputs, null).ok).toBe(false);
    expect(validateRunInputs(inputs, ["x"]).ok).toBe(false);
    const inherited = Object.create({
      customer_name: "x",
      notes: "y",
    }) as object;
    expect(validateRunInputs(inputs, inherited).ok).toBe(false);
  });
});

const recording: Recording = {
  format: "show-me-once/recording",
  schemaVersion: 1,
  id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
  name: "Example",
  createdAt: "2026-12-12T10:00:00.000Z",
  recorder: { extensionVersion: "0.1.0" },
  start: {
    displayUrl: "https://example.com/",
    url: "https://example.com/",
    title: null,
  },
  end: { reason: "stopped" },
  inputs: [],
  steps: [
    {
      id: "st_00000001",
      at: 0,
      page: { displayUrl: "https://example.com/", title: null },
      action: { type: "navigate", url: "https://example.com/next" },
      screenshot: { status: "omitted", reason: "not_applicable" },
    },
  ],
};

const run = (overrides: Partial<Run>): unknown => ({
  format: "show-me-once/run",
  schemaVersion: 1,
  id: "6f1d1c9e-1f0c-4c55-9a41-8c3b9b1f2a10",
  startedAt: "2026-12-12T11:00:00.000Z",
  endedAt: "2026-12-12T11:00:01.000Z",
  runner: { extensionVersion: "0.1.0" },
  target: "new_tab",
  recording,
  status: "completed",
  start: { status: "passed", endedMs: 100 },
  stop: null,
  steps: [
    {
      stepId: "st_00000001",
      status: "passed",
      startedMs: 100,
      endedMs: 200,
      dispatch: "dispatched",
      resolution: null,
      verification: [{ kind: "navigation" }],
      screenshot: { status: "omitted", reason: "capture_failed" },
    },
  ],
  ...overrides,
});

describe("run schema", () => {
  it("accepts a completed run", () => {
    expect(parseRun(run({})).ok).toBe(true);
  });

  it("rejects unknown versions, extra fields and inconsistent states", () => {
    expect(parseRun({ ...(run({}) as object), schemaVersion: 2 })).toEqual({
      ok: false,
      error: "unsupported_version",
    });
    expect(
      runSchema.safeParse({ ...(run({}) as object), values: {} }).success,
    ).toBe(false);
    expect(runSchema.safeParse(run({ status: "stopped" })).success).toBe(false);
    expect(runSchema.safeParse(run({ endedAt: null })).success).toBe(false);
    expect(runSchema.safeParse(run({ steps: [] })).success).toBe(false);
  });

  it("has no place for free text in stop details", () => {
    const stopped = run({
      status: "stopped",
      stop: {
        stepIndex: 0,
        reason: "ambiguous_target",
        dispatch: "none",
        detail: { identity: 2, matches: 2 },
      },
    }) as Run;
    // A step stopped before anything was sent: no verification, dispatch as in the stop.
    stopped.steps = stopped.steps.map((step) => ({
      ...step,
      status: "stopped",
      dispatch: "none",
      verification: [],
    }));
    expect(runSchema.safeParse(stopped).success).toBe(true);
    const withText = structuredClone(stopped) as unknown as {
      stop: { detail: Record<string, unknown> };
    };
    withText.stop.detail.message = "page said something";
    expect(runSchema.safeParse(withText).success).toBe(false);
  });
});

describe("finished run consistency", () => {
  const steps3 = ["st_00000001", "st_00000002", "st_00000003"];
  const threeSteps = {
    ...recording,
    steps: steps3.map((id, i) => ({
      ...recording.steps[0],
      id,
      at: i,
    })),
  } as Recording;
  const passed = (stepId: string): RunStep => ({
    stepId,
    status: "passed",
    startedMs: 100,
    endedMs: 200,
    dispatch: "dispatched",
    resolution: { identity: 1, matches: 1 },
    verification: [{ kind: "navigation" }],
    screenshot: { status: "omitted", reason: "capture_failed" },
  });
  const notRun = (stepId: string): RunStep => ({
    stepId,
    status: "not_run",
    startedMs: null,
    endedMs: null,
    dispatch: "none",
    resolution: null,
    verification: [],
    screenshot: { status: "omitted", reason: "superseded" },
  });
  const stoppedAt = (stepId: string): RunStep => ({
    stepId,
    status: "stopped",
    startedMs: 300,
    endedMs: 400,
    dispatch: "none",
    resolution: { identity: 2, matches: 2 },
    verification: [],
    screenshot: { status: "omitted", reason: "page_unresponsive" },
  });
  /** Stopped at step 2 of 3: the reference case each test changes one thing in. */
  const stopped = (): Run =>
    run({
      recording: threeSteps,
      status: "stopped",
      stop: {
        stepIndex: 1,
        reason: "ambiguous_target",
        dispatch: "none",
        detail: { identity: 2, matches: 2 },
      },
      steps: [
        passed("st_00000001"),
        stoppedAt("st_00000002"),
        notRun("st_00000003"),
      ],
    }) as Run;
  const valid = (value: Run): boolean => runSchema.safeParse(value).success;

  it("accepts the reference stop", () => {
    expect(valid(stopped())).toBe(true);
  });

  it("rejects passed steps after a stop and outcomes out of order", () => {
    const after = stopped();
    after.steps[2] = passed("st_00000003");
    expect(valid(after)).toBe(false);
    const gap = stopped();
    gap.steps[0] = notRun("st_00000001");
    expect(valid(gap)).toBe(false);
    const two = stopped();
    two.steps[2] = stoppedAt("st_00000003");
    expect(valid(two)).toBe(false);
  });

  it("rejects a stop position that does not match the stopped step", () => {
    const moved = stopped();
    if (moved.stop === null) throw new Error("fixture");
    moved.stop.stepIndex = 2;
    expect(valid(moved)).toBe(false);
    const dispatch = stopped();
    if (dispatch.stop === null) throw new Error("fixture");
    dispatch.stop.dispatch = "dispatched";
    expect(valid(dispatch)).toBe(false);
  });

  it("rejects execution evidence on steps that never ran", () => {
    const changes: Partial<RunStep>[] = [
      { startedMs: 10 },
      { endedMs: 10 },
      { dispatch: "preparatory" },
      { resolution: { identity: 1, matches: 1 } },
      { verification: [{ kind: "value" }] },
      {
        screenshot: {
          status: "captured",
          assetId: "sc_00000009",
          mime: "image/webp",
          image: { width: 10, height: 10 },
          viewport: { width: 10, height: 10 },
          highlight: null,
          redactions: 0,
        },
      },
    ];
    for (const change of changes) {
      const run = stopped();
      run.steps[2] = { ...notRun("st_00000003"), ...change };
      expect(valid(run)).toBe(false);
    }
    const verified = stopped();
    verified.steps[1] = {
      ...stoppedAt("st_00000002"),
      verification: [{ kind: "value" }],
    };
    expect(valid(verified)).toBe(false);
    const untimed = stopped();
    untimed.steps[0] = { ...passed("st_00000001"), endedMs: null };
    expect(valid(untimed)).toBe(false);
  });

  it("ties the cancelled and interrupted statuses to their reasons", () => {
    for (const [status, reason] of [
      ["cancelled", "ambiguous_target"],
      ["stopped", "cancelled"],
      ["interrupted", "cancelled"],
      ["stopped", "interrupted"],
    ] as const) {
      const run = stopped();
      if (run.stop === null) throw new Error("fixture");
      run.status = status;
      run.stop.reason = reason;
      expect(valid(run)).toBe(false);
    }
    const cancelled = stopped();
    if (cancelled.stop === null) throw new Error("fixture");
    cancelled.status = "cancelled";
    cancelled.stop.reason = "cancelled";
    expect(valid(cancelled)).toBe(true);
  });

  it("accepts a stop before the first step and after the last, nothing in between", () => {
    const before = stopped();
    before.start = { status: "stopped", endedMs: 50 };
    before.stop = {
      stepIndex: -1,
      reason: "start_page_unavailable",
      dispatch: "none",
      detail: null,
    };
    before.steps = steps3.map(notRun);
    expect(valid(before)).toBe(true);
    const after = structuredClone(before);
    after.start = { status: "passed", endedMs: 50 };
    after.stop = { ...before.stop, reason: "checkpoint_failed" };
    after.steps = steps3.map(passed);
    expect(valid(after)).toBe(true);
    expect([stopsAfterLastStep(before), stopsAfterLastStep(after)]).toEqual([
      false,
      true,
    ]);
    expect(stopPositionText(before)).toBe(" before the first step");
    expect(stopPositionText(after)).toBe(" after the last step");
    expect(stopPositionText(stopped())).toBe(" at step 2");
    const partial = structuredClone(after);
    partial.steps[2] = notRun("st_00000003");
    expect(valid(partial)).toBe(false);
    const stoppedStart = structuredClone(after);
    stoppedStart.start = { status: "stopped", endedMs: 50 };
    expect(valid(stoppedStart)).toBe(false);
    const dispatched = structuredClone(before);
    if (dispatched.stop === null) throw new Error("fixture");
    dispatched.stop.dispatch = "preparatory";
    expect(valid(dispatched)).toBe(false);
    const pendingStart = structuredClone(before);
    pendingStart.start = { status: "pending", endedMs: null };
    expect(valid(pendingStart)).toBe(false);
  });
});
