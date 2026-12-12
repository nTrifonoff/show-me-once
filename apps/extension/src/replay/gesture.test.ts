import { describe, expect, it, vi } from "vitest";
import { gesture, type ActionContext } from "../cdp/input.js";
import type { CdpSession } from "../cdp/session.js";
import { StopError } from "../cdp/stop.js";
import { guarded } from "./executor.js";

/** A session whose input calls are scripted; records what was sent. */
function fakeSession(input: (method: string, params: object) => Promise<void>) {
  const sent: string[] = [];
  const endGesture = vi.fn((_method: string, params: object) => {
    sent.push(`end ${(params as { type: string }).type}`);
    return Promise.resolve();
  });
  const session = {
    input: vi.fn(async (method: string, params: object) => {
      sent.push(`input ${(params as { type: string }).type}`);
      await input(method, params);
    }),
    endGesture,
  } as unknown as CdpSession;
  return { session, sent, endGesture };
}

const context = (session: CdpSession): ActionContext => ({
  session,
  contextId: 1,
  signal: new AbortController().signal,
  deadline: Date.now() + 1000,
  pollIntervalMs: 10,
  platform: "other",
});

const down = { type: "mousePressed" };
const up = { type: "mouseReleased" };

describe("gestures at the production input boundary", () => {
  it("cancellation while the press may have reached the page: the release is still sent and the outcome is unknown", async () => {
    const { session, sent } = fakeSession(() =>
      Promise.reject(
        new StopError("cancelled", "in_flight_unknown", "aborted"),
      ),
    );
    await expect(
      gesture(context(session), "Input.dispatchMouseEvent", down, up),
    ).rejects.toMatchObject({
      reason: "cancelled",
      dispatch: "in_flight_unknown",
    });
    expect(sent).toEqual(["input mousePressed", "end mouseReleased"]);
  });

  it("cancellation before the press was sent: nothing is sent, nothing to release", async () => {
    const { session, sent, endGesture } = fakeSession(() =>
      Promise.reject(new StopError("cancelled", "none", "before send")),
    );
    await expect(
      gesture(context(session), "Input.dispatchMouseEvent", down, up),
    ).rejects.toMatchObject({ reason: "cancelled", dispatch: "none" });
    expect(sent).toEqual(["input mousePressed"]);
    expect(endGesture).not.toHaveBeenCalled();
  });

  it("the foreground is checked before every new input, never before a release", async () => {
    const { session, sent } = fakeSession(() => Promise.resolve());
    let inFront = true;
    const assertForeground = vi.fn(() =>
      inFront
        ? Promise.resolve()
        : Promise.reject(
            new StopError("target_not_foreground", "none", "not in front"),
          ),
    );
    const guardedSession = guarded(session, assertForeground);
    await gesture(
      context(guardedSession),
      "Input.dispatchMouseEvent",
      down,
      up,
    );
    expect(sent).toEqual(["input mousePressed", "end mouseReleased"]);
    expect(assertForeground).toHaveBeenCalledOnce();

    // Focus lost: the next press is refused before anything is sent.
    inFront = false;
    await expect(
      gesture(context(guardedSession), "Input.dispatchMouseEvent", down, up),
    ).rejects.toMatchObject({
      reason: "target_not_foreground",
      dispatch: "none",
    });
    expect(sent).toEqual(["input mousePressed", "end mouseReleased"]);
  });
});
