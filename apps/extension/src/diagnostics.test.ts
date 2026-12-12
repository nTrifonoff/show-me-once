import { describe, expect, it } from "vitest";
import type { RunResult } from "./cdp/run.js";
import {
  appendDiagnostic,
  describeRun,
  maxCommandsPerRun,
  maxDiagnostics,
  summarizeRun,
  type Diagnostic,
} from "./diagnostics.js";

const at = new Date("2026-12-11T10:00:00.000Z");

const timedOut: RunResult = {
  status: "stopped",
  steps: [
    {
      index: 0,
      action: "replaceText",
      status: "stopped",
      reason: "dispatch_outcome_unknown",
      dispatch: "in_flight_unknown",
      detail: "Input.insertText exceeded 5000ms FAKE-chrome-text",
    },
  ],
  stop: {
    stepIndex: 0,
    reason: "dispatch_outcome_unknown",
    dispatch: "in_flight_unknown",
    detail: "Input.insertText exceeded 5000ms FAKE-chrome-text",
  },
  commandLog: [
    {
      method: "Page.getFrameTree",
      kind: "query",
      outcome: "ok",
      ms: 1,
      startMs: 20,
    },
    {
      method: "Input.dispatchMouseEvent",
      label: "mouseMoved",
      kind: "input",
      outcome: "ok",
      ms: 2,
      startMs: 60,
    },
    {
      method: "Input.insertText",
      kind: "input",
      outcome: "timeout",
      ms: 5000,
      startMs: 140,
    },
    {
      method: "Runtime.callFunctionOn",
      kind: "cleanup",
      outcome: "ok",
      ms: 1,
      startMs: 5141,
    },
  ],
  cleanup: {
    objectGroupRelease: "ok",
    detach: "ok",
    pendingCommandsAtClose: 0,
  },
  durationMs: 5240,
};

describe("summarizeRun", () => {
  it("identifies the command that stopped the run, with its phase, timing and classification", () => {
    const diagnostic = summarizeRun(timedOut, {
      source: "page",
      tabId: 7,
      at,
      sincePreviousRunMs: 1200,
      visibilityBefore: {
        tabActive: false,
        windowFocused: false,
        windowState: "normal",
      },
    });
    expect(diagnostic).toMatchObject({
      type: "run",
      at: "2026-12-11T10:00:00.000Z",
      source: "page",
      tabId: 7,
      status: "stopped",
      durationMs: 5240,
      stop: {
        stepIndex: 0,
        reason: "dispatch_outcome_unknown",
        dispatch: "in_flight_unknown",
      },
      phase: "step",
      failedCommand: {
        index: 2,
        method: "Input.insertText",
        kind: "input",
        outcome: "timeout",
        ms: 5000,
        startMs: 140,
      },
      sincePreviousRunMs: 1200,
      visibilityBefore: { tabActive: false },
    });
    expect(diagnostic.commands).toHaveLength(4);
    expect(diagnostic.commandCount).toBe(4);
    expect(describeRun(diagnostic)).toContain(
      "failed=#2 Input.insertText (input) outcome=timeout after 5000ms, sent at 140ms",
    );
  });

  it("never carries stop details or per-step data", () => {
    const diagnostic = summarizeRun(timedOut, {
      source: "page",
      tabId: 7,
      at,
    });
    const serialized = JSON.stringify(diagnostic) + describeRun(diagnostic);
    expect(serialized).not.toMatch(/FAKE|detail|steps|evidence/);
  });

  it("reports the slowest command of a completed run and no failure", () => {
    const completed: RunResult = {
      status: "completed",
      steps: [],
      commandLog: [
        {
          method: "Input.dispatchMouseEvent",
          label: "mousePressed",
          kind: "input",
          outcome: "ok",
          ms: 800,
          startMs: 90,
        },
        {
          method: "Input.insertText",
          kind: "input",
          outcome: "ok",
          ms: 3,
          startMs: 900,
        },
      ],
      durationMs: 1057,
    };
    const diagnostic = summarizeRun(completed, {
      source: "page",
      tabId: 7,
      at,
    });
    expect(diagnostic.failedCommand).toBeUndefined();
    expect(diagnostic.phase).toBeUndefined();
    expect(diagnostic.slowestCommand).toMatchObject({
      label: "mousePressed",
      ms: 800,
    });
    expect(describeRun(diagnostic)).toContain(
      "slowest=Input.dispatchMouseEvent/mousePressed 800ms",
    );
  });

  it("classifies a stop before the first step as setup", () => {
    const diagnostic = summarizeRun(
      {
        status: "stopped",
        steps: [],
        stop: { stepIndex: -1, reason: "attach_failed", dispatch: "none" },
        commandLog: [],
        durationMs: 5003,
      },
      { source: "page", tabId: 7, at },
    );
    expect(diagnostic.phase).toBe("setup");
    expect(diagnostic.failedCommand).toBeUndefined();
  });
});

it("bounds the stored command sequence but keeps the failing and slowest commands", () => {
  const polls = Array.from({ length: 1000 }, (_, i) => ({
    method: "Runtime.callFunctionOn",
    kind: "query" as const,
    outcome: i === 3 ? ("timeout" as const) : ("ok" as const),
    ms: i === 3 ? 5000 : 1,
    startMs: i,
  }));
  const diagnostic = summarizeRun(
    { status: "stopped", steps: [], commandLog: polls, durationMs: 40_000 },
    { source: "page", tabId: 7, at },
  );
  expect(diagnostic.commands).toHaveLength(maxCommandsPerRun);
  expect(diagnostic.commandCount).toBe(1000);
  expect(diagnostic.commands[0]).toMatchObject({
    index: 1000 - maxCommandsPerRun,
  });
  expect(diagnostic.failedCommand).toMatchObject({
    index: 3,
    outcome: "timeout",
  });
  expect(diagnostic.slowestCommand).toMatchObject({ index: 3 });
  expect(JSON.stringify(diagnostic).length).toBeLessThan(40_000);
});

describe("appendDiagnostic", () => {
  const event = (tabId: number): Diagnostic => ({
    type: "run",
    at: at.toISOString(),
    source: "page",
    tabId,
    status: "completed",
    durationMs: 1,
    commands: [],
    commandCount: 0,
  });

  it("keeps the newest entries, bounded", () => {
    let list: Diagnostic[] = [];
    for (let i = 0; i < maxDiagnostics + 5; i += 1)
      list = appendDiagnostic(list, event(i));
    expect(list).toHaveLength(maxDiagnostics);
    expect(list[0]).toMatchObject({ tabId: 5 });
    expect(list.at(-1)).toMatchObject({ tabId: maxDiagnostics + 4 });
  });

  it("drops stored values that are not diagnostics", () => {
    expect(appendDiagnostic("junk", event(1))).toEqual([event(1)]);
    expect(appendDiagnostic([{ type: "other" }, 3, null], event(1))).toEqual([
      event(1),
    ]);
  });
});
