import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  exportLimits,
  parseExport,
  type ParsedExport,
} from "../../packages/shared/src/export.js";
import {
  base64ToBytes,
  bytesToBase64,
  webpSize,
} from "../../packages/shared/src/image.js";
import { origin, test, type Recorder } from "./harness.js";
import { recordOrder, recordTodo, save } from "./recordings.js";

/**
 * M4: recordings and runs exported through the real side panel's Export button, then opened in the
 * built standalone viewer (dist/viewer), served under /viewer/ as a GitHub Pages project site
 * would serve it. Fake values only.
 */

const viewerUrl = `${origin}/viewer/`;
/** A pairing token stand-in: it must never appear in an export. */
const pairingCanary = "PairingCanary0123456789abcdefghijklmnopqrst";

async function openPanel(
  context: BrowserContext,
  recorder: Recorder,
): Promise<Page> {
  await recorder.panel.evaluate(
    (token) => chrome.storage.local.set({ pairingToken: token }),
    pairingCanary,
  );
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${recorder.extensionId}/sidepanel.html`);
  return panel;
}

interface Exported {
  fileName: string;
  text: string;
  parsed: ParsedExport;
}

/** Clicks Export, saves the download, checks the feedback and validates the file in Node. */
async function exportFrom(panel: Page): Promise<Exported> {
  const [download] = await Promise.all([
    panel.waitForEvent("download"),
    panel.getByRole("button", { name: "Export" }).click(),
  ]);
  const text = await readFile(await download.path(), "utf8");
  const parsed = parseExport(text);
  if (!parsed.ok) throw new Error(`export invalid: ${parsed.error}`);
  await expect(panel.getByTestId("export-status")).toHaveText(
    `Download started · ${String(parsed.value.images.size)} screenshot${parsed.value.images.size === 1 ? "" : "s"} · ${String(parsed.value.omitted.size)} omitted`,
  );
  return { fileName: download.suggestedFilename(), text, parsed: parsed.value };
}

interface ViewerPage {
  page: Page;
  /** URLs requested by the viewer page. */
  requests: string[];
  violations: () => Promise<string[]>;
  open: (name: string, text: string) => Promise<void>;
}

async function openViewer(context: BrowserContext): Promise<ViewerPage> {
  const page = await context.newPage();
  const requests: string[] = [];
  page.on("request", (request) => {
    requests.push(request.url());
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = seen;
    document.addEventListener("securitypolicyviolation", (event) => {
      seen.push(
        `${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile}:${String(event.lineNumber)}`,
      );
    });
  });
  await page.goto(viewerUrl);
  await expect(
    page.getByRole("heading", { name: "Open an exported recording or run" }),
  ).toBeVisible();
  return {
    page,
    requests,
    violations: () =>
      page.evaluate(
        () => (window as unknown as { cspViolations: string[] }).cspViolations,
      ),
    open: async (name, text) => {
      await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({
          name,
          mimeType: "application/json",
          buffer: Buffer.from(text, "utf8"),
        });
    },
  };
}

/** Only the viewer's own files were requested: nothing remote, nothing uploaded. */
function expectLocalOnly(viewer: ViewerPage): void {
  for (const url of viewer.requests)
    expect(
      url.startsWith(viewerUrl) || url.startsWith("blob:"),
      `unexpected request ${url}`,
    ).toBe(true);
}

/**
 * The order form recorded with pauses, so each step's screenshot settles and is captured (the
 * shared helper types fast, which leaves recording screenshots `superseded`).
 */
async function recordOrderWithScreenshots(recorder: Recorder): Promise<string> {
  const { tabId, page } = await recorder.open();
  await page.bringToFront();
  await recorder.start(tabId);
  await page.getByLabel("Customer name").click();
  await page.getByLabel("Customer name").pressSequentially("Ada Lovelace");
  await page.waitForTimeout(900);
  await page.getByLabel("Email").click();
  await page.getByLabel("Email").pressSequentially("ada@example.test");
  await page.waitForTimeout(900);
  await page.getByLabel("Courier").check();
  await page.waitForTimeout(900);
  await recorder.waitFor((s) => (s.steps?.length ?? 0) >= 3);
  await recorder.stop();
  const id = await save(recorder, "Place order");
  await page.close();
  return id;
}

/**
 * Clicks an Enlarge control in the side panel and returns the preview tab it opens, after checking
 * that its address names the record and step by id only: no image data, values or other keys.
 */
async function openPreviewTab(
  context: BrowserContext,
  control: Locator,
  expected: { kind: "recording" | "run"; step: number },
): Promise<Page> {
  const [preview] = await Promise.all([
    context.waitForEvent("page"),
    control.click(),
  ]);
  await preview.waitForLoadState();
  const url = new URL(preview.url());
  expect(url.pathname).toBe("/preview.html");
  expect([...url.searchParams.keys()]).toEqual([expected.kind, "step"]);
  expect(url.searchParams.get(expected.kind)).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  expect(url.searchParams.get("step")).toBe(String(expected.step));
  expect(url.href.length).toBeLessThan(200);
  return preview;
}

/** Whether Chrome shows the element's focus indicator (`:focus-visible`). */
async function focusRing(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => element.matches(":focus-visible"));
}

/** The whole image is shown inside the window at its own proportions. */
async function expectFitted(
  imageLocator: Locator,
  image: { width: number; height: number },
  viewport: { width: number; height: number },
): Promise<void> {
  const shown = await imageLocator.boundingBox();
  if (shown === null) throw new Error("not rendered");
  expect(
    Math.abs(shown.width / shown.height - image.width / image.height),
  ).toBeLessThan(0.01);
  expect(shown.x).toBeGreaterThanOrEqual(0);
  expect(shown.y).toBeGreaterThanOrEqual(0);
  expect(shown.x + shown.width).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(shown.y + shown.height).toBeLessThanOrEqual(viewport.height + 0.5);
}

const timelineRows = (page: Page): Locator =>
  page.getByTestId("timeline").getByRole("button");

/**
 * The highlight lies where the recorded geometry says, scaled to the rendered image. Holds for the
 * zoomed view too: the image is then larger than its frame and only partly visible.
 */
async function expectHighlightAligned(
  page: Page,
  highlight: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): Promise<void> {
  await expectAligned(
    page.getByRole("figure").locator("img"),
    page.getByTestId("highlight"),
    highlight,
    viewport,
  );
}

async function expectAligned(
  imageLocator: Locator,
  highlightLocator: Locator,
  highlight: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): Promise<void> {
  const image = await imageLocator.boundingBox();
  const box = await highlightLocator.boundingBox();
  if (image === null || box === null) throw new Error("not rendered");
  const scaleX = image.width / viewport.width;
  const scaleY = image.height / viewport.height;
  expect(Math.abs(box.x - (image.x + highlight.x * scaleX))).toBeLessThan(1.5);
  expect(Math.abs(box.y - (image.y + highlight.y * scaleY))).toBeLessThan(1.5);
  expect(Math.abs(box.width - highlight.width * scaleX)).toBeLessThan(1.5);
  expect(Math.abs(box.height - highlight.height * scaleY)).toBeLessThan(1.5);
}

test("recording: exported as one file and shown in the standalone viewer", async ({
  recorder,
  context,
}) => {
  test.setTimeout(60_000);
  await recordOrderWithScreenshots(recorder);
  const panel = await openPanel(context, recorder);
  await panel.getByRole("button", { name: /Place order.*inputs/ }).click();
  const exported = await exportFrom(panel);

  // Side panel text uses the panel's own type scale, not Chrome's 75 % extension-page default.
  expect(
    await panel.evaluate(() => getComputedStyle(document.body).fontSize),
  ).toBe("13px");

  expect(exported.fileName).toMatch(
    /^show-me-once-recording-place-order-\d{4}-\d{2}-\d{2}-\d{4}\.json$/,
  );
  const { content } = exported.parsed;
  if (content.kind !== "recording") throw new Error("not a recording");
  const steps = content.recording.steps.length;
  expect(steps).toBeGreaterThanOrEqual(3);
  expect(exported.parsed.images.size).toBeGreaterThan(0);
  // The typed values and the pairing token are not in the file.
  for (const secret of ["Ada Lovelace", "ada@example.test", pairingCanary])
    expect(exported.text).not.toContain(secret);

  const viewer = await openViewer(context);
  const { page } = viewer;
  await viewer.open(exported.fileName, exported.text);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Place order",
  );
  await expect(page.locator(".kind")).toHaveText("Recording");
  await expect(page.getByTestId("run-status")).toHaveCount(0);
  await expect(timelineRows(page)).toHaveCount(steps);
  await expect(timelineRows(page).first()).toContainText(
    "Fill in “Customer name”",
  );
  // Inputs are parameter definitions linked to their steps, never values.
  const inputs = page.getByTestId("inputs");
  await expect(inputs.locator("li")).toHaveCount(2);
  await expect(inputs).toContainText("customer_name");
  await expect(inputs).toContainText("Typed in step 1");
  await expect(page.locator("body")).not.toContainText("Ada");

  // First step: recorded screenshot with the element highlighted, aligned at two widths.
  const first = content.recording.steps[0]?.screenshot;
  if (first?.status !== "captured" || first.highlight === null)
    throw new Error("expected a highlighted screenshot");
  await expect(page.getByRole("figure").locator("img")).toBeVisible();
  await expect(page.getByTestId("highlight")).toBeVisible();
  await expect(page.getByRole("figure")).toContainText(
    "Recorded screenshot, taken when this step was recorded",
  );
  // Zoomed to the element by default; the whole highlight is inside the visible frame.
  const frame = page.getByRole("figure").locator(".shot-frame");
  await expect(frame).toHaveClass(/focused/);
  for (const width of [1400, 700, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expectHighlightAligned(page, first.highlight, first.viewport);
    const frameBox = await frame.boundingBox();
    const shown = await page.getByTestId("highlight").boundingBox();
    if (frameBox === null || shown === null) throw new Error("not rendered");
    expect(shown.x).toBeGreaterThanOrEqual(frameBox.x - 0.5);
    expect(shown.y).toBeGreaterThanOrEqual(frameBox.y - 0.5);
    expect(shown.x + shown.width).toBeLessThanOrEqual(
      frameBox.x + frameBox.width + 0.5,
    );
    expect(shown.y + shown.height).toBeLessThanOrEqual(
      frameBox.y + frameBox.height + 0.5,
    );
  }
  // Narrow screens: the header stays one line.
  const topbar = await page.locator(".topbar").boundingBox();
  const brand = await page.locator(".brand").boundingBox();
  expect(topbar?.height).toBeLessThanOrEqual(64);
  expect(brand?.height).toBeLessThanOrEqual(28);
  // The full screenshot, still aligned; then back to the zoomed view.
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.getByRole("button", { name: "Full screenshot" }).click();
  await expect(frame).not.toHaveClass(/focused/);
  await expectHighlightAligned(page, first.highlight, first.viewport);
  await page.getByRole("button", { name: "Zoom to element" }).click();
  await expect(frame).toHaveClass(/focused/);

  // Enlarge: the whole screenshot in a modal dialog, fitted to the window without distortion, with
  // the same outline and evidence label; Escape or Close closes it and focus returns to Enlarge.
  const enlargeButton = page.getByRole("button", { name: "Enlarge" });
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await enlargeButton.click();
  const lightbox = page.getByRole("dialog", { name: /^Step 1: Fill in/ });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator(".shot-tag")).toHaveText("Recorded evidence");
  await expect(lightbox.getByRole("button", { name: "Close" })).toBeFocused();
  // Focus rings follow Chrome's own :focus-visible: opened with the mouse, no ring on Close.
  expect(await focusRing(lightbox.getByRole("button", { name: "Close" }))).toBe(
    false,
  );
  await expectAligned(
    lightbox.locator("img"),
    lightbox.getByTestId("lightbox-highlight"),
    first.highlight,
    first.viewport,
  );
  await expectFitted(lightbox.locator("img"), first.image, {
    width: 1400,
    height: 900,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await expect(enlargeButton).toBeFocused();
  // Closed with a key: the restored focus is shown.
  expect(await focusRing(enlargeButton)).toBe(true);
  // A click on the screenshot opens it too; Close closes it.
  await frame.click();
  await expect(lightbox).toBeVisible();
  await lightbox.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await expect(enlargeButton).toBeFocused();
  // Closed with the mouse: focus is restored without a ring.
  expect(await focusRing(enlargeButton)).toBe(false);
  // From the keyboard: rings shown on Close and, after Escape, on Enlarge.
  await page.keyboard.press("Enter");
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByRole("button", { name: "Close" })).toBeFocused();
  expect(await focusRing(lightbox.getByRole("button", { name: "Close" }))).toBe(
    true,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  expect(await focusRing(enlargeButton)).toBe(true);

  // The panel shows the same screenshot zoomed, aligned the same way, with the same switch.
  const panelShot = panel.locator(".shot").first();
  await expect(panelShot.locator(".shot-frame")).toHaveClass(/focused/);
  await expectAligned(
    panelShot.locator("img"),
    panelShot.getByTestId("panel-highlight"),
    first.highlight,
    first.viewport,
  );
  await panelShot.getByRole("button", { name: "Full screenshot" }).click();
  await expect(panelShot.locator(".shot-frame")).not.toHaveClass(/focused/);
  await expectAligned(
    panelShot.locator("img"),
    panelShot.getByTestId("panel-highlight"),
    first.highlight,
    first.viewport,
  );

  // Enlarge opens the step in a tab of its own, addressed by ids only, showing the stored image
  // fitted to the window with the same outline and label. Escape closes the tab.
  const preview = await openPreviewTab(
    context,
    panelShot.getByRole("button", {
      name: "Enlarge the recorded screenshot in a new tab",
    }),
    { kind: "recording", step: 0 },
  );
  await expect(preview.getByRole("heading", { level: 1 })).toHaveText(
    new RegExp(`^Step 1 of ${String(steps)}: Fill in “Customer name”`),
  );
  await expect(preview).toHaveTitle(/^Step 1 of .* · Show Me Once$/);
  await expect(preview.getByText("Place order")).toBeVisible();
  await expect(preview.locator(".shot-tag")).toHaveText("Recorded");
  await expect(preview.locator(".shot")).toContainText(
    "when this step was recorded",
  );
  await expect(preview.getByRole("button", { name: "Close" })).toBeFocused();
  // A new page has seen no pointer input, so Chrome shows the ring on the initial focus.
  expect(await focusRing(preview.getByRole("button", { name: "Close" }))).toBe(
    true,
  );
  await expectAligned(
    preview.locator(".shot img"),
    preview.getByTestId("panel-highlight"),
    first.highlight,
    first.viewport,
  );
  const previewViewport = preview.viewportSize();
  if (previewViewport === null) throw new Error("no viewport");
  await expectFitted(
    preview.locator(".shot img"),
    first.image,
    previewViewport,
  );
  // Larger than the side panel shows it (the panel page is a tab here: give it a panel's width).
  await panel.setViewportSize({ width: 400, height: 900 });
  const panelImage = await panelShot.locator("img").boundingBox();
  const previewImage = await preview.locator(".shot img").boundingBox();
  expect(previewImage?.width ?? 0).toBeGreaterThan(panelImage?.width ?? 0);
  // The page's own zoom control still works.
  await preview.getByRole("button", { name: "Zoom to element" }).click();
  await expect(preview.locator(".shot-frame")).toHaveClass(/focused/);
  // The tab closes on keydown, so no keyup follows.
  await Promise.all([
    preview.waitForEvent("close"),
    preview.keyboard.down("Escape"),
  ]);
  // Only the selected screenshot is decoded.
  await expect(page.locator("img")).toHaveCount(1);

  // Keyboard: arrows move along the timeline.
  await timelineRows(page).first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(timelineRows(page).nth(1)).toBeFocused();
  await expect(timelineRows(page).nth(1)).toHaveAttribute(
    "aria-current",
    "step",
  );
  await page.keyboard.press("End");
  await expect(page.getByTestId("step-detail")).toContainText(
    `Step ${String(steps)} of ${String(steps)}`,
  );

  // Markup in a (valid) name is shown as text, never interpreted.
  const marked = JSON.parse(exported.text) as {
    content: { recording: { name: string } };
  };
  marked.content.recording.name = '<img src=x onerror="window.pwned=1">';
  await viewer.open("marked.json", JSON.stringify(marked));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    '<img src=x onerror="window.pwned=1">',
  );
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
  await expect(page.locator("img[src='x']")).toHaveCount(0);

  expect(await viewer.violations()).toEqual([]);
  expectLocalOnly(viewer);
});

test("viewer: malformed, unsupported, tampered and oversized files fail safely", async ({
  recorder,
  context,
}, testInfo) => {
  test.setTimeout(60_000);
  await recordOrderWithScreenshots(recorder);
  const panel = await openPanel(context, recorder);
  await panel.getByRole("button", { name: /Place order.*inputs/ }).click();
  const { text } = await exportFrom(panel);
  const viewer = await openViewer(context);
  const { page } = viewer;
  const error = page.getByTestId("load-error");
  const file = JSON.parse(text) as {
    schemaVersion: number;
    assets: { data: string }[];
  };

  await viewer.open("broken.json", "{ not json");
  await expect(error).toContainText("not a JSON file");

  await viewer.open("other.json", JSON.stringify({ hello: "world" }));
  await expect(error).toContainText("not a Show Me Once export");

  await viewer.open(
    "future.json",
    JSON.stringify({ ...file, schemaVersion: 2 }),
  );
  await expect(error).toContainText("format version");

  // A PNG signature where a WebP screenshot should be: rejected as a whole, no image shown.
  const png = new Uint8Array(64);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const tampered = structuredClone(file);
  const asset = tampered.assets[0];
  if (asset === undefined) throw new Error("no asset");
  asset.data = bytesToBase64(png);
  await viewer.open("tampered.json", JSON.stringify(tampered));
  await expect(error).toContainText("not a valid image");
  await expect(page.locator("img")).toHaveCount(0);
  await expect(page.getByTestId("timeline")).toHaveCount(0);

  // Larger than the limit: refused from its size, before it is read.
  const big = path.join(testInfo.outputDir, "too-large.json");
  await mkdir(testInfo.outputDir, { recursive: true });
  await writeFile(big, Buffer.alloc(exportLimits.fileBytes + 1, 0x20));
  await page.locator("input[type=file]").first().setInputFiles(big);
  await expect(error).toContainText("larger than 72 MB");

  // A valid file afterwards replaces the error.
  await viewer.open("valid.json", text);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Place order",
  );
  expect(await viewer.violations()).toEqual([]);
  expectLocalOnly(viewer);
});

/** Starts a run through the panel port and waits until it has ended. */
async function runToEnd(
  recorder: Recorder,
  recordingId: string,
  values: Record<string, string>,
): Promise<void> {
  const windowId = await recorder.panel.evaluate(
    async () => (await chrome.windows.getCurrent()).id,
  );
  await recorder.command({ type: "run_start", recordingId, values, windowId });
  await expect
    .poll(
      () =>
        recorder.panel.evaluate(() =>
          (
            window as unknown as {
              harness: { runs: { type: string; run?: { status: string } }[] };
            }
          ).harness.runs.some(
            (m) => m.type === "run" && m.run?.status !== "running",
          ),
        ),
      { timeout: 45_000 },
    )
    .toBe(true);
}

test("completed run: exported as one self-contained file and shown as verified", async ({
  recorder,
  context,
}) => {
  test.setTimeout(90_000);
  const recordingId = await recordOrder(recorder);
  await runToEnd(recorder, recordingId, {
    customer_name: "Grace Hopper",
    email: "grace@example.test",
  });
  const panel = await openPanel(context, recorder);
  await panel.getByRole("button", { name: /Place order.*inputs/ }).click();
  await panel.getByRole("button", { name: /^Completed/ }).click();
  const exported = await exportFrom(panel);

  expect(exported.fileName).toMatch(
    /^show-me-once-run-place-order-completed-\d{4}-\d{2}-\d{2}-\d{4}\.json$/,
  );
  const { content } = exported.parsed;
  if (content.kind !== "run") throw new Error("not a run");
  expect(content.run.status).toBe("completed");
  expect(content.run.steps.map((step) => step.status)).toEqual(
    Array<string>(6).fill("passed"),
  );
  for (const secret of [
    "Grace",
    "Hopper",
    "grace@example.test",
    "Ada Lovelace",
    pairingCanary,
  ])
    expect(exported.text).not.toContain(secret);

  // Enlarge on a run step shows that run's own screenshot, labelled as run evidence.
  const firstCaptured = content.run.steps.findIndex(
    (step) => step.screenshot.status === "captured",
  );
  expect(firstCaptured).toBeGreaterThanOrEqual(0);
  const runPreview = await openPreviewTab(
    context,
    panel
      .getByRole("button", { name: "Enlarge the run screenshot in a new tab" })
      .first(),
    { kind: "run", step: firstCaptured },
  );
  await expect(runPreview.getByRole("heading", { level: 1 })).toHaveText(
    new RegExp(`^Step ${String(firstCaptured + 1)} of 6: `),
  );
  await expect(runPreview.locator(".shot-tag")).toHaveText("Run");
  await expect(runPreview.locator(".shot")).toContainText(
    "after this step passed",
  );
  await expect(runPreview.locator("body")).not.toContainText("Grace");
  const runPreviewUrl = runPreview.url();
  await Promise.all([
    runPreview.waitForEvent("close"),
    runPreview.getByRole("button", { name: "Close" }).click(),
  ]);

  // The recording is deleted: the run export does not need it.
  await panel.getByRole("button", { name: "Back" }).click();
  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(panel.getByText("Recording deleted.")).toBeVisible();
  // The run keeps its own copy of the recording, so its preview still opens; a deleted
  // recording's preview or a malformed link shows that nothing is available.
  const reopened = await context.newPage();
  await reopened.goto(runPreviewUrl);
  await expect(reopened.locator(".shot-tag")).toHaveText("Run");
  const recordingPreview = new URL(runPreviewUrl);
  recordingPreview.search = `?recording=${content.run.recording.id}&step=0`;
  await reopened.goto(recordingPreview.href);
  await expect(reopened.getByRole("alert")).toContainText(
    "This screenshot is not available",
  );
  await expect(reopened.locator(".shot")).toHaveCount(0);
  recordingPreview.search = "?run=1&step=0";
  await reopened.goto(recordingPreview.href);
  await expect(reopened.getByRole("alert")).toContainText(
    "This screenshot is not available",
  );
  await reopened.close();

  const viewer = await openViewer(context);
  const { page } = viewer;
  await viewer.open(exported.fileName, exported.text);
  await expect(page.locator(".kind")).toHaveText("Run");
  await expect(page.getByTestId("run-status")).toHaveText("Completed");
  await expect(page.getByTestId("run-passed")).toHaveText("6 of 6 verified");
  await expect(page.getByTestId("run-outcome")).toContainText(
    "Completed: every step was performed and its result confirmed.",
  );
  // Start row plus six steps, all passed.
  await expect(timelineRows(page)).toHaveCount(7);
  await expect(page.getByTestId("timeline")).not.toContainText("Not executed");
  await timelineRows(page).nth(1).click();
  const detail = page.getByTestId("step-detail");
  await expect(detail.getByTestId("step-status")).toHaveText(
    "Passed · verified",
  );
  await expect(detail.getByTestId("verification")).toContainText(
    "Verified: field holds the value",
  );
  // Run evidence by default, recorded evidence only when asked for; each labelled.
  const runShot = content.run.steps[0]?.screenshot;
  if (runShot?.status === "captured") {
    await expect(page.getByRole("figure")).toContainText(
      "Run screenshot, taken after this step passed",
    );
    if (runShot.highlight !== null)
      await expectHighlightAligned(page, runShot.highlight, runShot.viewport);
  }
  if (runShot?.status === "captured") {
    await page.getByRole("button", { name: "Enlarge" }).click();
    const runLightbox = page.getByRole("dialog", { name: /^Step 1: / });
    await expect(runLightbox.locator(".shot-tag")).toHaveText("Run evidence");
    await expect(runLightbox).toContainText("after this step passed");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("lightbox")).toHaveCount(0);
  }
  await detail.getByRole("button", { name: "As recorded" }).click();
  await expect(detail).toContainText("Recorded screenshot");
  const recordedShot = content.run.recording.steps[0]?.screenshot;
  if (recordedShot?.status === "captured") {
    await page.getByRole("button", { name: "Enlarge" }).click();
    await expect(page.getByTestId("lightbox").locator(".shot-tag")).toHaveText(
      "Recorded evidence",
    );
    await page
      .getByTestId("lightbox")
      .getByRole("button", { name: "Close" })
      .click();
    await expect(page.getByTestId("lightbox")).toHaveCount(0);
  }
  await timelineRows(page).nth(6).click();
  await expect(detail.getByTestId("verification")).toContainText(
    "destination confirmed",
  );
  await expect(page.locator("body")).not.toContainText("Grace");
  expect(await viewer.violations()).toEqual([]);
  expectLocalOnly(viewer);
});

test("stopped run: stop reason and not-executed steps are shown as recorded in the run", async ({
  recorder,
  context,
}) => {
  test.setTimeout(90_000);
  const { recordingId, values } = await recordTodo(recorder);
  await runToEnd(recorder, recordingId, values("Same task", "Same task"));
  const panel = await openPanel(context, recorder);
  await panel.getByRole("button", { name: /Tasks.*inputs/ }).click();
  await panel.getByRole("button", { name: /^Stopped/ }).click();
  const exported = await exportFrom(panel);

  expect(exported.fileName).toMatch(
    /^show-me-once-run-tasks-stopped-\d{4}-\d{2}-\d{2}-\d{4}\.json$/,
  );
  const { content } = exported.parsed;
  if (content.kind !== "run") throw new Error("not a run");
  expect(content.run.stop).toEqual({
    stepIndex: 4,
    reason: "ambiguous_target",
    dispatch: "none",
    detail: { identity: 2, matches: 2 },
  });
  for (const secret of ["Same task", "Buy milk", "Walk dog", pairingCanary])
    expect(exported.text).not.toContain(secret);

  const viewer = await openViewer(context);
  const { page } = viewer;
  await viewer.open(exported.fileName, exported.text);
  await expect(page.getByTestId("run-status")).toHaveText("Stopped");
  await expect(page.getByTestId("run-passed")).toHaveText("4 of 6 verified");
  await expect(page.getByTestId("run-outcome")).toContainText(
    "Stopped at step 5: Several elements match this step and nothing recorded tells them apart.",
  );
  await expect(page.getByTestId("run-outcome")).toContainText(
    "Nothing was done on the page in this step.",
  );
  // The stop step is selected first.
  const detail = page.getByTestId("step-detail");
  await expect(detail).toContainText("Step 5 of 6");
  await expect(detail.getByTestId("step-status")).toHaveText("Stopped here");
  await expect(detail.getByTestId("stop-reason")).toContainText(
    "2 matching elements.",
  );
  const stopShot = content.run.steps[4]?.screenshot;
  if (stopShot?.status === "captured") {
    await expect(page.getByRole("figure")).toContainText(
      "Run screenshot, taken when the run stopped at this step",
    );
    // An ambiguous target has no position: no highlight is drawn.
    expect(stopShot.highlight).toBeNull();
    await expect(page.getByTestId("highlight")).toHaveCount(0);
    await expect(page.getByRole("figure")).toContainText(
      "No element highlight",
    );
  }

  // Not executed: no run screenshot or verification, and no recorded evidence passed off as run.
  await timelineRows(page).nth(6).click();
  await expect(detail.getByTestId("step-status")).toHaveText("Not executed");
  await expect(detail.getByTestId("shot-missing")).toContainText(
    "This step was not executed",
  );
  await expect(page.getByRole("figure")).toHaveCount(0);
  await expect(detail).toContainText("Nothing was done or verified here.");
  await detail.getByRole("button", { name: "As recorded" }).click();
  await expect(detail).toContainText("Recorded screenshot");
  await expect(page.locator("body")).not.toContainText("Same task");
  expect(await viewer.violations()).toEqual([]);
  expectLocalOnly(viewer);
});

test("WebP validation: fresh Chromium encoder output is accepted, broken variants are not", async ({
  context,
}) => {
  const page = await context.newPage();
  // The encoder settings the screenshot sanitizer uses (0.8, then 0.5), lossless (1), with and
  // without transparency, at sizes up to the screenshot bounds.
  const samples = await page.evaluate(async () => {
    const cases = [
      { width: 1, height: 1, quality: 0.8, alpha: false },
      { width: 24, height: 16, quality: 0.5, alpha: true },
      { width: 333, height: 777, quality: 0.8, alpha: false },
      { width: 1280, height: 800, quality: 0.8, alpha: false },
      { width: 1280, height: 800, quality: 1, alpha: false },
      { width: 640, height: 400, quality: 0.8, alpha: true },
      { width: 640, height: 400, quality: 1, alpha: true },
      { width: 1280, height: 4096, quality: 0.5, alpha: false },
    ];
    const toBase64 = (bytes: Uint8Array): string => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    };
    const results: { width: number; height: number; base64: string }[] = [];
    for (const { width, height, quality, alpha } of cases) {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (context === null) throw new Error("no 2d context");
      for (let y = 0; y < height; y += 8)
        for (let x = 0; x < width; x += 8) {
          context.fillStyle = `rgb(${String((x * 7) % 256)}, ${String((y * 3) % 256)}, ${String((x + y) % 256)})`;
          context.fillRect(x, y, 8, 8);
        }
      if (alpha) context.clearRect(0, 0, Math.ceil(width / 2), height);
      const blob = await canvas.convertToBlob({ type: "image/webp", quality });
      if (blob.type !== "image/webp") throw new Error("no WebP encoder");
      results.push({
        width,
        height,
        base64: toBase64(new Uint8Array(await blob.arrayBuffer())),
      });
    }
    return results;
  });
  await page.close();

  for (const { width, height, base64 } of samples) {
    const bytes = base64ToBytes(base64);
    if (bytes === undefined) throw new Error("base64");
    expect(webpSize(bytes)).toEqual({ width, height });
    // Broken variants of genuine output: truncated, one byte too many, the image chunk removed
    // (a VP8X header alone), and the canvas size changed.
    expect(webpSize(bytes.subarray(0, bytes.length - 1))).toBeUndefined();
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    expect(webpSize(longer)).toBeUndefined();
    if (String.fromCharCode(...bytes.subarray(12, 16)) === "VP8X") {
      const headerOnly = bytes.slice(0, 30);
      new DataView(headerOnly.buffer).setUint32(4, 22, true);
      expect(webpSize(headerOnly)).toBeUndefined();
      const resized = bytes.slice();
      resized[24] = (resized[24] ?? 0) ^ 1; // canvas width - 1, low byte
      expect(webpSize(resized)).toBeUndefined();
    }
  }
});
