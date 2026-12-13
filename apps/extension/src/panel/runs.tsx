import {
  inputValueError,
  type InputDefinition,
  type Recording,
  type Run,
  type RunInputError,
  type RunStatus,
  type RunStep,
} from "@show-me-once/shared";
import {
  ArrowLeft,
  CircleCheck,
  CircleX,
  LoaderCircle,
  Minus,
  Play,
  Square,
  Trash,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import type { RunCommand, RunToPanel } from "../replay/messages.js";
import { firstRefusal } from "../replay/plan.js";
import { getRunScreenshotBlob } from "../storage/db.js";
import { ExportButton } from "./export.js";
import {
  countText,
  dispatchText,
  inputErrorText,
  passedCount,
  progressText,
  rejectionText,
  runStatusText,
  stopDetailText,
  stopPositionText,
  stopReasonText,
  verificationPhrase,
} from "./run-text.js";
import { describeStep, displayName, formatDate, shortUrl } from "./text.js";
import { openPreview } from "./preview-link.js";
import { InputRef, Screenshot, StepIcon } from "./timeline.js";

type SendRun = (command: RunCommand) => void;

/**
 * Inputs for a run. Values stay in this form's memory until the run starts, then are cleared; they
 * go to the service worker only, which never stores them. Every input is sent explicitly: an empty
 * field is an empty value (the field is cleared), never a missing one.
 */
export function RunForm({
  recording,
  send,
  busy,
  rejection,
}: {
  recording: Recording;
  send: SendRun;
  busy: boolean;
  rejection: Extract<RunToPanel, { type: "run_rejected" }> | undefined;
}): ReactNode {
  const [values, setValues] = useState<Record<string, string>>({});
  const valueOf = (input: InputDefinition): string => values[input.name] ?? "";
  const errors = new Map<string, RunInputError>();
  for (const input of recording.inputs) {
    const error = inputValueError(input, valueOf(input));
    if (error !== undefined) errors.set(input.name, error);
  }
  for (const entry of rejection?.inputErrors ?? [])
    if (!errors.has(entry.name)) errors.set(entry.name, entry.error);
  const byId = new Map(
    recording.inputs.map((input) => [input.id, valueOf(input)]),
  );
  const refusal = firstRefusal(recording, byId);
  const canRun = !busy && recording.start.url !== null && errors.size === 0;

  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    if (!canRun) return;
    const supplied = Object.fromEntries(
      recording.inputs.map((input) => [input.name, valueOf(input)]),
    );
    void chrome.windows.getCurrent().then((current) => {
      if (current.id === undefined) return;
      send({
        type: "run_start",
        recordingId: recording.id,
        values: supplied,
        windowId: current.id,
      });
    });
    setValues({});
  };

  return (
    <form
      className="card stack run-form"
      onSubmit={submit}
      noValidate
      aria-labelledby="run-form-title"
    >
      <h3 className="card-title" id="run-form-title">
        Run
      </h3>
      {recording.inputs.length === 0 ? (
        <p className="muted small">
          No inputs: this recording runs exactly as recorded.
        </p>
      ) : (
        recording.inputs.map((input) => {
          const error = errors.get(input.name);
          const id = `run-input-${input.id}`;
          return (
            <label className="field" key={input.id} htmlFor={id}>
              <span className="field-label">
                {displayName(input.label)}{" "}
                <code className="param">{input.name}</code>
              </span>
              {input.multiline ? (
                <textarea
                  id={id}
                  value={valueOf(input)}
                  aria-invalid={error !== undefined}
                  onChange={(event) => {
                    setValues({ ...values, [input.name]: event.target.value });
                  }}
                />
              ) : (
                <input
                  id={id}
                  value={valueOf(input)}
                  aria-invalid={error !== undefined}
                  autoComplete="off"
                  onChange={(event) => {
                    setValues({ ...values, [input.name]: event.target.value });
                  }}
                />
              )}
              {error !== undefined && error !== "missing" && (
                <span className="field-error small">
                  {inputErrorText[error]}
                </span>
              )}
            </label>
          );
        })
      )}
      {recording.inputs.length > 0 && (
        <p className="muted small">
          An empty input clears its field. Values are used for this run only and
          are not saved.
        </p>
      )}
      {refusal !== undefined && (
        <p className="banner banner-warn">
          With the current input values, the run will stop before step{" "}
          {refusal.index + 1}: {stopReasonText[refusal.plan.reason]}
        </p>
      )}
      {rejection !== undefined && (
        <p className="banner banner-error" role="alert">
          {rejectionText[rejection.reason]}
        </p>
      )}
      <button type="submit" className="button primary block" disabled={!canRun}>
        <Play size={14} aria-hidden /> Run
      </button>
      {busy && (
        <p className="muted small">Another recording or run is in progress.</p>
      )}
      <p className="muted small run-target">
        {recording.start.url === null
          ? "The start page address was not stored, so this recording cannot open its start page."
          : `Opens a new tab at ${shortUrl(recording.start.displayUrl)} in this window and brings it to the front. Keep it in front: the run acts only on the visible tab and stops if another tab or window takes focus.`}
      </p>
    </form>
  );
}

function StatusIcon({ status }: { status: RunStep["status"] }): ReactNode {
  switch (status) {
    case "passed":
      return <CircleCheck size={16} aria-label="Passed" className="ok" />;
    case "stopped":
      return <CircleX size={16} aria-label="Stopped here" className="bad" />;
    case "running":
      return (
        <LoaderCircle size={16} aria-label="In progress" className="spin" />
      );
    case "pending":
    case "not_run":
      return (
        <Minus
          size={16}
          aria-label={status === "pending" ? "Waiting" : "Not run"}
          className="muted"
        />
      );
  }
}

/** A run as it happens (live) or as saved; shows only what the run record holds. */
export function RunDetail({
  run,
  send,
  onBack,
}: {
  run: Run;
  send: SendRun;
  onBack: () => void;
}): ReactNode {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { recording, stop } = run;
  const running = run.status === "running";
  return (
    <section className="pad stack">
      <button type="button" className="link-button back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden /> Back
      </button>
      <div className="run-header">
        <div className="grow">
          <h2 className="page-title">{recording.name}</h2>
          <p className="muted small">
            Run {formatDate(run.startedAt)} · new tab at{" "}
            {shortUrl(recording.start.displayUrl)}
          </p>
        </div>
        {running && (
          <button
            type="button"
            className="button danger"
            onClick={() => {
              send({ type: "run_stop" });
            }}
          >
            <Square size={12} aria-hidden className="fill" /> Stop
          </button>
        )}
      </div>
      <p className="strong" aria-live="polite" data-testid="run-progress">
        {progressText(run)}
      </p>
      {running && (
        <progress
          className="progress"
          max={run.steps.length}
          value={passedCount(run)}
          aria-label="Steps passed"
        />
      )}
      {stop !== null && (
        <div
          className={
            run.status === "stopped"
              ? "banner banner-error"
              : "banner banner-warn"
          }
          role="status"
          data-testid="run-outcome"
        >
          <p className="strong">
            {runStatusText[run.status]}
            {stopPositionText(run)}
          </p>
          <p>{stopReasonText[stop.reason]}</p>
          {stopDetailText(stop.detail) !== undefined && (
            <p className="small">{stopDetailText(stop.detail)}</p>
          )}
          <p className="small">{dispatchText[stop.dispatch]}</p>
        </div>
      )}
      {run.status === "completed" && (
        <p className="banner banner-ok" role="status" data-testid="run-outcome">
          Completed: every step was performed and its result confirmed.
        </p>
      )}
      <ol className="steps">
        {recording.steps.map((step, index) => {
          const result = run.steps[index];
          if (result === undefined) return null;
          return (
            <li
              key={step.id}
              className={`step run-step run-step-${result.status}`}
              aria-current={result.status === "running" ? "step" : undefined}
            >
              <span className="step-index">{index + 1}</span>
              <span className="step-icon">
                <StatusIcon status={result.status} />
              </span>
              <div className="step-body">
                <p className="step-title">
                  <span className="inline-icon">
                    <StepIcon step={step} />
                  </span>
                  {describeStep(step, recording.inputs)}
                </p>
                <InputRef step={step} inputs={recording.inputs} />
                {result.verification.length > 0 && (
                  <p className="step-note ok">
                    Verified:{" "}
                    {result.verification
                      .map((entry) =>
                        verificationPhrase(entry.kind, step.action),
                      )
                      .join(" · ")}
                  </p>
                )}
                {result.status === "stopped" && stop !== null && (
                  <p className="step-note bad">{stopReasonText[stop.reason]}</p>
                )}
                {(result.status === "passed" || result.status === "stopped") &&
                  !(
                    result.screenshot.status === "omitted" &&
                    result.screenshot.reason === "superseded"
                  ) && (
                    <Screenshot
                      screenshot={result.screenshot}
                      load={getRunScreenshotBlob}
                      evidence="run"
                      onEnlarge={() => {
                        openPreview({ kind: "run", id: run.id, step: index });
                      }}
                      caption={
                        result.status === "stopped"
                          ? "when the run stopped here"
                          : "after this step passed"
                      }
                    />
                  )}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="actions">
        {running ? (
          <ExportButton target={{ kind: "run", id: run.id }} disabled />
        ) : confirmDelete ? (
          <>
            <span className="small">Delete this run?</span>
            <button
              type="button"
              className="button danger"
              onClick={() => {
                send({ type: "run_delete", runId: run.id });
              }}
            >
              Delete
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmDelete(false);
              }}
            >
              Cancel
            </button>
          </>
        ) : (
          <>
            <ExportButton target={{ kind: "run", id: run.id }} />
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmDelete(true);
              }}
            >
              <Trash size={14} aria-hidden /> Delete run
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function RunListIcon({ status }: { status: RunStatus }): ReactNode {
  switch (status) {
    case "completed":
      return <CircleCheck size={16} aria-hidden className="ok" />;
    case "stopped":
      return <CircleX size={16} aria-hidden className="bad" />;
    case "running":
      return <LoaderCircle size={16} aria-hidden className="spin" />;
    case "cancelled":
    case "interrupted":
      return <Minus size={16} aria-hidden className="warn-ink" />;
  }
}

/** Saved runs, newest first; at most `limit` are listed. */
export function RunList({
  runs,
  limit,
  showRecording,
  onOpen,
}: {
  runs: readonly Run[];
  limit: number;
  showRecording: boolean;
  onOpen: (runId: string) => void;
}): ReactNode {
  if (runs.length === 0) return <p className="muted small">No runs yet.</p>;
  return (
    <>
      <ul className="list run-list">
        {runs.slice(0, limit).map((run) => (
          <li key={run.id}>
            <button
              type="button"
              className="list-item"
              onClick={() => {
                onOpen(run.id);
              }}
            >
              <span className="list-icon">
                <RunListIcon status={run.status} />
              </span>
              <span className="list-body">
                <span className="list-name">
                  {showRecording ? `${run.recording.name} · ` : ""}
                  {runStatusText[run.status]}
                </span>
                <span className="muted small">
                  {countText(run)} · {formatDate(run.startedAt)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {runs.length > limit && (
        <p className="muted small">
          {runs.length - limit} older run{runs.length - limit === 1 ? "" : "s"}{" "}
          not shown. Delete runs you no longer need to free space.
        </p>
      )}
    </>
  );
}
