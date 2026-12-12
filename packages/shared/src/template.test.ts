import { describe, expect, it } from "vitest";
import { matchTemplate } from "./template.js";
import { inputReference } from "./typed.js";

const a = "in_00000001";
const b = "in_00000002";

describe("matchTemplate", () => {
  it("compares literal text exactly", () => {
    expect(matchTemplate("Delete", "Delete", new Map())).toBe("match");
    expect(matchTemplate("Delete", "delete", new Map())).toBe("mismatch");
    expect(matchTemplate("Delete", "Delete all", new Map())).toBe("mismatch");
  });

  it("expands a reference with the run value, case-insensitively", () => {
    const values = new Map([[a, "Buy milk"]]);
    expect(
      matchTemplate(`Delete ${inputReference(a)}`, "Delete buy MILK", values),
    ).toBe("match");
    expect(
      matchTemplate(`Delete ${inputReference(a)}`, "Delete Buy bread", values),
    ).toBe("mismatch");
    expect(matchTemplate(inputReference(a), "Buy milk now", values)).toBe(
      "mismatch",
    );
  });

  it("tells two items apart by their run values, and not when the values are equal", () => {
    const distinct = new Map([
      [a, "Walk dog"],
      [b, "Feed cat"],
    ]);
    expect(matchTemplate(inputReference(a), "Walk dog", distinct)).toBe(
      "match",
    );
    expect(matchTemplate(inputReference(a), "Feed cat", distinct)).toBe(
      "mismatch",
    );
    const same = new Map([
      [a, "Walk dog"],
      [b, "Walk dog"],
    ]);
    expect(matchTemplate(inputReference(a), "Walk dog", same)).toBe("match");
  });

  it("never treats a missing or empty value as a wildcard", () => {
    expect(matchTemplate(inputReference(a), "", new Map([[a, ""]]))).toBe(
      "mismatch",
    );
    expect(matchTemplate(`x ${inputReference(a)}`, "x", new Map())).toBe(
      "mismatch",
    );
    expect(
      matchTemplate(`x ${inputReference(a)}`, "x ", new Map([[a, " "]])),
    ).toBe("mismatch");
  });

  it("matches short values only as whole tokens", () => {
    const values = new Map([[a, "Q7"]]);
    expect(matchTemplate(`Item ${inputReference(a)}`, "Item Q7", values)).toBe(
      "match",
    );
    expect(matchTemplate(`Item${inputReference(a)}`, "ItemQ7", values)).toBe(
      "mismatch",
    );
  });

  it("reports [typed] as unknown rather than evidence", () => {
    expect(matchTemplate("Hello [typed]", "Hello Ada", new Map())).toBe(
      "unknown",
    );
  });

  it("cannot be forged by page text", () => {
    expect(
      matchTemplate(inputReference(a), inputReference(a), new Map([[a, "x"]])),
    ).toBe("mismatch");
  });

  it("matches a clipped template as a prefix", () => {
    expect(
      matchTemplate("Long text…", "Long text that goes on", new Map(), {
        prefix: true,
      }),
    ).toBe("match");
  });
});
