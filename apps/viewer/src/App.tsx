import { contentRecording } from "@show-me-once/shared";
import { CircleExclamationPoint, FolderOpen } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  loadErrorText,
  loadExportFile,
  type LoadError,
  type LoadResult,
  type LoadedExport,
} from "./load.js";
import { BrandMark } from "./brand.js";
import { downloadableSamples } from "./sample-files.js";
import { SampleDownloads } from "./SampleDownloads.js";
import { Viewer } from "./Viewer.js";

type ViewState =
  | { phase: "empty" }
  | { phase: "reading"; fileName: string }
  | { phase: "error"; fileName: string; error: LoadError }
  | { phase: "loaded"; value: LoadedExport; serial: number };

export function App(): ReactNode {
  const [state, setState] = useState<ViewState>({ phase: "empty" });
  const latest = useRef(0);

  const open = (file: File): void => {
    latest.current += 1;
    const serial = latest.current;
    setState({ phase: "reading", fileName: file.name });
    void loadExportFile(file)
      // loadExportFile does not reject; this keeps the page out of "reading" if that ever changes.
      .catch((): LoadResult => ({ ok: false, error: "failed" }))
      .then((result) => {
        // A file chosen while this one was read replaces it.
        if (serial !== latest.current) return;
        setState(
          result.ok
            ? { phase: "loaded", value: result.value, serial }
            : { phase: "error", fileName: file.name, error: result.error },
        );
      });
  };

  useEffect(() => {
    document.title =
      state.phase === "loaded"
        ? `${contentRecording(state.value.content).name} · Show Me Once viewer`
        : "Show Me Once · Viewer";
  }, [state]);

  let body: ReactNode;
  switch (state.phase) {
    case "empty":
      body = (
        <section className="card empty">
          <BrandMark size={40} />
          <h1 className="empty-title">Open an exported recording or run</h1>
          <p className="muted">
            Choose a <code>.json</code> file exported from the Show Me Once
            extension. You will see each step on a timeline with its screenshot,
            the element it acted on, its inputs and, for runs, which steps
            passed and where and why the run stopped.
          </p>
          <FilePicker onFile={open} primary />
          <SampleDownloads samples={downloadableSamples} />
        </section>
      );
      break;
    case "reading":
      body = (
        <p className="card status-line" role="status">
          Checking {state.fileName}…
        </p>
      );
      break;
    case "error":
      body = (
        <section className="card empty" role="alert" data-testid="load-error">
          <CircleExclamationPoint size={24} aria-hidden className="bad" />
          <h1 className="empty-title">Could not open {state.fileName}</h1>
          <p>{loadErrorText[state.error]}</p>
          <FilePicker onFile={open} primary label="Choose another file" />
        </section>
      );
      break;
    case "loaded":
      body = <Viewer key={state.serial} loaded={state.value} />;
      break;
  }

  return (
    <div className="viewer">
      <header className="topbar">
        <span className="brand">
          <BrandMark /> Show Me Once <span className="brand-sub">Viewer</span>
        </span>
        <div className="topbar-actions">
          {state.phase === "loaded" && (
            <span
              className="muted small file-name"
              title={state.value.fileName}
            >
              {state.value.fileName}
            </span>
          )}
          {state.phase !== "empty" && <FilePicker onFile={open} />}
        </div>
      </header>
      <main className="content">{body}</main>
      <footer className="footer muted small">
        Files are opened and checked in this browser only. Nothing is uploaded
        or sent anywhere.
      </footer>
    </div>
  );
}

/** A native file input (keyboard accessible) presented as a button. */
function FilePicker({
  onFile,
  primary = false,
  label = "Open export file",
}: {
  onFile: (file: File) => void;
  primary?: boolean;
  label?: string;
}): ReactNode {
  const id = useId();
  return (
    <span className="file-picker">
      <input
        id={id}
        type="file"
        accept=".json,application/json"
        className="visually-hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          // Cleared so that choosing the same file again reloads it.
          event.currentTarget.value = "";
          if (file !== undefined) onFile(file);
        }}
      />
      <label htmlFor={id} className={primary ? "button primary" : "button"}>
        <FolderOpen size={16} aria-hidden /> <span>{label}</span>
      </label>
    </span>
  );
}
