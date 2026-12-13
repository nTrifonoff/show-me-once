import {
  buildExport,
  exportFileName,
  type ExportContent,
  type StoredImage,
} from "@show-me-once/shared";
import { Download } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  getRecording,
  getRun,
  getRunScreenshotBlob,
  getScreenshotBlob,
} from "../storage/db.js";

/**
 * Export of a saved recording or a finished run as one self-contained file (Export v1,
 * packages/shared/src/export.ts). Reads the persisted record and its stored, sanitized screenshots
 * only: never the live panel state, never a new capture. The download goes through a Blob link in
 * this extension page; no downloads permission is needed. A started download is not proof that the
 * file was saved, so the feedback says only that it started.
 */

export interface ExportTarget {
  kind: "recording" | "run";
  id: string;
}

type ExportError =
  "not_found" | "unreadable" | "running" | "invalid" | "too_large" | "failed";

type ExportOutcome =
  | { ok: true; embedded: number; omitted: number }
  | { ok: false; error: ExportError };

const errorText: Record<ExportError, string> = {
  not_found: "Export failed: it no longer exists.",
  unreadable: "Export failed: the saved data could not be read.",
  running:
    "Export is available when the run has ended and its final state was saved.",
  invalid: "Export failed: the saved data did not pass validation.",
  too_large: "Export failed: the file would be too large.",
  failed: "Export failed.",
};

async function stored(
  read: (assetId: string) => Promise<Blob | undefined>,
  assetId: string,
): Promise<StoredImage | undefined> {
  const blob = await read(assetId);
  if (blob === undefined) return undefined;
  return { mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

async function contentOf(
  target: ExportTarget,
): Promise<ExportContent | ExportError> {
  if (target.kind === "recording") {
    const recording = await getRecording(target.id);
    if (recording === undefined) return "not_found";
    if (recording === "unreadable") return "unreadable";
    return { kind: "recording", recording };
  }
  const run = await getRun(target.id);
  if (run === undefined) return "not_found";
  if (run === "unreadable") return "unreadable";
  if (run.status === "running") return "running";
  return { kind: "run", run };
}

function download(text: string, fileName: string): void {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  document.body.append(link);
  // A download link in the extension's own page, not an interaction with a website.
  link.click();
  link.remove();
  // Revoked later: revoking at once can cancel a download that has not started reading.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

export async function exportSaved(
  target: ExportTarget,
): Promise<ExportOutcome> {
  try {
    const content = await contentOf(target);
    if (typeof content === "string") return { ok: false, error: content };
    const result = await buildExport(content, {
      exportedAt: new Date().toISOString(),
      extensionVersion: chrome.runtime.getManifest().version,
      load: async (assetId) =>
        (content.kind === "run"
          ? await stored(getRunScreenshotBlob, assetId)
          : undefined) ?? (await stored(getScreenshotBlob, assetId)),
    });
    if (!result.ok) return { ok: false, error: result.error };
    download(result.text, exportFileName(content, new Date()));
    return { ok: true, embedded: result.embedded, omitted: result.omitted };
  } catch {
    return { ok: false, error: "failed" };
  }
}

const plural = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

export function outcomeText(outcome: ExportOutcome): string {
  if (!outcome.ok) return errorText[outcome.error];
  return `Download started · ${plural(outcome.embedded, "screenshot")} · ${String(outcome.omitted)} omitted`;
}

/** Export button with its feedback line. */
export function ExportButton({
  target,
  disabled = false,
}: {
  target: ExportTarget;
  disabled?: boolean;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ExportOutcome>();
  return (
    <>
      <button
        type="button"
        className="button"
        disabled={disabled || busy}
        onClick={() => {
          setBusy(true);
          setOutcome(undefined);
          void exportSaved(target).then((result) => {
            setOutcome(result);
            setBusy(false);
          });
        }}
      >
        <Download size={14} aria-hidden /> {busy ? "Exporting…" : "Export"}
      </button>
      {outcome !== undefined && (
        <span
          className={outcome.ok ? "muted small" : "field-error small"}
          role="status"
          data-testid="export-status"
        >
          {outcomeText(outcome)}
        </span>
      )}
    </>
  );
}
