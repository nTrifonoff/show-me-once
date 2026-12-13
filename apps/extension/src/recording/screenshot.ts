import {
  screenshotLimits,
  type OmissionReason,
  type Rect,
  type Screenshot,
} from "@show-me-once/shared";
import { measurementSchema, type Measurement } from "./messages.js";

/**
 * Step screenshots, fail-closed. A capture is used only when, for the recorded tab and document:
 * - the redaction scan before the capture was complete and the page was visible;
 * - the tab was the active tab of its focused, unminimized window before and after the capture,
 *   with no activation, focus or navigation change in between (switching away and back counts);
 * - the same document, measured again right after the capture, reports identical geometry;
 * - the image matches the measured viewport.
 * Every measured region (editable fields, sensitive and masked elements, frames, canvas, video,
 * images, secret-like text) is covered by an opaque box before encoding. The raw capture exists only
 * inside `captureStep`; it is never stored, logged or sent anywhere. Anything else is an explicit
 * omission. This does not detect arbitrary secrets (see SECURITY.md).
 */

declare const sanitizedBrand: unique symbol;

/** The only screenshot type storage accepts. Created only by `captureStep`. */
export interface SanitizedScreenshot {
  readonly [sanitizedBrand]: true;
  readonly assetId: string;
  readonly mime: "image/webp";
  readonly blob: Blob;
}

/** Shared with the export and the viewer, which accept nothing larger. */
const maxImageWidth = screenshotLimits.maxWidth;
const maxImageBytes = screenshotLimits.maxBytes;
const regionPaddingCss = 4;
const redactionColor = "#3f4652";
/** chrome.tabs.captureVisibleTab allows two calls per second. */
const minCaptureIntervalMs = 550;

// ---- Pure decisions ----

const close = (a: number, b: number, tolerance: number): boolean =>
  Math.abs(a - b) <= tolerance;

function sameRect(a: Rect | null, b: Rect | null, tolerance: number): boolean {
  if (a === null || b === null) return a === b;
  return (
    close(a.x, b.x, tolerance) &&
    close(a.y, b.y, tolerance) &&
    close(a.width, b.width, tolerance) &&
    close(a.height, b.height, tolerance)
  );
}

/** True when nothing measurable moved between the two measurements. */
export function sameMeasurement(
  before: Measurement,
  after: Measurement,
  tolerance = 1,
): boolean {
  return (
    before.complete &&
    after.complete &&
    before.visible &&
    after.visible &&
    before.devicePixelRatio === after.devicePixelRatio &&
    sameRect(
      { x: 0, y: 0, ...before.viewport },
      { x: 0, y: 0, ...after.viewport },
      0,
    ) &&
    close(before.scroll.x, after.scroll.x, 0.5) &&
    close(before.scroll.y, after.scroll.y, 0.5) &&
    sameRect(before.target, after.target, tolerance) &&
    before.regions.length === after.regions.length &&
    before.regions.every((region, i) =>
      sameRect(region, after.regions[i] ?? null, tolerance),
    )
  );
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type RedactionPlan =
  | {
      ok: true;
      output: { width: number; height: number };
      /** Image pixels of the output image, padded and rounded outward. */
      boxes: PixelRect[];
      highlight: Rect | null;
    }
  | { ok: false; reason: OmissionReason };

/**
 * Maps CSS-pixel regions onto the (downscaled) output image. The scale comes from the actual image
 * size, not from devicePixelRatio, and the image must have the viewport's aspect ratio.
 */
export function planRedaction(
  measurement: Measurement,
  image: { width: number; height: number },
): RedactionPlan {
  const { viewport } = measurement;
  const scaleX = image.width / viewport.width;
  const scaleY = image.height / viewport.height;
  if (
    !Number.isFinite(scaleX) ||
    scaleX <= 0 ||
    Math.abs(scaleX - scaleY) / scaleX > 0.02
  )
    return { ok: false, reason: "viewport_mismatch" };
  const shrink = Math.min(1, maxImageWidth / image.width);
  const output = {
    width: Math.max(1, Math.round(image.width * shrink)),
    height: Math.max(1, Math.round(image.height * shrink)),
  };
  const toPixels = output.width / viewport.width;
  const boxes = measurement.regions.map((region) => {
    const left = Math.max(
      0,
      Math.floor((region.x - regionPaddingCss) * toPixels),
    );
    const top = Math.max(
      0,
      Math.floor((region.y - regionPaddingCss) * toPixels),
    );
    const right = Math.min(
      output.width,
      Math.ceil((region.x + region.width + regionPaddingCss) * toPixels),
    );
    const bottom = Math.min(
      output.height,
      Math.ceil((region.y + region.height + regionPaddingCss) * toPixels),
    );
    return { x: left, y: top, width: right - left, height: bottom - top };
  });
  const target = measurement.target;
  let highlight: Rect | null = null;
  if (target !== null) {
    const left = Math.max(0, target.x);
    const top = Math.max(0, target.y);
    const right = Math.min(viewport.width, target.x + target.width);
    const bottom = Math.min(viewport.height, target.y + target.height);
    if (right > left && bottom > top)
      highlight = {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
      };
  }
  return { ok: true, output, boxes, highlight };
}

// ---- Capture ----

export interface CaptureContext {
  tabId: number;
  windowId: number;
  documentId: string;
  sessionId: string;
  seq: number;
  before: Measurement;
  /** Increments on any activation, focus or navigation change of the recorded tab or window. */
  epoch: () => number;
  newAssetId: () => string;
}

export interface CaptureResult {
  screenshot: Screenshot;
  asset?: SanitizedScreenshot;
}

let lastCaptureAt = 0;

const omit = (reason: OmissionReason): CaptureResult => ({
  screenshot: { status: "omitted", reason },
});

async function isForeground(tabId: number, windowId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.windowId !== windowId) return false;
    const browserWindow = await chrome.windows.get(windowId);
    return browserWindow.focused && browserWindow.state !== "minimized";
  } catch {
    return false;
  }
}

export async function captureStep(ctx: CaptureContext): Promise<CaptureResult> {
  if (!ctx.before.complete) return omit("scan_incomplete");
  if (!ctx.before.visible) return omit("tab_not_visible");
  const now = Date.now();
  if (now - lastCaptureAt < minCaptureIntervalMs) return omit("rate_limited");

  const epoch = ctx.epoch();
  if (!(await isForeground(ctx.tabId, ctx.windowId)))
    return omit("tab_not_visible");

  lastCaptureAt = Date.now();
  let raw: string;
  try {
    raw = await chrome.tabs.captureVisibleTab(ctx.windowId, { format: "png" });
  } catch {
    return omit("capture_failed");
  }

  if (ctx.epoch() !== epoch || !(await isForeground(ctx.tabId, ctx.windowId)))
    return omit("tab_not_visible");

  // The same document (addressed by id) measures again after the capture.
  let after: Measurement | null;
  try {
    const reply: unknown = await chrome.tabs.sendMessage(
      ctx.tabId,
      { type: "recorder/measure", sessionId: ctx.sessionId, seq: ctx.seq },
      { documentId: ctx.documentId, frameId: 0 },
    );
    const parsed = measurementSchema.nullable().safeParse(reply);
    after = parsed.success ? parsed.data : null;
  } catch {
    after = null;
  }
  if (after === null || ctx.epoch() !== epoch) return omit("page_changed");
  if (!sameMeasurement(ctx.before, after)) return omit("page_changed");

  try {
    return await sanitize(raw, ctx.before, ctx.newAssetId());
  } catch {
    return omit("sanitize_failed");
  }
}

export async function sanitize(
  raw: string,
  measurement: Measurement,
  assetId: string,
): Promise<CaptureResult> {
  const source = await (await fetch(raw)).blob();
  const bitmap = await createImageBitmap(source);
  try {
    const plan = planRedaction(measurement, {
      width: bitmap.width,
      height: bitmap.height,
    });
    if (!plan.ok) return omit(plan.reason);
    const canvas = new OffscreenCanvas(plan.output.width, plan.output.height);
    const context = canvas.getContext("2d");
    if (context === null) return omit("sanitize_failed");
    context.drawImage(bitmap, 0, 0, plan.output.width, plan.output.height);
    context.fillStyle = redactionColor;
    for (const box of plan.boxes)
      context.fillRect(box.x, box.y, box.width, box.height);
    let blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
    if (blob.size > maxImageBytes)
      blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.5 });
    if (blob.type !== "image/webp" || blob.size > maxImageBytes)
      return omit("sanitize_failed");
    const asset = { assetId, mime: "image/webp", blob } as SanitizedScreenshot;
    return {
      asset,
      screenshot: {
        status: "captured",
        assetId,
        mime: "image/webp",
        image: plan.output,
        viewport: {
          width: Math.round(measurement.viewport.width),
          height: Math.round(measurement.viewport.height),
        },
        highlight: plan.highlight,
        redactions: plan.boxes.length,
      },
    };
  } finally {
    bitmap.close();
  }
}
