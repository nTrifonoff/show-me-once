import path from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  fixtureUrl,
  origin,
  splitEchoRect,
  test,
  type PanelState,
  reconnectHarness,
  stopWorker,
  type Recorder,
} from "./harness.js";
import { save } from "./recordings.js";

/**
 * M1 recording: the extension records trusted interactions performed by Playwright (CDP input,
 * isTrusted: true) on deterministic fixtures. Commands go through the same "panel" port as the side
 * panel. Fake values only.
 */

const types = (state: PanelState): string[] =>
  (state.steps ?? []).map((step) =>
    step.action.type === "unsupported"
      ? `unsupported:${step.action.reason ?? ""}`
      : step.action.type,
  );

/** Waits until the recorder has applied `count` steps. */
const steps = (recorder: Recorder, count: number) =>
  recorder.waitFor((s) => (s.steps?.length ?? 0) >= count);

test("records fills, select, checkbox, radio and a navigating submit; no typed values", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);

  await page.getByLabel("Customer name").click();
  await page.getByLabel("Customer name").pressSequentially("Ada Lovelace");
  await page.getByLabel("Email").click();
  await page.getByLabel("Email").pressSequentially("ada@example.test");
  await steps(recorder, 2);
  await page.getByLabel("Size").focus();
  await page.keyboard.press("ArrowDown"); // trusted keyboard change; selectOption() is not trusted
  await page.getByText("Bacon").click(); // the label: one check step, not label + input clicks
  await page.getByLabel("Courier").check();
  await steps(recorder, 5);
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.getByRole("button", { name: "Place order" }).click(),
  ]);
  await recorder.waitFor(
    (s) => s.steps?.[5]?.effects?.navigation !== undefined,
  );
  await page.getByLabel("Notes").pressSequentially("Deliver fast");
  await page.getByRole("button", { name: "Done" }).click();
  await steps(recorder, 8);
  const state = await recorder.stop();

  expect(types(state)).toEqual([
    "fill",
    "fill",
    "select",
    "check",
    "check",
    "click",
    "fill",
    "click",
  ]);
  const [, , select, bacon, courier, submit] = state.steps ?? [];
  expect(select?.action.option?.label).toBe("Medium");
  expect(bacon?.action).toMatchObject({
    checked: true,
    target: { name: "Bacon" },
  });
  expect(courier?.action).toMatchObject({
    checked: true,
    target: { name: "Courier" },
  });
  expect(submit?.effects?.navigation).toEqual({
    kind: "document",
    // Exact typed values become references to their inputs; other query values stay blank.
    displayUrl: `${origin}/recording-next.html?custname={{${state.steps?.[0]?.action.inputId ?? "missing"}}}&email={{${state.steps?.[1]?.action.inputId ?? "missing"}}}&comments=&size=&bacon=&delivery=`,
    // What replay verifies: fixed values kept, typed ones as references, ordered by name.
    verifyUrl: `${origin}/recording-next.html?bacon=on&comments=&custname={{${state.steps?.[0]?.action.inputId ?? "missing"}}}&delivery=courier&email={{${state.steps?.[1]?.action.inputId ?? "missing"}}}&size=Medium`,
    inputDependent: true, // the query held typed values
  });
  expect(state.inputs?.map((input) => [input.label, input.name])).toEqual([
    ["Customer name", "customer_name"],
    ["Email", "email"],
    ["Notes", "notes"],
  ]);
  // No typed value anywhere: state, panel messages or the service worker's session storage.
  const everything = JSON.stringify(state) + (await recorder.sessionStorage());
  for (const typed of ["Ada", "Lovelace", "ada@example", "Deliver fast"])
    expect(everything).not.toContain(typed);
});

test("text editing: continued typing merges; A-B-A and identical labels stay distinct", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  const ship = page.locator("input[name=ship_name]");
  const bill = page.locator("input[name=bill_name]");
  await ship.pressSequentially("one");
  await ship.blur();
  await ship.pressSequentially(" two"); // same element, nothing in between: merged
  await bill.pressSequentially("three");
  await ship.pressSequentially(" four");
  await steps(recorder, 3);
  await page.locator("section[aria-labelledby=ship-h] button").click();
  await page.locator("section[aria-labelledby=bill-h] button").click();
  const state = await steps(recorder, 5);

  expect(types(state)).toEqual(["fill", "fill", "fill", "click", "click"]);
  expect(state.inputs?.map((input) => input.label)).toEqual([
    "Name",
    "Name (Billing)",
    "Name (Shipping)",
  ]);
  const [shipDelete, billDelete] = (state.steps ?? []).slice(3);
  // Same name, told apart by context; ordinal is evidence only.
  expect(shipDelete?.action.target?.evidence).toEqual(
    expect.objectContaining({ sameRoleName: 2, sameRoleNameContext: 1 }),
  );
  expect(shipDelete?.action.target?.context.landmark?.name).toBe("Shipping");
  expect(billDelete?.action.target?.context.landmark?.name).toBe("Billing");
});

test("Enter in a search field: fill + press with navigation; the implicit submit click is not recorded", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Query").pressSequentially("blue shirts");
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.getByLabel("Query").press("Enter"),
  ]);
  const state = await recorder.waitFor(
    (s) => s.steps?.[1]?.effects?.navigation !== undefined,
  );
  await page.waitForTimeout(300);
  expect(types(await recorder.state())).toEqual(["fill", "press"]);
  expect(state.steps?.[1]?.effects?.navigation?.displayUrl).toBe(
    `${origin}/recording-next.html?q={{${state.steps?.[0]?.action.inputId ?? "missing"}}}`,
  );
});

test("sensitive fields become markers without metadata; nothing typed is kept", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#pw").pressSequentially("hunter2-FAKE");
  await page.locator("#otp").pressSequentially("123456");
  await page.locator("#card").pressSequentially("4111111111111111");
  await page.locator("#private-note").pressSequentially("private-FAKE");
  await page.locator("#pw").press("Enter");
  const state = await steps(recorder, 4);
  await page.waitForTimeout(300);
  expect(types(await recorder.state())).toEqual([
    "unsupported:sensitive_field",
    "unsupported:sensitive_field",
    "unsupported:sensitive_field",
    "unsupported:sensitive_field",
    "unsupported:sensitive_field",
  ]);
  for (const step of state.steps ?? []) {
    expect(step.action.label).toBeNull();
    expect(step.action.target).toBeUndefined();
    expect(step.screenshot).toEqual({
      status: "omitted",
      reason: "sensitive_step",
    });
  }
  const everything =
    JSON.stringify(await recorder.state()) + (await recorder.sessionStorage());
  for (const typed of ["hunter2", "123456", "4111", "private-FAKE"])
    expect(everything).not.toContain(typed);
});

test("rerendered and dynamic targets: one step each, with cheap effect evidence", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#swap").click();
  await page.waitForTimeout(700); // effect evidence is observed only without an intervening event
  await page.locator("#swap").click(); // the replacement element
  await page.locator("#toggle").click();
  await page.waitForTimeout(700);
  await page.locator("#spa").click();
  await page.getByText("Clickable card").click();
  const state = await recorder.waitFor(
    (s) =>
      (s.steps?.length ?? 0) >= 5 &&
      s.steps?.[3]?.effects?.navigation !== undefined,
  );
  expect(types(state)).toEqual(["click", "click", "click", "click", "click"]);
  expect(state.steps?.[0]?.effects?.targetRemoved).toBe(true);
  expect(state.steps?.[0]?.action.target?.name).toBe("Swap me");
  expect(state.steps?.[2]?.effects?.stateChanges).toEqual([
    { property: "aria-expanded", before: "false", after: "true" },
  ]);
  expect(state.steps?.[3]?.effects?.navigation).toEqual({
    kind: "same_document",
    displayUrl: `${fixtureUrl}#/inbox`,
    verifyUrl: `${fixtureUrl}#/inbox`,
    inputDependent: false,
  });
  expect(state.steps?.[4]?.action.target).toMatchObject({
    role: "generic",
    name: "Clickable card",
  });
});

test("unsupported interactions are kept as markers", async ({ recorder }) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#volume").focus();
  await page.keyboard.press("ArrowRight"); // trusted input + change on a range control
  await page.frameLocator("iframe").locator("input").click();
  await page.locator("#toggle").dblclick();
  const state = await recorder.waitFor((s) =>
    types(s).includes("unsupported:double_click"),
  );
  expect(types(state)).toEqual(
    expect.arrayContaining([
      "unsupported:unsupported_control",
      "unsupported:frame",
      "unsupported:double_click",
    ]),
  );
});

test("recording and runs exclude each other; closing the tab ends in review", async ({
  recorder,
}) => {
  // A saved recording to start a panel run of (the side panel's run path).
  const first = await recorder.open();
  await first.page.bringToFront();
  await recorder.start(first.tabId);
  await first.page.locator("#toggle").click();
  await recorder.waitFor(
    (s) => s.steps?.[0]?.effects?.stateChanges !== undefined,
  );
  await recorder.stop();
  const recordingId = await save(recorder, "Toggle");
  await first.page.close();

  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await steps(recorder, 1);

  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  await recorder.command({
    type: "run_start",
    recordingId,
    values: {},
    windowId,
  });
  await expect
    .poll(() =>
      recorder.panel.evaluate(() =>
        (
          window as unknown as {
            harness: { runs: { type: string; reason?: string }[] };
          }
        ).harness.runs.map((m) => `${m.type}:${m.reason ?? ""}`),
      ),
    )
    .toEqual(["run_rejected:busy"]);
  expect((await recorder.state()).phase).toBe("recording");

  await recorder.command({ type: "start", tabId });
  await expect
    .poll(async () => (await recorder.notices()).map((n) => n.code))
    .toContain("busy");

  await page.close();
  const state = await recorder.waitFor((s) => s.phase === "review");
  expect(state.end).toBe("tab_closed");
  expect(types(state)).toEqual(["click"]);
});

test.describe("spike build", () => {
  // The M0 spike page's run and cancel messages exist only in the spike build (pnpm build:spike).
  test.use({ extensionPath: path.resolve("dist/extension-spike") });

  test("a spike-page run is refused while recording; its cancel leaves the recording alone", async ({
    recorder,
  }) => {
    const { tabId, page } = await recorder.open();
    await page.bringToFront();
    await recorder.start(tabId);
    await page.locator("#toggle").click();
    await steps(recorder, 1);

    const run: unknown = await recorder.panel.evaluate(
      (t) =>
        chrome.runtime.sendMessage({
          type: "run",
          tabId: t,
          scenarioId: "click-increment",
        }),
      tabId,
    );
    expect(run).toEqual({ kind: "rejected", reason: "busy" });
    const cancel: unknown = await recorder.panel.evaluate(() =>
      chrome.runtime.sendMessage({ type: "cancel" }),
    );
    expect(cancel).toEqual({ kind: "cancel_ack", hadActiveRun: false });
    expect((await recorder.state()).phase).toBe("recording");
  });
});

test("a page the recorder cannot run in is refused at start", async ({
  recorder,
}) => {
  const { tabId } = await recorder.open(
    `chrome-extension://${recorder.extensionId}/sidepanel.html`,
  );
  await recorder.command({ type: "start", tabId });
  await expect
    .poll(async () => (await recorder.notices()).map((n) => n.code))
    .toContain("not_recordable");
  expect((await recorder.state()).phase).toBe("idle");
});

// ---- Side panel, persistence ----

async function openSidePanel(
  context: BrowserContext,
  extensionId: string,
  tabId: number,
): Promise<Page> {
  const panel = await context.newPage();
  await panel.goto(
    `chrome-extension://${extensionId}/sidepanel.html?tabId=${String(tabId)}`,
  );
  return panel;
}

/** Everything stored in the extension's IndexedDB, as text (blobs as their size only). */
function dumpDatabase(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const request = indexedDB.open("show-me-once");
        request.onerror = () => {
          reject(new Error("open failed"));
        };
        request.onsuccess = () => {
          const db = request.result;
          const names = Array.from(db.objectStoreNames);
          const transaction = db.transaction(names);
          const out: Record<string, unknown[]> = {};
          for (const name of names) {
            const all = transaction.objectStore(name).getAll();
            all.onsuccess = () => {
              out[name] = (all.result as Record<string, unknown>[]).map((row) =>
                Object.fromEntries(
                  Object.entries(row).map(([key, value]) => [
                    key,
                    value instanceof Blob
                      ? `blob:${String(value.size)}`
                      : value,
                  ]),
                ),
              );
            };
          }
          transaction.oncomplete = () => {
            resolve(JSON.stringify(out));
          };
        };
      }),
  );
}

test("side panel: record, review, name, save, reopen; nothing typed is stored", async ({
  context,
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  const panel = await openSidePanel(context, recorder.extensionId, tabId);
  await expect(panel.getByText("No recordings yet")).toBeVisible();
  await panel.getByRole("button", { name: "Record this tab" }).click();
  await expect(panel.getByText("Recording", { exact: true })).toBeVisible();

  await page.bringToFront();
  await page.getByLabel("Customer name").pressSequentially("Grace Hopper");
  await page.getByText("Bacon").click();
  await expect(panel.getByText("Check “Bacon”")).toBeVisible();
  await expect(panel.getByText("Fill in “Customer name”")).toBeVisible();

  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(panel.getByText("Review recording")).toBeVisible();
  await panel.getByLabel("Recording name").fill("Order with bacon");
  await panel.getByLabel("Label for input customer_name").fill("Full name");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByText("Recording saved.")).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "Order with bacon" }),
  ).toBeVisible();
  await expect(panel.getByText("full_name")).toBeVisible();

  await panel.reload();
  await panel.getByRole("button", { name: /Order with bacon/ }).click();
  // The renamed input and the field it is typed into are named apart.
  await expect(
    panel.getByText("Type ‹Full name› into “Customer name”"),
  ).toBeVisible();
  await expect(panel.getByText("Check “Bacon”")).toBeVisible();

  const stored = await dumpDatabase(panel);
  expect(stored).toContain("Order with bacon");
  expect(stored).not.toContain("Grace");
  expect(stored).not.toContain("Hopper");
  expect(await recorder.sessionStorage()).not.toContain("Grace");
});

test("discard removes the draft and its screenshots; delete removes a saved recording", async ({
  context,
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  const panel = await openSidePanel(context, recorder.extensionId, tabId);
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await steps(recorder, 1);
  await page.waitForTimeout(800);
  await recorder.stop();
  await panel.bringToFront(); // background pages are throttled; clicks wait for stability
  const draft = JSON.parse(await dumpDatabase(panel)) as {
    screenshots: unknown[];
  };
  expect(draft.screenshots).toHaveLength(1); // the draft's sanitized screenshot is stored
  await panel.getByRole("button", { name: "Discard" }).click();
  await panel.getByRole("button", { name: "Discard" }).click(); // confirm
  await expect(panel.getByText("Recording discarded.")).toBeVisible();
  expect(JSON.parse(await dumpDatabase(panel))).toEqual({
    recordings: [],
    screenshots: [],
    runs: [],
    runScreenshots: [],
  });

  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await steps(recorder, 1);
  await recorder.stop();
  await panel.bringToFront();
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByText("Recording saved.")).toBeVisible();
  await panel.getByRole("button", { name: "Delete" }).click();
  await panel.getByRole("button", { name: "Delete" }).click(); // confirm
  await expect(panel.getByText("No recordings yet")).toBeVisible();
  expect(JSON.parse(await dumpDatabase(panel))).toEqual({
    recordings: [],
    screenshots: [],
    runs: [],
    runScreenshots: [],
  });
});

test("stored data is validated: malformed and unknown-version entries are reported, not shown", async ({
  context,
  recorder,
}) => {
  const { tabId } = await recorder.open();
  const panel = await openSidePanel(context, recorder.extensionId, tabId);
  await expect(panel.getByText("No recordings yet")).toBeVisible();
  await panel.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("show-me-once");
        request.onsuccess = () => {
          const transaction = request.result.transaction(
            "recordings",
            "readwrite",
          );
          const store = transaction.objectStore("recordings");
          store.put({ id: "broken", name: "<img src=x onerror=alert(1)>" });
          store.put({
            id: "future",
            format: "show-me-once/recording",
            schemaVersion: 99,
          });
          transaction.oncomplete = () => {
            resolve();
          };
          transaction.onerror = () => {
            reject(new Error("write failed"));
          };
        };
      }),
  );
  await panel.reload();
  await expect(
    panel.getByText("2 stored recordings could not be read and are not shown."),
  ).toBeVisible();
  await expect(panel.getByText("No recordings yet")).toBeVisible();
});

// ---- Screenshots ----

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PixelReport {
  width: number;
  height: number;
  type: string;
  /** Pixels close to a colour that only sensitive content uses on the fixture. */
  magenta: number;
  /** For each probe rect: share of its inner pixels close to the redaction colour. */
  covered: number[];
}

/** Decodes a stored screenshot inside the extension origin and inspects its pixels. */
function inspectScreenshot(
  page: Page,
  assetId: string,
  probes: Rect[],
): Promise<PixelReport> {
  return page.evaluate(
    async ({ assetId, probes }) => {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const request = indexedDB.open("show-me-once");
        request.onsuccess = () => {
          const get = request.result
            .transaction("screenshots")
            .objectStore("screenshots")
            .get(assetId);
          get.onsuccess = () => {
            const row = get.result as { blob?: unknown } | undefined;
            if (row?.blob instanceof Blob) resolve(row.blob);
            else reject(new Error("screenshot missing"));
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
      for (let i = 0; i < data.length; i += 4) {
        if (near(i, 255, 0, 255)) magenta += 1;
      }
      const covered = probes.map((rect) => {
        let hits = 0;
        let total = 0;
        // Inner area only (WebP edges blur); the fixture is captured at scale 1.
        for (
          let y = Math.ceil(rect.y + 2);
          y < rect.y + rect.height - 2;
          y += 1
        ) {
          for (
            let x = Math.ceil(rect.x + 2);
            x < rect.x + rect.width - 2;
            x += 1
          ) {
            total += 1;
            if (near((y * bitmap.width + x) * 4, 0x3f, 0x46, 0x52)) hits += 1;
          }
        }
        return total === 0 ? 0 : hits / total;
      });
      return {
        width: bitmap.width,
        height: bitmap.height,
        type: blob.type,
        magenta,
        covered,
      };
    },
    { assetId, probes },
  );
}

test("screenshots are redacted before storage: sensitive fields, masked areas, secret, IP and credential text", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await page.locator("#card-div").evaluate((element) => {
    element.scrollIntoView({ block: "start" });
  });
  // Keep the whole Account section in view as well.
  await page.locator("#volume").evaluate((element) => {
    element.scrollIntoView({ block: "nearest" });
  });
  await recorder.start(tabId);
  await page.locator("#card-div").click();
  await page.waitForTimeout(900);
  const state = await recorder.stop();
  const step = state.steps?.[0];
  if (step?.screenshot.status !== "captured") {
    throw new Error(
      `expected a captured screenshot, got ${JSON.stringify(step?.screenshot)}`,
    );
  }
  const shot = step.screenshot as unknown as {
    assetId: string;
    viewport: { width: number; height: number };
    highlight: Rect;
    redactions: number;
  };

  const probes = await page.evaluate(() => {
    const rect = (r: DOMRect) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
    });
    const byId = (id: string) => {
      const element = document.getElementById(id);
      if (element === null) throw new Error(id);
      return rect(element.getBoundingClientRect());
    };
    /** The text of element `id` from `from` to its end. */
    const textRect = (id: string, from: string) => {
      const text = document.getElementById(id)?.firstChild;
      if (text?.textContent == null) throw new Error(id);
      const range = document.createRange();
      range.setStart(text, text.textContent.indexOf(from));
      range.setEnd(text, text.textContent.length);
      return rect(range.getBoundingClientRect());
    };
    return {
      fields: ["pw", "otp", "card", "private-note"].map(byId),
      token: textRect("token-text", "sk_live"),
      ip: textRect("ip-text", "203."),
      credential: textRect("auth-text", "Bearer"),
      card: byId("card-div"),
    };
  });

  const report = await inspectScreenshot(recorder.panel, shot.assetId, [
    ...probes.fields,
    probes.token,
    probes.ip,
    probes.credential,
  ]);
  expect(report.type).toBe("image/webp");
  expect(report.width).toBe(shot.viewport.width);
  expect(report.magenta).toBe(0);
  for (const share of report.covered) expect(share).toBeGreaterThan(0.95);
  expect(shot.redactions).toBeGreaterThanOrEqual(8);
  expect(shot.highlight.x).toBeCloseTo(probes.card.x, 0);
  expect(shot.highlight.y).toBeCloseTo(probes.card.y, 0);
  expect(shot.highlight.width).toBeCloseTo(probes.card.width, 0);
});

test("a page that keeps moving: explicit omission, or a capture with nothing sensitive uncovered", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open(`${fixtureUrl}?shift`);
  await page.bringToFront();
  await page.locator("#card-div").evaluate((element) => {
    element.scrollIntoView({ block: "start" });
  });
  await recorder.start(tabId);
  await page.locator("#card-div").click(); // the layout shifts by 40 px every 10 ms for 1.5 s
  await page.waitForTimeout(1800);
  const shot = (await recorder.stop()).steps?.[0]?.screenshot;
  if (shot?.status === "captured") {
    const { assetId } = shot as unknown as { assetId: string };
    expect((await inspectScreenshot(recorder.panel, assetId, [])).magenta).toBe(
      0,
    );
  } else {
    expect(["superseded", "page_changed"]).toContain(shot?.reason);
  }
});

test("screenshot omissions are explicit: burst, background tab", async ({
  context,
  recorder,
}) => {
  // The 550 ms capture limit is measured with the worker's Date.now. A slow machine can take
  // longer than that between two clicks (CI run 49112089190), so the test controls that clock:
  // frozen, two captures are 0 ms apart however slow the machine is; advanced past the limit, the
  // next one is allowed again. Nothing in the extension changes. The state is awaited, not slept.
  const worker = context.serviceWorkers()[0];
  if (worker === undefined) throw new Error("the extension worker is missing");
  await worker.evaluate(() => {
    const clock = { now: Date.now() };
    (globalThis as unknown as { testClock: typeof clock }).testClock = clock;
    Date.now = () => clock.now;
  });
  const advanceClock = (ms: number): Promise<void> =>
    worker.evaluate((delta) => {
      (globalThis as unknown as { testClock: { now: number } }).testClock.now +=
        delta;
    }, ms);
  // A step has its capture decision once it is no longer the "superseded" placeholder.
  const decided = (index: number) =>
    recorder.waitFor((s) => {
      const screenshot = s.steps?.[index]?.screenshot;
      return (
        screenshot !== undefined &&
        (screenshot.status === "captured" || screenshot.reason !== "superseded")
      );
    });

  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await decided(0); // captured: no capture came before it
  await page.getByText("Bacon").click();
  await decided(1); // 0 ms after the first capture: rate limited
  await advanceClock(1000); // beyond the limit: allowed again, so only the visibility check remains
  await recorder.panel.bringToFront();
  await page.getByText("Courier").click();
  await decided(2);
  const state = await recorder.stop();
  expect(state.steps?.map((step) => step.screenshot.reason)).toEqual([
    undefined, // captured
    "rate_limited",
    "tab_not_visible",
  ]);
  const everything = JSON.stringify(state) + (await recorder.sessionStorage());
  expect(everything).not.toContain("data:image");
});

test("a service-worker restart mid-recording keeps the draft and continues in sequence", async ({
  context,
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#toggle").click();
  await steps(recorder, 1);
  await page.waitForTimeout(700);

  const cdp = await context.newCDPSession(recorder.panel);
  const stopped = new Promise<void>((resolve) => {
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
      if (versions.some((version) => version.runningStatus === "stopped"))
        resolve();
    });
  });
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await stopped;

  // The next trusted interaction wakes the worker; it rehydrates and applies seq 2 after seq 1.
  await page.getByText("Bacon").click();
  await recorder.panel.evaluate(() => {
    const harness = (
      window as unknown as {
        harness: {
          states: unknown[];
          notices: unknown[];
          port: chrome.runtime.Port;
        };
      }
    ).harness;
    harness.port = chrome.runtime.connect({ name: "panel" });
    harness.port.onMessage.addListener(
      (message: { type: string; state?: unknown }) => {
        if (message.type === "state") harness.states.push(message.state);
        else harness.notices.push(message);
      },
    );
  });
  const after = await recorder.waitFor(
    (state) => state.phase === "recording" && state.steps?.length === 2,
  );
  expect(after.steps?.map((step) => step.action.type)).toEqual([
    "click",
    "check",
  ]);
  const review = await recorder.stop();
  expect(review.end).toBe("stopped");
});

test("a tab opened from the recorded tab is marked, not followed", async ({
  context,
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    page.locator("#popup").click(),
  ]);
  await popup.waitForLoadState("load");
  await popup.getByLabel("Notes").pressSequentially("not recorded");
  await page.bringToFront();
  const state = await recorder.waitFor((s) =>
    (s.steps ?? []).some((step) => step.action.reason === "new_tab"),
  );
  expect(
    state.steps?.map((step) => step.action.reason ?? step.action.type),
  ).toEqual(["click", "new_tab"]);
  expect(state.inputs).toEqual([]);
});

test("screenshots cover page text that echoes a value typed in the same document", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await page.locator("#toggle").evaluate((element) => {
    element.scrollIntoView({ block: "center" });
  });
  await recorder.start(tabId);
  await page.locator("#greet").pressSequentially("Zebediah");
  await page.waitForTimeout(1200); // past the capture rate limit of the fill's screenshot
  await page.locator("#toggle").click();
  await page.waitForTimeout(900);
  const state = await recorder.stop();
  const click = state.steps?.find((step) => step.action.type === "click");
  if (click?.screenshot.status !== "captured") {
    throw new Error(
      `expected a captured screenshot, got ${JSON.stringify(click?.screenshot)}`,
    );
  }
  const { assetId } = click.screenshot as unknown as { assetId: string };
  const echo = await page.evaluate(() => {
    const node = document.getElementById("echo")?.firstChild;
    const text = node?.textContent;
    if (node == null || text == null) throw new Error("echo");
    const range = document.createRange();
    range.setStart(node, text.indexOf("Zebediah"));
    range.setEnd(node, text.indexOf("Zebediah") + "Zebediah".length);
    const r = range.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  // The same value rendered across three adjacent elements is covered too.
  const split = await splitEchoRect(page, "Zebediah");
  const report = await inspectScreenshot(recorder.panel, assetId, [
    echo,
    split,
  ]);
  expect(report.covered[0]).toBeGreaterThan(0.95);
  expect(report.covered[1]).toBeGreaterThan(0.95);
  expect(
    JSON.stringify(state) + (await recorder.sessionStorage()),
  ).not.toContain("Zebediah");
});

// ---- Typed-value privacy across documents, metadata and URLs ----

/** Text rect of `needle` inside the element `selector`, in viewport coordinates. */
function textRect(page: Page, selector: string, needle: string): Promise<Rect> {
  return page.evaluate(
    ({ selector, needle }) => {
      const element = document.querySelector(selector);
      const walker = document.createTreeWalker(
        element ?? document.body,
        NodeFilter.SHOW_TEXT,
      );
      for (
        let node = walker.nextNode();
        node !== null;
        node = walker.nextNode()
      ) {
        const at = node.textContent?.indexOf(needle) ?? -1;
        if (at === -1) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        const r = range.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      throw new Error(`text not found: ${needle}`);
    },
    { selector, needle },
  );
}

async function saveAndDump(recorder: Recorder, state: PanelState) {
  await recorder.command({
    type: "save",
    name: "Privacy check",
    inputs: (state.inputs ?? []).map((input) => ({
      id: input.id,
      label: input.label,
    })),
  });
  await recorder.waitFor((s) => s.phase === "idle");
  return dumpDatabase(recorder.panel);
}

test("a value typed before a navigation stays out of the next page's screenshot, names and URLs", async ({
  recorder,
}) => {
  const canary = "PrivateProjectZebra7291";
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Query").pressSequentially(canary);
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.getByLabel("Query").press("Enter"),
  ]);
  await page.waitForLoadState("load");
  await page.waitForTimeout(700);
  await page.locator("#create").click();
  await page.waitForTimeout(900);
  const state = await recorder.stop();

  const inputId = state.inputs?.[0]?.id ?? "";
  const [, press, create] = state.steps ?? [];
  expect(press?.effects?.navigation).toEqual({
    kind: "document",
    displayUrl: `${origin}/recording-next.html?q={{${inputId}}}`,
    // What replay verifies: the typed value only as a reference here too.
    verifyUrl: `${origin}/recording-next.html?q={{${inputId}}}`,
    inputDependent: true,
  });
  expect(inputId).toMatch(/^in_/);
  expect(create?.action.target?.name).toBe(`Create {{${inputId}}}`);
  if (create?.screenshot.status !== "captured")
    throw new Error(
      `expected a screenshot, got ${JSON.stringify(create?.screenshot)}`,
    );
  const { assetId } = create.screenshot as unknown as { assetId: string };
  const report = await inspectScreenshot(recorder.panel, assetId, [
    await textRect(page, "#missing", canary),
    await textRect(page, "#create", canary),
  ]);
  for (const share of report.covered) expect(share).toBeGreaterThan(0.95);

  const lower = canary.toLowerCase();
  expect(
    (JSON.stringify(state) + (await recorder.sessionStorage())).toLowerCase(),
  ).not.toContain(lower);
  expect((await saveAndDump(recorder, state)).toLowerCase()).not.toContain(
    lower,
  );
});

test("a typed value in a URL path is an input reference, never a fixed destination", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Article").pressSequentially("Zebra Canary Path");
  await Promise.all([
    page.waitForURL(/\/article\//),
    page.getByLabel("Article").press("Enter"),
  ]);
  await page.waitForLoadState("load");
  await page.waitForTimeout(700);
  await page.locator("#create").click();
  await page.waitForTimeout(700);
  const state = await recorder.stop();
  const inputId = state.inputs?.[0]?.id ?? "";
  expect(state.steps?.map((step) => step.action.type)).toEqual([
    "fill",
    "press",
    "click",
  ]);
  expect(state.steps?.[1]?.effects?.navigation?.inputDependent).toBe(true);
  expect(state.steps?.[2]?.page.displayUrl).toBe(
    `${origin}/article/{{${inputId}}}`,
  );
  const everything = (
    JSON.stringify(state) + (await recorder.sessionStorage())
  ).toLowerCase();
  expect(everything).not.toContain("zebra");
  expect((await saveAndDump(recorder, state)).toLowerCase()).not.toContain(
    "zebra",
  );
});

test("typed text in container context and short values: references, not values", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await page.locator("#todo").evaluate((element) => {
    element.scrollIntoView({ block: "start" });
  });
  await recorder.start(tabId);
  for (const text of ["Canary Todo Item", "Q7"]) {
    await page.locator("#todo").pressSequentially(text);
    await page.locator("#todo").press("Enter");
  }
  await page.waitForTimeout(700);
  await page.getByRole("checkbox", { name: "Toggle todo" }).first().click();
  await page.waitForTimeout(900);
  await page.getByRole("checkbox", { name: "Toggle todo" }).nth(1).click();
  await page.waitForTimeout(900);
  const state = await recorder.stop();
  const [first, second] = state.inputs ?? [];
  const checks = (state.steps ?? []).filter(
    (step) => step.action.type === "check",
  );
  expect(checks).toHaveLength(2);
  expect(checks[0]?.action.target?.context.container).toBe(
    `{{${first?.id ?? ""}}}`,
  );
  expect(checks[1]?.action.target?.context.container).toBe(
    `{{${second?.id ?? ""}}}`,
  );
  const shot = checks[0]?.screenshot;
  if (shot?.status !== "captured")
    throw new Error(`expected a screenshot, got ${JSON.stringify(shot)}`);
  const { assetId } = shot as unknown as { assetId: string };
  const report = await inspectScreenshot(recorder.panel, assetId, [
    await textRect(page, "#todos", "Canary Todo Item"),
    await textRect(page, "#todos", "Q7"),
  ]);
  for (const share of report.covered) expect(share).toBeGreaterThan(0.95);
  const everything = JSON.stringify(state) + (await recorder.sessionStorage());
  expect(everything).not.toContain("Canary Todo");
  expect(everything).not.toMatch(/\bQ7\b/);
});

test("a typed value too long to track stops the recording (privacy_stop)", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Comments").focus();
  await page.keyboard.insertText("x".repeat(20_001));
  const state = await recorder.waitFor((s) => s.phase === "review");
  expect(state.end).toBe("privacy_stop");
});

test("a worker restart after typing ends the recording as interrupted (values were lost)", async ({
  context,
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Customer name").pressSequentially("Restart Canary");
  await steps(recorder, 1);
  await page.waitForTimeout(300);
  await stopWorker(context, recorder);
  await page.getByText("Bacon").click(); // wakes the worker
  await reconnectHarness(recorder);
  const state = await recorder.waitFor((s) => s.phase === "review");
  expect(state.end).toBe("interrupted");
  expect(state.steps?.map((step) => step.action.type)).toEqual(["fill"]);
  expect(await recorder.sessionStorage()).not.toContain("Restart Canary");
});

test("after a sensitive entry the same page keeps screenshots; the next page stops the recording", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#pw").pressSequentially("hunter2-not-real");
  await page.waitForTimeout(700);
  await page.locator("#toggle").click();
  await page.waitForTimeout(900);
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.locator("#next").click(),
  ]);
  const state = await recorder.waitFor((s) => s.phase === "review");
  expect(state.end).toBe("privacy_stop");
  const shots = state.steps?.map((step) => [
    step.action.reason ?? step.action.type,
    step.screenshot.status === "captured" ? "captured" : step.screenshot.reason,
  ]);
  // The last step is the navigating link click: captured or not depends on timing.
  expect(shots?.slice(0, 2)).toEqual([
    ["sensitive_field", "sensitive_step"],
    ["click", "captured"],
  ]);
  expect(shots?.[2]?.[0]).toBe("click");
  expect(shots).toHaveLength(3);
});

test("a tab the browser opens is not recorded as a new tab; window.open from the page is", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  // Like Ctrl+T while the recorded tab is active: Chrome sets openerTabId.
  await recorder.panel.evaluate(async (opener) => {
    const tab = await chrome.tabs.create({
      openerTabId: opener,
      url: "about:blank",
      active: false,
    });
    if (tab.id !== undefined) await chrome.tabs.remove(tab.id);
  }, tabId);
  await page.getByText("Bacon").click();
  await steps(recorder, 1);
  await page.waitForTimeout(500);
  expect(
    (await recorder.state()).steps?.map((step) => step.action.type),
  ).toEqual(["check"]);
  await page.locator("#open-window").click();
  const state = await recorder.waitFor((s) =>
    (s.steps ?? []).some((step) => step.action.reason === "new_tab"),
  );
  expect(
    state.steps?.map((step) => step.action.reason ?? step.action.type),
  ).toEqual(["check", "click", "new_tab"]);
});

test("a sensitive value repeated by the next page: recording stops before reading that page", async ({
  recorder,
}) => {
  const canary = "Canary-Secret-991";
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("User").pressSequentially("ada");
  await page.locator("#login-pw").pressSequentially(canary);
  await Promise.all([
    page.waitForURL(/recording-next/),
    page.getByRole("button", { name: "Sign in" }).click(),
  ]);
  const state = await recorder.waitFor((s) => s.phase === "review");
  expect(state.end).toBe("privacy_stop");
  await page.waitForLoadState("load");
  await page.locator("#create").click(); // not recorded any more
  await page.waitForTimeout(500);
  const final = await recorder.state();
  expect(
    final.steps?.map((step) => step.action.reason ?? step.action.type),
  ).toEqual(["fill", "sensitive_field", "click"]);
  expect(JSON.stringify(final)).not.toContain("recording-next");
  const lower = canary.toLowerCase();
  expect(
    (JSON.stringify(final) + (await recorder.sessionStorage())).toLowerCase(),
  ).not.toContain(lower);
  expect((await saveAndDump(recorder, final)).toLowerCase()).not.toContain(
    lower,
  );
});

test("a value entered in an unsupported control is screened out of later metadata", async ({
  recorder,
}) => {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.locator("#volume").focus();
  await page.keyboard.press("ArrowRight"); // 51; the page shows "Apply 51"
  await page.locator("#volume-apply").click();
  await page.waitForTimeout(500);
  const state = await recorder.stop();
  const kinds = state.steps?.map(
    (step) => step.action.reason ?? step.action.type,
  );
  expect(kinds).toContain("unsupported_control");
  const apply = state.steps?.at(-1);
  expect(apply?.action.type).toBe("click");
  expect(apply?.action.target?.name).toBe("Apply [typed]");
  expect(JSON.stringify(state) + (await recorder.sessionStorage())).not.toMatch(
    /Apply 51/,
  );
});
