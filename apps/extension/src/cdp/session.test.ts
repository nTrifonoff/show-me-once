import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachSession, type DebuggerTransport } from "./session.js";

type DetachListener = (
  source: chrome.debugger.Debuggee,
  reason: string,
) => void;

const never = (): Promise<never> => new Promise<never>(() => undefined);

function fakeTransport(
  respond: (method: string) => Promise<unknown> = () => Promise.resolve({}),
  detachResult: () => Promise<void> = () => Promise.resolve(),
) {
  const listeners = new Set<DetachListener>();
  const sent: string[] = [];
  const detach = vi.fn(detachResult);
  const transport: DebuggerTransport = {
    attach: vi.fn(() => Promise.resolve()),
    detach,
    sendCommand: vi.fn((_target: chrome.debugger.Debuggee, method: string) => {
      sent.push(method);
      return respond(method);
    }),
    onDetach: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  };
  const fireDetach = (reason: string): void => {
    for (const listener of [...listeners]) listener({ tabId: 1 }, reason);
  };
  return { transport, detach, sent, listeners, fireDetach };
}

const options = { commandTimeoutMs: 1000, cleanupTimeoutMs: 200 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("attachSession", () => {
  it("refuses queries and new input after cancellation without contacting Chrome", async () => {
    const fake = fakeTransport();
    const controller = new AbortController();
    const session = await attachSession(1, controller.signal, {
      ...options,
      transport: fake.transport,
    });
    controller.abort();

    await expect(session.query("DOM.getContentQuads")).rejects.toMatchObject({
      reason: "cancelled",
      dispatch: "none",
    });
    await expect(
      session.input("Input.dispatchMouseEvent", { type: "mousePressed" }),
    ).rejects.toMatchObject({
      reason: "cancelled",
      dispatch: "none",
    });
    expect(fake.sent).toEqual([]);

    // Completing an already-started gesture and cleanup are still allowed.
    await session.endGesture("Input.dispatchMouseEvent", {
      type: "mouseReleased",
    });
    expect(await session.cleanup("Runtime.callFunctionOn")).toBe("ok");
    expect(fake.sent).toEqual([
      "Input.dispatchMouseEvent",
      "Runtime.callFunctionOn",
    ]);
    expect(session.commandLog.map((e) => e.outcome)).toEqual([
      "refused",
      "refused",
      "ok",
      "ok",
    ]);
  });

  it("treats a command refused as not attached as a detach: later commands are not sent, detach is skipped", async () => {
    let attached = true;
    const fake = fakeTransport(() =>
      attached
        ? Promise.resolve({})
        : Promise.reject(
            new Error("Debugger is not attached to the tab with id: 1."),
          ),
    );
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });
    attached = false;
    await expect(session.query("DOM.getDocument")).rejects.toMatchObject({
      reason: "debugger_detached",
      dispatch: "none",
    });
    await expect(
      session.input("Input.dispatchMouseEvent", { type: "mousePressed" }),
    ).rejects.toMatchObject({ reason: "debugger_detached", dispatch: "none" });
    expect(fake.sent).toEqual(["DOM.getDocument"]);
    await session.close();
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it("treats a command Chrome dropped because the debugger detached meanwhile as a detach", async () => {
    let attached = true;
    const fake = fakeTransport(() =>
      attached
        ? Promise.resolve({})
        : Promise.reject(new Error("Detached while handling command.")),
    );
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });
    attached = false;
    await expect(
      session.input("Input.dispatchKeyEvent", { type: "keyDown" }),
    ).rejects.toMatchObject({
      reason: "debugger_detached",
      dispatch: "in_flight_unknown",
    });
    await expect(session.query("DOM.getDocument")).rejects.toMatchObject({
      reason: "debugger_detached",
      dispatch: "none",
    });
    expect(fake.sent).toEqual(["Input.dispatchKeyEvent"]);
    await session.close();
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it("times out in-flight commands: queries as cdp_timeout, input as outcome unknown", async () => {
    const fake = fakeTransport(never);
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });

    const query = expect(
      session.query("DOM.getContentQuads"),
    ).rejects.toMatchObject({
      reason: "cdp_timeout",
      dispatch: "none",
    });
    const input = expect(
      session.input("Input.dispatchMouseEvent", { type: "mousePressed" }),
    ).rejects.toMatchObject({
      reason: "dispatch_outcome_unknown",
      dispatch: "in_flight_unknown",
    });
    await vi.advanceTimersByTimeAsync(1000);
    await query;
    await input;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports cancellation during an in-flight input as in_flight_unknown, never as not sent", async () => {
    const fake = fakeTransport(never);
    const controller = new AbortController();
    const session = await attachSession(1, controller.signal, {
      ...options,
      transport: fake.transport,
    });

    const pressed = session.input("Input.dispatchMouseEvent", {
      type: "mousePressed",
    });
    controller.abort();
    await expect(pressed).rejects.toMatchObject({
      reason: "cancelled",
      dispatch: "in_flight_unknown",
    });
    expect(fake.sent).toEqual(["Input.dispatchMouseEvent"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects pending and later commands after Chrome detaches, and skips Chrome-side cleanup", async () => {
    const fake = fakeTransport(never);
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });

    const pending = session.query("Runtime.callFunctionOn");
    fake.fireDetach("target_closed");
    await expect(pending).rejects.toMatchObject({
      reason: "debugger_detached",
      detail: "target_closed",
    });
    await expect(session.query("Page.getLayoutMetrics")).rejects.toMatchObject({
      reason: "debugger_detached",
    });

    expect(await session.close()).toEqual({
      objectGroupRelease: "skipped_detached",
      detach: "skipped_detached",
      detachReason: "target_closed",
      pendingCommandsAtClose: 0,
    });
    expect(fake.detach).not.toHaveBeenCalled();
    expect(fake.listeners.size).toBe(0);
  });

  it("bounds cleanup when Chrome never answers, still detaches, and releases local resources", async () => {
    const fake = fakeTransport(never, never);
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });

    const closing = session.close();
    expect(session.close()).toBe(closing); // idempotent
    await vi.advanceTimersByTimeAsync(200 + 200);
    expect(await closing).toEqual({
      objectGroupRelease: "timeout",
      detach: "timeout",
      pendingCommandsAtClose: 0,
    });
    expect(fake.detach).toHaveBeenCalledTimes(1);
    expect(fake.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(session.query("Page.getLayoutMetrics")).rejects.toMatchObject({
      reason: "debugger_detached",
    });
  });

  it("detaches a timed-out attach only after it completes late, without waiting for it", async () => {
    const fake = fakeTransport();
    let completeAttach: (() => void) | undefined;
    fake.transport.attach = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          completeAttach = resolve;
        }),
    );
    const attaching = expect(
      attachSession(1, new AbortController().signal, {
        ...options,
        transport: fake.transport,
      }),
    ).rejects.toMatchObject({
      reason: "attach_failed",
      detail: expect.stringContaining("attach timed out") as unknown,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await attaching;
    // Not detached while the attach is still pending: that detach would fail and orphan the session.
    expect(fake.detach).not.toHaveBeenCalled();
    expect(fake.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    completeAttach?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it("does not detach when a timed-out attach later fails", async () => {
    const fake = fakeTransport();
    let failAttach: (() => void) | undefined;
    fake.transport.attach = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          failAttach = () => {
            reject(new Error("Another debugger is already attached"));
          };
        }),
    );
    const attaching = expect(
      attachSession(1, new AbortController().signal, {
        ...options,
        transport: fake.transport,
      }),
    ).rejects.toMatchObject({ reason: "attach_failed" });
    await vi.advanceTimersByTimeAsync(1000);
    await attaching;
    failAttach?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it("removes its detach listener when attach fails", async () => {
    const fake = fakeTransport();
    fake.transport.attach = vi.fn(() =>
      Promise.reject(new Error("Cannot access a chrome:// URL")),
    );
    await expect(
      attachSession(1, new AbortController().signal, {
        ...options,
        transport: fake.transport,
      }),
    ).rejects.toMatchObject({
      reason: "attach_failed",
    });
    expect(fake.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs methods and input event types only, never parameters", async () => {
    const fake = fakeTransport();
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });
    await session.input("Input.insertText", { text: "FAKE-secret" });
    await session.input("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Q",
      text: "Q",
    });

    expect(session.commandLog).toEqual([
      expect.objectContaining({
        method: "Input.insertText",
        kind: "input",
        outcome: "ok",
      }),
      expect.objectContaining({
        method: "Input.dispatchKeyEvent",
        label: "keyDown",
        outcome: "ok",
      }),
    ]);
    expect(JSON.stringify(session.commandLog)).not.toMatch(/FAKE-secret|"Q"/);
  });

  it("records when each command was sent and how long a timed-out input was awaited", async () => {
    const fake = fakeTransport((method) =>
      method === "Input.insertText" ? never() : Promise.resolve({}),
    );
    const session = await attachSession(1, new AbortController().signal, {
      ...options,
      transport: fake.transport,
    });
    await vi.advanceTimersByTimeAsync(250);
    await session.query("Runtime.callFunctionOn");
    const pending = session.input("Input.insertText", { text: "FAKE" });
    const stopped = expect(pending).rejects.toMatchObject({
      reason: "dispatch_outcome_unknown",
      dispatch: "in_flight_unknown",
    });
    await vi.advanceTimersByTimeAsync(options.commandTimeoutMs);
    await stopped;

    expect(session.commandLog).toEqual([
      expect.objectContaining({ outcome: "ok", startMs: 250 }),
      expect.objectContaining({
        method: "Input.insertText",
        outcome: "timeout",
        startMs: 250,
        ms: options.commandTimeoutMs,
      }),
    ]);
  });
});
