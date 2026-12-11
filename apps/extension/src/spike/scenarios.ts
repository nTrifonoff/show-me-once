// M0 spike only: fixed scenarios against tests/fixtures/cdp-spike.html. Not part of the product.
import type { TextMethod } from "../cdp/input.js";
import type { RunOptions, Step } from "../cdp/run.js";
import type { Locator } from "../cdp/target.js";

export interface Scenario {
  id: string;
  description: string;
  /** Query string the fixture tab must be opened with. */
  fixtureQuery: string;
  steps: Step[];
  options?: Partial<
    Pick<RunOptions, "stepTimeoutMs" | "commandTimeoutMs" | "cleanupTimeoutMs">
  >;
}

const button = (name: string): Locator => ({ selector: "button", name });
const input = (name: string): Locator => ({ selector: "input", name });
const clickStep = (name: string, counter?: string): Step =>
  counter === undefined
    ? { action: "click", target: button(name) }
    : {
        action: "click",
        target: button(name),
        expect: { selector: counter, property: "textContent", equals: "1" },
      };
const short = { stepTimeoutMs: 1500 };

/** Replace the Name field and verify the page echoes it. Shared by the replace-text scenario and the M0b agent tool. */
export const fillNameSteps = (text: string): Step[] => [
  {
    action: "replaceText",
    target: input("Name"),
    text,
    expect: { selector: "#name-echo", property: "textContent", equals: text },
  },
];

/** Unicode comparison inputs. Values are fake test strings. */
export const unicodeSamples: Record<string, string> = {
  ascii: "Hello World 123",
  whitespace: "  leading, double  spaces, trailing  ",
  punctuation: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
  accented: "café Ñandú Zoë straße é",
  nonBmp: "😀 𝔘𝔫𝔦 👍🏽",
};
const textMethods: readonly TextMethod[] = ["insertText", "keyEvents"];

const unicodeScenarios: Scenario[] = Object.entries(unicodeSamples).flatMap(
  ([sample, text]) =>
    textMethods.map((method) => ({
      id: `unicode-${sample}-${method}`,
      description: `Type the ${sample} sample with ${method}`,
      fixtureQuery: "",
      steps: [
        {
          action: "replaceText",
          target: input("Unicode"),
          text,
          method,
          expect: { selector: "#unicode", property: "value", equals: text },
        } satisfies Step,
      ],
      options: short,
    })),
);

export const scenarios: readonly Scenario[] = [
  {
    id: "click-increment",
    description:
      "Scroll to a below-the-fold button, click once, verify counter",
    fixtureQuery: "",
    steps: [clickStep("Increment", "#counter")],
  },
  {
    id: "click-repeat",
    description: "Click Increment once (delivery verified; for repeated runs)",
    fixtureQuery: "",
    steps: [clickStep("Increment")],
  },
  {
    id: "click-nested",
    description:
      "Click a target inside a nested container scrolled on both axes",
    fixtureQuery: "",
    steps: [clickStep("Nested target", "#nested-counter")],
  },
  {
    id: "click-far-right",
    description: "Click a target that requires horizontal page scrolling",
    fixtureQuery: "wide=1",
    steps: [clickStep("Far right", "#wide-counter")],
  },
  {
    id: "replace-text",
    description: "Replace a prefilled value via Input.insertText",
    fixtureQuery: "",
    steps: fillNameSteps("Ada Lovelace"),
  },
  {
    id: "clear-text",
    description: "Replace a prefilled value with the empty string",
    fixtureQuery: "",
    steps: [
      {
        action: "replaceText",
        target: input("Name"),
        text: "",
        expect: { selector: "#name-echo", property: "textContent", equals: "" },
      },
    ],
  },
  ...unicodeScenarios,
  {
    id: "checkbox-toggle",
    description: "Check, then uncheck, a native checkbox",
    fixtureQuery: "",
    steps: [
      {
        action: "setChecked",
        target: input("Subscribe"),
        checked: true,
        expect: { selector: "#subscribe", property: "checked", equals: true },
      },
      {
        action: "setChecked",
        target: input("Subscribe"),
        checked: false,
        expect: { selector: "#subscribe", property: "checked", equals: false },
      },
    ],
  },
  {
    id: "checkbox-already",
    description: "Request the state the checkbox already has: no action input",
    fixtureQuery: "",
    steps: [
      { action: "setChecked", target: input("Subscribe"), checked: false },
    ],
  },
  {
    id: "select-option",
    description: "Native select: France (skips disabled option), then Bulgaria",
    fixtureQuery: "",
    steps: [
      {
        action: "selectOption",
        target: { selector: "select", name: "Country" },
        optionLabel: "France",
        expect: { selector: "#country", property: "value", equals: "fr" },
      },
      {
        action: "selectOption",
        target: { selector: "select", name: "Country" },
        optionLabel: "Bulgaria",
        expect: { selector: "#country", property: "value", equals: "bg" },
      },
    ],
  },
  {
    id: "select-disabled-option",
    description: "Native select: a disabled option stops instead of guessing",
    fixtureQuery: "",
    steps: [
      {
        action: "selectOption",
        target: { selector: "select", name: "Country" },
        optionLabel: "Germany",
      },
    ],
  },
  ...(
    [
      [
        "select-duplicate-label",
        "North",
        "a duplicate label stops as ambiguous",
      ],
      [
        "select-disabled-group",
        "Central",
        "an option in a disabled optgroup stops",
      ],
      ["select-across-disabled-group", "South", "skips a disabled optgroup"],
    ] as const
  ).map(([id, optionLabel, description]): Scenario => ({
    id,
    description: `Native select: ${description}`,
    fixtureQuery: "",
    steps: [
      {
        action: "selectOption",
        target: { selector: "select", name: "Region" },
        optionLabel,
      },
    ],
  })),
  {
    id: "focus-stolen",
    description: "Page moves focus away after select-all: no text is entered",
    fixtureQuery: "steal=focus",
    steps: [
      { action: "replaceText", target: input("Name"), text: "Ada Lovelace" },
    ],
  },
  {
    id: "became-sensitive",
    description: "Field turns into a password after select-all: no text",
    fixtureQuery: "steal=password",
    steps: [
      { action: "replaceText", target: input("Name"), text: "FAKE-pw-2" },
    ],
  },
  {
    id: "delayed-target",
    description: "Target appears after 800 ms",
    fixtureQuery: "delay=800",
    steps: [clickStep("Delayed action", "#counter")],
  },
  {
    id: "missing-target",
    description: "Target never appears: stop at the deadline",
    fixtureQuery: "",
    steps: [clickStep("Delayed action")],
    options: short,
  },
  {
    id: "wait-for-cancel",
    description: "Waits for a target that never appears (cancel/close the tab)",
    fixtureQuery: "",
    steps: [clickStep("Delayed action"), clickStep("Increment")],
    options: { stepTimeoutMs: 20000 },
  },
  {
    id: "replace-hover-once",
    description: "Target replaced by the hover; re-resolved before the press",
    fixtureQuery: "replace=hover-once",
    steps: [clickStep("Replaceable", "#replace-counter")],
  },
  {
    id: "replace-hover-always",
    description: "Target replaced on every hover: stop without pressing",
    fixtureQuery: "replace=hover-always",
    steps: [clickStep("Replaceable")],
    options: short,
  },
  {
    id: "replace-on-press",
    description: "Target replaced on pointerdown (residual race): detected",
    fixtureQuery: "replace=press",
    steps: [clickStep("Replaceable")],
  },
  {
    id: "moving-target",
    description: "Continuously moving target: stop without pressing",
    fixtureQuery: "move=1",
    steps: [clickStep("Moving")],
    options: short,
  },
  {
    id: "ambiguous-target",
    description: "Two 'Delete' buttons, one hidden: ambiguous, not narrowed",
    fixtureQuery: "",
    steps: [clickStep("Delete")],
    options: short,
  },
  {
    id: "disabled-target",
    description: "Disabled button: stop at the deadline",
    fixtureQuery: "",
    steps: [clickStep("Disabled")],
    options: short,
  },
  {
    id: "obstructed-target",
    description: "Button covered by an overlay: stop at the deadline",
    fixtureQuery: "",
    steps: [clickStep("Covered")],
    options: short,
  },
  {
    id: "sensitive-password",
    description: "Password field: stop before any input",
    fixtureQuery: "",
    steps: [
      { action: "replaceText", target: input("Password"), text: "FAKE-pw-1" },
    ],
  },
  {
    id: "sensitive-otp",
    description: "One-time-code field: stop before any input",
    fixtureQuery: "",
    steps: [
      {
        action: "replaceText",
        target: input("One-time code"),
        text: "FAKE-000000",
      },
    ],
  },
  {
    id: "freeze-timeout",
    description: "Click handler blocks 3 s; 1 s command timeout; no retry",
    fixtureQuery: "freeze=3000",
    steps: [clickStep("Freeze"), clickStep("Increment")],
    options: { commandTimeoutMs: 1000 },
  },
  {
    id: "cancel-during-press",
    description: "mousedown blocks 3 s; cancel while the press is in flight",
    fixtureQuery: "freeze=3000&freezeOn=mousedown",
    steps: [clickStep("Freeze"), clickStep("Increment")],
    options: { commandTimeoutMs: 8000 },
  },
];

export function findScenario(id: string): Scenario | undefined {
  return scenarios.find((scenario) => scenario.id === id);
}
