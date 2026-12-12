import type { OmissionReason, Screenshot } from "@show-me-once/shared";
import { callForValue, isRecord } from "../cdp/protocol.js";
import type { CdpSession } from "../cdp/session.js";
import { delay } from "../cdp/stop.js";
import { measurementSchema, type Measurement } from "../recording/messages.js";
import {
  sameMeasurement,
  sanitize,
  type SanitizedScreenshot,
} from "../recording/screenshot.js";
import type { ReplayPageApi } from "./page.js";

/**
 * Run screenshots, fail-closed like recording screenshots (see recording/screenshot.ts), taken
 * through the run's own debugger session after a step passed. A capture is used only when:
 * - two measurements of the page in the isolated world, a short interval apart, agree (what is
 *   covered has settled) and are complete;
 * - the run's tab is in front before and after the capture, and the main document is the same;
 * - a measurement right after the capture agrees with the one before.
 * Everything measured as sensitive or editable, and page text repeating any run value, is covered
 * before encoding. The raw capture exists only inside `captureRunScreenshot`. Any failure is an
 * explicit omission and never changes the step's verified result.
 */

export interface RunScreenshotContext {
  session: CdpSession;
  contextId: number;
  loaderId: string;
  objectId: string | undefined;
  /** Run values; memory only. */
  echoes: readonly string[];
  isForeground: () => Promise<boolean>;
  currentLoaderId: () => Promise<string | undefined>;
  newAssetId: () => string;
}

export type RunCapture =
  | {
      screenshot: Screenshot & { status: "captured" };
      asset: SanitizedScreenshot;
    }
  | { screenshot: Screenshot & { status: "omitted" } };

const settleMs = 120;

const omit = (reason: OmissionReason): RunCapture => ({
  screenshot: { status: "omitted", reason },
});

async function measureIn(
  ctx: RunScreenshotContext,
): Promise<Measurement | null> {
  try {
    const value =
      ctx.objectId === undefined
        ? await callForValue(
            ctx.session,
            { executionContextId: ctx.contextId },
            pageMeasure,
            [{ value: [...ctx.echoes] }],
          )
        : await callForValue(
            ctx.session,
            { objectId: ctx.objectId },
            pageMeasureTarget,
            [{ value: [...ctx.echoes] }],
          );
    const parsed = measurementSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function captureRunScreenshot(
  ctx: RunScreenshotContext,
): Promise<RunCapture> {
  const sameDocument = async (): Promise<boolean> =>
    (await ctx.currentLoaderId().catch(() => undefined)) === ctx.loaderId;

  const first = await measureIn(ctx);
  if (first === null) return omit("scan_incomplete");
  if (!first.complete) return omit("scan_incomplete");
  if (!first.visible) return omit("tab_not_visible");
  await delay(settleMs, new AbortController().signal);
  const before = await measureIn(ctx);
  if (before === null || !sameMeasurement(first, before))
    return omit("page_changed");

  if (!(await ctx.isForeground())) return omit("tab_not_visible");
  if (!(await sameDocument())) return omit("page_changed");
  let raw: string;
  try {
    // Exactly the measured viewport (CSS px, at the measured scroll offset); a mismatch between
    // image and measurement is still refused by the redaction plan.
    const result = await ctx.session.query("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
      clip: {
        x: before.scroll.x,
        y: before.scroll.y,
        width: before.viewport.width,
        height: before.viewport.height,
        scale: 1,
      },
    });
    if (!isRecord(result) || typeof result.data !== "string")
      return omit("capture_failed");
    raw = `data:image/png;base64,${result.data}`;
  } catch {
    return omit("capture_failed");
  }
  if (!(await ctx.isForeground())) return omit("tab_not_visible");
  if (!(await sameDocument())) return omit("page_changed");
  const after = await measureIn(ctx);
  if (after === null || !sameMeasurement(before, after))
    return omit("page_changed");

  try {
    const result = await sanitize(raw, before, ctx.newAssetId());
    if (result.asset === undefined || result.screenshot.status !== "captured")
      return result.screenshot.status === "omitted"
        ? { screenshot: result.screenshot }
        : omit("sanitize_failed");
    return { screenshot: result.screenshot, asset: result.asset };
  } catch {
    return omit("sanitize_failed");
  }
}

// ---- Page functions (isolated world) ----

function pageMeasure(echoes: string[]): unknown {
  const api = (globalThis as { __showMeOnceReplay?: ReplayPageApi })
    .__showMeOnceReplay;
  if (api === undefined) throw new Error("replay helpers missing");
  return api.measure(null, echoes);
}

function pageMeasureTarget(this: Element, echoes: string[]): unknown {
  const api = (globalThis as { __showMeOnceReplay?: ReplayPageApi })
    .__showMeOnceReplay;
  if (api === undefined) throw new Error("replay helpers missing");
  return api.measure(this.isConnected ? this : null, echoes);
}
