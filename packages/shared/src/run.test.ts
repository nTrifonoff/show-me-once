import { describe, expect, it } from "vitest";
import type { InputDefinition, Recording } from "./recording.js";
import { parseRun, runSchema, type Run } from "./run.js";
import { validateRunInputs } from "./run-inputs.js";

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
    stopped.steps = stopped.steps.map((step) => ({
      ...step,
      status: "stopped",
    }));
    expect(runSchema.safeParse(stopped).success).toBe(true);
    const withText = structuredClone(stopped) as unknown as {
      stop: { detail: Record<string, unknown> };
    };
    withText.stop.detail.message = "page said something";
    expect(runSchema.safeParse(withText).success).toBe(false);
  });
});
