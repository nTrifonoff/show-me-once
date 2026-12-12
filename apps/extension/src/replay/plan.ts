import {
  destinationVerifiable,
  typedPlaceholder,
  valueForms,
  type Effects,
  type Fingerprint,
  type Recording,
  type Step,
  type StopDetail,
  type TypedValue,
} from "@show-me-once/shared";

/**
 * What replay does for one recorded step and how it establishes that the step worked, decided
 * before anything is sent. A step whose success could not be established is refused here, before
 * dispatch, rather than performed and reported as unknown.
 */

/** Recorded effects that replay must observe again after the action. */
export interface Expectation {
  /** `verifyUrl`: the recorded verification form; null when the recording holds none. */
  navigation?: {
    kind: NonNullable<Effects["navigation"]>["kind"];
    verifyUrl: string | null;
  };
  stateChanges?: NonNullable<Effects["stateChanges"]>;
  targetRemoved?: true;
  textAppeared?: NonNullable<Effects["textAppeared"]>;
  fieldCleared?: true;
}

export type StepPlan =
  | {
      kind: "refuse";
      reason: "unsupported_step" | "effect_unverifiable";
      detail: StopDetail;
    }
  | { kind: "fill"; target: Fingerprint; inputId: string; expect: Expectation }
  | { kind: "select"; target: Fingerprint; label: string; expect: Expectation }
  | {
      kind: "check";
      target: Fingerprint;
      checked: boolean;
      expect: Expectation;
    }
  | { kind: "click" | "press"; target: Fingerprint; expect: Expectation }
  | { kind: "navigate"; url: string };

/**
 * Values of the inputs filled at or before `stepIndex`: recording could only have screened page
 * text with those, so replay compares with exactly those.
 */
export function knownValues(
  recording: Recording,
  values: ReadonlyMap<string, string>,
  stepIndex: number,
): Map<string, string> {
  const known = new Map<string, string>();
  recording.steps.slice(0, stepIndex + 1).forEach((step) => {
    if (step.action.type !== "fill") return;
    const value = values.get(step.action.inputId);
    if (value !== undefined) known.set(step.action.inputId, value);
  });
  return known;
}

/** As recording built them: empty values skipped, a value shared by inputs attributed to none. */
export function typedValuesOf(
  values: ReadonlyMap<string, string>,
): TypedValue[] {
  const owners = new Map<string, Set<string>>();
  for (const [inputId, value] of values) {
    if (value.trim() === "") continue;
    const set = owners.get(value) ?? new Set<string>();
    set.add(inputId);
    owners.set(value, set);
  }
  return [...owners].map(([value, set]) => {
    const [only] = set;
    return {
      value,
      inputId: set.size === 1 && only !== undefined ? only : null,
    };
  });
}

function expectationOf(effects: Effects | undefined): Expectation {
  const expect: Expectation = {};
  if (effects === undefined) return expect;
  if (effects.navigation !== undefined)
    expect.navigation = {
      kind: effects.navigation.kind,
      // Absent in recordings made before it existed: their display form blanks query values,
      // which cannot tell destinations apart, so such a navigation is unverifiable.
      verifyUrl: effects.navigation.verifyUrl ?? null,
    };
  if (effects.stateChanges !== undefined && effects.stateChanges.length > 0)
    expect.stateChanges = effects.stateChanges;
  if (effects.targetRemoved === true) expect.targetRemoved = true;
  if (effects.textAppeared !== undefined)
    expect.textAppeared = effects.textAppeared;
  if (effects.fieldCleared === true) expect.fieldCleared = true;
  return expect;
}

const unverifiable = (detail: StopDetail): StepPlan => ({
  kind: "refuse",
  reason: "effect_unverifiable",
  detail,
});

/** Undefined when every recorded effect can be checked with these values. */
function uncheckable(
  expect: Expectation,
  known: ReadonlyMap<string, string>,
): StepPlan | undefined {
  if (
    expect.navigation !== undefined &&
    (expect.navigation.verifyUrl === null ||
      !destinationVerifiable(expect.navigation.verifyUrl, known))
  )
    return unverifiable({ evidence: "navigation" });
  for (const entry of expect.textAppeared ?? []) {
    const value = known.get(entry.inputId);
    if (value === undefined || valueForms(value).length === 0)
      return unverifiable({ evidence: "text_appeared" });
  }
  return undefined;
}

/** Evidence that the action itself succeeded. A cleared field alone does not show that. */
function hasPrimaryEvidence(expect: Expectation): boolean {
  return (
    expect.navigation !== undefined ||
    expect.stateChanges !== undefined ||
    expect.targetRemoved === true ||
    expect.textAppeared !== undefined
  );
}

export function planStep(
  recording: Recording,
  stepIndex: number,
  values: ReadonlyMap<string, string>,
): StepPlan {
  const step: Step | undefined = recording.steps[stepIndex];
  if (step === undefined)
    return { kind: "refuse", reason: "unsupported_step", detail: {} };
  const { action } = step;
  const known = knownValues(recording, values, stepIndex);
  const expect = expectationOf(step.effects);
  const refused = uncheckable(expect, known);
  switch (action.type) {
    case "unsupported":
      return {
        kind: "refuse",
        reason: "unsupported_step",
        detail: { marker: action.reason },
      };
    case "navigate":
      return { kind: "navigate", url: action.url };
    case "fill":
      return (
        refused ?? {
          kind: "fill",
          target: action.target,
          inputId: action.inputId,
          expect,
        }
      );
    case "select":
      if (action.option.label.includes(typedPlaceholder))
        return unverifiable({ evidence: "selected" });
      return (
        refused ?? {
          kind: "select",
          target: action.target,
          label: action.option.label,
          expect,
        }
      );
    case "check":
      return (
        refused ?? {
          kind: "check",
          target: action.target,
          checked: action.checked,
          expect,
        }
      );
    case "click":
    case "press":
      if (!hasPrimaryEvidence(expect))
        return unverifiable(
          expect.fieldCleared === true ? { evidence: "field_cleared" } : {},
        );
      return refused ?? { kind: action.type, target: action.target, expect };
    default:
      return assertNever(action);
  }
}

/** The first step a run with these values would refuse (shown before the run starts). */
export function firstRefusal(
  recording: Recording,
  values: ReadonlyMap<string, string>,
): { index: number; plan: Extract<StepPlan, { kind: "refuse" }> } | undefined {
  for (let index = 0; index < recording.steps.length; index += 1) {
    const plan = planStep(recording, index, values);
    if (plan.kind === "refuse") return { index, plan };
  }
  return undefined;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled action: ${JSON.stringify(value)}`);
}
