import { describe, expect, it } from "vitest";
import { parseServerMessage } from "./protocol.js";

describe("server message parsing", () => {
  const id = "0b9e2c4e-8f1a-4c4b-9a55-5d3e8f7a1c20";
  const recordingId = "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b";
  const run = (fields: object): string =>
    JSON.stringify({ v: 2, type: "run", id, recordingId, args: {}, ...fields });
  it.each([
    ["not json", "malformed"],
    [JSON.stringify({ v: 1, type: "pong" }), "unsupported_version"],
    [JSON.stringify({ v: 3, type: "pong" }), "unsupported_version"],
    [JSON.stringify({ v: 2, type: "pong", extra: 1 }), "malformed"],
    [JSON.stringify({ v: 2, type: "unknown" }), "malformed"],
    // The v1 spike request is gone.
    [
      JSON.stringify({
        v: 2,
        type: "run",
        id,
        tool: "spike_fill_name",
        args: { text: "x" },
      }),
      "malformed",
    ],
    [run({ tool: "evaluate" }), "malformed"],
    [run({ id: "1" }), "malformed"],
    [run({ recordingId: "../etc" }), "malformed"],
    [run({ args: { name: 7 } }), "malformed"],
    [run({ args: ["x"] }), "malformed"],
    [run({ args: { ["x".repeat(65)]: "v" } }), "malformed"],
    ["x".repeat(65 * 1024), "malformed"],
    [42, "malformed"],
  ])("rejects %#", (raw, error) => {
    expect(parseServerMessage(raw)).toEqual({ ok: false, error });
  });

  it("accepts a valid run request and a cancel", () => {
    expect(
      parseServerMessage(run({ args: { customer_name: "FAKE", notes: "" } })),
    ).toEqual({
      ok: true,
      message: {
        v: 2,
        type: "run",
        id,
        recordingId,
        args: { customer_name: "FAKE", notes: "" },
      },
    });
    expect(
      parseServerMessage(JSON.stringify({ v: 2, type: "cancel", id })),
    ).toEqual({ ok: true, message: { v: 2, type: "cancel", id } });
  });
});
