import {
  contentRecording,
  describeStep,
  referencedInputs,
  type AssetOmissionReason,
  type ExportContent,
  type InputDefinition,
  type Recording,
  type Run,
  type RunStep,
  type Screenshot,
  type Step,
} from "@show-me-once/shared";

/**
 * What the viewer shows, derived from a validated export. Pure: no rendering, no I/O. Nothing is
 * inferred beyond the record: a step without run evidence never borrows the recording's.
 */

/** Recording steps are "recorded"; run steps keep the run's outcome. */
export type RowStatus = "recorded" | "passed" | "stopped" | "not_run";

export interface StepRow {
  index: number;
  step: Step;
  title: string;
  status: RowStatus;
  /** The run's result for this step (run exports only). */
  result: RunStep | undefined;
  /** A marker: an interaction that cannot be replayed. */
  marker: boolean;
}

const rowStatus = (status: RunStep["status"]): RowStatus => {
  switch (status) {
    case "passed":
    case "stopped":
    case "not_run":
      return status;
    // Not present in a finished run (the export schema requires one); never shown as run.
    case "pending":
    case "running":
      return "not_run";
  }
};

/** One row per recording step, in recorded order, with the run's result when there is one. */
export function timeline(content: ExportContent): StepRow[] {
  const recording = contentRecording(content);
  const results = content.kind === "run" ? content.run.steps : undefined;
  return recording.steps.map((step, index) => {
    const result = results?.[index];
    return {
      index,
      step,
      title: describeStep(step, recording.inputs),
      status: result === undefined ? "recorded" : rowStatus(result.status),
      result,
      marker: step.action.type === "unsupported",
    };
  });
}

export interface RunSummary {
  total: number;
  passed: number;
  /** Index of the step the run stopped at; -1 before the first step; undefined if completed. */
  stoppedAt: number | undefined;
}

export function runSummary(run: Run): RunSummary {
  return {
    total: run.steps.length,
    passed: run.steps.filter((step) => step.status === "passed").length,
    stoppedAt: run.stop?.stepIndex,
  };
}

export interface InputUse {
  input: InputDefinition;
  /** The step whose typed text this input stands for. */
  typedIn: number | undefined;
  /** Other steps whose recorded evidence refers to this input (labels, URLs, appeared text). */
  referencedIn: number[];
}

export function inputUses(recording: Recording): InputUse[] {
  return recording.inputs.map((input) => {
    const typedIn = recording.steps.findIndex(
      (step) => step.action.type === "fill" && step.action.inputId === input.id,
    );
    const referencedIn = recording.steps.flatMap((step, index) =>
      index !== typedIn &&
      (referencedInputs(JSON.stringify(step)).includes(input.id) ||
        step.effects?.textAppeared?.some((entry) => entry.inputId === input.id))
        ? [index]
        : [],
    );
    return {
      input,
      typedIn: typedIn === -1 ? undefined : typedIn,
      referencedIn,
    };
  });
}

export type ShotSource = "run" | "recording";

type Captured = Extract<Screenshot, { status: "captured" }>;

/** What the screenshot area shows for one step and source. */
export type ShotView =
  | { kind: "image"; screenshot: Captured; caption: string }
  /** The record says why there is no screenshot. */
  | { kind: "omitted"; screenshot: Extract<Screenshot, { status: "omitted" }> }
  /** Captured, but the file does not contain it (the export says why). */
  | { kind: "not_in_export"; reason: AssetOmissionReason }
  /** A run step that never ran: there is no run screenshot or verification. */
  | { kind: "not_executed" };

export function shotView(
  row: StepRow,
  source: ShotSource,
  omitted: ReadonlyMap<string, AssetOmissionReason>,
): ShotView {
  let screenshot: Screenshot;
  let caption: string;
  if (source === "run" && row.result !== undefined) {
    if (row.result.status !== "passed" && row.result.status !== "stopped")
      return { kind: "not_executed" };
    screenshot = row.result.screenshot;
    caption =
      row.result.status === "passed"
        ? "Run screenshot, taken after this step passed"
        : "Run screenshot, taken when the run stopped at this step";
  } else {
    screenshot = row.step.screenshot;
    caption = "Recorded screenshot, taken when this step was recorded";
  }
  if (screenshot.status === "omitted") return { kind: "omitted", screenshot };
  const reason = omitted.get(screenshot.assetId);
  if (reason !== undefined) return { kind: "not_in_export", reason };
  return { kind: "image", screenshot, caption };
}
