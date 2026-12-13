import type { Rect } from "./recording.js";

/** Position of the highlighted element over its screenshot, in percent of the image. */
export interface HighlightBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Maps a recorded highlight (CSS pixels of the layout viewport at capture) onto the screenshot,
 * which has the viewport's aspect ratio. Percentages keep it aligned at any rendered size.
 * Undefined when there is no usable geometry: no highlight is ever invented.
 */
export function highlightBox(
  highlight: Rect | null,
  viewport: { width: number; height: number },
): HighlightBox | undefined {
  if (highlight === null || viewport.width <= 0 || viewport.height <= 0)
    return undefined;
  const values = [highlight.x, highlight.y, highlight.width, highlight.height];
  if (!values.every(Number.isFinite)) return undefined;
  const left = Math.max(0, highlight.x);
  const top = Math.max(0, highlight.y);
  const right = Math.min(viewport.width, highlight.x + highlight.width);
  const bottom = Math.min(viewport.height, highlight.y + highlight.height);
  if (right <= left || bottom <= top) return undefined;
  return {
    left: (left / viewport.width) * 100,
    top: (top / viewport.height) * 100,
    width: ((right - left) / viewport.width) * 100,
    height: ((bottom - top) / viewport.height) * 100,
  };
}

/** Smallest focused area, in CSS pixels of the page: enough to show the element in its context. */
const focusMinWidth = 560;
/** Space kept around the element, in CSS pixels. */
const focusMargin = 48;
/** Height of the focused area relative to its width. */
const focusAspect = 0.6;
/** A focused area this large (share of the viewport) gains too little to be worth it. */
const focusMaxShare = 0.75;

/**
 * The part of a screenshot to zoom into so the highlighted element is readable: a region around the
 * highlight, in percent of the image, that always contains the whole highlight with a margin and
 * stays inside the image. Undefined without a highlight, or when the region would be most of the
 * screenshot anyway (the full screenshot is shown instead).
 */
export function focusRegion(
  box: HighlightBox,
  viewport: { width: number; height: number },
): HighlightBox | undefined {
  const { width: viewportWidth, height: viewportHeight } = viewport;
  if (viewportWidth <= 0 || viewportHeight <= 0) return undefined;
  const boxWidth = (box.width / 100) * viewportWidth;
  const boxHeight = (box.height / 100) * viewportHeight;
  const height = Math.min(
    viewportHeight,
    Math.max(boxHeight + 2 * focusMargin, focusMinWidth * focusAspect),
  );
  const width = Math.max(
    focusMinWidth,
    boxWidth + 2 * focusMargin,
    height / focusAspect,
  );
  if (width > viewportWidth * focusMaxShare) return undefined;
  if (height >= viewportHeight * 0.9 && width >= viewportWidth * 0.5)
    return undefined;
  const centerX = ((box.left + box.width / 2) / 100) * viewportWidth;
  const centerY = ((box.top + box.height / 2) / 100) * viewportHeight;
  const clamp = (value: number, max: number): number =>
    Math.min(Math.max(value, 0), max);
  const x = clamp(centerX - width / 2, viewportWidth - width);
  const y = clamp(centerY - height / 2, viewportHeight - height);
  return {
    left: (x / viewportWidth) * 100,
    top: (y / viewportHeight) * 100,
    width: (width / viewportWidth) * 100,
    height: (height / viewportHeight) * 100,
  };
}

/** A box in percent of the image, re-expressed in percent of a region of that image. */
export function boxInRegion(
  box: HighlightBox,
  region: HighlightBox,
): HighlightBox {
  return {
    left: ((box.left - region.left) / region.width) * 100,
    top: ((box.top - region.top) / region.height) * 100,
    width: (box.width / region.width) * 100,
    height: (box.height / region.height) * 100,
  };
}

/** How to draw a focused screenshot: the frame's aspect ratio and the image and highlight in it. */
export interface FocusLayout {
  /** CSS `aspect-ratio` of the frame: the region's size in page pixels. */
  aspectRatio: string;
  /** The whole image, positioned in percent of the frame so only the region shows. */
  image: { width: number; left: number; top: number };
  /** The highlight in percent of the frame. */
  highlight: HighlightBox;
}

export function focusLayout(
  box: HighlightBox,
  region: HighlightBox,
  viewport: { width: number; height: number },
): FocusLayout {
  return {
    aspectRatio: `${String(region.width * viewport.width)} / ${String(region.height * viewport.height)}`,
    image: {
      width: (100 / region.width) * 100,
      left: (-region.left / region.width) * 100,
      top: (-region.top / region.height) * 100,
    },
    highlight: boxInRegion(box, region),
  };
}
