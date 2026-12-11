import { describe, expect, it } from "vitest";
import { createRunGate } from "./run-gate.js";

describe("run gate", () => {
  it("rejects a second run while one is active, without starting it", async () => {
    const gate = createRunGate<string>();
    let release = (): void => undefined;
    const first = gate.run(
      "first",
      () =>
        new Promise<string>((resolve) => {
          release = () => {
            resolve("done");
          };
        }),
    );
    let secondStarted = false;
    expect(
      await gate.run("second", () => {
        secondStarted = true;
        return Promise.resolve("never");
      }),
    ).toBeUndefined();
    expect(secondStarted).toBe(false);
    release();
    expect(await first).toBe("done");
    expect(gate.active()).toBeUndefined();
  });

  it("an external abort reaches the task, but the gate is held until the task has finished cleanup", async () => {
    const gate = createRunGate<string>();
    const external = new AbortController();
    let finishCleanup = (): void => undefined;
    const run = gate.run(
      "agent",
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            finishCleanup = () => {
              resolve("stopped after cleanup");
            };
          });
        }),
      external.signal,
    );
    external.abort();
    await Promise.resolve();
    expect(gate.active()).toBe("agent");
    expect(await gate.run("other", () => Promise.resolve(1))).toBeUndefined();
    finishCleanup();
    expect(await run).toBe("stopped after cleanup");
    expect(gate.active()).toBeUndefined();
    expect(await gate.run("other", () => Promise.resolve(1))).toBe(1);
  });

  it("a signal aborted before the run starts the task already aborted", async () => {
    const gate = createRunGate<string>();
    const external = new AbortController();
    external.abort();
    expect(
      await gate.run(
        "x",
        (signal) => Promise.resolve(signal.aborted),
        external.signal,
      ),
    ).toBe(true);
  });
});
