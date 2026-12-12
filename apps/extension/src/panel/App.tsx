import type { Recording, Run } from "@show-me-once/shared";
import {
  ArrowLeft,
  Circle,
  Disc,
  ExternalLink,
  Save,
  Square,
  Trash,
  TriangleExclamationPoint,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { PanelCommand, PanelState } from "../recording/messages.js";
import type { RunCommand } from "../replay/messages.js";
import { getRun, listRecordings, listRuns } from "../storage/db.js";
import { runNoticeText } from "./run-text.js";
import { RunDetail, RunForm, RunList } from "./runs.js";
import { StepList } from "./timeline.js";
import {
  endText,
  errorNotices,
  isMarker,
  noticeText,
  shortUrl,
} from "./text.js";
import {
  useTargetTab,
  useWorker,
  type Notice,
  type RunChannel,
} from "./use-worker.js";

type Active = Extract<PanelState, { phase: "recording" | "review" }>;
type Send = (command: PanelCommand | RunCommand) => void;

/** Runs listed per recording and in the library (older ones stay saved until deleted). */
const shownRuns = 10;

export function App(): ReactNode {
  const { state, notice, runs, send, dismiss, clearRejection } = useWorker();
  const [openId, setOpenId] = useState<string>();
  const [openRunId, setOpenRunId] = useState<string>();
  const [savedRuns, setSavedRuns] = useState<Run[]>([]);
  const liveRun = runs.run;
  const runActive = liveRun?.status === "running";

  const reloadRuns = useCallback(() => {
    listRuns().then(
      (list) => {
        setSavedRuns(list.runs);
      },
      () => {
        setSavedRuns([]);
      },
    );
  }, []);
  useEffect(reloadRuns, [reloadRuns]);
  // A run that starts is shown as it happens; its list entry is refreshed when it ends.
  const liveId = liveRun?.id;
  const liveStatus = liveRun?.status;
  useEffect(() => {
    if (liveId === undefined) return;
    if (liveStatus === "running") setOpenRunId(liveId);
    else reloadRuns();
  }, [liveId, liveStatus, reloadRuns]);
  useEffect(() => {
    if (runs.notice?.code === "run_deleted") {
      setOpenRunId(undefined);
      reloadRuns();
    }
  }, [runs.notice, reloadRuns]);
  const [library, setLibrary] = useState<{
    recordings: Recording[];
    unreadable: number;
    failed: boolean;
  }>();

  const reload = useCallback(() => {
    listRecordings().then(
      (list) => {
        setLibrary({ ...list, failed: false });
      },
      () => {
        setLibrary({ recordings: [], unreadable: 0, failed: true });
      },
    );
  }, []);

  useEffect(reload, [reload]);
  useEffect(() => {
    if (notice?.code === "saved" || notice?.code === "deleted") reload();
    if (notice?.code === "saved" && notice.recordingId !== undefined)
      setOpenId(notice.recordingId);
    if (notice?.code === "deleted") setOpenId(undefined);
  }, [notice, reload]);

  let body: ReactNode;
  if (state === undefined) body = <p className="muted pad">Connecting…</p>;
  else if (openRunId !== undefined)
    body = (
      <OpenRun
        runId={openRunId}
        live={liveRun?.id === openRunId ? liveRun : undefined}
        send={send}
        onBack={() => {
          setOpenRunId(undefined);
        }}
      />
    );
  else if (state.phase === "recording")
    body = <ActiveRecording state={state} send={send} />;
  else if (state.phase === "review")
    body = <Review key={state.recordingId} state={state} send={send} />;
  else {
    const open = library?.recordings.find(
      (recording) => recording.id === openId,
    );
    body =
      open === undefined ? (
        <Library
          library={library}
          send={send}
          onOpen={setOpenId}
          runs={savedRuns}
          runActive={runActive}
          onOpenRun={setOpenRunId}
        />
      ) : (
        <Detail
          recording={open}
          send={send}
          runs={savedRuns.filter((run) => run.recording.id === open.id)}
          channel={runs}
          runActive={runActive}
          onOpenRun={setOpenRunId}
          clearRejection={clearRejection}
          onBack={() => {
            setOpenId(undefined);
          }}
        />
      );
  }

  return (
    <div className="app">
      <header className="app-header">
        <span className="brand">
          <Disc size={18} aria-hidden /> Show Me Once
        </span>
      </header>
      {notice !== undefined && (
        <NoticeBar notice={notice} onDismiss={dismiss} />
      )}
      {runs.notice !== undefined && (
        <p
          key={runs.notice.serial}
          className={
            runs.notice.code === "run_save_failed" ||
            runs.notice.code === "run_delete_failed"
              ? "notice notice-error"
              : "notice"
          }
          role="status"
        >
          {runNoticeText[runs.notice.code]}
        </p>
      )}
      <main className="app-main">{body}</main>
      <footer className="app-footer">
        <DeveloperLink />
      </footer>
    </div>
  );
}

function NoticeBar({
  notice,
  onDismiss,
}: {
  notice: Notice;
  onDismiss: () => void;
}): ReactNode {
  const error = errorNotices.has(notice.code);
  return (
    <div
      className={error ? "notice notice-error" : "notice"}
      role={error ? "alert" : "status"}
    >
      <span>{noticeText[notice.code]}</span>
      <button
        type="button"
        className="icon-button"
        onClick={onDismiss}
        aria-label="Dismiss"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

function RecordButton({
  send,
  runActive,
}: {
  send: Send;
  runActive: boolean;
}): ReactNode {
  const tab = useTargetTab();
  return (
    <div className="record-target">
      <button
        type="button"
        className="button primary"
        disabled={tab === undefined || !tab.recordable || runActive}
        onClick={() => {
          if (tab !== undefined) send({ type: "start", tabId: tab.id });
        }}
      >
        <Circle size={14} aria-hidden className="record-dot" /> Record this tab
      </button>
      <p className="muted small">
        {tab === undefined
          ? "No tab selected."
          : tab.recordable
            ? `${tab.title || shortUrl(tab.url)} · ${shortUrl(tab.url)}`
            : "This page cannot be recorded. Open a regular web page."}
      </p>
    </div>
  );
}

function Library({
  library,
  send,
  onOpen,
  runs,
  runActive,
  onOpenRun,
}: {
  library:
    | { recordings: Recording[]; unreadable: number; failed: boolean }
    | undefined;
  send: Send;
  onOpen: (id: string) => void;
  runs: readonly Run[];
  runActive: boolean;
  onOpenRun: (runId: string) => void;
}): ReactNode {
  if (library === undefined) return <p className="muted pad">Loading…</p>;
  return (
    <section className="pad stack">
      <RecordButton send={send} runActive={runActive} />
      {library.failed && (
        <p className="banner banner-error">Recordings could not be loaded.</p>
      )}
      {library.unreadable > 0 && (
        <p className="banner banner-warn">
          {library.unreadable} stored recording
          {library.unreadable === 1 ? "" : "s"} could not be read and{" "}
          {library.unreadable === 1 ? "is" : "are"} not shown.
        </p>
      )}
      {library.recordings.length === 0 ? (
        <div className="empty">
          <Disc size={28} aria-hidden />
          <h2>No recordings yet</h2>
          <p className="muted">
            Open the page where your task starts and press Record. Do the task
            once; each text you type becomes an input you can change when the
            recording runs.
          </p>
        </div>
      ) : (
        <>
          <h2 className="section-title">Recordings</h2>
          <ul className="library">
            {library.recordings.map((recording) => {
              const markers = recording.steps.filter(isMarker).length;
              return (
                <li key={recording.id}>
                  <button
                    type="button"
                    className="library-item"
                    onClick={() => {
                      onOpen(recording.id);
                    }}
                  >
                    <span className="library-name">{recording.name}</span>
                    <span className="muted small">
                      {shortUrl(recording.start.displayUrl)} ·{" "}
                      {recording.steps.length} steps · {recording.inputs.length}{" "}
                      inputs · {new Date(recording.createdAt).toLocaleString()}
                    </span>
                    {(markers > 0 || recording.end.reason !== "stopped") && (
                      <span className="badge warn">
                        <TriangleExclamationPoint size={12} aria-hidden />
                        {markers > 0
                          ? `Stops at ${String(markers)} step${markers === 1 ? "" : "s"}`
                          : "Incomplete"}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {runs.length > 0 && (
        <div>
          <h2 className="section-title">Recent runs</h2>
          <RunList
            runs={runs}
            limit={shownRuns}
            showRecording
            onOpen={onOpenRun}
          />
        </div>
      )}
    </section>
  );
}

/** A run: live from the worker while it runs, otherwise as saved. */
function OpenRun({
  runId,
  live,
  send,
  onBack,
}: {
  runId: string;
  live: Run | undefined;
  send: Send;
  onBack: () => void;
}): ReactNode {
  const [saved, setSaved] = useState<Run | "unreadable" | "missing">();
  useEffect(() => {
    if (live !== undefined) return;
    let cancelled = false;
    getRun(runId).then(
      (run) => {
        if (!cancelled) setSaved(run ?? "missing");
      },
      () => {
        if (!cancelled) setSaved("unreadable");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [runId, live]);
  const run = live ?? (typeof saved === "object" ? saved : undefined);
  if (run !== undefined)
    return <RunDetail run={run} send={send} onBack={onBack} />;
  return (
    <section className="pad stack">
      <button type="button" className="link-button back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden /> Back
      </button>
      <p className="muted">
        {saved === undefined
          ? "Loading…"
          : saved === "missing"
            ? "This run no longer exists."
            : "This run could not be read."}
      </p>
    </section>
  );
}

function ActiveRecording({
  state,
  send,
}: {
  state: Active;
  send: Send;
}): ReactNode {
  return (
    <section className="stack">
      <div className="recording-bar">
        <span className="live-dot" aria-hidden />
        <div className="grow">
          <p className="strong">Recording</p>
          <p className="muted small">
            {state.start.title ?? shortUrl(state.start.displayUrl)}
          </p>
        </div>
        <button
          type="button"
          className="button danger"
          onClick={() => {
            send({ type: "stop" });
          }}
        >
          <Square size={12} aria-hidden /> Stop
        </button>
      </div>
      {!state.tabActive && (
        <div className="banner banner-warn pad-x">
          The recorded tab is not in front. Screenshots need it visible.
          <button
            type="button"
            className="link-button"
            onClick={() => {
              send({ type: "show_tab" });
            }}
          >
            Show recorded tab
          </button>
        </div>
      )}
      {state.page === "unavailable" && state.steps.length > 0 && (
        <p className="banner banner-warn">
          This page cannot be recorded. Interactions here are not captured.
        </p>
      )}
      <div className="pad-x">
        <StepList steps={state.steps} inputs={state.inputs} live />
      </div>
    </section>
  );
}

function Review({ state, send }: { state: Active; send: Send }): ReactNode {
  const [name, setName] = useState(() =>
    (state.start.title ?? shortUrl(state.start.displayUrl)).slice(0, 120),
  );
  const [labels, setLabels] = useState<Record<string, string>>(() =>
    Object.fromEntries(state.inputs.map((input) => [input.id, input.label])),
  );
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const markers = state.steps.filter(isMarker).length;
  const canSave = state.steps.length > 0 && name.trim() !== "";

  return (
    <form
      className="pad stack"
      onSubmit={(event) => {
        event.preventDefault();
        send({
          type: "save",
          name,
          inputs: state.inputs.map((input) => ({
            id: input.id,
            label: labels[input.id] ?? input.label,
          })),
        });
      }}
    >
      <h2 className="section-title">Review recording</h2>
      {state.end !== null && state.end !== "stopped" && (
        <p className="banner banner-warn">{endText[state.end]}</p>
      )}
      {markers > 0 && (
        <p className="banner banner-warn">
          {markers} step{markers === 1 ? "" : "s"} cannot be replayed. A run
          will stop at the first of them.
        </p>
      )}
      <label className="field">
        <span>Recording name</span>
        <input
          value={name}
          maxLength={120}
          required
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </label>
      <div>
        <h3 className="subsection-title">Inputs</h3>
        {state.inputs.length === 0 ? (
          <p className="muted small">
            No text was typed, so this recording has no inputs.
          </p>
        ) : (
          <>
            <p className="muted small">
              Typed values are not saved. You supply each input when the
              recording runs.
            </p>
            <ul className="inputs">
              {state.inputs.map((input) => (
                <li key={input.id}>
                  <label className="field">
                    <span className="muted small">{input.name}</span>
                    <input
                      value={labels[input.id] ?? ""}
                      maxLength={120}
                      required
                      aria-label={`Label for input ${input.name}`}
                      onChange={(event) => {
                        setLabels({
                          ...labels,
                          [input.id]: event.target.value,
                        });
                      }}
                    />
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div>
        <h3 className="subsection-title">Steps</h3>
        <StepList steps={state.steps} inputs={state.inputs} />
      </div>
      <div className="actions sticky-actions">
        {confirmDiscard ? (
          <>
            <span className="small">Discard this recording?</span>
            <button
              type="button"
              className="button danger"
              onClick={() => {
                send({ type: "discard" });
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmDiscard(false);
              }}
            >
              Keep
            </button>
          </>
        ) : (
          <>
            <button
              type="submit"
              className="button primary"
              disabled={!canSave}
            >
              <Save size={14} aria-hidden /> Save
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmDiscard(true);
              }}
            >
              Discard
            </button>
          </>
        )}
      </div>
    </form>
  );
}

function Detail({
  recording,
  send,
  runs,
  channel,
  runActive,
  onOpenRun,
  clearRejection,
  onBack,
}: {
  recording: Recording;
  send: Send;
  runs: readonly Run[];
  channel: RunChannel;
  runActive: boolean;
  onOpenRun: (runId: string) => void;
  clearRejection: () => void;
  onBack: () => void;
}): ReactNode {
  useEffect(clearRejection, [recording.id, clearRejection]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const markers = recording.steps.filter(isMarker).length;
  return (
    <section className="pad stack">
      <button type="button" className="link-button back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden /> Recordings
      </button>
      <div>
        <h2 className="section-title">{recording.name}</h2>
        <p className="muted small">
          {shortUrl(recording.start.displayUrl)} ·{" "}
          {new Date(recording.createdAt).toLocaleString()}
        </p>
      </div>
      {recording.end.reason !== "stopped" && (
        <p className="banner banner-warn">{endText[recording.end.reason]}</p>
      )}
      {markers > 0 && (
        <p className="banner banner-warn">
          {markers} step{markers === 1 ? "" : "s"} cannot be replayed. A run
          will stop at the first of them.
        </p>
      )}
      {recording.start.url === null && (
        <p className="banner banner-warn">
          The start page address could not be stored safely. Open it yourself
          before running.
        </p>
      )}
      <div>
        <h3 className="subsection-title">Inputs</h3>
        {recording.inputs.length === 0 ? (
          <p className="muted small">None.</p>
        ) : (
          <ul className="input-list">
            {recording.inputs.map((input) => (
              <li key={input.id}>
                <span>{input.label}</span>{" "}
                <code className="muted small">{input.name}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
      <RunForm
        recording={recording}
        send={send}
        busy={runActive}
        rejection={channel.rejection}
      />
      <div>
        <h3 className="subsection-title">Runs</h3>
        <RunList
          runs={runs}
          limit={shownRuns}
          showRecording={false}
          onOpen={onOpenRun}
        />
      </div>
      <div>
        <h3 className="subsection-title">Steps</h3>
        <StepList steps={recording.steps} inputs={recording.inputs} />
      </div>
      <div className="actions">
        {confirmDelete ? (
          <>
            <span className="small">Delete permanently?</span>
            <button
              type="button"
              className="button danger"
              onClick={() => {
                send({ type: "delete", recordingId: recording.id });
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
          <button
            type="button"
            className="button"
            onClick={() => {
              setConfirmDelete(true);
            }}
          >
            <Trash size={14} aria-hidden /> Delete
          </button>
        )}
      </div>
    </section>
  );
}

/** Opens the M0 CDP spike page for the panel window's active tab (developer use). */
function DeveloperLink(): ReactNode {
  const tab = useTargetTab();
  return (
    <button
      type="button"
      className="link-button small muted"
      disabled={tab === undefined}
      onClick={() => {
        if (tab === undefined) return;
        void chrome.tabs.create({
          url: chrome.runtime.getURL(`spike.html?tabId=${String(tab.id)}`),
        });
      }}
    >
      <Wrench size={12} aria-hidden /> Developer: CDP spike page{" "}
      <ExternalLink size={12} aria-hidden />
    </button>
  );
}
