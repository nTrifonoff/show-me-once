import type { ExportContent } from "@show-me-once/shared";
import { exampleRecording, exampleRun } from "@show-me-once/shared/testing";
import { describe, expect, it } from "vitest";
import { inputUses, runSummary, shotView, timeline } from "./model.js";

const recording: ExportContent = {
  kind: "recording",
  recording: exampleRecording(),
};
const completed: ExportContent = { kind: "run", run: exampleRun("completed") };
const stopped: ExportContent = { kind: "run", run: exampleRun("stopped") };
const none = new Map<string, never>();

describe("timeline", () => {
  it("lists recording steps in recorded order with readable action labels", () => {
    const rows = timeline(recording);
    expect(rows.map((row) => [row.index, row.step.id, row.status])).toEqual([
      [0, "st_00000001", "recorded"],
      [1, "st_00000002", "recorded"],
      [2, "st_00000003", "recorded"],
    ]);
    expect(rows.map((row) => row.title)).toEqual([
      "Type “Customer name” into “Customer name”",
      "Select “Large” in “Size”",
      "Click button “Place order”",
    ]);
  });

  it("maps run outcomes onto the same steps", () => {
    expect(timeline(completed).map((row) => row.status)).toEqual([
      "passed",
      "passed",
      "passed",
    ]);
    expect(timeline(stopped).map((row) => row.status)).toEqual([
      "passed",
      "stopped",
      "not_run",
    ]);
  });

  it("marks steps that cannot be replayed", () => {
    const content = exampleRecording();
    const last = content.steps[2];
    if (last === undefined) throw new Error("fixture");
    content.steps[2] = {
      id: last.id,
      at: last.at,
      page: last.page,
      action: { type: "unsupported", reason: "sensitive_field", label: null },
      screenshot: { status: "omitted", reason: "sensitive_step" },
    };
    const rows = timeline({ kind: "recording", recording: content });
    expect(rows[2]?.marker).toBe(true);
    expect(rows[2]?.title).toBe("Sensitive field (not recorded)");
  });
});

describe("runSummary", () => {
  it("counts verified steps and the stop position", () => {
    expect(runSummary(exampleRun("completed"))).toEqual({
      total: 3,
      passed: 3,
      stoppedAt: undefined,
    });
    expect(runSummary(exampleRun("stopped"))).toEqual({
      total: 3,
      passed: 1,
      stoppedAt: 1,
    });
  });
});

describe("inputUses", () => {
  it("links each input to the step it was typed in and steps that refer to it", () => {
    const content = exampleRecording();
    const select = content.steps[1];
    if (select?.action.type !== "select") throw new Error("fixture");
    select.action.option.label = "{{in_5c1a0000}} special";
    expect(inputUses(content)).toEqual([
      {
        input: content.inputs[0],
        typedIn: 0,
        referencedIn: [1],
      },
    ]);
  });
});

describe("shotView", () => {
  it("shows recorded screenshots for recordings", () => {
    const [first, , third] = timeline(recording);
    if (first === undefined || third === undefined) throw new Error();
    expect(shotView(first, "recording", none)).toMatchObject({
      kind: "image",
      caption: "Recorded screenshot, taken when this step was recorded",
    });
    expect(shotView(third, "recording", none)).toMatchObject({
      kind: "omitted",
      screenshot: { reason: "superseded" },
    });
  });

  it("shows run evidence for executed steps and never substitutes the recording's", () => {
    const [passed, stoppedRow, notRun] = timeline(stopped);
    if (!passed || !stoppedRow || !notRun) throw new Error();
    expect(shotView(passed, "run", none)).toMatchObject({
      kind: "image",
      screenshot: { assetId: "sc_run00001" },
      caption: "Run screenshot, taken after this step passed",
    });
    expect(shotView(stoppedRow, "run", none)).toMatchObject({
      kind: "image",
      screenshot: { assetId: "sc_run00002", highlight: null },
      caption: "Run screenshot, taken when the run stopped at this step",
    });
    // Not executed: no run screenshot, even though the recording has one for this step.
    expect(shotView(notRun, "run", none)).toEqual({ kind: "not_executed" });
    // The recorded screenshot is shown only when asked for, and labelled as recorded.
    expect(shotView(passed, "recording", none)).toMatchObject({
      kind: "image",
      screenshot: { assetId: "sc_rec00001" },
      caption: "Recorded screenshot, taken when this step was recorded",
    });
  });

  it("explains screenshots that are not in the file", () => {
    const [passed] = timeline(stopped);
    if (passed === undefined) throw new Error();
    expect(
      shotView(passed, "run", new Map([["sc_run00001", "export_limit"]])),
    ).toEqual({ kind: "not_in_export", reason: "export_limit" });
  });
});
