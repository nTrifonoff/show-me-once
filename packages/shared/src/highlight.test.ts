import { describe, expect, it } from "vitest";
import {
  boxInRegion,
  focusLayout,
  focusRegion,
  highlightBox,
} from "./highlight.js";

const viewport = { width: 2088, height: 1271 };

describe("highlightBox", () => {
  it("maps geometry to percentages and clamps it to the viewport", () => {
    const box = highlightBox(
      { x: 104.4, y: 127.1, width: 208.8, height: 63.55 },
      viewport,
    );
    expect(box?.left).toBeCloseTo(5, 9);
    expect(box?.top).toBeCloseTo(10, 9);
    expect(box?.width).toBeCloseTo(10, 9);
    expect(box?.height).toBeCloseTo(5, 9);
    expect(
      highlightBox(
        { x: -10, y: 0, width: 20, height: 10 },
        { width: 100, height: 100 },
      ),
    ).toEqual({ left: 0, top: 0, width: 10, height: 10 });
    expect(highlightBox(null, viewport)).toBeUndefined();
    expect(
      highlightBox(
        { x: 200, y: 0, width: 10, height: 10 },
        { width: 100, height: 100 },
      ),
    ).toBeUndefined();
  });
});

describe("focusRegion", () => {
  const contains = (
    outer: { left: number; top: number; width: number; height: number },
    inner: { left: number; top: number; width: number; height: number },
  ): boolean =>
    inner.left >= outer.left - 1e-9 &&
    inner.top >= outer.top - 1e-9 &&
    inner.left + inner.width <= outer.left + outer.width + 1e-9 &&
    inner.top + inner.height <= outer.top + outer.height + 1e-9;

  it("zooms into a small element on a wide page and keeps it inside the region", () => {
    // The HTTPBin "Customer name" field in a 2088 px wide viewport.
    const box = highlightBox(
      { x: 117.3, y: 16, width: 177, height: 21 },
      viewport,
    );
    if (box === undefined) throw new Error("box");
    const region = focusRegion(box, viewport);
    if (region === undefined) throw new Error("region");
    expect(contains(region, box)).toBe(true);
    // Clamped to the top left corner of the image, about a quarter of its width.
    expect(region.left).toBe(0);
    expect(region.top).toBe(0);
    expect(region.width).toBeCloseTo((560 / 2088) * 100, 5);
    // The highlight maps into the region and stays within 0–100 %.
    const inside = boxInRegion(box, region);
    expect(inside.left).toBeGreaterThanOrEqual(0);
    expect(inside.left + inside.width).toBeLessThanOrEqual(100);
    expect(inside.top + inside.height).toBeLessThanOrEqual(100);
  });

  it("always contains the whole highlight and stays inside the image", () => {
    const viewports = [
      { width: 1280, height: 720 },
      { width: 2157, height: 1271 },
      { width: 3000, height: 900 },
    ];
    for (const view of viewports)
      for (let x = 0; x < view.width; x += 97)
        for (let y = 0; y < view.height; y += 89)
          for (const [w, h] of [
            [13, 13],
            [177, 21],
            [400, 120],
            [40, 600],
          ] as const) {
            const box = highlightBox({ x, y, width: w, height: h }, view);
            if (box === undefined) continue;
            const region = focusRegion(box, view);
            if (region === undefined) continue;
            expect(contains(region, box)).toBe(true);
            expect(region.left).toBeGreaterThanOrEqual(0);
            expect(region.top).toBeGreaterThanOrEqual(0);
            expect(region.left + region.width).toBeLessThanOrEqual(100 + 1e-9);
            expect(region.top + region.height).toBeLessThanOrEqual(100 + 1e-9);
          }
  });

  it("shows the full screenshot when focusing would gain little", () => {
    // A large element, and a page no wider than the smallest focused area.
    const large = highlightBox(
      { x: 100, y: 100, width: 1500, height: 400 },
      viewport,
    );
    if (large === undefined) throw new Error("box");
    expect(focusRegion(large, viewport)).toBeUndefined();
    const narrow = { width: 600, height: 800 };
    const small = highlightBox({ x: 10, y: 10, width: 50, height: 20 }, narrow);
    if (small === undefined) throw new Error("box");
    expect(focusRegion(small, narrow)).toBeUndefined();
  });
});

describe("focusLayout", () => {
  it("places the image so the region fills the frame and the highlight keeps its place on the image", () => {
    const view = { width: 1000, height: 500 };
    const box = { left: 50, top: 50, width: 5, height: 4 };
    const region = { left: 40, top: 30, width: 60, height: 60 };
    const layout = focusLayout(box, region, view);
    expect(layout.aspectRatio).toBe("60000 / 30000");
    expect(layout.image.width).toBeCloseTo(166.6667, 3);
    expect(layout.image.left).toBeCloseTo(-66.6667, 3);
    expect(layout.image.top).toBeCloseTo(-50, 9);
    // Relative to the image, the drawn highlight is exactly the recorded one.
    const onImage = {
      left:
        ((layout.highlight.left - layout.image.left) / layout.image.width) *
        100,
      width: (layout.highlight.width / layout.image.width) * 100,
    };
    expect(onImage.left).toBeCloseTo(box.left, 9);
    expect(onImage.width).toBeCloseTo(box.width, 9);
  });
});
