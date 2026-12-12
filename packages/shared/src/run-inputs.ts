import type { InputDefinition } from "./recording.js";

/**
 * Validation of the values supplied for a run (side panel form now, MCP tool arguments in M3).
 * Values are keyed by input name. Every input must be supplied explicitly; an empty string is a
 * valid value (it clears the field). Nothing here is logged or persisted.
 */

/** Upper bound for one value when the field declares no maxLength. */
export const maxRunValueLength = 10_000;
/** Upper bound for all values of one run together. */
export const maxRunValuesLength = 100_000;

/** Errors of one recording input. Unexpected arguments are reported together, never by name. */
export const runInputErrors = [
  "missing",
  "not_string",
  "too_long",
  "multiline",
  "control_characters",
] as const;
export type RunInputError = (typeof runInputErrors)[number];

export type RunInputValidation =
  | {
      ok: true;
      /** Value by input id. */
      values: ReadonlyMap<string, string>;
    }
  | {
      ok: false;
      /** Error by input name; only names the recording defines. */
      errors: ReadonlyMap<string, RunInputError>;
      /**
       * Arguments the recording does not define were supplied. Their names are caller text and
       * are never repeated (a name could itself be a secret).
       */
      unexpected: boolean;
      /** All values together exceed `maxRunValuesLength`. */
      tooLarge: boolean;
    };

// Tab, line feed and carriage return are allowed (multi-line fields); other control characters are not.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const controlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function inputValueError(
  input: InputDefinition,
  value: unknown,
): RunInputError | undefined {
  if (value === undefined) return "missing";
  if (typeof value !== "string") return "not_string";
  if (value.length > (input.maxLength ?? maxRunValueLength)) return "too_long";
  if (value.length > maxRunValueLength) return "too_long";
  if (controlCharacters.test(value)) return "control_characters";
  if (!input.multiline && /[\r\n]/.test(value)) return "multiline";
  return undefined;
}

export function validateRunInputs(
  inputs: readonly InputDefinition[],
  supplied: unknown,
): RunInputValidation {
  const errors = new Map<string, RunInputError>();
  if (
    typeof supplied !== "object" ||
    supplied === null ||
    Array.isArray(supplied)
  ) {
    for (const input of inputs) errors.set(input.name, "missing");
    return { ok: false, errors, unexpected: false, tooLarge: false };
  }
  const record = supplied as Record<string, unknown>;
  const known = new Set(inputs.map((input) => input.name));
  const unexpected = Object.keys(record).some((name) => !known.has(name));
  const values = new Map<string, string>();
  let total = 0;
  for (const input of inputs) {
    const value = Object.hasOwn(record, input.name)
      ? record[input.name]
      : undefined;
    const error = inputValueError(input, value);
    if (error !== undefined) errors.set(input.name, error);
    else if (typeof value === "string") {
      values.set(input.id, value);
      total += value.length;
    }
  }
  const tooLarge = total > maxRunValuesLength;
  if (errors.size > 0 || unexpected || tooLarge)
    return { ok: false, errors, unexpected, tooLarge };
  return { ok: true, values };
}
