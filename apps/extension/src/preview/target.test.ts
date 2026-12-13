import { exampleRecording, exampleRun } from "@show-me-once/shared/testing";
import { describe, expect, it } from "vitest";
import {
  parsePreviewQuery,
  previewEvidence,
  previewQuery,
  type PreviewTarget,
} from "./target.js";

const recordingId = "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b";
const runId = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

describe("preview query", () => {
  it("round-trips a recording or run step with ids only", () => {
    for (const target of [
      { kind: "recording", id: recordingId, step: 0 },
      { kind: "run", id: runId, step: 2 },
    ] satisfies PreviewTarget[]) {
      const query = previewQuery(target);
      expect(query).toBe(
        `${target.kind}=${target.id}&step=${String(target.step)}`,
      );
      expect(parsePreviewQuery(`?${query}`)).toEqual(target);
    }
  });

  it("refuses anything else", () => {
    for (const search of [
      "",
      `?step=0`,
      `?recording=${recordingId}`,
      `?recording=${recordingId}&run=${runId}&step=0`,
      `?recording=${recordingId}&step=0&value=secret`,
      `?recording=not-a-uuid&step=0`,
      `?recording=${recordingId.toUpperCase()}&step=0`,
      `?run=${runId}&step=-1`,
      `?run=${runId}&step=01`,
      `?run=${runId}&step=1.5`,
      `?run=${runId}&step=1000`,
    ])
      expect(parsePreviewQuery(search), search).toBeUndefined();
  });
});

describe("preview evidence", () => {
  it("shows a recording step's own screenshot as recorded evidence", () => {
    const recording = exampleRecording();
    const evidence = previewEvidence(
      { kind: "recording", id: recording.id, step: 1 },
      recording,
    );
    expect(evidence).toMatchObject({
      name: "Order a pizza",
      evidence: "recorded",
      caption: "when this step was recorded",
      screenshot: { status: "captured", assetId: "sc_rec00002" },
    });
    expect(evidence?.title).toMatch(/^Step 2 of 3: /);
  });

  it("shows the run's screenshot of the step, never the recording's", () => {
    const completed = exampleRun("completed");
    expect(
      previewEvidence({ kind: "run", id: completed.id, step: 0 }, completed),
    ).toMatchObject({
      evidence: "run",
      caption: "after this step passed",
      screenshot: { assetId: "sc_run00001" },
    });
    // A passed step whose screenshot was superseded keeps that omission.
    expect(
      previewEvidence({ kind: "run", id: completed.id, step: 2 }, completed)
        ?.screenshot,
    ).toEqual({ status: "omitted", reason: "superseded" });

    const stopped = exampleRun("stopped");
    expect(
      previewEvidence({ kind: "run", id: stopped.id, step: 1 }, stopped),
    ).toMatchObject({
      evidence: "run",
      caption: "when the run stopped here",
      screenshot: { assetId: "sc_run00002" },
    });
    // Not executed: no run evidence, and the recorded screenshot is not offered instead.
    expect(
      previewEvidence({ kind: "run", id: stopped.id, step: 2 }, stopped),
    ).toBeUndefined();
  });

  it("has nothing for a step the record does not have", () => {
    const recording = exampleRecording();
    expect(
      previewEvidence(
        { kind: "recording", id: recording.id, step: 3 },
        recording,
      ),
    ).toBeUndefined();
  });
});
