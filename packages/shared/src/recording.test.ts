import { describe, expect, it } from "vitest";
import {
  parseRecording,
  recordingSchema,
  type Fingerprint,
  type Recording,
} from "./recording.js";

const target = (name: string): Fingerprint => ({
  v: 1,
  tag: "input",
  type: "text",
  role: "textbox",
  name,
  nameSource: "label",
  attributes: { name: "custname" },
  context: {
    form: { id: null, name: null, label: null },
    landmark: null,
    section: "Customer",
    container: null,
  },
  selector: 'input[name="custname"]',
  evidence: { sameRoleName: 1, sameRoleNameContext: 1, ordinal: 0 },
  frame: "top",
});

const page = { displayUrl: "https://example.com/form", title: "Form" };

function example(): Recording {
  return {
    format: "show-me-once/recording",
    schemaVersion: 1,
    id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
    name: "Order a pizza",
    createdAt: "2026-12-12T10:15:02.120Z",
    recorder: { extensionVersion: "0.1.0" },
    start: {
      displayUrl: "https://example.com/form",
      url: "https://example.com/form",
      title: "Form",
    },
    end: { reason: "stopped" },
    inputs: [
      {
        id: "in_5c1a0000",
        name: "customer_name",
        label: "Customer name",
        multiline: false,
        maxLength: null,
      },
    ],
    steps: [
      {
        id: "st_00000001",
        at: 2140,
        page,
        action: {
          type: "fill",
          target: target("Customer name"),
          inputId: "in_5c1a0000",
        },
        screenshot: {
          status: "captured",
          assetId: "sc_9f000001",
          mime: "image/webp",
          image: { width: 1180, height: 760 },
          viewport: { width: 1180, height: 760 },
          highlight: { x: 212, y: 88, width: 260, height: 24 },
          redactions: 4,
        },
      },
      {
        id: "st_00000002",
        at: 8020,
        page,
        action: {
          type: "click",
          target: { ...target("Submit"), role: "button" },
        },
        effects: {
          navigation: {
            kind: "document",
            displayUrl: "https://example.com/post/{{in_5c1a0000}}",
            inputDependent: true,
          },
        },
        screenshot: { status: "omitted", reason: "page_changed" },
      },
      {
        id: "st_00000003",
        at: 9100,
        page,
        action: { type: "unsupported", reason: "sensitive_field", label: null },
        screenshot: { status: "omitted", reason: "sensitive_step" },
      },
    ],
  };
}

describe("recording schema v1", () => {
  it("accepts the representative example", () => {
    expect(parseRecording(example())).toMatchObject({ ok: true });
  });

  it("rejects unknown versions explicitly", () => {
    expect(parseRecording({ ...example(), schemaVersion: 2 })).toEqual({
      ok: false,
      error: "unsupported_version",
    });
  });

  it("has no place for a typed value", () => {
    const recording = example();
    const step = recording.steps[0];
    if (step?.action.type !== "fill") throw new Error("fixture");
    const withValue = {
      ...recording,
      steps: [{ ...step, action: { ...step.action, value: "Ada" } }],
    };
    expect(recordingSchema.safeParse(withValue).success).toBe(false);
    const inputWithValue = {
      ...recording,
      inputs: recording.inputs.map((input) => ({ ...input, value: "Ada" })),
    };
    expect(recordingSchema.safeParse(inputWithValue).success).toBe(false);
  });

  it("rejects secret-like text anywhere it is persisted", () => {
    const secret = "sk_live_FAKEfake1234567890abcd";
    expect(
      recordingSchema.safeParse({ ...example(), name: secret }).success,
    ).toBe(false);
    const recording = example();
    const [first, ...rest] = recording.steps;
    if (first?.action.type !== "fill") throw new Error("fixture");
    const leaked = {
      ...recording,
      steps: [
        {
          ...first,
          action: { ...first.action, target: target(`Key ${secret}`) },
        },
        ...rest,
      ],
    };
    expect(recordingSchema.safeParse(leaked).success).toBe(false);
  });

  it("accepts input references only to defined inputs", () => {
    expect(recordingSchema.safeParse(example()).success).toBe(true);
    const recording = example();
    const dangling = {
      ...recording,
      steps: recording.steps.map((step) => ({
        ...step,
        page: {
          ...step.page,
          displayUrl: "https://example.com/{{in_ffffffff}}",
        },
      })),
    };
    expect(recordingSchema.safeParse(dangling).success).toBe(false);
  });

  it("checks references and uniqueness", () => {
    const recording = example();
    expect(
      recordingSchema.safeParse({ ...recording, inputs: [] }).success,
    ).toBe(false);
    const orphan = {
      ...recording,
      inputs: [
        ...recording.inputs,
        { ...recording.inputs[0], id: "in_orphan000" },
      ],
    };
    expect(recordingSchema.safeParse(orphan).success).toBe(false);
    const duplicateStep = {
      ...recording,
      steps: recording.steps.map((step) => ({ ...step, id: "st_00000001" })),
    };
    expect(recordingSchema.safeParse(duplicateStep).success).toBe(false);
  });

  it("keeps sensitive markers free of metadata and screenshots", () => {
    const recording = example();
    const steps = recording.steps.map((step) =>
      step.action.type === "unsupported"
        ? { ...step, action: { ...step.action, label: "Password" } }
        : step,
    );
    expect(recordingSchema.safeParse({ ...recording, steps }).success).toBe(
      false,
    );
  });

  it("rejects extra fields, empty names and empty recordings", () => {
    expect(
      recordingSchema.safeParse({ ...example(), extra: true }).success,
    ).toBe(false);
    expect(
      recordingSchema.safeParse({ ...example(), name: "  " }).success,
    ).toBe(false);
    expect(
      recordingSchema.safeParse({ ...example(), inputs: [], steps: [] })
        .success,
    ).toBe(false);
  });
});
