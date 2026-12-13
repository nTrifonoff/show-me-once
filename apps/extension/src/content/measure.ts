import {
  findRenderedValueSpans,
  findScreenshotTextSpans,
  valueForms,
  type Rect,
} from "@show-me-once/shared";
import type { Measurement } from "../recording/messages.js";
import { isSensitiveField } from "../page/semantics.js";

/**
 * Regions of the visible viewport that a screenshot must cover with opaque boxes. Conservative:
 * every editable field (whatever it contains), every sensitive or page-masked element, every
 * surface whose pixels cannot be inspected (frames, canvas, video, plugins, images), visible
 * text that matches secret, IP address or credential patterns (`findScreenshotTextSpans`, within one
 * text node), and visible text containing a value typed during the
 * recording or run (`echoes`: typed values or their forms; short ones only as whole tokens). Echoes
 * are matched in the text of all text nodes of a root joined in document order, so a value rendered
 * across adjacent elements (`<b>Ze</b><i>bediah</i>`) is found; whitespace between its words may
 * differ or be missing. Text that is adjacent only visually (CSS order, positioning, generated
 * content) or separated by hidden text is not joined. The scan is bounded; exceeding a bound makes
 * it incomplete, and an incomplete scan means no screenshot.
 */

const maxTextNodes = 20_000;
/** Characters of joined text searched for echoes, per scan. */
const maxTextLength = 2_000_000;
const maxElements = 50_000;
const maxRegions = 2000;
const timeBudgetMs = 60;
/** Text nodes shorter than this cannot hold a recognizable pattern (the shortest: "1.1.1.1"). */
const minPatternText = 7;
/** Images smaller than this (icons) are not masked. */
const minImageSide = 32;

const fieldSelector = [
  'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="range"]):not([type="color"]):not([type="image"])',
  "textarea",
  '[contenteditable]:not([contenteditable="false"])',
].join(",");
const opaqueSurfaceSelector =
  "iframe,frame,embed,object,canvas,video,img,picture,svg image,input[type=image]";
const maskingSelector = [
  "[data-private]",
  "[data-sensitive]",
  "[data-hj-suppress]",
  '[data-dd-privacy="mask"]',
  '[data-dd-privacy="hidden"]',
  ".fs-mask",
  ".fs-exclude",
  ".rr-block",
  ".rr-mask",
  ".ph-no-capture",
  ".sentry-mask",
  ".hj-suppress",
].join(",");

class ScanIncomplete extends Error {}

export function measure(
  target: Element | null,
  values: readonly string[] = [],
): Measurement {
  const echoes = [...new Set(values.flatMap(valueForms))];
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const deadline = performance.now() + timeBudgetMs;
  const regions: Rect[] = [];
  let complete = true;

  const clip = (rect: DOMRect | DOMRectReadOnly): Rect | undefined => {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(viewport.width, rect.right);
    const bottom = Math.min(viewport.height, rect.bottom);
    if (right <= left || bottom <= top) return undefined;
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  const add = (rect: DOMRect | DOMRectReadOnly): void => {
    const clipped = clip(rect);
    if (clipped === undefined) return;
    if (regions.length >= maxRegions) throw new ScanIncomplete();
    regions.push(clipped);
  };
  const checkBudget = (): void => {
    if (performance.now() > deadline) throw new ScanIncomplete();
  };

  try {
    const roots: (Document | ShadowRoot)[] = [document];
    const all = document.querySelectorAll("*");
    if (all.length > maxElements) throw new ScanIncomplete();
    for (const element of Array.from(all))
      if (element.shadowRoot !== null) roots.push(element.shadowRoot);
    for (let i = 1; i < roots.length; i += 1) {
      const root = roots[i];
      if (root === undefined) continue;
      for (const element of Array.from(root.querySelectorAll("*")))
        if (element.shadowRoot !== null) roots.push(element.shadowRoot);
      if (roots.length > 500) throw new ScanIncomplete();
    }

    for (const root of roots) {
      checkBudget();
      for (const element of Array.from(root.querySelectorAll(fieldSelector)))
        add(element.getBoundingClientRect());
      for (const element of Array.from(root.querySelectorAll("select")))
        if (isSensitiveField(element)) add(element.getBoundingClientRect());
      for (const element of Array.from(root.querySelectorAll(maskingSelector)))
        add(element.getBoundingClientRect());
      for (const element of Array.from(
        root.querySelectorAll(opaqueSurfaceSelector),
      )) {
        const rect = element.getBoundingClientRect();
        const isImage =
          element instanceof HTMLImageElement ||
          element instanceof HTMLPictureElement;
        if (
          isImage &&
          (rect.width < minImageSide || rect.height < minImageSide)
        )
          continue;
        add(rect);
      }
      scanText(root, echoes, add, checkBudget);
    }
  } catch (error) {
    if (!(error instanceof ScanIncomplete)) throw error;
    complete = false;
  }

  const targetRect =
    target?.isConnected === true ? target.getBoundingClientRect() : undefined;
  return {
    viewport,
    scroll: { x: window.scrollX, y: window.scrollY },
    devicePixelRatio: window.devicePixelRatio,
    target:
      targetRect === undefined
        ? null
        : {
            x: targetRect.left,
            y: targetRect.top,
            width: targetRect.width,
            height: targetRect.height,
          },
    regions: complete ? regions : [],
    complete,
    visible: document.visibilityState === "visible",
  };
}

let textNodesSeen = 0;
let textLengthSeen = 0;

function scanText(
  root: Document | ShadowRoot,
  echoes: readonly string[],
  add: (rect: DOMRect) => void,
  checkBudget: () => void,
): void {
  if (root instanceof Document) {
    textNodesSeen = 0;
    textLengthSeen = 0;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement;
      if (parent === null) return NodeFilter.FILTER_REJECT;
      const tag = parent.localName;
      return tag === "script" || tag === "style" || tag === "noscript"
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  const range = document.createRange();
  const cover = (node: Node, start: number, end: number): void => {
    range.setStart(node, start);
    range.setEnd(node, end);
    for (const rect of Array.from(range.getClientRects())) add(rect);
  };
  // Text nodes in document order and where each starts in their joined text.
  const nodes: Node[] = [];
  const starts: number[] = [];
  let joined = "";
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    textNodesSeen += 1;
    if (textNodesSeen > maxTextNodes) throw new ScanIncomplete();
    if (textNodesSeen % 500 === 0) checkBudget();
    const text = node.textContent ?? "";
    if (text.length >= minPatternText)
      for (const [start, end] of findScreenshotTextSpans(text))
        cover(node, start, end);
    if (echoes.length === 0 || text === "") continue;
    textLengthSeen += text.length;
    if (textLengthSeen > maxTextLength) throw new ScanIncomplete();
    nodes.push(node);
    starts.push(joined.length);
    joined += text;
  }
  if (nodes.length === 0) return;
  checkBudget();
  for (const [start, end] of findRenderedValueSpans(joined, echoes)) {
    // Every node the span overlaps is covered where it overlaps.
    let i = lastAtOrBefore(starts, start);
    for (; i < nodes.length; i += 1) {
      const nodeStart = starts[i] ?? 0;
      if (nodeStart >= end) break;
      const node = nodes[i];
      if (node === undefined) break;
      const length = node.textContent?.length ?? 0;
      const from = Math.max(start - nodeStart, 0);
      const to = Math.min(end - nodeStart, length);
      if (to > from) cover(node, from, to);
    }
  }
}

/** Index of the last entry of ascending `starts` that is at most `offset` (0 if none). */
function lastAtOrBefore(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((starts[middle] ?? 0) <= offset) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}
