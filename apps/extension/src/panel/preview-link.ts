import { previewQuery, type PreviewTarget } from "../preview/target.js";

/** Opens a step's sanitized screenshot enlarged in a new tab (preview.html; ids only in its URL). */
export function openPreview(target: PreviewTarget): void {
  void chrome.tabs.create({
    url: chrome.runtime.getURL(`preview.html?${previewQuery(target)}`),
  });
}
