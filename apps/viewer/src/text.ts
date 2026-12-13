import type { AssetOmissionReason, EndReason } from "@show-me-once/shared";
import type { RowStatus } from "./model.js";

/** Viewer-only wording; step, stop and screenshot wording is shared with the side panel. */

export const rowStatusText: Record<RowStatus, string> = {
  recorded: "Recorded",
  passed: "Passed · verified",
  stopped: "Stopped here",
  not_run: "Not executed",
};

/** The run's start page: opening it is checked, but it is not a recorded step. */
export const startStatusText: Record<RowStatus, string> = {
  recorded: "Recorded",
  passed: "Opened",
  stopped: "Stopped here",
  not_run: "Not opened",
};

export const assetOmissionText: Record<AssetOmissionReason, string> = {
  not_found:
    "Not included in this file: the screenshot was no longer stored when it was exported.",
  unreadable:
    "Not included in this file: the stored screenshot could not be read as a valid image.",
  export_limit:
    "Not included in this file: the export's size limit for screenshots was reached.",
};

export const endReasonText: Record<EndReason, string | undefined> = {
  stopped: undefined,
  tab_closed: "Recording ended because the recorded tab was closed.",
  interrupted:
    "Recording was interrupted: interactions may be missing at the end.",
  privacy_stop:
    "Recording stopped to protect typed text: the next page could not be checked for it.",
};

export const formatDate = (iso: string): string =>
  new Date(iso).toLocaleString();

export const plural = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
