import { describe, expect, it } from "vitest";
import { toolNameFor } from "./bridge.js";

describe("tool names", () => {
  const a = "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b";
  const b = "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6c";

  it("are deterministic, readable and unique per recording, whatever the other recordings are", () => {
    expect(toolNameFor(a, "Place order")).toBe(
      "place_order_3b0e5d0c58f44c1e9b7a1d2c3e4f5a6b",
    );
    expect(toolNameFor(a, "Place order")).toBe(toolNameFor(a, "Place order"));
    // Same name, ids that share a long prefix: still different.
    expect(toolNameFor(a, "Same")).not.toBe(toolNameFor(b, "Same"));
  });

  it("stay within the client's limits for any name", () => {
    for (const name of [
      "Search Wikipedia for an article and open the first result",
      "Поиск",
      "  !!!  ",
      "Café crème",
      "123 go",
      "a__b",
    ]) {
      const tool = toolNameFor(a.toUpperCase(), name);
      expect(tool).toMatch(/^[a-z0-9_]{1,45}$/);
      // Prefixed as a client shows it: mcp__show-me-once__<tool>, at most 64.
      expect(`mcp__show-me-once__${tool}`.length).toBeLessThanOrEqual(64);
    }
    expect(toolNameFor(a, "Поиск")).toBe(`recording_${a.replaceAll("-", "")}`);
    expect(toolNameFor(a, "Café crème")).toBe(
      `cafe_creme_${a.replaceAll("-", "")}`,
    );
  });
});
