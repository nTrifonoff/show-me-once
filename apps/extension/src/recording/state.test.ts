import type { Fingerprint } from "@show-me-once/shared";
import { describe, expect, it } from "vitest";

import {
  applyEvent,
  attachDocument,
  createInput,
  markUnrecordable,
  toRecording,
  type DocumentHello,
  type Session,
  type WorkerEvent,
} from "./state.js";

let counter = 0;
const newId = (prefix: "st" | "in"): string =>
  `${prefix}_${String((counter += 1)).padStart(8, "0")}`;

const target = (
  name: string,
  role = "textbox",
  section: string | null = null,
): Fingerprint => ({
  v: 1,
  tag: role === "button" ? "button" : "input",
  type: role === "button" ? null : "text",
  role,
  name,
  nameSource: name === "" ? "none" : "label",
  attributes: {},
  context: { form: null, landmark: null, section, container: null },
  selector: "input",
  evidence: { sameRoleName: 1, sameRoleNameContext: 1, ordinal: 0 },
  frame: "top",
});

const page = { displayUrl: "https://example.com/", title: "Example" };

function session(): Session {
  return {
    id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
    tabId: 1,
    windowId: 1,
    startedAt: 1000,
    start: {
      displayUrl: "https://example.com/",
      url: "https://example.com/",
      title: "Example",
    },
    document: { id: "doc-1", lastSeq: 0 },
    pendingNavigation: null,
    page: "attached",
    steps: [],
    inputs: [],
  };
}

/** Applies events in order from one document, failing on anything but "applied". */
function play(start: Session, events: WorkerEvent[], documentId = "doc-1") {
  let current = start;
  let seq = current.document?.lastSeq ?? 0;
  for (const event of events) {
    seq += 1;
    const result = applyEvent(
      current,
      { documentId, seq, event, at: 2000, page },
      newId,
    );
    expect(result.outcome.kind).toBe("applied");
    current = result.session;
  }
  return current;
}

const fill = (name: string, fieldKey: number, section: string | null = null) =>
  ({
    kind: "fill",
    target: target(name, "textbox", section),
    fieldKey,
    multiline: false,
    maxLength: null,
  }) as const;
const click = (name: string) =>
  ({ kind: "click", target: target(name, "button") }) as const;

describe("event ordering and identity", () => {
  it("ignores duplicates and other documents, reports gaps", () => {
    const first = applyEvent(
      session(),
      { documentId: "doc-1", seq: 1, event: click("Go"), at: 2000, page },
      newId,
    );
    expect(first.outcome.kind).toBe("applied");
    const again = applyEvent(
      first.session,
      { documentId: "doc-1", seq: 1, event: click("Go"), at: 2000, page },
      newId,
    );
    expect(again.outcome.kind).toBe("duplicate");
    expect(
      applyEvent(
        first.session,
        { documentId: "doc-old", seq: 2, event: click("Go"), at: 2000, page },
        newId,
      ).outcome.kind,
    ).toBe("stale");
    expect(
      applyEvent(
        first.session,
        { documentId: "doc-1", seq: 3, event: click("Go"), at: 2000, page },
        newId,
      ).outcome.kind,
    ).toBe("gap");
    expect(first.session.steps).toHaveLength(1);
  });
});

describe("text input consolidation", () => {
  it("merges a continued edit of the same element into one step and one input", () => {
    const result = play(session(), [fill("Name", 1), fill("Name", 1)]);
    expect(result.steps).toHaveLength(1);
    expect(result.inputs).toHaveLength(1);
  });

  it("A, B, A gives three fills and three inputs", () => {
    const result = play(session(), [
      fill("First", 1),
      fill("Last", 2),
      fill("First", 1),
    ]);
    expect(result.steps.map((draft) => draft.step.action.type)).toEqual([
      "fill",
      "fill",
      "fill",
    ]);
    expect(result.inputs.map((input) => input.name)).toEqual([
      "first",
      "last",
      "first_2",
    ]);
  });

  it("never merges distinct elements with identical fingerprints", () => {
    const result = play(session(), [fill("Name", 1), fill("Name", 2)]);
    expect(result.steps).toHaveLength(2);
    expect(result.inputs).toHaveLength(2);
  });

  it("does not merge across another step", () => {
    const result = play(session(), [
      fill("Name", 1),
      click("Next"),
      fill("Name", 1),
    ]);
    expect(result.steps).toHaveLength(3);
  });

  it("names identical labels by section, then by counter", () => {
    const billing = play(session(), [
      fill("Name", 1, "Shipping"),
      fill("Name", 2, "Billing"),
      fill("Name", 3, "Billing"),
    ]);
    expect(billing.inputs.map((input) => [input.label, input.name])).toEqual([
      ["Name", "name"],
      ["Name (Billing)", "name_billing"],
      ["Name 2", "name_2"],
    ]);
  });

  it("labels an input after its field without trailing label punctuation", () => {
    const field = target("Customer name:", "textbox");
    const input = createInput([], field, false, null, "in_00000004");
    expect(input).toMatchObject({
      label: "Customer name",
      name: "customer_name",
    });
    // The target keeps its recorded name: identity and verification are unchanged.
    expect(field.name).toBe("Customer name:");
    expect(
      createInput(
        [input],
        target("Customer name *"),
        false,
        null,
        "in_00000005",
      ).label,
    ).toBe("Customer name 2");
  });

  it("derives a valid parameter name from any label", () => {
    expect(
      createInput([], target("", "textbox"), false, null, "in_00000001").name,
    ).toBe("text");
    expect(
      createInput(
        [],
        target("Größe / Ñame", "textbox"),
        false,
        5,
        "in_00000002",
      ),
    ).toMatchObject({ name: "groe_name", maxLength: 5 });
    expect(
      createInput([], target("123 code"), false, null, "in_00000003").name,
    ).toBe("text_123_code");
  });
});

describe("markers", () => {
  it("sensitive markers keep no label and no screenshot", () => {
    const result = play(session(), [
      { kind: "unsupported", reason: "sensitive_field", label: "Password" },
    ]);
    expect(result.steps[0]?.step).toMatchObject({
      action: { type: "unsupported", reason: "sensitive_field", label: null },
      screenshot: { status: "omitted", reason: "sensitive_step" },
    });
  });
});

describe("navigation", () => {
  const hello = (over: Partial<DocumentHello>): DocumentHello => ({
    documentId: "doc-2",
    navigationType: "navigate",
    seq: 0,
    url: {
      display: "https://example.com/next",
      evidence: "https://example.com/next",
      executable: "https://example.com/next",
      inputDependent: false,
    },
    page: { displayUrl: "https://example.com/next", title: null },
    at: 5000,
    ...over,
  });

  it("attaches a caused cross-document navigation to its step", () => {
    const before = play(session(), [
      click("Next"),
      { kind: "navigation", cause: 1, sameDocument: false, destination: null },
    ]);
    const after = attachDocument(before, hello({}), newId);
    expect(after.steps).toHaveLength(1);
    expect(after.steps[0]?.step.effects).toEqual({
      navigation: {
        kind: "document",
        displayUrl: "https://example.com/next",
        verifyUrl: "https://example.com/next",
        inputDependent: false,
      },
    });
    expect(after.document).toEqual({ id: "doc-2", lastSeq: 0 });
  });

  it("keeps input-dependent destinations as evidence, never as a fixed destination", () => {
    const before = play(session(), [
      click("Search"),
      { kind: "navigation", cause: 1, sameDocument: false, destination: null },
    ]);
    const after = attachDocument(
      before,
      hello({
        url: {
          display: "https://example.com/wiki/{{in_00000001}}",
          evidence: "https://example.com/wiki/{{in_00000001}}",
          executable: null,
          inputDependent: true,
        },
      }),
      newId,
    );
    expect(after.steps[0]?.step.effects?.navigation).toEqual({
      kind: "document",
      displayUrl: "https://example.com/wiki/{{in_00000001}}",
      verifyUrl: "https://example.com/wiki/{{in_00000001}}",
      inputDependent: true,
    });
  });

  it("drops an announced navigation once a later interaction happens in the same document", () => {
    const before = play(session(), [
      click("Next"),
      { kind: "navigation", cause: 1, sameDocument: false, destination: null },
      click("Other"),
    ]);
    expect(before.pendingNavigation).toBeNull();
    const after = attachDocument(before, hello({}), newId);
    expect(after.steps[0]?.step.effects).toBeUndefined();
  });

  it("records nothing for a navigation the page started on its own", () => {
    const before = play(session(), [
      click("Next"),
      {
        kind: "navigation",
        cause: null,
        sameDocument: false,
        destination: null,
      },
    ]);
    expect(attachDocument(before, hello({}), newId).steps).toHaveLength(1);
  });

  it("turns an unannounced navigation into a navigate step, or a marker when unsafe", () => {
    const typed = attachDocument(
      play(session(), [click("A")]),
      hello({}),
      newId,
    );
    expect(typed.steps.at(-1)?.step.action).toEqual({
      type: "navigate",
      url: "https://example.com/next",
    });
    const unsafe = attachDocument(
      play(session(), [click("A")]),
      hello({
        url: {
          display: "https://example.com/{{in_00000001}}",
          evidence: "https://example.com/{{in_00000001}}",
          executable: null,
          inputDependent: true,
        },
      }),
      newId,
    );
    expect(unsafe.steps.at(-1)?.step.action).toMatchObject({
      type: "unsupported",
      reason: "unsafe_navigation_url",
    });
  });

  it("marks back/forward and bfcache restores as unsupported", () => {
    const back = attachDocument(
      play(session(), [click("A")]),
      hello({ navigationType: "back_forward" }),
      newId,
    );
    expect(back.steps.at(-1)?.step.action).toMatchObject({
      reason: "history_navigation",
    });
    const restored = attachDocument(
      play(session(), [click("A")]),
      hello({ seq: 4 }),
      newId,
    );
    expect(restored.document).toEqual({ id: "doc-2", lastSeq: 4 });
    expect(restored.steps.at(-1)?.step.action).toMatchObject({
      reason: "history_navigation",
    });
  });

  it("keeps same-document navigation evidence only when caused", () => {
    const caused = play(session(), [
      click("Inbox"),
      {
        kind: "navigation",
        cause: 1,
        sameDocument: true,
        destination: {
          displayUrl: "https://example.com/#/inbox",
          verifyUrl: "https://example.com/#/inbox",
          inputDependent: false,
        },
      },
      {
        kind: "navigation",
        cause: null,
        sameDocument: true,
        destination: {
          displayUrl: "https://example.com/#/other",
          verifyUrl: "https://example.com/#/other",
          inputDependent: false,
        },
      },
    ]);
    expect(caused.steps[0]?.step.effects).toEqual({
      navigation: {
        kind: "same_document",
        displayUrl: "https://example.com/#/inbox",
        verifyUrl: "https://example.com/#/inbox",
        inputDependent: false,
      },
    });
  });

  it("marks an unrecordable page once and accepts no events until a new document", () => {
    let current = play(session(), [click("A")]);
    current = markUnrecordable(current, page, 3000, newId);
    current = markUnrecordable(current, page, 3100, newId);
    expect(current.steps.map((draft) => draft.step.action.type)).toEqual([
      "click",
      "unsupported",
    ]);
    expect(
      applyEvent(
        current,
        { documentId: "doc-1", seq: 2, event: click("B"), at: 3200, page },
        newId,
      ).outcome.kind,
    ).toBe("stale");
  });
});

describe("save", () => {
  const request = {
    name: " My  task ",
    labels: new Map<string, string>(),
    createdAt: new Date("2026-12-12T10:00:00Z"),
    extensionVersion: "0.1.0",
  };

  it("produces a valid recording without values; labels can be edited", () => {
    const recorded = play(session(), [fill("Name", 1), click("Save")]);
    const inputId = recorded.inputs[0]?.id ?? "";
    const outcome = toRecording(recorded, "stopped", {
      ...request,
      labels: new Map([[inputId, "Full name"]]),
    });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.recording.name).toBe("My task");
    expect(outcome.recording.inputs).toEqual([
      expect.objectContaining({ label: "Full name", name: "full_name" }),
    ]);
    expect(JSON.stringify(outcome.recording)).not.toContain("value");
  });

  it("rejects empty or secret-like names and labels", () => {
    const recorded = play(session(), [fill("Name", 1)]);
    expect(toRecording(recorded, "stopped", { ...request, name: " " })).toEqual(
      {
        ok: false,
        error: "invalid_name",
      },
    );
    expect(
      toRecording(recorded, "stopped", {
        ...request,
        name: "key sk_live_FAKEfake1234567890abcd",
      }),
    ).toEqual({ ok: false, error: "invalid_name" });
    const inputId = recorded.inputs[0]?.id ?? "";
    expect(
      toRecording(recorded, "stopped", {
        ...request,
        labels: new Map([[inputId, ""]]),
      }),
    ).toEqual({ ok: false, error: "invalid_inputs" });
  });
});
