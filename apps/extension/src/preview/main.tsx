import { X } from "lucide-react";
import { StrictMode, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  getRecording,
  getRun,
  getRunScreenshotBlob,
  getScreenshotBlob,
} from "../storage/db.js";
import { Screenshot } from "../panel/timeline.js";
import "../panel/panel.css";
import {
  parsePreviewQuery,
  previewEvidence,
  type PreviewEvidence,
  type PreviewTarget,
} from "./target.js";

/**
 * The enlarged screenshot of one step, in a tab of its own so it is not limited to the side panel's
 * width (opened from the panel's "Enlarge"). It shows only what local storage already holds: the
 * validated record and its sanitized image, fitted to the window, with the same outline, zoom
 * control and evidence label as the panel. Escape or Close closes the tab.
 */

type Loaded =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; evidence: PreviewEvidence; target: PreviewTarget };

async function load(target: PreviewTarget | undefined): Promise<Loaded> {
  if (target === undefined) return { kind: "unavailable" };
  const record =
    target.kind === "recording"
      ? await getRecording(target.id)
      : await getRun(target.id);
  if (record === undefined || record === "unreadable")
    return { kind: "unavailable" };
  const evidence = previewEvidence(target, record);
  return evidence === undefined
    ? { kind: "unavailable" }
    : { kind: "ready", evidence, target };
}

function closeTab(): void {
  void chrome.tabs.getCurrent().then((tab) => {
    if (tab?.id !== undefined) void chrome.tabs.remove(tab.id);
  });
}

function Preview(): ReactNode {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    load(parsePreviewQuery(location.search)).then(setLoaded, () => {
      setLoaded({ kind: "unavailable" });
    });
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") closeTab();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  useEffect(() => {
    if (loaded.kind !== "loading") close.current?.focus();
  }, [loaded.kind]);

  const ready = loaded.kind === "ready" ? loaded : undefined;
  useEffect(() => {
    document.title = `${ready === undefined ? "Screenshot" : ready.evidence.title} · Show Me Once`;
  }, [ready]);

  return (
    <main className="preview">
      <header className="preview-head">
        <div className="preview-heading">
          {ready !== undefined && (
            <p className="muted small">{ready.evidence.name}</p>
          )}
          <h1 className="preview-title">
            {ready === undefined ? "Screenshot" : ready.evidence.title}
          </h1>
        </div>
        <button
          ref={close}
          type="button"
          className="button"
          onClick={closeTab}
          aria-keyshortcuts="Escape"
        >
          <X size={14} aria-hidden /> Close
        </button>
      </header>
      {loaded.kind === "unavailable" && (
        <p className="banner banner-warn" role="alert">
          This screenshot is not available: its recording or run was deleted, or
          the link is not valid.
        </p>
      )}
      {ready !== undefined && (
        <Screenshot
          screenshot={ready.evidence.screenshot}
          load={
            ready.target.kind === "run"
              ? getRunScreenshotBlob
              : getScreenshotBlob
          }
          evidence={ready.evidence.evidence}
          caption={ready.evidence.caption}
          fit
        />
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("preview.html has no root element");
createRoot(root).render(
  <StrictMode>
    <Preview />
  </StrictMode>,
);
