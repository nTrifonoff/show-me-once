import { describe, expect, it } from "vitest";
import {
  classifyCandidates,
  clippedCenter,
  sameQuads,
  type CandidateInfo,
} from "./target.js";

const ok: CandidateInfo = { visible: true, disabled: false, sensitive: false };

describe("classifyCandidates", () => {
  it("separates identity from interactability", () => {
    expect(classifyCandidates([])).toEqual({
      kind: "wait",
      reason: "target_not_found",
    });
    expect(classifyCandidates([ok])).toEqual({ kind: "ready" });
    expect(classifyCandidates([ok, ok])).toEqual({
      kind: "wait",
      reason: "ambiguous_target",
    });
    // A hidden or disabled duplicate still counts toward ambiguity; it is never silently dropped.
    expect(classifyCandidates([ok, { ...ok, visible: false }])).toEqual({
      kind: "wait",
      reason: "ambiguous_target",
    });
    expect(classifyCandidates([ok, { ...ok, disabled: true }])).toEqual({
      kind: "wait",
      reason: "ambiguous_target",
    });
    expect(classifyCandidates([{ ...ok, visible: false }])).toEqual({
      kind: "wait",
      reason: "target_hidden",
    });
    expect(classifyCandidates([{ ...ok, disabled: true }])).toEqual({
      kind: "wait",
      reason: "target_disabled",
    });
  });

  it("stops immediately on any sensitive identity match", () => {
    expect(classifyCandidates([{ ...ok, sensitive: true }])).toEqual({
      kind: "stop",
      reason: "sensitive_target",
    });
    expect(
      classifyCandidates([ok, { ...ok, sensitive: true, visible: false }]),
    ).toEqual({
      kind: "stop",
      reason: "sensitive_target",
    });
  });
});

describe("geometry", () => {
  const quad = [10, 20, 110, 20, 110, 60, 10, 60];

  it("compares quads within a sub-pixel tolerance", () => {
    expect(sameQuads([quad], [quad.map((v) => v + 0.4)])).toBe(true);
    expect(sameQuads([quad], [quad.map((v) => v + 1)])).toBe(false);
    expect(sameQuads([quad], [quad, quad])).toBe(false);
  });

  it("returns the integer centre of the visible part of the quad", () => {
    const viewport = { width: 1280, height: 720 };
    expect(clippedCenter(quad, viewport)).toEqual({ x: 60, y: 40 });
    // Partly below the viewport: centre of the visible part only.
    expect(
      clippedCenter([10, 700, 110, 700, 110, 760, 10, 760], viewport),
    ).toEqual({ x: 60, y: 710 });
    expect(
      clippedCenter([10, 730, 110, 730, 110, 760, 10, 760], viewport),
    ).toBeUndefined();
    expect(
      clippedCenter([-50, 20, -10, 20, -10, 60, -50, 60], viewport),
    ).toBeUndefined();
  });
});
