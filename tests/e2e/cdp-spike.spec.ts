import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { RunResult } from "../../apps/extension/src/cdp/run.js";
import type { SpikeResponse } from "../../apps/extension/src/spike/messages.js";
import { unicodeSamples } from "../../apps/extension/src/spike/scenarios.js";

// The spike build (pnpm build:spike): the production worker plus the M0 spike page and handlers.
const extensionPath = path.resolve("dist/extension-spike");
const fixtureUrl = "http://127.0.0.1:4178/cdp-spike.html";

interface FixtureEvent {
  type: string;
  target: string;
  trusted: boolean;
  inputType?: string;
  data?: string;
  key?: string;
}

interface Harness {
  spikePage: Page;
  open(query?: string): Promise<{ tabId: number; page: Page }>;
  send(message: object): Promise<SpikeResponse>;
  run(tabId: number, scenarioId: string): Promise<RunResult>;
}

const test = base.extend<{ context: BrowserContext; harness: Harness }>({
  context: async ({ playwright }, use) => {
    const context = await playwright.chromium.launchPersistentContext("", {
      channel: "chromium",
      headless: process.env.HEADED !== "1",
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    await use(context);
    await context.close();
  },
  harness: async ({ context }, use) => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    const spikePage = await context.newPage();
    await spikePage.goto(
      `chrome-extension://${new URL(worker.url()).host}/spike.html`,
    );
    const send = (message: object): Promise<SpikeResponse> =>
      spikePage.evaluate(
        (m) => chrome.runtime.sendMessage<object, SpikeResponse>(m),
        message,
      );
    await use({
      spikePage,
      // The extension creates the tab, so the tab id is known without the "tabs" permission.
      open: async (query = "") => {
        const url = query === "" ? fixtureUrl : `${fixtureUrl}?${query}`;
        const [page, tabId] = await Promise.all([
          context.waitForEvent("page"),
          spikePage.evaluate(
            async (u) => (await chrome.tabs.create({ url: u })).id,
            url,
          ),
        ]);
        await page.waitForLoadState("load");
        if (tabId === undefined) throw new Error("tab id missing");
        return { tabId, page };
      },
      send,
      run: async (tabId, scenarioId) => {
        const response = await send({ type: "run", tabId, scenarioId });
        if (response.kind !== "run_result")
          throw new Error(`run rejected: ${JSON.stringify(response)}`);
        return response.result;
      },
    });
  },
});

const fixtureEvents = (page: Page): Promise<FixtureEvent[]> =>
  page.evaluate(
    () =>
      (window as unknown as { __fixtureEvents: FixtureEvent[] })
        .__fixtureEvents,
  );

const inputCommands = (result: RunResult): string[] =>
  result.commandLog
    .filter((entry) => entry.method.startsWith("Input."))
    .map((entry) => `${entry.label ?? entry.method}:${entry.outcome}`);

/** Evidence for the findings document; written under test-results/ (gitignored). */
async function saveEvidence(name: string, evidence: object): Promise<void> {
  await writeFile(
    test.info().outputPath(`${name}.json`),
    JSON.stringify(evidence, null, 2),
  );
}

/**
 * Waits until the active run has sent `command` to the debugger (see the spike worker's
 * "progress" message): the phase of the run itself, not a time. "Runtime.callFunctionOn" is the
 * first query of a step's target resolution (the commands before it only attach, create the
 * isolated world and install the helpers), so once it was sent the executor is in step 0.
 */
async function untilSent(harness: Harness, command: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await harness.send({ type: "progress" });
        return (
          response.kind === "progress" && response.commands.includes(command)
        );
      },
      { message: `the run never sent ${command}` },
    )
    .toBe(true);
}

async function expectDetached(harness: Harness, tabId: number): Promise<void> {
  expect(await harness.send({ type: "status", tabId })).toEqual({
    kind: "status",
    running: false,
    extensionAttached: false,
  });
}

async function expectCleanDetach(
  harness: Harness,
  tabId: number,
  result: RunResult,
): Promise<void> {
  expect(result.cleanup).toEqual({
    objectGroupRelease: "ok",
    detach: "ok",
    pendingCommandsAtClose: 0,
  });
  await expectDetached(harness, tabId);
}

/**
 * Execution contexts in the page and window listeners left in show-me-once isolated worlds, seen
 * through Playwright's own CDP session. Observed: getEventListeners reports only the listeners of the
 * world that owns the window wrapper, and omits the handler without an object group, so listeners are
 * counted per show-me-once world (the extension registers nothing else on window there).
 */
async function inspectWorlds(
  page: Page,
): Promise<{ names: string[]; probeListeners: number }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const contexts: { id: number; name: string }[] = [];
    cdp.on("Runtime.executionContextCreated", (event) =>
      contexts.push(event.context),
    );
    await cdp.send("Runtime.enable");
    let probeListeners = 0;
    for (const context of contexts.filter((c) => c.name === "show-me-once")) {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: "window",
        contextId: context.id,
      });
      if (result.objectId === undefined) continue;
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
        objectId: result.objectId,
      });
      probeListeners += listeners.length;
    }
    return { names: contexts.map((c) => c.name), probeListeners };
  } finally {
    await cdp.detach();
  }
}

const probeListenerCount = async (page: Page): Promise<number> =>
  (await inspectWorlds(page)).probeListeners;

async function expectStopped(
  harness: Harness,
  scenarioId: string,
  query: string,
  expected: { reason: string; dispatch: string },
): Promise<{ result: RunResult; page: Page; tabId: number }> {
  const { tabId, page } = await harness.open(query);
  const result = await harness.run(tabId, scenarioId);
  await saveEvidence(scenarioId, { result, events: await fixtureEvents(page) });
  expect(result.status).toBe("stopped");
  expect(result.stop).toMatchObject({ stepIndex: 0, ...expected });
  await expectCleanDetach(harness, tabId, result);
  return { result, page, tabId };
}

const pressOrKeyCommands = (result: RunResult): string[] =>
  inputCommands(result).filter((c) => !c.startsWith("mouseMoved"));

test.describe("trusted input and verified effects", () => {
  test("click on a below-the-fold target", async ({ harness }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "click-increment");
    const events = await fixtureEvents(page);
    await saveEvidence("click-increment", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#counter")).toHaveText("1");
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const onButton = events.filter((e) => e.target === "increment");
    // focusin comes from Chrome's native mousedown default action, not from any script.
    expect(onButton.map((e) => e.type)).toEqual([
      "pointerdown",
      "mousedown",
      "focusin",
      "pointerup",
      "mouseup",
      "click",
    ]);
    expect(onButton.every((e) => e.trusted)).toBe(true);
    await expectCleanDetach(harness, tabId, result);
  });

  test("text replacement through Input.insertText", async ({ harness }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "replace-text");
    const events = await fixtureEvents(page);
    await saveEvidence("replace-text", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#name")).toHaveValue("Ada Lovelace");
    await expect(page.locator("#name-echo")).toHaveText("Ada Lovelace");
    const inputs = events.filter(
      (e) =>
        e.target === "name" && (e.type === "beforeinput" || e.type === "input"),
    );
    expect(inputs).toEqual([
      {
        type: "beforeinput",
        target: "name",
        trusted: true,
        inputType: "insertText",
        data: "Ada Lovelace",
      },
      {
        type: "input",
        target: "name",
        trusted: true,
        inputType: "insertText",
        data: "Ada Lovelace",
      },
    ]);
    // The command log records event types only, never typed text.
    expect(JSON.stringify(result)).not.toContain("Ada Lovelace");
    await expectCleanDetach(harness, tabId, result);
  });

  test("text replacement with the empty string", async ({ harness }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "clear-text");
    const events = await fixtureEvents(page);
    await saveEvidence("clear-text", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#name")).toHaveValue("");
    const inputs = events.filter(
      (e) => e.target === "name" && e.type === "input",
    );
    expect(inputs).toEqual([
      {
        type: "input",
        target: "name",
        trusted: true,
        inputType: "deleteContentBackward",
      },
    ]);
    await expectCleanDetach(harness, tabId, result);
  });

  test("Unicode: insertText vs per-character dispatchKeyEvent", async ({
    harness,
  }) => {
    test.setTimeout(90_000);
    const { tabId, page } = await harness.open();
    const matrix: object[] = [];
    for (const [sample, text] of Object.entries(unicodeSamples)) {
      for (const method of ["insertText", "keyEvents"] as const) {
        const before = (await fixtureEvents(page)).length;
        const result = await harness.run(tabId, `unicode-${sample}-${method}`);
        const actual = await page.locator("#unicode").inputValue();
        const events = (await fixtureEvents(page))
          .slice(before)
          .filter((e) => e.target === "unicode");
        const counts: Record<string, number> = {};
        for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
        matrix.push({
          sample,
          method,
          status: result.status,
          reason: result.stop?.reason,
          exact: actual === text,
          expectedLength: text.length,
          actualLength: actual.length,
          allTrusted: events.every((e) => e.trusted),
          eventCounts: counts,
          inputTypes: [
            ...new Set(
              events.flatMap((e) =>
                e.inputType === undefined ? [] : [e.inputType],
              ),
            ),
          ],
        });
        if (method === "insertText") {
          expect(
            result.status,
            `${sample}: ${JSON.stringify(result.stop)}`,
          ).toBe("completed");
          expect(actual).toBe(text);
        }
        expect(result.cleanup?.detach).toBe("ok");
      }
    }
    await saveEvidence("unicode-matrix", { matrix });
  });

  test("checkbox: check, uncheck, and no input when already in state", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "checkbox-toggle");
    const events = await fixtureEvents(page);
    await saveEvidence("checkbox-toggle", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#subscribe")).not.toBeChecked();
    const changes = events.filter(
      (e) => e.target === "subscribe" && e.type === "change",
    );
    expect(changes).toEqual([
      { type: "change", target: "subscribe", trusted: true },
      { type: "change", target: "subscribe", trusted: true },
    ]);

    const already = await harness.run(tabId, "checkbox-already");
    expect(already.status).toBe("completed");
    expect(already.steps[0]).toMatchObject({
      status: "passed",
      evidence: { alreadyInState: true },
    });
    expect(inputCommands(already)).toEqual([]);
    await expectCleanDetach(harness, tabId, already);
  });

  test("native select: keyboard selection skips disabled options; disabled option stops", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "select-option");
    const events = await fixtureEvents(page);
    await saveEvidence("select-option", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#country")).toHaveValue("bg");
    const onSelect = events.filter((e) => e.target === "country");
    expect(onSelect.every((e) => e.trusted)).toBe(true);
    // Down×2 to France (Germany is disabled and skipped), Up×1 to Bulgaria; one change per arrow press.
    expect(onSelect.filter((e) => e.type === "change")).toHaveLength(3);
    expect(
      onSelect.filter((e) => e.type === "click" || e.type === "mousedown"),
    ).toEqual([]);

    const disabled = await harness.run(tabId, "select-disabled-option");
    expect(disabled.stop).toMatchObject({
      reason: "target_disabled",
      dispatch: "preparatory",
    });
    expect(inputCommands(disabled)).toEqual([]);
    await expect(page.locator("#country")).toHaveValue("bg");
    await expectCleanDetach(harness, tabId, disabled);
  });
});

test.describe("coordinate conversion regression (DOM.getNodeForLocation uses document coordinates)", () => {
  test("vertical page scroll plus a nested container scrolled on both axes", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const result = await harness.run(tabId, "click-nested");
    const events = await fixtureEvents(page);
    await saveEvidence("click-nested", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#nested-counter")).toHaveText("1");
    const scroll = await page.evaluate(() => {
      const scroller = document.getElementById("nested-scroller");
      return {
        pageY: window.scrollY,
        top: scroller?.scrollTop ?? 0,
        left: scroller?.scrollLeft ?? 0,
      };
    });
    expect(scroll.pageY).toBeGreaterThan(0);
    expect(scroll.top).toBeGreaterThan(0);
    expect(scroll.left).toBeGreaterThan(0);
    const clicks = events.filter((e) => e.type === "click");
    expect(clicks).toEqual([
      { type: "click", target: "nested-target", trusted: true },
    ]);
    await expectCleanDetach(harness, tabId, result);
  });

  test("horizontal page scroll", async ({ harness }) => {
    const { tabId, page } = await harness.open("wide=1");
    const result = await harness.run(tabId, "click-far-right");
    const events = await fixtureEvents(page);
    await saveEvidence("click-far-right", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#wide-counter")).toHaveText("1");
    expect(await page.evaluate(() => window.scrollX)).toBeGreaterThan(0);
    const clicks = events.filter((e) => e.type === "click");
    expect(clicks).toEqual([
      { type: "click", target: "far-right", trusted: true },
    ]);
    await expectCleanDetach(harness, tabId, result);
  });
});

test.describe("target availability, identity and interactability", () => {
  test("delayed target is found within the deadline", async ({ harness }) => {
    const { tabId, page } = await harness.open("delay=800");
    const result = await harness.run(tabId, "delayed-target");
    await saveEvidence("delayed-target", { result });
    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    await expect(page.locator("#counter")).toHaveText("1");
    await expectCleanDetach(harness, tabId, result);
  });

  test("missing target stops at the deadline with no input", async ({
    harness,
  }) => {
    const { result } = await expectStopped(harness, "missing-target", "", {
      reason: "target_not_found",
      dispatch: "none",
    });
    expect(inputCommands(result)).toEqual([]);
  });

  test("target replaced by hover is re-resolved; one click lands on the new node", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open("replace=hover-once");
    const result = await harness.run(tabId, "replace-hover-once");
    const events = await fixtureEvents(page);
    await saveEvidence("replace-hover-once", { result, events });

    expect(result.status, JSON.stringify(result.stop)).toBe("completed");
    expect(result.steps[0]).toMatchObject({ evidence: { replacements: 1 } });
    await expect(page.locator("#replace-counter")).toHaveText("1");
    expect(
      await page.locator(".replaceable").getAttribute("data-generation"),
    ).toBe("1");
    expect(events.filter((e) => e.type === "click")).toHaveLength(1);
    expect(pressOrKeyCommands(result)).toEqual([
      "mousePressed:ok",
      "mouseReleased:ok",
    ]);
    await expectCleanDetach(harness, tabId, result);
  });

  test("target replaced on every hover stops without pressing", async ({
    harness,
  }) => {
    const { result, page } = await expectStopped(
      harness,
      "replace-hover-always",
      "replace=hover-always",
      {
        reason: "target_unstable",
        dispatch: "preparatory",
      },
    );
    expect(pressOrKeyCommands(result)).toEqual([]);
    expect(inputCommands(result).length).toBeGreaterThan(0); // hover moves were sent and are reported
    await expect(page.locator("#replace-counter")).toHaveText("0");
  });

  test("replacement between hit-test and press (residual race) is detected, not retried", async ({
    harness,
  }) => {
    const { result, page } = await expectStopped(
      harness,
      "replace-on-press",
      "replace=press",
      {
        reason: "delivery_not_verified",
        dispatch: "dispatched",
      },
    );
    expect(pressOrKeyCommands(result)).toEqual([
      "mousePressed:ok",
      "mouseReleased:ok",
    ]);
    await expect(page.locator("#replace-counter")).toHaveText("0");
  });

  test("continuously moving target stops without pressing", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open("move=1");
    // Precondition: the fixture really animates (rAF stops in tabs that are not being rendered).
    const motion = await page.evaluate(async () => {
      const left = (): number =>
        document.getElementById("moving")?.getBoundingClientRect().left ?? 0;
      const lefts = [left()];
      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        lefts.push(left());
      }
      return {
        lefts,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
      };
    });
    const result = await harness.run(tabId, "moving-target");
    await saveEvidence("moving-target", {
      motion,
      result,
      events: await fixtureEvents(page),
    });
    expect(new Set(motion.lefts).size, JSON.stringify(motion)).toBeGreaterThan(
      1,
    );
    expect(result.status).toBe("stopped");
    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "target_moving",
      dispatch: "preparatory",
    });
    await expectCleanDetach(harness, tabId, result);
    // Hover moves may be sent (and are reported as preparatory); a press must never be.
    expect(pressOrKeyCommands(result)).toEqual([]);
    expect(
      (await fixtureEvents(page)).filter((e) => e.target === "moving"),
    ).toEqual([]);
  });

  test("hidden duplicate keeps the target ambiguous", async ({ harness }) => {
    const { result } = await expectStopped(harness, "ambiguous-target", "", {
      reason: "ambiguous_target",
      dispatch: "none",
    });
    expect(inputCommands(result)).toEqual([]);
  });

  test("disabled target", async ({ harness }) => {
    const { result } = await expectStopped(harness, "disabled-target", "", {
      reason: "target_disabled",
      dispatch: "none",
    });
    expect(inputCommands(result)).toEqual([]);
  });

  test("obstructed target", async ({ harness }) => {
    const { result } = await expectStopped(harness, "obstructed-target", "", {
      reason: "target_obstructed",
      dispatch: "preparatory",
    });
    expect(inputCommands(result)).toEqual([]);
  });

  for (const [scenarioId, fakeValue] of [
    ["sensitive-password", "FAKE-pw-1"],
    ["sensitive-otp", "FAKE-000000"],
  ] as const) {
    test(`sensitive field (${scenarioId}) stops before input and leaks no value`, async ({
      harness,
    }) => {
      const { result, page } = await expectStopped(harness, scenarioId, "", {
        reason: "sensitive_target",
        dispatch: "none",
      });
      expect(inputCommands(result)).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(fakeValue);
      expect(JSON.stringify(await fixtureEvents(page))).not.toContain(
        fakeValue,
      );
    });
  }
});

test.describe("cancellation, timeouts, detachment and cleanup", () => {
  test("cancel while waiting: no input, subsequent step never starts; concurrent run is rejected", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const running = harness.run(tabId, "wait-for-cancel");
    // The executor is waiting for a target that never appears.
    await untilSent(harness, "Runtime.callFunctionOn");
    expect(
      await harness.send({ type: "run", tabId, scenarioId: "click-increment" }),
    ).toEqual({
      kind: "rejected",
      reason: "busy",
    });
    expect(await harness.send({ type: "cancel" })).toEqual({
      kind: "cancel_ack",
      hadActiveRun: true,
    });
    const result = await running;
    await saveEvidence("cancel-while-waiting", { result });

    expect(result.status).toBe("stopped");
    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "cancelled",
      dispatch: "none",
    });
    expect(result.steps).toHaveLength(1);
    expect(inputCommands(result)).toEqual([]);
    await expect(page.locator("#counter")).toHaveText("0");
    await expectCleanDetach(harness, tabId, result);
  });

  test("cancel during an in-flight press: gesture completed, effect reported unknown, next step not started", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open(
      "freeze=3000&freezeOn=mousedown",
    );
    const running = harness.run(tabId, "cancel-during-press");
    // The press is sent; its mousedown handler then blocks the renderer for 3 s, so it is in flight.
    await untilSent(harness, "Input.dispatchMouseEvent:mousePressed");
    expect(await harness.send({ type: "cancel" })).toEqual({
      kind: "cancel_ack",
      hadActiveRun: true,
    });
    const result = await running;
    await page.waitForTimeout(3000);
    await saveEvidence("cancel-during-press", {
      result,
      events: await fixtureEvents(page),
    });

    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "cancelled",
      dispatch: "in_flight_unknown",
    });
    expect(result.stop?.detail).toContain("gesture release: sent");
    expect(inputCommands(result)).toEqual([
      "mouseMoved:ok",
      "mousePressed:cancelled",
      "mouseReleased:ok",
    ]);
    // Completing the started gesture produced the click: cancellation did not roll it back.
    await expect(page.locator("#freeze-counter")).toHaveText("1");
    await expect(page.locator("#counter")).toHaveText("0");
    expect(result.cleanup?.detach).toBe("ok");
    await expectDetached(harness, tabId);
  });

  test("command timeout on an in-flight release: no retry, bounded cleanup, probe self-expires", async ({
    harness,
  }) => {
    test.setTimeout(45_000);
    const { tabId, page } = await harness.open("freeze=3000");
    const started = Date.now();
    const result = await harness.run(tabId, "freeze-timeout");
    const runMs = Date.now() - started;
    await page.waitForTimeout(3000);
    const listenersAfterUnfreeze = await probeListenerCount(page);
    await saveEvidence("freeze-timeout", {
      result,
      runMs,
      listenersAfterUnfreeze,
      events: await fixtureEvents(page),
    });

    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "dispatch_outcome_unknown",
      dispatch: "in_flight_unknown",
    });
    expect(inputCommands(result)).toEqual([
      "mouseMoved:ok",
      "mousePressed:ok",
      "mouseReleased:timeout",
    ]);
    await expect(page.locator("#freeze-counter")).toHaveText("1");
    await expect(page.locator("#counter")).toHaveText("0");
    // Cleanup never waited for the frozen renderer longer than its bounds.
    expect(runMs).toBeLessThan(3000 + 2000);
    expect(result.cleanup?.detach).toBe("ok");
    expect(result.cleanup?.pendingCommandsAtClose).toBe(0);
    await expectDetached(harness, tabId);
    // If removal timed out, the page-side probe removes itself after its TTL.
    await expect
      .poll(() => probeListenerCount(page), { timeout: 15_000 })
      .toBe(0);
  });

  test("closing the tab while running reports debugger_detached(target_closed)", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const running = harness.run(tabId, "wait-for-cancel");
    await untilSent(harness, "Runtime.callFunctionOn");
    await page.close();
    const result = await running;
    await saveEvidence("tab-closed", { result });

    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "debugger_detached",
      dispatch: "none",
    });
    expect(result.cleanup).toMatchObject({
      detach: "skipped_detached",
      detachReason: "target_closed",
    });
    expect(inputCommands(result)).toEqual([]);
  });

  test("repeated runs: one click each, no accumulated probe listeners", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const results: RunResult[] = [];
    for (let i = 0; i < 3; i += 1)
      results.push(await harness.run(tabId, "click-repeat"));
    const worlds = await inspectWorlds(page);
    const listeners = worlds.probeListeners;
    await saveEvidence("repeated-runs", {
      results,
      contexts: worlds.names,
      isolatedWorlds: worlds.names.filter((n) => n === "show-me-once").length,
      listeners,
    });

    expect(results.map((r) => r.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    await expect(page.locator("#counter")).toHaveText("3");
    const clicks = (await fixtureEvents(page)).filter(
      (e) => e.type === "click" && e.target === "increment",
    );
    expect(clicks).toHaveLength(3);
    expect(listeners).toBe(0);
    for (const result of results)
      expect(result.cleanup?.objectGroupRelease).toBe("ok");
    await expectDetached(harness, tabId);
  });

  test("positive control: the listener check does see isolated-world listeners", async ({
    harness,
  }) => {
    const { page } = await harness.open();
    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "show-me-once",
    });
    await cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression: "window.addEventListener('click', () => {}, true)",
    });
    await cdp.detach();
    expect(await probeListenerCount(page)).toBe(1);
  });
});

test("Playwright and chrome.debugger coexist on the same tab", async ({
  harness,
}) => {
  const { tabId, page } = await harness.open("delay=1500");
  const running = harness.run(tabId, "delayed-target");
  await untilSent(harness, "Runtime.callFunctionOn");
  // While the extension holds its session and waits for the target, Playwright drives the same tab.
  expect(await harness.send({ type: "status", tabId })).toEqual({
    kind: "status",
    running: true,
    extensionAttached: true,
  });
  expect(await page.evaluate(() => document.title)).toBe("CDP spike fixture");
  await page.locator("#subscribe").check();
  await expect(page.locator("#subscribe")).toBeChecked();
  const result = await running;
  await saveEvidence("coexistence", {
    result,
    events: await fixtureEvents(page),
  });

  expect(result.status, JSON.stringify(result.stop)).toBe("completed");
  await expect(page.locator("#counter")).toHaveText("1");
  await expectCleanDetach(harness, tabId, result);
  // After the extension detaches, Playwright's own session still works.
  await page.locator("#increment").click();
  await expect(page.locator("#counter")).toHaveText("2");
});

test("target tab in the background: verified success or typed stop, never a false success", async ({
  harness,
}) => {
  const { tabId, page } = await harness.open();
  // Manual use opens the spike page as the active tab, leaving the target tab in the background.
  await harness.spikePage.bringToFront();
  const visibility = await page.evaluate(() => document.visibilityState);
  // Observed: headless Chromium keeps the backgrounded tab "visible", so the condition cannot be produced there.
  test.skip(
    visibility !== "hidden",
    `target tab is ${visibility}; run with HEADED=1 or validate manually`,
  );
  const result = await harness.run(tabId, "click-increment");
  const counter = await page.locator("#counter").textContent();
  await saveEvidence("background-tab", {
    visibility,
    result,
    counter,
    events: await fixtureEvents(page),
  });

  if (result.status === "completed") {
    expect(counter).toBe("1");
  } else {
    expect(result.status).toBe("stopped");
    expect(result.stop?.reason).toBeDefined();
  }
  expect(result.cleanup?.detach).toBe("ok");
  await expectDetached(harness, tabId);
});

test.describe("foreground execution contract", () => {
  const foregroundState = (harness: Harness, tabIds: number[]) =>
    harness.spikePage.evaluate(async (ids) => {
      const state: Record<string, { active: boolean; windowFocused: boolean }> =
        {};
      for (const id of ids) {
        const tab = await chrome.tabs.get(id);
        const browserWindow = await chrome.windows.get(tab.windowId);
        state[String(id)] = {
          active: tab.active,
          windowFocused: browserWindow.focused,
        };
      }
      return state;
    }, tabIds);

  test("activates exactly the target tab and focuses its window before input; other tabs and windows get nothing", async ({
    context,
    harness,
  }) => {
    const target = await harness.open();
    // A decoy fixture tab becomes the active tab of the target's window.
    const decoy = await harness.open();
    // Another window with its own fixture tab takes the focus.
    const [otherPage, otherTabId] = await Promise.all([
      context.waitForEvent("page"),
      harness.spikePage.evaluate(async (u) => {
        const created = await chrome.windows.create({ url: u, focused: true });
        return created?.tabs?.[0]?.id;
      }, fixtureUrl),
    ]);
    await otherPage.waitForLoadState("load");
    if (otherTabId === undefined) throw new Error("tab id missing");
    const before = await foregroundState(harness, [
      target.tabId,
      decoy.tabId,
      otherTabId,
    ]);
    // Headless Chromium does not model OS window focus (creating a focused window leaves the first one
    // reported as focused too), so only tab selection is a reliable precondition here; real focus is manual.
    expect(before[String(target.tabId)]?.active).toBe(false);

    const result = await harness.run(target.tabId, "click-increment");
    await saveEvidence("foreground-contract", { before, result });

    expect(result.status).toBe("completed");
    await expect(target.page.locator("#counter")).toHaveText("1");
    const after = await foregroundState(harness, [
      target.tabId,
      decoy.tabId,
      otherTabId,
    ]);
    expect(after[String(target.tabId)]).toEqual({
      active: true,
      windowFocused: true,
    });
    expect(after[String(decoy.tabId)]?.active).toBe(false);
    // The other window's own active tab is untouched.
    expect(after[String(otherTabId)]?.active).toBe(true);
    expect(await fixtureEvents(decoy.page)).toEqual([]);
    expect(await fixtureEvents(otherPage)).toEqual([]);
  });

  test("a target that cannot be brought to the foreground stops before any browser input", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    await page.close();
    const result = await harness.run(tabId, "click-increment");
    expect(result).toMatchObject({
      status: "stopped",
      steps: [],
      stop: {
        stepIndex: -1,
        reason: "target_not_foreground",
        dispatch: "none",
      },
      commandLog: [],
    });
    expect(result.cleanup).toBeUndefined();
  });
});

test.describe("review regressions", () => {
  test("focus stolen after select-all: no text reaches any field", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open("steal=focus");
    const result = await harness.run(tabId, "focus-stolen");
    const events = await fixtureEvents(page);
    await saveEvidence("focus-stolen", { result, events });

    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "focus_lost",
      dispatch: "dispatched",
    });
    // Precondition evidence: the page really moved focus during preparation.
    expect(
      events.some((e) => e.type === "focusin" && e.target === "unicode"),
    ).toBe(true);
    await expect(page.locator("#unicode")).toHaveValue("");
    await expect(page.locator("#name")).toHaveValue("Prefilled value");
    expect(
      events.filter((e) => e.type === "beforeinput" || e.type === "input"),
    ).toEqual([]);
    expect(
      inputCommands(result).filter((c) => c.startsWith("Input.insertText")),
    ).toEqual([]);
    await expectCleanDetach(harness, tabId, result);
  });

  test("field turns sensitive after select-all: no text is entered", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open("steal=password");
    const result = await harness.run(tabId, "became-sensitive");
    const events = await fixtureEvents(page);
    await saveEvidence("became-sensitive", { result, events });

    expect(result.stop).toMatchObject({
      stepIndex: 0,
      reason: "sensitive_target",
      dispatch: "dispatched",
    });
    expect(await page.locator("#name").getAttribute("type")).toBe("password");
    await expect(page.locator("#name")).toHaveValue("Prefilled value");
    expect(
      events.filter((e) => e.type === "beforeinput" || e.type === "input"),
    ).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("FAKE-pw-2");
    await expectCleanDetach(harness, tabId, result);
  });

  test("native select: duplicate label and disabled optgroup stop; disabled group is skipped", async ({
    harness,
  }) => {
    const { tabId, page } = await harness.open();
    const duplicate = await harness.run(tabId, "select-duplicate-label");
    expect(duplicate.stop).toMatchObject({
      reason: "ambiguous_target",
      dispatch: "preparatory",
    });
    expect(duplicate.stop?.detail).toBe("2 options share the label");
    expect(inputCommands(duplicate)).toEqual([]);

    const disabledGroup = await harness.run(tabId, "select-disabled-group");
    expect(disabledGroup.stop).toMatchObject({
      reason: "target_disabled",
      dispatch: "preparatory",
    });
    expect(inputCommands(disabledGroup)).toEqual([]);
    await expect(page.locator("#region")).toHaveValue("");

    const across = await harness.run(tabId, "select-across-disabled-group");
    const events = await fixtureEvents(page);
    await saveEvidence("select-region", {
      duplicate,
      disabledGroup,
      across,
      events,
    });
    expect(across.status, JSON.stringify(across.stop)).toBe("completed");
    await expect(page.locator("#region")).toHaveValue("s1");
    const changes = events.filter(
      (e) => e.target === "region" && e.type === "change",
    );
    expect(changes).toEqual([
      { type: "change", target: "region", trusted: true },
      { type: "change", target: "region", trusted: true },
    ]);
    await expectCleanDetach(harness, tabId, across);
  });
});
