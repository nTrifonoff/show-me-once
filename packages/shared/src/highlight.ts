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
