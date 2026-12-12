import type { BrowserContext } from "@playwright/test";
import { origin, type Recorder } from "./harness.js";

/**
 * Recordings made through the extension's own recording path (trusted Playwright input on the
 * deterministic fixtures), shared by the replay and MCP tool tests. Fake values only.
 */

export const todoUrl = `${origin}/todo.html`;

/** How the recording fixture behaves on its next loads (e.g. "slow", "no-form"). */
export async function setReplayMode(
  context: BrowserContext,
  mode: string,
): Promise<void> {
  const setup = await context.newPage();
  await setup.goto(`${origin}/recording.html`);
  await setup.evaluate((m) => {
    localStorage.setItem("replayMode", m);
  }, mode);
  await setup.close();
}

/** Saves the reviewed draft and returns the new recording's id. */
export async function save(recorder: Recorder, name: string): Promise<string> {
  const state = await recorder.state();
  await recorder.command({
    type: "save",
    name,
    inputs: (state.inputs ?? []).map((input) => ({
      id: input.id,
      label: input.label,
    })),
  });
  await recorder.waitFor((s) => s.phase === "idle");
  const saved = (await recorder.notices()).findLast((n) => n.code === "saved");
  if (saved?.recordingId === undefined) throw new Error("not saved");
  return saved.recordingId;
}

/** Records the order form: two fills, select, checkbox, radio, navigating submit. */
export async function recordOrder(recorder: Recorder): Promise<string> {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Customer name").click();
  await page.getByLabel("Customer name").pressSequentially("Ada Lovelace");
  await page.getByLabel("Email").click();
  await page.getByLabel("Email").pressSequentially("ada@example.test");
  await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 2);
  await page.getByLabel("Size").focus();
  await page.keyboard.press("ArrowDown");
  await page.getByText("Bacon").click();
  await page.getByLabel("Courier").check();
  await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 5);
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.getByRole("button", { name: "Place order" }).click(),
  ]);
  await recorder.waitFor(
    (s) => s.steps?.[5]?.effects?.navigation !== undefined,
  );
  await recorder.stop();
  const id = await save(recorder, "Place order");
  await page.close();
  return id;
}

export interface RecordedStep {
  action: {
    type: string;
    inputId?: string;
    target?: { name: string; context: { container: string | null } };
  };
  effects?: {
    textAppeared?: {
      inputId: string;
      scope: { tag: string; classes: string[] };
    }[];
    fieldCleared?: true;
    navigation?: { kind: string; displayUrl: string };
  };
}

/** Adds two tasks with Enter, checks the first one, shows the active ones. */
export async function recordTodo(recorder: Recorder): Promise<{
  recordingId: string;
  steps: RecordedStep[];
  /** Run values for the two tasks, keyed by the recorded input names. */
  values: (first: string, second: string) => Record<string, string>;
}> {
  const { tabId, page } = await recorder.open(todoUrl);
  await page.bringToFront();
  await recorder.start(tabId);
  const field = page.locator(".new-todo");
  await field.click();
  await field.pressSequentially("Buy milk");
  await field.press("Enter");
  await field.pressSequentially("Walk dog");
  await field.press("Enter");
  await page.locator(".todo-list li").first().locator(".toggle").check();
  await page.getByRole("link", { name: "Active" }).click();
  await recorder.waitFor(
    (s) =>
      (s.steps?.length ?? 0) >= 6 &&
      s.steps?.[5]?.effects?.navigation !== undefined &&
      s.steps[3]?.effects !== undefined,
  );
  const state = await recorder.stop();
  const steps = (state.steps ?? []) as unknown as RecordedStep[];
  const nameOf = (index: number): string =>
    state.inputs?.find((input) => input.id === steps[index]?.action.inputId)
      ?.name ?? "missing";
  const [firstName, secondName] = [nameOf(0), nameOf(2)];
  const recordingId = await save(recorder, "Tasks");
  await page.close();
  return {
    recordingId,
    steps,
    values: (first, second) => ({ [firstName]: first, [secondName]: second }),
  };
}
