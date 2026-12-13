import {
  contentRecording,
  dispatchText,
  displayName,
  omissionText,
  runStatusText,
  stopDetailText,
  stopPositionText,
  stopsAfterLastStep,
  stopReasonText,
  verificationPhrase,
  withInputLabels,
  type Recording,
  type Run,
  type RunStep,
  type Step,
} from "@show-me-once/shared";
import {
  CircleCheck,
  CircleX,
  CornerDownLeft,
  Flag,
  Globe,
  ImageOff,
  ListChecks,
  Minus,
  MousePointerClick,
  ShieldLock,
  SquareCheck,
  TextCursorInput,
  TriangleExclamationPoint,
} from "lucide-react";
import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { LoadedExport } from "./load.js";
import {
  inputUses,
  runSummary,
  shotView,
  timeline,
  type RowStatus,
  type ShotSource,
  type StepRow,
} from "./model.js";
import { Shot } from "./Shot.js";
import {
  assetOmissionText,
  endReasonText,
  formatDate,
  plural,
  rowStatusText,
  startStatusText,
} from "./text.js";

/** The selected timeline entry: the run's start page or a step index. */
type Selection = "start" | number;

export function Viewer({ loaded }: { loaded: LoadedExport }): ReactNode {
  const { content } = loaded;
  const recording = contentRecording(content);
  const run = content.kind === "run" ? content.run : undefined;
  const rows = useMemo(() => timeline(content), [content]);
  const [selected, setSelected] = useState<Selection>(() => {
    const stoppedAt = run?.stop?.stepIndex;
    if (run === undefined || stoppedAt === undefined) return 0;
    if (stoppedAt >= 0) return stoppedAt;
    return stopsAfterLastStep(run) ? run.steps.length - 1 : "start";
  });
  const [source, setSource] = useState<ShotSource>(
    run === undefined ? "recording" : "run",
  );
  // Zoomed or full screenshots: one choice for the whole timeline.
  const [full, setFull] = useState(false);
  const row = selected === "start" ? undefined : rows[selected];
  return (
    <>
      <Summary loaded={loaded} recording={recording} run={run} />
      <div className="layout">
        <div className="side">
          <Timeline
            rows={rows}
            run={run}
            selected={selected}
            onSelect={setSelected}
          />
          <Inputs recording={recording} onSelect={setSelected} />
        </div>
        {row === undefined ? (
          run !== undefined && <StartDetail run={run} />
        ) : (
          <StepDetail
            row={row}
            total={rows.length}
            recording={recording}
            run={run}
            loaded={loaded}
            source={source}
            onSource={setSource}
            full={full}
            onFull={setFull}
          />
        )}
      </div>
    </>
  );
}

// ---- Summary ----

function Summary({
  loaded,
  recording,
  run,
}: {
  loaded: LoadedExport;
  recording: Recording;
  run: Run | undefined;
}): ReactNode {
  const ended = endReasonText[recording.end.reason];
  const omitted = loaded.omitted.size;
  const summary = run === undefined ? undefined : runSummary(run);
  return (
    <header className="card summary">
      <div className="summary-tags">
        <span
          className={`kind kind-${run === undefined ? "recording" : "run"}`}
        >
          {run === undefined ? "Recording" : "Run"}
        </span>
        {run !== undefined && (
          <span className={`pill pill-${run.status}`} data-testid="run-status">
            {runStatusText[run.status]}
          </span>
        )}
      </div>
      <h1 className="summary-title">{recording.name}</h1>
      <dl className="meta">
        {run === undefined ? (
          <Fact term="Recorded">{formatDate(recording.createdAt)}</Fact>
        ) : (
          <>
            <Fact term="Run started">{formatDate(run.startedAt)}</Fact>
            <Fact term="Steps passed">
              <span data-testid="run-passed">
                {summary?.passed} of {summary?.total} verified
              </span>
            </Fact>
          </>
        )}
        <Fact term="Start page">
          {withInputLabels(recording.start.displayUrl, recording.inputs)}
        </Fact>
        <Fact term="Steps">{recording.steps.length}</Fact>
        <Fact term="Inputs">{recording.inputs.length}</Fact>
        <Fact term="Exported">
          {formatDate(loaded.exportedAt)} · extension {loaded.extensionVersion}
        </Fact>
      </dl>
      {run !== undefined && <Outcome run={run} />}
      {ended !== undefined && <p className="note warn">{ended}</p>}
      {omitted > 0 && (
        <p className="note">
          {plural(omitted, "screenshot")} {omitted === 1 ? "is" : "are"} not
          included in this file; the affected steps say why.
        </p>
      )}
    </header>
  );
}

function Fact({
  term,
  children,
}: {
  term: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className="fact">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Outcome({ run }: { run: Run }): ReactNode {
  const { stop } = run;
  if (stop === null)
    return (
      <p className="outcome outcome-ok" data-testid="run-outcome">
        Completed: every step was performed and its result confirmed.
      </p>
    );
  const detail = stopDetailText(stop.detail);
  return (
    <div
      className={`outcome ${run.status === "stopped" ? "outcome-bad" : "outcome-warn"}`}
      data-testid="run-outcome"
    >
      <p className="strong">
        {runStatusText[run.status]}
        {stopPositionText(run)}: {stopReasonText[stop.reason]}
      </p>
      {detail !== undefined && <p>{detail}</p>}
      <p className="small">{dispatchText[stop.dispatch]}</p>
    </div>
  );
}

// ---- Timeline ----

function StatusMark({ status }: { status: RowStatus }): ReactNode {
  switch (status) {
    case "passed":
      return <CircleCheck size={16} aria-hidden className="ok" />;
    case "stopped":
      return <CircleX size={16} aria-hidden className="bad" />;
    case "not_run":
      return <Minus size={16} aria-hidden className="muted" />;
    case "recorded":
      return null;
  }
}

function ActionIcon({ step }: { step: Step }): ReactNode {
  const size = 16;
  switch (step.action.type) {
    case "click":
      return <MousePointerClick size={size} aria-hidden />;
    case "fill":
      return <TextCursorInput size={size} aria-hidden />;
    case "select":
      return <ListChecks size={size} aria-hidden />;
    case "check":
      return <SquareCheck size={size} aria-hidden />;
    case "press":
      return <CornerDownLeft size={size} aria-hidden />;
    case "navigate":
      return <Globe size={size} aria-hidden />;
    case "unsupported":
      return step.action.reason === "sensitive_field" ? (
        <ShieldLock size={size} aria-hidden />
      ) : (
        <TriangleExclamationPoint size={size} aria-hidden />
      );
  }
}

const startStatus = (run: Run): RowStatus =>
  run.start.status === "pending" ? "not_run" : run.start.status;

function Timeline({
  rows,
  run,
  selected,
  onSelect,
}: {
  rows: readonly StepRow[];
  run: Run | undefined;
  selected: Selection;
  onSelect: (selection: Selection) => void;
}): ReactNode {
  const keys: Selection[] = [
    ...(run === undefined ? [] : (["start"] as const)),
    ...rows.map((row) => row.index),
  ];
  // Arrow keys, Home and End move the selection and the focus along the timeline.
  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>): void => {
    const position = keys.indexOf(selected);
    const next =
      event.key === "ArrowDown"
        ? position + 1
        : event.key === "ArrowUp"
          ? position - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? keys.length - 1
              : undefined;
    const key = next === undefined ? undefined : keys[next];
    if (key === undefined) return;
    event.preventDefault();
    onSelect(key);
    event.currentTarget
      .querySelectorAll<HTMLButtonElement>("button")
      .item(keys.indexOf(key))
      .focus();
  };
  return (
    <nav className="card timeline-card" aria-labelledby="timeline-title">
      <h2 className="card-title" id="timeline-title">
        Timeline <span className="muted">{plural(rows.length, "step")}</span>
      </h2>
      <ol className="timeline" onKeyDown={onKeyDown} data-testid="timeline">
        {run !== undefined && (
          <li>
            <button
              type="button"
              className={`row row-${startStatus(run)}`}
              aria-current={selected === "start" ? "step" : undefined}
              onClick={() => {
                onSelect("start");
              }}
            >
              <span className="row-index" aria-hidden>
                <Flag size={14} />
              </span>
              <span className="row-body">
                <span className="row-title">Open the start page</span>
                <span className="row-meta">
                  {startStatusText[startStatus(run)]}
                </span>
              </span>
              <span className="row-mark">
                <StatusMark status={startStatus(run)} />
              </span>
            </button>
          </li>
        )}
        {rows.map((row) => (
          <li key={row.step.id}>
            <button
              type="button"
              className={`row row-${row.status}`}
              aria-current={selected === row.index ? "step" : undefined}
              onClick={() => {
                onSelect(row.index);
              }}
            >
              <span className="row-index">{row.index + 1}</span>
              <span className="row-body">
                <span className="row-title">
                  <span className="row-icon">
                    <ActionIcon step={row.step} />
                  </span>
                  {row.title}
                </span>
                <RowMeta row={row} />
              </span>
              <span className="row-mark">
                <StatusMark status={row.status} />
              </span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** Passed and recorded rows carry no visible status text (the mark shows it); others say why. */
function RowMeta({ row }: { row: StepRow }): ReactNode {
  if (row.status === "passed" || row.status === "recorded") {
    if (row.marker)
      return <span className="row-meta warn">Cannot be replayed</span>;
    return row.status === "passed" ? (
      <span className="visually-hidden">{rowStatusText.passed}</span>
    ) : null;
  }
  return (
    <span className="row-meta">
      {rowStatusText[row.status]}
      {row.marker ? " · cannot be replayed" : ""}
    </span>
  );
}

// ---- Inputs ----

function Inputs({
  recording,
  onSelect,
}: {
  recording: Recording;
  onSelect: (selection: Selection) => void;
}): ReactNode {
  const uses = inputUses(recording);
  const stepLink = (index: number, label: string): ReactNode => (
    <button
      type="button"
      className="link-button"
      key={index}
      onClick={() => {
        onSelect(index);
      }}
    >
      {label}
    </button>
  );
  return (
    <section className="card inputs-card" aria-labelledby="inputs-title">
      <h2 className="card-title" id="inputs-title">
        Inputs <span className="muted">{uses.length}</span>
      </h2>
      <p className="muted small">
        Parameter definitions only. Text typed while recording and values given
        to runs are never saved or exported.
      </p>
      {uses.length === 0 ? (
        <p className="muted small">This recording has no inputs.</p>
      ) : (
        <ul className="inputs" data-testid="inputs">
          {uses.map(({ input, typedIn, referencedIn }) => (
            <li key={input.id} className="input">
              <p>
                <span className="strong">{displayName(input.label)}</span>{" "}
                <code className="param">{input.name}</code>
              </p>
              <p className="muted small">
                {input.multiline ? "Multi-line text" : "Single-line text"}
                {input.maxLength === null
                  ? ""
                  : ` · at most ${String(input.maxLength)} characters`}
              </p>
              <p className="small input-steps">
                {typedIn !== undefined &&
                  stepLink(typedIn, `Typed in step ${String(typedIn + 1)}`)}
                {referencedIn.length > 0 && (
                  <>
                    <span className="muted">Also used in</span>
                    {referencedIn.map((index) =>
                      stepLink(index, `step ${String(index + 1)}`),
                    )}
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---- Selected step ----

function StartDetail({ run }: { run: Run }): ReactNode {
  const stop =
    run.stop?.stepIndex === -1 && !stopsAfterLastStep(run) ? run.stop : null;
  const { recording } = run;
  return (
    <section className="card detail" aria-labelledby="detail-title">
      <p className="eyebrow">Before the first step</p>
      <h2 className="detail-title" id="detail-title">
        Open the start page
      </h2>
      <StatusBadge status={startStatus(run)} text={startStatusText} />
      <dl className="facts">
        <Fact term="Start page">
          {withInputLabels(recording.start.displayUrl, recording.inputs)}
        </Fact>
        <Fact term="Tab">
          {run.target === "new_tab" ? "A new tab" : "The current tab"}
        </Fact>
      </dl>
      {stop !== null && (
        <div className="outcome outcome-bad">
          <p className="strong">{stopReasonText[stop.reason]}</p>
          {stopDetailText(stop.detail) !== undefined && (
            <p>{stopDetailText(stop.detail)}</p>
          )}
          <p className="small">{dispatchText[stop.dispatch]}</p>
        </div>
      )}
    </section>
  );
}

function StatusBadge({
  status,
  text = rowStatusText,
}: {
  status: RowStatus;
  text?: Record<RowStatus, string>;
}): ReactNode {
  return (
    <p className={`status status-${status}`} data-testid="step-status">
      <StatusMark status={status} /> {text[status]}
    </p>
  );
}

function StepDetail({
  row,
  total,
  recording,
  run,
  loaded,
  source,
  onSource,
  full,
  onFull,
}: {
  row: StepRow;
  total: number;
  recording: Recording;
  run: Run | undefined;
  loaded: LoadedExport;
  source: ShotSource;
  onSource: (source: ShotSource) => void;
  full: boolean;
  onFull: (full: boolean) => void;
}): ReactNode {
  const { step, result } = row;
  const navigation = step.effects?.navigation;
  const { action } = step;
  const input =
    action.type === "fill"
      ? recording.inputs.find((candidate) => candidate.id === action.inputId)
      : undefined;
  return (
    <section
      className="card detail"
      aria-labelledby="detail-title"
      data-testid="step-detail"
    >
      <p className="eyebrow">
        Step {row.index + 1} of {total}
      </p>
      <h2 className="detail-title" id="detail-title">
        {row.title}
      </h2>
      <StatusBadge status={row.status} />
      {row.marker && (
        <p className="note warn">
          Recorded as a marker: this interaction cannot be replayed, so a run
          stops here.
        </p>
      )}
      {run !== undefined && (
        <div className="segmented" role="group" aria-label="Screenshot source">
          {(["run", "recording"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={source === option}
              onClick={() => {
                onSource(option);
              }}
            >
              {option === "run" ? "Run" : "As recorded"}
            </button>
          ))}
        </div>
      )}
      <ShotArea
        row={row}
        source={source}
        loaded={loaded}
        full={full}
        onFull={onFull}
      />
      {result !== undefined && run !== undefined && (
        <RunEvidence
          result={result}
          run={run}
          index={row.index}
          action={action}
        />
      )}
      <h3 className="detail-subtitle">Recorded step</h3>
      <dl className="facts">
        <Fact term="Page">
          {withInputLabels(step.page.displayUrl, recording.inputs)}
        </Fact>
        {input !== undefined && (
          <Fact term="Input">
            {displayName(input.label)}{" "}
            <code className="param">{input.name}</code> · value not stored
          </Fact>
        )}
        {step.action.type === "select" && (
          <Fact term="Option">
            {withInputLabels(step.action.option.label, recording.inputs)}
          </Fact>
        )}
        {navigation !== undefined && (
          <Fact
            term={
              navigation.kind === "document" ? "Then opened" : "Then showed"
            }
          >
            {withInputLabels(navigation.displayUrl, recording.inputs)}
          </Fact>
        )}
        {step.effects?.stateChanges?.map((change) => (
          <Fact term="Then changed" key={change.property}>
            {change.property} → {change.after ?? "removed"}
          </Fact>
        ))}
        {step.effects?.targetRemoved === true && (
          <Fact term="Then">The element was removed</Fact>
        )}
      </dl>
    </section>
  );
}

function ShotArea({
  row,
  source,
  loaded,
  full,
  onFull,
}: {
  row: StepRow;
  source: ShotSource;
  loaded: LoadedExport;
  full: boolean;
  onFull: (full: boolean) => void;
}): ReactNode {
  const view = shotView(row, source, loaded.omitted);
  const label =
    source === "run" && row.result !== undefined
      ? "Run screenshot"
      : "Recorded screenshot";
  const missing = (text: string): ReactNode => (
    <p className="shot-message" data-testid="shot-missing">
      <ImageOff size={16} aria-hidden />
      <span>
        <span className="strong">{label}:</span> {text}
      </span>
    </p>
  );
  switch (view.kind) {
    case "not_executed":
      return missing(
        "none. This step was not executed, so there is no run screenshot and no verification. Choose “As recorded” to see the page when the step was recorded.",
      );
    case "omitted":
      return missing(
        view.screenshot.reason === "not_applicable"
          ? "none for this step."
          : `${omissionText[view.screenshot.reason]}.`,
      );
    case "not_in_export":
      return missing(assetOmissionText[view.reason]);
    case "image": {
      const blob = loaded.images.get(view.screenshot.assetId);
      if (blob === undefined) return missing("missing from this file.");
      return (
        <Shot
          key={view.screenshot.assetId}
          blob={blob}
          screenshot={view.screenshot}
          title={`Step ${String(row.index + 1)}: ${row.title}`}
          caption={view.caption}
          source={
            source === "run" && row.result !== undefined ? "run" : "recording"
          }
          full={full}
          onFull={onFull}
        />
      );
    }
  }
}

function RunEvidence({
  result,
  run,
  index,
  action,
}: {
  result: RunStep;
  run: Run;
  index: number;
  action: Step["action"];
}): ReactNode {
  const stop = run.stop?.stepIndex === index ? run.stop : null;
  const resolution =
    result.resolution === null
      ? undefined
      : `${plural(result.resolution.identity, "element")} matched the recorded role, name and attributes; ${String(result.resolution.matches)} also matched the recorded context.`;
  switch (result.status) {
    case "passed":
      return (
        <div className="evidence">
          <h3 className="detail-subtitle">Run result</h3>
          <ul className="checks" data-testid="verification">
            {result.verification.map((entry, i) => (
              <li key={i}>
                <CircleCheck size={14} aria-hidden className="ok" /> Verified:{" "}
                {verificationPhrase(entry.kind, action)}
              </li>
            ))}
          </ul>
          <p className="small muted">{dispatchText[result.dispatch]}</p>
          {resolution !== undefined && (
            <p className="small muted">{resolution}</p>
          )}
        </div>
      );
    case "stopped":
      return (
        <div className="evidence">
          <h3 className="detail-subtitle">Run result</h3>
          {stop !== null && (
            <div className="outcome outcome-bad" data-testid="stop-reason">
              <p className="strong">
                {runStatusText[run.status]} here: {stopReasonText[stop.reason]}
              </p>
              {stopDetailText(stop.detail) !== undefined && (
                <p>{stopDetailText(stop.detail)}</p>
              )}
              <p className="small">{dispatchText[stop.dispatch]}</p>
            </div>
          )}
          {resolution !== undefined && (
            <p className="small muted">{resolution}</p>
          )}
        </div>
      );
    case "not_run":
    case "pending":
    case "running":
      return (
        <div className="evidence">
          <h3 className="detail-subtitle">Run result</h3>
          <p className="muted">
            Not executed: the run ended before this step. Nothing was done or
            verified here.
          </p>
        </div>
      );
  }
}
