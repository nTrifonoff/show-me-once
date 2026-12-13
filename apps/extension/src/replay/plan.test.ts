import type { Fingerprint, Recording, Step } from "@show-me-once/shared";
import { describe, expect, it } from "vitest";
import { firstRefusal, knownValues, planStep, typedValuesOf } from "./plan.js";

const target: Fingerprint = {
  v: 1,
  tag: "button",
  type: null,
  role: "button",
  name: "Go",
  nameSource: "content",
  attributes: {},
  context: { form: null, landmark: null, section: null, container: null },
  selector: "button",
  evidence: { sameRoleName: 1, sameRoleNameContext: 1, ordinal: 0 },
  frame: "top",
};
const a = "in_00000001";
const b = "in_00000002";
const page = { displayUrl: "https://example.com/", title: null };
const screenshot = { status: "omitted", reason: "not_applicable" } as const;

const step = (
  id: number,
  action: Step["action"],
  effects?: Step["effects"],
): Step => ({
  id: `st_0000000${String(id)}`,
  at: 0,
  page,
  action,
  ...(effects === undefined ? {} : { effects }),
  screenshot,
});

const recordingOf = (steps: Step[]): Recording => ({
  format: "show-me-once/recording",
  schemaVersion: 1,
  id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
  name: "x",
  createdAt: "2026-12-12T10:00:00.000Z",
  recorder: { extensionVersion: "0.1.0" },
  start: { displayUrl: page.displayUrl, url: page.displayUrl, title: null },
  end: { reason: "stopped" },
  inputs: [],
  steps,
});

const scope = {
  tag: "ul",
  role: null,
  id: null,
  testId: null,
  classes: ["todo-list"],
  label: null,
  section: null,
};

describe("planStep", () => {
  it("refuses markers before dispatch", () => {
    const recording = recordingOf([
      step(1, { type: "unsupported", reason: "sensitive_field", label: null }),
    ]);
    expect(planStep(recording, 0, new Map())).toEqual({
      kind: "refuse",
      reason: "unsupported_step",
      detail: { marker: "sensitive_field" },
    });
  });

  it("refuses a click without recorded evidence, and a cleared field alone", () => {
    const recording = recordingOf([
      step(1, { type: "click", target }),
      step(2, { type: "press", target, key: "Enter" }, { fieldCleared: true }),
    ]);
    expect(planStep(recording, 0, new Map())).toMatchObject({
      kind: "refuse",
      reason: "effect_unverifiable",
    });
    expect(planStep(recording, 1, new Map())).toMatchObject({
      kind: "refuse",
      reason: "effect_unverifiable",
      detail: { evidence: "field_cleared" },
    });
  });

  it("plans Enter with appeared text and a cleared field, if the value is not empty", () => {
    const recording = recordingOf([
      step(1, { type: "fill", target, inputId: a }),
      step(
        2,
        { type: "press", target, key: "Enter" },
        { textAppeared: [{ inputId: a, scope }], fieldCleared: true },
      ),
    ]);
    expect(planStep(recording, 1, new Map([[a, "Walk dog"]]))).toMatchObject({
      kind: "press",
      expect: { fieldCleared: true, textAppeared: [{ inputId: a }] },
    });
    expect(planStep(recording, 1, new Map([[a, ""]]))).toMatchObject({
      kind: "refuse",
      detail: { evidence: "text_appeared" },
    });
  });

  it("the run form's warning and the run agree: an Enter whose destination path is the input is refused only while it is empty", () => {
    // The shape of a search recording (fill, Enter, a redirect to /wiki/<term>). The side panel
    // warns with firstRefusal on the form's current values, which start empty; a run (panel or
    // agent) plans each step with planStep on the values it was given.
    const recording = recordingOf([
      step(1, { type: "fill", target, inputId: a }),
      step(
        2,
        { type: "press", target, key: "Enter" },
        {
          navigation: {
            kind: "document",
            displayUrl: `https://w.example/wiki/{{${a}}}`,
            verifyUrl: `https://w.example/wiki/{{${a}}}`,
            inputDependent: true,
          },
          fieldCleared: true,
        },
      ),
    ]);
    const empty = new Map([[a, ""]]);
    const supplied = new Map([[a, "Albert Einstein"]]);
    expect(firstRefusal(recording, empty)).toMatchObject({
      index: 1,
      plan: {
        reason: "effect_unverifiable",
        detail: { evidence: "navigation" },
      },
    });
    expect(planStep(recording, 1, empty)).toEqual(
      firstRefusal(recording, empty)?.plan,
    );
    expect(firstRefusal(recording, supplied)).toBeUndefined();
    expect(planStep(recording, 1, supplied)).toMatchObject({ kind: "press" });
  });

  it("refuses navigation evidence the run values cannot establish", () => {
    const recording = recordingOf([
      step(1, { type: "fill", target, inputId: a }),
      step(2, { type: "fill", target, inputId: b }),
      step(
        3,
        { type: "press", target, key: "Enter" },
        {
          navigation: {
            kind: "document",
            displayUrl: `https://s.example/?q={{${a}}}`,
            verifyUrl: `https://s.example/?q={{${a}}}`,
            inputDependent: true,
          },
        },
      ),
    ]);
    expect(
      planStep(
        recording,
        2,
        new Map([
          [a, "x1"],
          [b, "y2"],
        ]),
      ).kind,
    ).toBe("press");
    expect(
      planStep(
        recording,
        2,
        new Map([
          [a, ""],
          [b, "y"],
        ]),
      ),
    ).toMatchObject({
      reason: "effect_unverifiable",
      detail: { evidence: "navigation" },
    });
    expect(
      planStep(
        recording,
        2,
        new Map([
          [a, "same"],
          [b, "same"],
        ]),
      ),
    ).toMatchObject({ reason: "effect_unverifiable" });
    expect(
      firstRefusal(
        recording,
        new Map([
          [a, ""],
          [b, "y"],
        ]),
      )?.index,
    ).toBe(2);
  });

  it("refuses a navigation recorded without verification evidence, or with none available", () => {
    const navigation = {
      kind: "same_document" as const,
      displayUrl: "https://s.example/orders?status=",
      inputDependent: false,
    };
    for (const effects of [
      { navigation },
      { navigation: { ...navigation, verifyUrl: null } },
    ])
      expect(
        planStep(
          recordingOf([step(1, { type: "click", target }, effects)]),
          0,
          new Map(),
        ),
      ).toMatchObject({
        kind: "refuse",
        reason: "effect_unverifiable",
        detail: { evidence: "navigation" },
      });
    expect(
      planStep(
        recordingOf([
          step(
            1,
            { type: "click", target },
            {
              navigation: {
                ...navigation,
                verifyUrl: "https://s.example/orders?status=open",
              },
            },
          ),
        ]),
        0,
        new Map(),
      ),
    ).toMatchObject({
      kind: "click",
      expect: {
        navigation: {
          kind: "same_document",
          verifyUrl: "https://s.example/orders?status=open",
        },
      },
    });
  });

  it("knows only the values typed up to the step", () => {
    const recording = recordingOf([
      step(1, { type: "fill", target, inputId: a }),
      step(2, { type: "click", target }, { targetRemoved: true }),
      step(3, { type: "fill", target, inputId: b }),
    ]);
    const values = new Map([
      [a, "one"],
      [b, "two"],
    ]);
    expect([...knownValues(recording, values, 1).keys()]).toEqual([a]);
    expect([...knownValues(recording, values, 2).keys()]).toEqual([a, b]);
  });

  it("builds typed values as recording did", () => {
    expect(
      typedValuesOf(
        new Map([
          [a, "same"],
          [b, "same"],
          ["in_00000003", " "],
        ]),
      ),
    ).toEqual([{ value: "same", inputId: null }]);
  });
});
