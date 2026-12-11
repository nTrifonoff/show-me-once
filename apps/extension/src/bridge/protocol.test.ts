import { describe, expect, it } from "vitest";
import type { RunResult } from "../cdp/run.js";
import { parseServerMessage, toAgentResult } from "./protocol.js";

describe("agent result allowlist", () => {
  it("drops details, raw errors, command logs, evidence and cleanup", () => {
    const stopped: RunResult = {
      status: "stopped",
      steps: [
        {
          index: 0,
          action: "replaceText",
          status: "passed",
          evidence: {
            delivery: [{ type: "input", trusted: true, onTarget: true }],
          },
        },
        {
          index: 1,
          action: "replaceText",
          status: "stopped",
          reason: "attach_failed",
          dispatch: "none",
          detail: "Cannot access a chrome:// URL FAKE-page-data",
        },
      ],
      stop: {
        stepIndex: 1,
        reason: "attach_failed",
        dispatch: "none",
        detail: "Cannot access a chrome:// URL FAKE-page-data",
      },
      commandLog: [
        {
          method: "Input.insertText",
          kind: "input",
          outcome: "ok",
          ms: 1,
          startMs: 3,
        },
      ],
      cleanup: {
        objectGroupRelease: "ok",
        detach: "ok",
        pendingCommandsAtClose: 0,
      },
      durationMs: 12,
    };
    expect(toAgentResult(stopped)).toEqual({
      status: "stopped",
      steps: [
        { index: 0, action: "replaceText", status: "passed" },
        {
          index: 1,
          action: "replaceText",
          status: "stopped",
          reason: "attach_failed",
          dispatch: "none",
        },
      ],
      stop: { stepIndex: 1, reason: "attach_failed", dispatch: "none" },
      durationMs: 12,
    });

    const failed = toAgentResult({
      status: "failed",
      steps: [],
      error: "TypeError: FAKE-raw-exception",
      commandLog: [],
      durationMs: 3,
    });
    expect(failed).toEqual({
      status: "failed",
      steps: [],
      failure: "internal_error",
      durationMs: 3,
    });
    expect(JSON.stringify([toAgentResult(stopped), failed])).not.toMatch(
      /FAKE|Input\.|delivery|detail|TypeError|commandLog|cleanup/,
    );
  });
});

describe("server message parsing", () => {
  const id = "0b9e2c4e-8f1a-4c4b-9a55-5d3e8f7a1c20";
  it.each([
    ["not json", "malformed"],
    [JSON.stringify({ v: 2, type: "pong" }), "unsupported_version"],
    [JSON.stringify({ v: 1, type: "pong", extra: 1 }), "malformed"],
    [JSON.stringify({ v: 1, type: "unknown" }), "malformed"],
    [
      JSON.stringify({
        v: 1,
        type: "run",
        id,
        tool: "evaluate",
        args: { text: "x" },
      }),
      "malformed",
    ],
    [
      JSON.stringify({
        v: 1,
        type: "run",
        id,
        tool: "spike_fill_name",
        args: { text: "x".repeat(1001) },
      }),
      "malformed",
    ],
    [
      JSON.stringify({
        v: 1,
        type: "run",
        id: "1",
        tool: "spike_fill_name",
        args: { text: "x" },
      }),
      "malformed",
    ],
    ["x".repeat(65 * 1024), "malformed"],
  ])("rejects %#", (raw, error) => {
    expect(parseServerMessage(raw)).toEqual({ ok: false, error });
  });

  it("accepts a valid run request", () => {
    expect(
      parseServerMessage(
        JSON.stringify({
          v: 1,
          type: "run",
          id,
          tool: "spike_fill_name",
          args: { text: "FAKE" },
        }),
      ),
    ).toEqual({ ok: true, message: { type: "run", id, text: "FAKE" } });
  });
});
