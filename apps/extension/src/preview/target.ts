import type { Recording, Run, Screenshot } from "@show-me-once/shared";
import { describeStep } from "../panel/text.js";

/**
 * Which screenshot the enlarged preview (preview.html, a tab of its own) shows: a step of a saved
 * recording or of a saved run, named by opaque ids only. The page reads the records and their
 * sanitized images from local storage through the validating readers; the URL never carries image
 * data, values or page text.
 */
export interface PreviewTarget {
  kind: "recording" | "run";
  id: string;
  /** Step index, from 0. */
  step: number;
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxSteps = 1000;

export function previewQuery(target: PreviewTarget): string {
  return new URLSearchParams({
    [target.kind]: target.id,
    step: String(target.step),
  }).toString();
}

/** The target named by preview.html's query, or undefined for anything else. */
export function parsePreviewQuery(search: string): PreviewTarget | undefined {
  const params = new URLSearchParams(search);
  const recording = params.get("recording");
  const run = params.get("run");
  const step = params.get("step");
  if ((recording === null) === (run === null) || step === null)
    return undefined;
  if (
    ![...params.keys()].every((key) =>
      ["recording", "run", "step"].includes(key),
    )
  )
    return undefined;
  const id = recording ?? run ?? "";
  if (!uuidPattern.test(id) || !/^(0|[1-9][0-9]{0,3})$/.test(step))
    return undefined;
  const index = Number(step);
  if (index >= maxSteps) return undefined;
  return { kind: recording === null ? "run" : "recording", id, step: index };
}

/** What the preview shows: the step, which record the screenshot is evidence from, and the image. */
export interface PreviewEvidence {
  /** "Step 2 of 3: Press Enter in “Search”". */
  title: string;
  /** The recording's name. */
  name: string;
  evidence: "recorded" | "run";
  /** When the screenshot was taken, as the panel's timeline says it. */
  caption: string;
  screenshot: Screenshot;
}

/**
 * The screenshot of the target step: the recording's own screenshot, or the run's screenshot of
 * that step (never the recording's in its place). Undefined when the record has no such step or the
 * run never reached it.
 */
export function previewEvidence(
  target: PreviewTarget,
  record: Recording | Run,
): PreviewEvidence | undefined {
  const recording = "recording" in record ? record.recording : record;
  const step = recording.steps[target.step];
  if (step === undefined) return undefined;
  const title = `Step ${String(target.step + 1)} of ${String(recording.steps.length)}: ${describeStep(step, recording.inputs)}`;
  if (!("recording" in record))
    return {
      title,
      name: recording.name,
      evidence: "recorded",
      caption: "when this step was recorded",
      screenshot: step.screenshot,
    };
  const result = record.steps[target.step];
  if (
    result === undefined ||
    (result.status !== "passed" && result.status !== "stopped")
  )
    return undefined;
  return {
    title,
    name: recording.name,
    evidence: "run",
    caption:
      result.status === "stopped"
        ? "when the run stopped here"
        : "after this step passed",
    screenshot: result.screenshot,
  };
}
