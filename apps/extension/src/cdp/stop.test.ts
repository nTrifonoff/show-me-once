import { describe, expect, it, vi } from "vitest";
import { StopError, delay, escalate } from "./stop.js";

describe("escalate", () => {
  it("raises but never lowers what is known to have been sent", () => {
    expect(
      escalate(new StopError("target_moving"), "preparatory"),
    ).toMatchObject({ dispatch: "preparatory" });
    expect(
      escalate(
        new StopError("effect_not_verified", "dispatched"),
        "preparatory",
      ),
    ).toMatchObject({
      dispatch: "dispatched",
    });
    expect(
      escalate(new StopError("cancelled", "in_flight_unknown"), "dispatched"),
    ).toMatchObject({
      dispatch: "in_flight_unknown",
    });
    const other = new Error("bug");
    expect(escalate(other, "dispatched")).toBe(other);
  });
});

describe("delay", () => {
  it("rejects as cancelled and clears its timer when aborted", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const waiting = delay(10_000, controller.signal);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ reason: "cancelled" });
      expect(vi.getTimerCount()).toBe(0);
      await expect(delay(1, controller.signal)).rejects.toMatchObject({
        reason: "cancelled",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
