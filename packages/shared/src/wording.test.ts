import { describe, expect, it } from "vitest";
import type { Fingerprint, InputDefinition, Step } from "./recording.js";
import { exampleRecording } from "./test-fixtures.js";
import {
  describeStep,
  displayName,
  shortUrl,
  verificationPhrase,
  verificationText,
  withInputLabels,
} from "./wording.js";

const recording = exampleRecording();
const base = recording.steps[0];
if (base === undefined || base.action.type !== "fill")
  throw new Error("fixture");
const baseTarget = base.action.target;

const target = (
  name: string,
  role: string,
  context: Partial<Fingerprint["context"]> = {},
): Fingerprint => ({
  ...baseTarget,
  role,
  name,
  context: {
    form: null,
    landmark: null,
    section: null,
    container: null,
    ...context,
  },
});

const input = (id: string, label: string): InputDefinition => ({
  id,
  name: "field",
  label,
  multiline: false,
  maxLength: null,
});

const step = (action: Step["action"]): Step => ({ ...base, action });

describe("displayName", () => {
  it("drops trailing label punctuation and whitespace", () => {
    expect(displayName("Customer name:")).toBe("Customer name");
    expect(displayName("E-mail address: ")).toBe("E-mail address");
    expect(displayName("Email *")).toBe("Email");
    expect(displayName("Telephone：")).toBe("Telephone");
  });

  it("keeps inner punctuation and never returns an empty name for punctuation only", () => {
    expect(displayName("Q&A: notes")).toBe("Q&A: notes");
    expect(displayName(":")).toBe(":");
  });
});

describe("describeStep", () => {
  const name = input("in_00000001", "Customer name:");

  it("says a field once when its input is named after it", () => {
    expect(
      describeStep(
        step({
          type: "fill",
          target: target("Customer name:", "textbox"),
          inputId: name.id,
        }),
        [name],
      ),
    ).toBe("Fill in “Customer name”");
  });

  it("keeps the input and the field apart when they differ", () => {
    const term = input("in_00000002", "Search term");
    expect(
      describeStep(
        step({
          type: "fill",
          target: target("Search Wikipedia", "searchbox"),
          inputId: term.id,
        }),
        [term],
      ),
    ).toBe("Type ‹Search term› into “Search Wikipedia”");
  });

  it("names buttons and links with their role", () => {
    expect(
      describeStep(
        step({ type: "click", target: target("Submit order", "button") }),
        [],
      ),
    ).toBe("Click the “Submit order” button");
    expect(
      describeStep(
        step({ type: "click", target: target("Active", "link") }),
        [],
      ),
    ).toBe("Click the “Active” link");
  });

  it("describes an unnamed element by the row it belongs to, as an input reference", () => {
    const todo = input("in_0e001007-b589", "New todo");
    expect(
      describeStep(
        step({
          type: "check",
          control: "checkbox",
          checked: true,
          target: target("", "checkbox", {
            section: "todos",
            container: "{{in_0e001007-b589}}",
          }),
        }),
        [todo],
      ),
    ).toBe("Check the checkbox for ‹New todo›");
  });

  it("falls back to the section, then to “unlabeled”, never to “unnamed”", () => {
    expect(
      describeStep(
        step({
          type: "check",
          control: "radio",
          checked: true,
          target: target("", "radio", { section: "Pizza Size" }),
        }),
        [],
      ),
    ).toBe("Choose the option under “Pizza Size”");
    const unlabeled = [
      step({ type: "click", target: target("", "button") }),
      step({
        type: "check",
        control: "checkbox",
        checked: false,
        target: target("", "checkbox"),
      }),
      step({ type: "press", key: "Enter", target: target("", "textbox") }),
      step({
        type: "select",
        target: target("", "combobox"),
        option: { label: "Large", index: 2 },
      }),
      step({
        type: "fill",
        target: target("", "textbox"),
        inputId: name.id,
      }),
    ].map((entry) => describeStep(entry, [name]));
    expect(unlabeled).toEqual([
      "Click an unlabeled button",
      "Uncheck an unlabeled checkbox",
      "Press Enter in an unlabeled field",
      "Select “Large” in an unlabeled field",
      "Type ‹Customer name› into an unlabeled field",
    ]);
    for (const text of unlabeled) expect(text).not.toMatch(/unnamed/);
  });

  it("never shows a reference id or an unknown input's id", () => {
    const text = describeStep(
      step({
        type: "click",
        target: target("Delete {{in_ffffffff}}", "button"),
      }),
      [],
    );
    expect(text).toBe("Click the “Delete ‹typed text›” button");
    expect(text).not.toContain("in_");
    expect(withInputLabels("/wiki/{{in_00000001}}", [name])).toBe(
      "/wiki/‹Customer name›",
    );
  });
});

describe("verificationPhrase", () => {
  const check = (
    control: "checkbox" | "radio",
    checked: boolean,
  ): Step["action"] => ({
    type: "check",
    target: target("Medium", control),
    control,
    checked,
  });

  it("names a radio button's confirmed state as a chosen option, not a checkbox", () => {
    expect(verificationPhrase("checked", check("radio", true))).toBe(
      "option chosen",
    );
  });

  it("names a checkbox's confirmed state after the recorded direction", () => {
    expect(verificationPhrase("checked", check("checkbox", true))).toBe(
      "checkbox checked",
    );
    expect(verificationPhrase("checked", check("checkbox", false))).toBe(
      "checkbox unchecked",
    );
  });

  it("keeps the generic wording for other kinds and actions", () => {
    expect(verificationPhrase("value", base.action)).toBe(
      "field holds the value",
    );
    expect(
      verificationPhrase("checked", {
        type: "click",
        target: target("Go", "button"),
      }),
    ).toBe("selection state confirmed");
    expect(verificationText.checked).not.toContain("checkbox");
  });
});

describe("shortUrl", () => {
  it("shows host and decoded path so input references can be labelled", () => {
    const term = input("in_00000009", "Article");
    expect(shortUrl("https://en.wikipedia.org/")).toBe("en.wikipedia.org");
    expect(
      withInputLabels(
        shortUrl("https://en.wikipedia.org/wiki/{{in_00000009}}"),
        [term],
      ),
    ).toBe("en.wikipedia.org/wiki/‹Article›");
    expect(shortUrl("not a url")).toBe("not a url");
  });
});
