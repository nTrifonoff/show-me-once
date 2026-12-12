import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  origin,
  reconnectHarness,
  splitEchoRect,
  stopWorker,
  test,
  type Recorder,
} from "./harness.js";

/**
 * M2 replay: recordings made through the extension's own recording path (trusted Playwright input
 * on deterministic fixtures) are saved and replayed with different values through the "panel" port,
 * as the side panel does. Fake values only.
 */

interface RunStepView {
  status: string;
  dispatch: string;
  verification: { kind: string; inputId?: string }[];
  resolution: { identity: number; matches: number } | null;
  screenshot: { status: string; reason?: string };
}

interface RunView {
  id: string;
  status: string;
  stop: {
    stepIndex: number;
    reason: string;
    dispatch: string;
    detail: Record<string, unknown> | null;
  } | null;
  steps: RunStepView[];
  recording: { id: string };
}

type RunMessage =
  | { type: "run"; run: RunView }
  | { type: "run_rejected"; reason: string; inputErrors: unknown[] }
  | { type: "run_notice"; code: string; runId: string };

const runMessages = (recorder: Recorder): Promise<RunMessage[]> =>
  recorder.panel.evaluate(
    () =>
      (window as unknown as { harness: { runs: RunMessage[] } }).harness.runs,
  );

/** Saves the reviewed draft and returns the new recording's id. */
async function save(recorder: Recorder, name: string): Promise<string> {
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

/** Starts a run in the panel's window; resolves with the finished run (or the rejection). */
async function run(
  recorder: Recorder,
  recordingId: string,
  values: Record<string, unknown>,
): Promise<RunMessage> {
  const before = (await runMessages(recorder)).length;
  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  await recorder.command({ type: "run_start", recordingId, values, windowId });
  let outcome: RunMessage | undefined;
  await expect
    .poll(
      async () => {
        const messages = (await runMessages(recorder)).slice(before);
        outcome = messages.find(
          (m) =>
            m.type === "run_rejected" ||
            (m.type === "run" && m.run.status !== "running"),
        );
        return outcome !== undefined;
      },
      { timeout: 45_000 },
    )
    .toBe(true);
  if (outcome === undefined) throw new Error("no outcome");
  return outcome;
}

const finished = (message: RunMessage): RunView => {
  if (message.type !== "run")
    throw new Error(`run not started: ${JSON.stringify(message)}`);
  return message.run;
};

/** The page of the run's tab (the last tab opened). */
const runPage = (context: BrowserContext): Page => {
  const page = context.pages().at(-1);
  if (page === undefined) throw new Error("no run page");
  return page;
};

/** Everything the extension stored: IndexedDB, session and local storage. */
async function storedEverything(recorder: Recorder): Promise<string> {
  return recorder.panel.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("show-me-once");
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(new Error("open"));
      };
    });
    const dump: Record<string, unknown> = {};
    for (const name of Array.from(db.objectStoreNames)) {
      dump[name] = await new Promise((resolve) => {
        const request = db.transaction(name).objectStore(name).getAll();
        request.onsuccess = () => {
          resolve(request.result);
        };
      });
    }
    db.close();
    return JSON.stringify({
      dump,
      session: await chrome.storage.session.get(null),
      local: await chrome.storage.local.get(null),
    });
  });
}

/** Records the order form: two fills, select, checkbox, radio, navigating submit. */
async function recordOrder(recorder: Recorder): Promise<string> {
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

test("a recording made in the extension replays with different values, trusted input, verified steps", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  const result = finished(
    await run(recorder, recordingId, {
      customer_name: "Grace Hopper",
      email: "grace@example.test",
    }),
  );

  expect(result.stop).toBeNull();
  expect(result.status).toBe("completed");
  expect(result.steps.map((step) => step.status)).toEqual(
    Array<string>(6).fill("passed"),
  );
  expect(result.steps.map((step) => step.verification[0]?.kind)).toEqual([
    "value",
    "value",
    "selected",
    "checked",
    "checked",
    "navigation",
  ]);
  for (const step of result.steps)
    expect(step.resolution).toEqual({ identity: 1, matches: 1 });

  const page = runPage(context);
  const url = new URL(page.url());
  expect(url.pathname).toBe("/recording-next.html");
  expect(url.searchParams.get("custname")).toBe("Grace Hopper");
  expect(url.searchParams.get("email")).toBe("grace@example.test");
  expect(url.searchParams.get("size")).toBe("Medium");
  expect(url.searchParams.get("bacon")).toBe("on");
  expect(url.searchParams.get("delivery")).toBe("courier");
  // Every user-input event the page saw was trusted browser input.
  const trust = await page.evaluate(() => ({
    trusted: Number(sessionStorage.getItem("trusted") ?? "0"),
    untrusted: Number(sessionStorage.getItem("untrusted") ?? "0"),
  }));
  expect(trust.untrusted).toBe(0);
  expect(trust.trusted).toBeGreaterThan(10);

  // The run is saved; no run value is stored anywhere.
  const stored = await storedEverything(recorder);
  expect(stored).toContain(result.id);
  for (const value of ["Grace", "Hopper", "grace@example"])
    expect(stored).not.toContain(value);
});

test("inputs are validated before anything runs: missing, unexpected, wrong type; empty is allowed", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  const pages = context.pages().length;
  const missing = await run(recorder, recordingId, {
    customer_name: "Grace",
  });
  expect(missing).toMatchObject({
    type: "run_rejected",
    reason: "invalid_inputs",
    inputErrors: [{ name: "email", error: "missing" }],
  });
  const wrong = await run(recorder, recordingId, {
    customer_name: 7,
    email: "a@b.test",
    extra: "x",
  });
  expect(wrong).toMatchObject({
    type: "run_rejected",
    reason: "invalid_inputs",
  });
  if (wrong.type !== "run_rejected") throw new Error("expected a rejection");
  expect(wrong.inputErrors).toEqual(
    expect.arrayContaining([
      { name: "extra", error: "unexpected" },
      { name: "customer_name", error: "not_string" },
    ]),
  );
  // Nothing was opened for rejected runs.
  expect(context.pages().length).toBe(pages);

  // An empty value is a value: the field is cleared. The submit's destination then cannot be
  // checked (an empty email cannot be told apart in the URL), so it is refused before dispatch.
  const empty = finished(
    await run(recorder, recordingId, { customer_name: "Grace", email: "" }),
  );
  expect(empty.status).toBe("stopped");
  expect(empty.stop).toEqual({
    stepIndex: 5,
    reason: "effect_unverifiable",
    dispatch: "none",
    detail: { evidence: "navigation" },
  });
  expect(empty.steps.map((step) => step.status)).toEqual([
    ...Array<string>(5).fill("passed"),
    "stopped",
  ]);
  const page = runPage(context);
  expect(new URL(page.url()).pathname).toBe("/recording.html");
  expect(await page.locator("#email").inputValue()).toBe("");
  expect(await page.locator("#custname").inputValue()).toBe("Grace");
});

// ---- Task list (TodoMVC-like): Enter verification and parameterized checkbox identity ----

const todoUrl = `${origin}/todo.html`;

interface RecordedStep {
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
async function recordTodo(recorder: Recorder): Promise<{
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

test("task list: Enter is verified by the new task in its list and the cleared field; the checkbox is found by its task", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const { recordingId, steps, values } = await recordTodo(recorder);
  expect(steps.map((step) => step.action.type)).toEqual([
    "fill",
    "press",
    "fill",
    "press",
    "check",
    "click",
  ]);
  const first = steps[0]?.action.inputId ?? "";
  const second = steps[2]?.action.inputId ?? "";
  // Recorded evidence: the typed text appeared in the task list (by input, never by value).
  expect(steps[1]?.effects).toEqual({
    textAppeared: [
      {
        inputId: first,
        scope: expect.objectContaining({ tag: "ul", classes: ["todo-list"] }),
      },
    ],
    fieldCleared: true,
  });
  expect(
    steps[3]?.effects?.textAppeared?.map((entry) => entry.inputId),
  ).toEqual([second]);
  // The checkbox has no name of its own: its task's text, as an input reference, identifies it.
  expect(steps[4]?.action.target?.name).toBe("");
  expect(steps[4]?.action.target?.context.container).toBe(`{{${first}}}`);
  expect(steps[5]?.effects?.navigation).toMatchObject({
    kind: "same_document",
    displayUrl: `${todoUrl}#/active`,
  });

  const result = finished(
    await run(recorder, recordingId, values("Pay rent", "Call mom")),
  );
  expect(result.stop).toBeNull();
  expect(result.status).toBe("completed");
  expect(
    result.steps.map((step) => step.verification.map((v) => v.kind)),
  ).toEqual([
    ["value"],
    ["text_appeared", "field_cleared"],
    ["value"],
    ["text_appeared", "field_cleared"],
    ["checked"],
    ["navigation"],
  ]);
  const page = runPage(context);
  expect(new URL(page.url()).hash).toBe("#/active");
  await expect(page.locator(".todo-list li")).toHaveText(["Call mom"]);
  await page.evaluate(() => {
    location.hash = "#/";
  });
  await expect(page.locator(".todo-list li.completed")).toHaveText([
    "Pay rent",
  ]);
});

test("task list: two tasks with the same text make the checkbox ambiguous; nothing is clicked", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const { recordingId, values } = await recordTodo(recorder);
  const result = finished(
    await run(recorder, recordingId, values("Same task", "Same task")),
  );
  expect(result.status).toBe("stopped");
  expect(result.stop).toEqual({
    stepIndex: 4,
    reason: "ambiguous_target",
    dispatch: "none",
    detail: { identity: 2, matches: 2 },
  });
  expect(result.steps.map((step) => step.status)).toEqual([
    "passed",
    "passed",
    "passed",
    "passed",
    "stopped",
    "not_run",
  ]);
  const page = runPage(context);
  await expect(page.locator(".todo-list li")).toHaveCount(2);
  await expect(page.locator(".todo-list li.completed")).toHaveCount(0);
});

for (const [mode, meaning] of [
  ["clear-only", "the field clears but no task is added"],
  ["elsewhere", "the text appears outside the list"],
  ["change-only", "the page changes but nothing is added"],
] as const)
  test(`task list: Enter is not verified when ${meaning}`, async ({
    recorder,
    context,
  }) => {
    test.setTimeout(60_000);
    const { recordingId, values } = await recordTodo(recorder);
    const setup = await context.newPage();
    await setup.goto(todoUrl);
    await setup.evaluate((m) => {
      localStorage.setItem("todoMode", m);
    }, mode);
    await setup.close();
    const result = finished(
      await run(recorder, recordingId, values("Pay rent", "Call mom")),
    );
    expect(result.status).toBe("stopped");
    // Enter was sent (once); its effect was not observed: the run stops there.
    expect(result.stop).toEqual({
      stepIndex: 1,
      reason: "effect_not_verified",
      dispatch: "dispatched",
      detail: { evidence: "text_appeared" },
    });
    expect(result.steps.slice(2).map((step) => step.status)).toEqual(
      Array<string>(4).fill("not_run"),
    );
  });

// ---- Input-dependent navigation: the destination must hold exactly the run's value ----

/** Records typing `value` into the field labelled `label` and pressing Enter. */
async function recordEnter(
  recorder: Recorder,
  label: string,
  value: string,
): Promise<{
  recordingId: string;
  name: string;
  displayUrl: string;
  verifyUrl: string | null | undefined;
}> {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel(label).pressSequentially(value);
  await page.getByLabel(label).press("Enter");
  const state = await recorder.waitFor(
    (s) => s.steps?.[1]?.effects?.navigation !== undefined,
  );
  await page.waitForTimeout(300);
  await recorder.stop();
  const name = state.inputs?.[0]?.name ?? "missing";
  const navigation = state.steps?.[1]?.effects?.navigation as
    { displayUrl?: string; verifyUrl?: string | null } | undefined;
  const displayUrl = navigation?.displayUrl ?? "";
  const recordingId = await save(recorder, label);
  await page.close();
  return { recordingId, name, displayUrl, verifyUrl: navigation?.verifyUrl };
}

async function setNavMode(
  context: BrowserContext,
  mode: string,
): Promise<void> {
  const setup = await context.newPage();
  await setup.goto(`${origin}/recording.html`);
  await setup.evaluate((m) => {
    localStorage.setItem("navMode", m);
  }, mode);
  await setup.close();
}

for (const scenario of [
  {
    what: "query value",
    label: "Query",
    shape: /\/recording-next\.html\?q=\{\{in_[\w-]+\}\}$/,
    wrongMode: "wrong-query",
    component: "query",
  },
  {
    what: "query value next to a fixed value that must also match",
    label: "Filter",
    shape: /\/recording-next\.html\?find=\{\{in_[\w-]+\}\}&status=$/,
    verifyShape: /\/recording-next\.html\?find=\{\{in_[\w-]+\}\}&status=open$/,
    wrongMode: "wrong-status",
    component: "query",
  },
  {
    what: "path segment (after a server redirect)",
    label: "Article",
    shape: /\/article\/\{\{in_[\w-]+\}\}$/,
    wrongMode: "substring-path",
    component: "path",
  },
  {
    what: "fragment route (same document)",
    label: "Jump to",
    shape: /\/recording\.html#\/find\/\{\{in_[\w-]+\}\}$/,
    wrongMode: "wrong-fragment",
    component: "fragment",
  },
] as const)
  test(`navigation depending on an input (${scenario.what}): verified against the run value, never by containment`, async ({
    recorder,
    context,
  }) => {
    test.setTimeout(60_000);
    const { recordingId, name, displayUrl, verifyUrl } = await recordEnter(
      recorder,
      scenario.label,
      "laptop stand",
    );
    expect(displayUrl).toMatch(scenario.shape);
    expect(displayUrl).not.toContain("laptop");
    // What replay verifies: fixed values kept, the typed one only as a reference.
    expect(typeof verifyUrl).toBe("string");
    expect(verifyUrl).not.toContain("laptop");
    if ("verifyShape" in scenario)
      expect(verifyUrl).toMatch(scenario.verifyShape);

    const passed = finished(
      await run(recorder, recordingId, { [name]: "monitor arm" }),
    );
    expect(passed.stop).toBeNull();
    expect(passed.steps[1]?.verification).toEqual([{ kind: "navigation" }]);
    expect(
      decodeURIComponent(runPage(context).url()).replaceAll("+", " "),
    ).toMatch(/monitor[ _]arm/);

    // The page now leads elsewhere (another value, or one merely containing the run value).
    await setNavMode(context, scenario.wrongMode);
    const wrong = finished(
      await run(recorder, recordingId, { [name]: "monitor arm" }),
    );
    expect(wrong.stop).toEqual({
      stepIndex: 1,
      reason: "navigation_mismatch",
      dispatch: "dispatched",
      detail: { component: scenario.component },
    });
    expect(await storedEverything(recorder)).not.toContain("monitor");
  });

// ---- Targets that are late, replaced, moving, covered, duplicated; steps that cannot run ----

async function setReplayMode(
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

for (const [mode, meaning] of [
  ["slow", "the form appears late and is then redrawn as new elements"],
  ["moving", "the layout keeps moving at first"],
  ["overlay", "an overlay covers the page at first"],
] as const)
  test(`the run waits and re-resolves when ${meaning}`, async ({
    recorder,
    context,
  }) => {
    test.setTimeout(60_000);
    const recordingId = await recordOrder(recorder);
    await setReplayMode(context, mode);
    const result = finished(
      await run(recorder, recordingId, {
        customer_name: "Grace Hopper",
        email: "grace@example.test",
      }),
    );
    expect(result.stop).toBeNull();
    expect(result.status).toBe("completed");
    const page = runPage(context);
    const url = new URL(page.url());
    expect(url.searchParams.get("custname")).toBe("Grace Hopper");
    expect(url.searchParams.get("email")).toBe("grace@example.test");
    // Nothing was clicked through the overlay; all input stayed trusted.
    expect(
      await page.evaluate(() => ({
        overlay: sessionStorage.getItem("overlayClicks"),
        untrusted: sessionStorage.getItem("untrusted"),
      })),
    ).toEqual({ overlay: null, untrusted: null });
  });

test("fields with the same name are told apart by their section", async ({
  recorder,
  context,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("input[name=ship_name]").pressSequentially("one");
  await page.locator("input[name=bill_name]").pressSequentially("two");
  const state = await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 2);
  await page.waitForTimeout(200);
  await recorder.stop();
  const names = (state.inputs ?? []).map((input) => input.name);
  const recordingId = await save(recorder, "Names");
  await page.close();
  const [shipName, billName] = (state.steps ?? []).map(
    (step) =>
      state.inputs?.find((input) => input.id === step.action.inputId)?.name ??
      "missing",
  );
  expect(new Set(names)).toEqual(new Set([shipName, billName]));
  const result = finished(
    await run(recorder, recordingId, {
      [shipName ?? "missing"]: "Ship to Ada",
      [billName ?? "missing"]: "Bill to Grace",
    }),
  );
  expect(result.status).toBe("completed");
  const runTab = runPage(context);
  expect(await runTab.locator("input[name=ship_name]").inputValue()).toBe(
    "Ship to Ada",
  );
  expect(await runTab.locator("input[name=bill_name]").inputValue()).toBe(
    "Bill to Grace",
  );
});

test("a click without a recorded, verifiable outcome is refused before anything is sent", async ({
  recorder,
  context,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#card-div").click(); // its effect (log text) is not recorded evidence
  await page.waitForTimeout(300);
  await page.locator("#toggle").click();
  await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 2);
  await recorder.stop();
  const recordingId = await save(recorder, "Unverifiable");
  await page.close();

  const result = finished(await run(recorder, recordingId, {}));
  expect(result.stop).toEqual({
    stepIndex: 0,
    reason: "effect_unverifiable",
    dispatch: "none",
    detail: {},
  });
  const runTab = runPage(context);
  expect(await runTab.locator("#log").textContent()).toBe("");
  expect(
    await runTab.evaluate(() => sessionStorage.getItem("trusted")),
  ).toBeNull();
  // The page as the run left it, or an explicit reason (here the new tab may still be settling).
  const shot = result.steps[0]?.screenshot;
  expect(
    shot?.status === "captured" ||
      (shot?.status === "omitted" && typeof shot.reason === "string"),
  ).toBe(true);
});

for (const [marker, perform] of [
  [
    "sensitive_field",
    async (page: Page) => {
      await page.locator("#pw").pressSequentially("hunter2-FAKE");
    },
  ],
  [
    "unsupported_control",
    async (page: Page) => {
      await page.locator("#date").focus();
      await page.keyboard.type("01022024");
    },
  ],
] as const)
  test(`a ${marker} marker stops the run before anything is sent`, async ({
    recorder,
    context,
  }) => {
    const { tabId, page } = await recorder.open();
    await page.bringToFront();
    await recorder.start(tabId);
    await perform(page);
    await page.locator("#toggle").click();
    await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 2);
    await recorder.stop();
    const recordingId = await save(recorder, "Marker");
    await page.close();

    const result = finished(await run(recorder, recordingId, {}));
    expect(result.stop).toEqual({
      stepIndex: 0,
      reason: "unsupported_step",
      dispatch: "none",
      detail: { marker },
    });
    const runTab = runPage(context);
    expect(await runTab.locator("#toggle").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(
      await runTab.evaluate(() => sessionStorage.getItem("trusted")),
    ).toBeNull();
    expect(await storedEverything(recorder)).not.toContain("hunter2");
  });

test("an already-correct checkbox is not clicked; its recorded navigation is checked as final state, or the step stops", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await recorder.waitFor(
    (s) => s.steps?.[0]?.effects?.stateChanges !== undefined,
  );
  await page.getByLabel("Only open").check();
  const state = await recorder.waitFor(
    (s) => s.steps?.[1]?.effects?.navigation !== undefined,
  );
  expect(state.steps?.[1]?.action.type).toBe("check");
  await page.waitForTimeout(300);
  await recorder.stop();
  const recordingId = await save(recorder, "Only open");
  await page.close();

  // The page is already at the recorded destination with the box checked: nothing is sent.
  await setReplayMode(context, "prefiltered");
  const satisfied = finished(await run(recorder, recordingId, {}));
  expect(satisfied.stop).toBeNull();
  expect(satisfied.steps[1]).toMatchObject({
    status: "passed",
    dispatch: "none",
    verification: [{ kind: "already_in_state" }, { kind: "navigation" }],
  });
  const satisfiedTab = runPage(context);
  expect(
    await satisfiedTab.evaluate(() => ({
      changes: sessionStorage.getItem("onlyOpenChanges"),
      checked: (document.getElementById("only-open") as HTMLInputElement)
        .checked,
      search: location.search,
    })),
  ).toEqual({ changes: null, checked: true, search: "?only=open" });

  // Checked, but not at the destination: the recorded effect cannot be established.
  await setReplayMode(context, "prechecked");
  const unmet = finished(await run(recorder, recordingId, {}));
  expect(unmet.status).toBe("stopped");
  expect(unmet.stop).toEqual({
    stepIndex: 1,
    reason: "precondition_mismatch",
    dispatch: "none",
    detail: { evidence: "navigation" },
  });
  expect(
    await runPage(context).evaluate(() => ({
      changes: sessionStorage.getItem("onlyOpenChanges"),
      checked: (document.getElementById("only-open") as HTMLInputElement)
        .checked,
      search: location.search,
    })),
  ).toEqual({ changes: null, checked: true, search: "" });
  // The stopped step shows the page as the run left it (read-only capture, sanitized).
  const shot = unmet.steps[1]?.screenshot as
    { status: string; assetId?: string } | undefined;
  if (shot?.status !== "captured" || shot.assetId === undefined)
    throw new Error(`expected a stop screenshot: ${JSON.stringify(shot)}`);
  const report = await inspectRunScreenshot(recorder.panel, shot.assetId, []);
  expect(report.type).toBe("image/webp");
  expect(report.magenta).toBe(0);
});

test("a navigation nobody recorded stops the run as unexpected", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click(); // recorded with its aria-expanded change
  await page.locator("#card-div").click();
  await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 2);
  await recorder.stop();
  const recordingId = await save(recorder, "Menu");
  await page.close();
  await setReplayMode(context, "menu-navigates");

  const result = finished(await run(recorder, recordingId, {}));
  expect(result.stop).toMatchObject({
    stepIndex: 0,
    reason: "unexpected_navigation",
    dispatch: "dispatched",
  });
  expect(result.steps[1]?.status).toBe("not_run");
});

// ---- Stopping: user cancellation, tab closed, debugger detached, worker stopped ----

/** Starts a run without waiting for it; resolves once step `index` is in progress. */
async function startAndWaitForStep(
  recorder: Recorder,
  recordingId: string,
  values: Record<string, string>,
  index: number,
): Promise<RunView> {
  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  await recorder.command({ type: "run_start", recordingId, values, windowId });
  let current: RunView | undefined;
  await expect
    .poll(async () => {
      const latest = (await runMessages(recorder)).findLast(
        (m): m is Extract<RunMessage, { type: "run" }> => m.type === "run",
      );
      current = latest?.run;
      return current?.steps[index]?.status;
    })
    .toBe("running");
  if (current === undefined) throw new Error("no run");
  return current;
}

async function finalRun(recorder: Recorder, runId: string): Promise<RunView> {
  let found: RunView | undefined;
  await expect
    .poll(async () => {
      found = (await runMessages(recorder)).findLast(
        (m): m is Extract<RunMessage, { type: "run" }> =>
          m.type === "run" && m.run.id === runId && m.run.status !== "running",
      )?.run;
      return found !== undefined;
    })
    .toBe(true);
  if (found === undefined) throw new Error("no final run");
  return found;
}

const values = { customer_name: "Grace Hopper", email: "grace@example.test" };

test("stop while waiting for the first target: cancelled before anything was sent", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-form");
  const started = await startAndWaitForStep(recorder, recordingId, values, 0);
  await recorder.command({ type: "run_stop" });
  const result = await finalRun(recorder, started.id);
  expect(result.status).toBe("cancelled");
  expect(result.stop).toEqual({
    stepIndex: 0,
    reason: "cancelled",
    dispatch: "none",
    detail: null,
  });
  expect(result.steps.slice(1).map((step) => step.status)).toEqual(
    Array<string>(5).fill("not_run"),
  );
  // Nothing more is read from the page after a cancellation.
  expect(result.steps[0]?.screenshot).toEqual({
    status: "omitted",
    reason: "run_cancelled",
  });
  // The gate is free again: another run starts (and is stopped).
  const again = await startAndWaitForStep(recorder, recordingId, values, 0);
  await recorder.command({ type: "run_stop" });
  expect((await finalRun(recorder, again.id)).status).toBe("cancelled");
});

test("stop during a run: completed steps stay passed, later steps are never sent", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-email");
  const started = await startAndWaitForStep(recorder, recordingId, values, 1);
  await recorder.command({ type: "run_stop" });
  const result = await finalRun(recorder, started.id);
  expect(result.status).toBe("cancelled");
  expect(result.stop).toMatchObject({ stepIndex: 1, dispatch: "none" });
  expect(result.steps.map((step) => step.status)).toEqual([
    "passed",
    "stopped",
    "not_run",
    "not_run",
    "not_run",
    "not_run",
  ]);
  const page = runPage(context);
  await page.waitForTimeout(500);
  expect(await page.locator("#custname").inputValue()).toBe("Grace Hopper");
  // Nothing after the stop: the size was never changed.
  expect(await page.locator("select[name=size]").inputValue()).toBe("Small");
});

test("a step saved as passed stays passed when its screenshot fails: the debugger is detached during the screenshot", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-email");
  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  // Detach as soon as step 0 is reported passed while its screenshot is still pending: the
  // highlight lookup and the capture then fail. Watched in the panel to act within the window.
  const detached = recorder.panel.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const harness = (
          window as unknown as {
            harness: {
              runs: {
                type: string;
                run?: {
                  steps: { status: string; screenshot: { reason?: string } }[];
                };
              }[];
            };
          }
        ).harness;
        const timer = setInterval(() => {
          const last = harness.runs.at(-1);
          const step = last?.run?.steps[0];
          if (step?.status !== "passed") return;
          clearInterval(timer);
          const pending = step.screenshot.reason === "superseded";
          void chrome.tabs
            .query({ url: "http://127.0.0.1:4178/*" })
            .then((tabs) => {
              const id = tabs.at(-1)?.id;
              return id === undefined
                ? undefined
                : chrome.debugger.detach({ tabId: id });
            })
            .then(
              () => {
                resolve(pending);
              },
              () => {
                resolve(false);
              },
            );
        }, 2);
      }),
  );
  await recorder.command({
    type: "run_start",
    recordingId,
    values,
    windowId,
  });
  // The detach landed while the screenshot of step 0 was pending.
  expect(await detached).toBe(true);
  const result = (await runMessages(recorder)).findLast(
    (m): m is Extract<RunMessage, { type: "run" }> => m.type === "run",
  )?.run;
  if (result === undefined) throw new Error("no run");
  const final = await finalRun(recorder, result.id);
  expect(final.steps[0]).toMatchObject({
    status: "passed",
    dispatch: "dispatched",
    verification: [{ kind: "value" }],
  });
  expect(final.steps[0]?.screenshot.status).toBe("omitted");
  expect(final.stop).toEqual({
    stepIndex: 1,
    reason: "debugger_detached",
    dispatch: "none",
    detail: null,
  });
});

test("closing the run's tab stops the run as tab_closed", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-form");
  const started = await startAndWaitForStep(recorder, recordingId, values, 0);
  await runPage(context).close();
  const result = await finalRun(recorder, started.id);
  expect(result.status).toBe("stopped");
  expect(result.stop).toMatchObject({ stepIndex: 0, reason: "tab_closed" });
  expect(result.steps[0]?.screenshot).toEqual({
    status: "omitted",
    reason: "session_ended",
  });
});

test("a debugger detached from outside stops the run", async ({
  recorder,
  context,
}) => {
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-form");
  const started = await startAndWaitForStep(recorder, recordingId, values, 0);
  const tabId = await recorder.panel.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: "http://127.0.0.1:4178/*" });
    return tabs.at(-1)?.id;
  });
  await recorder.panel.evaluate(async (id) => {
    if (id !== undefined) await chrome.debugger.detach({ tabId: id });
  }, tabId);
  const result = await finalRun(recorder, started.id);
  expect(result.status).toBe("stopped");
  expect(result.stop).toMatchObject({
    stepIndex: 0,
    reason: "debugger_detached",
  });
  // Never attached again just to take a screenshot.
  expect(result.steps[0]?.screenshot).toEqual({
    status: "omitted",
    reason: "session_ended",
  });
});

test("a worker stopped during a run: the run is saved as interrupted, its debugger session released, never resumed", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  const recordingId = await recordOrder(recorder);
  await setReplayMode(context, "no-email");
  const started = await startAndWaitForStep(recorder, recordingId, values, 1);
  await stopWorker(context, recorder);
  await reconnectHarness(recorder);

  let stored: RunView | undefined;
  await expect
    .poll(async () => {
      const dump = JSON.parse(await storedEverything(recorder)) as {
        dump: { runs: RunView[] };
      };
      stored = dump.dump.runs.find((run) => run.id === started.id);
      return stored?.status;
    })
    .toBe("interrupted");
  // Step 0 had passed; step 1 was in progress: its outcome is unknown, nothing is repeated.
  expect(stored?.stop).toEqual({
    stepIndex: 1,
    reason: "interrupted",
    dispatch: "in_flight_unknown",
    detail: null,
  });
  expect(stored?.steps.map((step) => step.status)).toEqual([
    "passed",
    "stopped",
    "not_run",
    "not_run",
    "not_run",
    "not_run",
  ]);
  // The extension no longer holds a debugger session on the run's tab (a command needs one).
  const attached = await recorder.panel.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: "http://127.0.0.1:4178/*" });
    const tabId = tabs.at(-1)?.id;
    if (tabId === undefined) return "no tab";
    try {
      await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
        expression: "0",
      });
      return "attached";
    } catch (error) {
      return error instanceof Error && /not attached/i.test(error.message)
        ? "not attached"
        : "other error";
    }
  });
  expect(attached).toBe("not attached");
  const page = runPage(context);
  await page.waitForTimeout(500);
  expect(await page.locator("select[name=size]").inputValue()).toBe("Small");
  const stored2 = await storedEverything(recorder);
  expect(stored2).not.toContain("Grace");
});

// ---- Side panel: run form, live progress, stop, history, reopen, delete ----

test("side panel: run with inputs, see each step, stop a run, reopen and delete saved runs", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  await recordOrder(recorder);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${recorder.extensionId}/sidepanel.html`);
  await panel.getByRole("button", { name: /Place order/ }).click();
  await expect(
    panel.getByText(/Opens a new tab at 127\.0\.0\.1:4178\/recording\.html/),
  ).toBeVisible();
  // Values are typed into labelled fields; an empty email makes the last step unverifiable.
  await panel.getByLabel(/Customer name/).fill("Grace Hopper");
  await expect(
    panel.getByText(/The run will stop before step 6/),
  ).toBeVisible();
  await panel.getByLabel(/Email/).fill("grace@example.test");
  await expect(panel.getByText(/The run will stop before step/)).toHaveCount(0);
  await panel.getByRole("button", { name: "Run" }).click();

  // The panel follows the run and shows its outcome.
  await expect(panel.getByTestId("run-outcome")).toHaveText(
    /Completed: every step was performed/,
    { timeout: 20_000 },
  );
  await expect(panel.getByTestId("run-progress")).toHaveText(
    "Completed · 6 of 6 steps passed",
  );
  await expect(panel.getByText("destination confirmed")).toBeVisible();

  // A stopped run: Stop while the run waits for its first target.
  await setReplayMode(context, "no-form");
  await panel.bringToFront();
  await panel.getByRole("button", { name: "Back" }).click();
  await panel.getByLabel(/Customer name/).fill("Ada");
  await panel.getByLabel(/Email/).fill("ada@example.test");
  await panel.getByRole("button", { name: "Run" }).click();
  await expect(panel.getByTestId("run-progress")).toHaveText("Step 1 of 6");
  await panel.getByRole("button", { name: "Stop" }).click();
  const outcome = panel.getByTestId("run-outcome");
  await expect(outcome).toContainText("Cancelled at step 1");
  await expect(outcome).toContainText("You stopped the run.");
  await expect(outcome).toContainText(
    "Nothing was done on the page in this step.",
  );

  // History survives a reload; a run reopens from storage and can be deleted.
  await panel.reload();
  await panel.getByRole("button", { name: /Place order · Completed/ }).click();
  await expect(panel.getByTestId("run-progress")).toHaveText(
    "Completed · 6 of 6 steps passed",
  );
  await panel.getByRole("button", { name: "Delete run" }).click();
  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(panel.getByText("Run deleted.")).toBeVisible();
  await expect(
    panel.getByRole("button", { name: /Place order · Completed/ }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: /Place order · Cancelled/ }),
  ).toBeVisible();
  const stored = await storedEverything(recorder);
  for (const value of ["Grace", "Hopper", "grace@example", "ada@example"])
    expect(stored).not.toContain(value);
});

// ---- Run screenshots: sanitized, run values covered, nothing raw stored ----

interface Probe {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Pixels of a stored run screenshot: magenta (sensitive fixture fields) and coverage of probes. */
function inspectRunScreenshot(
  page: Page,
  assetId: string,
  probes: Probe[],
): Promise<{ magenta: number; covered: number[]; type: string }> {
  return page.evaluate(
    async ({ assetId, probes }) => {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const request = indexedDB.open("show-me-once");
        request.onsuccess = () => {
          const get = request.result
            .transaction("runScreenshots")
            .objectStore("runScreenshots")
            .get(assetId);
          get.onsuccess = () => {
            const row = get.result as { blob?: unknown } | undefined;
            if (row?.blob instanceof Blob) resolve(row.blob);
            else reject(new Error("run screenshot missing"));
          };
        };
      });
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (context === null) throw new Error("no 2d context");
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
      const near = (i: number, r: number, g: number, b: number): boolean =>
        Math.abs((data[i] ?? 0) - r) < 48 &&
        Math.abs((data[i + 1] ?? 0) - g) < 48 &&
        Math.abs((data[i + 2] ?? 0) - b) < 48;
      let magenta = 0;
      for (let i = 0; i < data.length; i += 4)
        if (near(i, 255, 0, 255)) magenta += 1;
      const covered = probes.map((rect) => {
        let hits = 0;
        let total = 0;
        for (
          let y = Math.ceil(rect.y + 2);
          y < rect.y + rect.height - 2;
          y += 1
        )
          for (
            let x = Math.ceil(rect.x + 2);
            x < rect.x + rect.width - 2;
            x += 1
          ) {
            total += 1;
            if (near((y * bitmap.width + x) * 4, 0x3f, 0x46, 0x52)) hits += 1;
          }
        return total === 0 ? 0 : hits / total;
      });
      return { magenta, covered, type: blob.type };
    },
    { assetId, probes },
  );
}

test("run screenshots are sanitized: a run value echoed by the page is covered; no raw capture or value is stored", async ({
  recorder,
  context,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#greet").pressSequentially("Ada");
  await page.locator("#toggle").click(); // aria-expanded change: verifiable
  await recorder.waitFor(
    (s) => s.steps?.[1]?.effects?.stateChanges !== undefined,
  );
  const state = await recorder.stop();
  const name = state.inputs?.[0]?.name ?? "missing";
  const recordingId = await save(recorder, "Greeting");
  await page.close();

  const canary = "Zebediah";
  const result = finished(await run(recorder, recordingId, { [name]: canary }));
  expect(result.status).toBe("completed");
  const shots = result.steps.map((step) => step.screenshot);
  // Every passed step has a screenshot or an explicit omission reason.
  for (const shot of shots)
    expect(
      shot.status === "captured" ||
        (shot.status === "omitted" && typeof shot.reason === "string"),
    ).toBe(true);
  const last = shots[1] as { status: string; assetId?: string };
  if (last.status !== "captured" || last.assetId === undefined)
    throw new Error(
      `expected a captured run screenshot: ${JSON.stringify(last)}`,
    );

  const runTab = runPage(context);
  const echo = await runTab.evaluate((needle) => {
    const node = document.getElementById("echo")?.firstChild;
    const text = node?.textContent;
    if (node == null || text == null) throw new Error("echo");
    const range = document.createRange();
    range.setStart(node, text.indexOf(needle));
    range.setEnd(node, text.indexOf(needle) + needle.length);
    const r = range.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, canary);
  expect(await runTab.locator("#echo").textContent()).toContain(canary);
  // The same value rendered across three adjacent elements is covered too.
  const split = await splitEchoRect(runTab, canary);
  const report = await inspectRunScreenshot(recorder.panel, last.assetId, [
    echo,
    split,
  ]);
  expect(report.type).toBe("image/webp");
  expect(report.covered[0]).toBeGreaterThan(0.95);
  expect(report.covered[1]).toBeGreaterThan(0.95);
  expect(report.magenta).toBe(0);

  // Nowhere in storage: run records, screenshots metadata, session storage, diagnostics.
  const stored = await storedEverything(recorder);
  expect(stored).toContain(last.assetId);
  expect(stored).not.toContain(canary);
  expect(stored).not.toMatch(/data:image/);
});
