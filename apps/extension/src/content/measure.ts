import {
  findSecretSpans,
  findValueSpans,
  type Rect,
} from "@show-me-once/shared";
import type { Measurement } from "../recording/messages.js";
import { isSensitiveField } from "../page/semantics.js";

/**
 * Regions of the visible viewport that a screenshot must cover with opaque boxes. Conservative:
 * every editable field (whatever it contains), every sensitive or page-masked element, every
 * surface whose pixels cannot be inspected (frames, canvas, video, plugins, images), visible
 * text that matches secret patterns, and visible text containing a value typed during the
 * recording (`echoes`: forms of typed values; short ones only as whole tokens). The scan is bounded; exceeding a bound makes it incomplete, and an incomplete scan
 * means no screenshot.
 */

const maxTextNodes = 20_000;
const maxElements = 50_000;
const maxRegions = 2000;
const timeBudgetMs = 60;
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
  echoes: readonly string[] = [],
): Measurement {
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

function scanText(
  root: Document | ShadowRoot,
  echoes: readonly string[],
  add: (rect: DOMRect) => void,
  checkBudget: () => void,
): void {
  if (root instanceof Document) textNodesSeen = 0;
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
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    textNodesSeen += 1;
    if (textNodesSeen > maxTextNodes) throw new ScanIncomplete();
    if (textNodesSeen % 500 === 0) checkBudget();
    const text = node.textContent ?? "";
    const spans = findValueSpans(text, echoes);
    if (text.length >= 13) spans.push(...findSecretSpans(text));
    for (const [start, end] of spans) {
      range.setStart(node, start);
      range.setEnd(node, end);
      for (const rect of Array.from(range.getClientRects())) add(rect);
    }
  }
}
