import { describe, expect, it } from "vitest";
import { planSelectKeys, type SelectState } from "./input.js";

const option = (label: string, disabled = false) => ({ label, disabled });

// Mirrors the fixture's Region select: a duplicate label and an option in a disabled optgroup.
const region: SelectState = {
  selectedIndex: 0,
  options: [
    option("Choose"),
    option("North"),
    option("Central", true), // inside <optgroup disabled>
    option("South"),
    option("North"),
  ],
};

describe("planSelectKeys", () => {
  it("stops on a duplicate label instead of choosing the first match", () => {
    expect(() => planSelectKeys(region, "North")).toThrow(
      expect.objectContaining({
        reason: "ambiguous_target",
        detail: "2 options share the label",
      }),
    );
  });

  it("treats an option in a disabled optgroup as disabled", () => {
    expect(() => planSelectKeys(region, "Central")).toThrow(
      expect.objectContaining({
        reason: "target_disabled",
      }),
    );
  });

  it("does not count disabled options as arrow presses", () => {
    expect(planSelectKeys(region, "South")).toEqual({
      targetIndex: 3,
      presses: 2,
      key: "ArrowDown",
    });
    // South → (Central skipped) → North → Choose
    expect(planSelectKeys({ ...region, selectedIndex: 3 }, "Choose")).toEqual({
      targetIndex: 0,
      presses: 2,
      key: "ArrowUp",
    });
  });

  it("needs no presses when the option is already selected", () => {
    expect(planSelectKeys({ ...region, selectedIndex: 3 }, "South")).toEqual({
      targetIndex: 3,
      presses: 0,
      key: "ArrowUp",
    });
  });

  it("stops when the option does not exist", () => {
    expect(() => planSelectKeys(region, "West")).toThrow(
      expect.objectContaining({
        reason: "target_not_found",
      }),
    );
  });
});
