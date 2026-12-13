import { describe, expect, it } from "vitest";
import {
  buildExport,
  exportFileName,
  exportLimits,
  parseExport,
  referencedScreenshots,
  type ExportContent,
  type ExportFile,
  type StoredImage,
  utf8ByteLength,
} from "./export.js";
import { base64ToBytes, bytesToBase64 } from "./image.js";
import { exampleRecording, exampleRun, fakeWebp } from "./test-fixtures.js";

const options = (
  images: Record<string, StoredImage | undefined>,
): Parameters<typeof buildExport>[1] => ({
  exportedAt: "2026-12-12T12:00:00.000Z",
  extensionVersion: "0.1.0",
  load: (assetId) => Promise.resolve(images[assetId]),
});

const webp = (width = 640, height = 400): StoredImage => ({
  mime: "image/webp",
  bytes: fakeWebp(width, height),
});

/** Every referenced screenshot stored as a matching WebP. */
const allStored = (content: ExportContent): Record<string, StoredImage> =>
  Object.fromEntries(
    referencedScreenshots(content).map((shot) => [shot.assetId, webp()]),
  );

async function exported(content: ExportContent): Promise<ExportFile> {
  const result = await buildExport(content, options(allStored(content)));
  if (!result.ok) throw new Error(result.error);
  return JSON.parse(result.text) as ExportFile;
}

const recordingContent = (): ExportContent => ({
  kind: "recording",
  recording: exampleRecording(),
});
const runContent = (kind: "completed" | "stopped"): ExportContent => ({
  kind: "run",
  run: exampleRun(kind),
});

describe("buildExport", () => {
  it("exports a recording with its screenshots as one validated file", async () => {
    const content = recordingContent();
    const result = await buildExport(content, options(allStored(content)));
    expect(result).toMatchObject({ ok: true, embedded: 2, omitted: 0 });
    if (!result.ok) return;
    const parsed = parseExport(result.text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.content).toEqual(content);
    expect([...parsed.value.images.keys()]).toEqual([
      "sc_rec00001",
      "sc_rec00002",
    ]);
    expect(parsed.value.images.get("sc_rec00001")).toEqual(fakeWebp(640, 400));
  });

  it("exports a run with its recording snapshot and both kinds of screenshots", async () => {
    for (const kind of ["completed", "stopped"] as const) {
      const file = await exported(runContent(kind));
      expect(file.content.kind).toBe("run");
      // Run evidence first, then the recording's.
      expect(file.assets.map((asset) => asset.assetId)).toEqual([
        "sc_run00001",
        "sc_run00002",
        "sc_rec00001",
        "sc_rec00002",
      ]);
      // Self-contained: the recording is inside the run, nothing else is needed.
      if (file.content.kind === "run")
        expect(file.content.run.recording).toEqual(exampleRecording());
    }
  });

  it("lists missing, unreadable and over-budget screenshots as omitted", async () => {
    const content = runContent("stopped");
    const result = await buildExport(
      content,
      options({
        sc_run00001: webp(),
        sc_run00002: { mime: "image/jpeg", bytes: fakeWebp(640, 400) },
        sc_rec00001: webp(320, 200),
      }),
    );
    if (!result.ok) throw new Error(result.error);
    const file = JSON.parse(result.text) as ExportFile;
    expect(file.assets.map((asset) => asset.assetId)).toEqual(["sc_run00001"]);
    expect(file.omittedAssets).toEqual([
      { assetId: "sc_run00002", reason: "unreadable" },
      { assetId: "sc_rec00001", reason: "unreadable" },
      { assetId: "sc_rec00002", reason: "not_found" },
    ]);
    expect(result).toMatchObject({ embedded: 1, omitted: 3 });
  });

  // Images past the 48 MiB export budget are encoded and parsed: 4.1–5.1 s on the development
  // machine, so the 5 s default timed out intermittently.
  it(
    "omits screenshots past the image budget instead of failing",
    { timeout: 15_000 },
    async () => {
      const recording = exampleRecording();
      const template = recording.steps[0];
      if (template === undefined) throw new Error("fixture");
      const big = fakeWebp(640, 400, exportLimits.imageBytes - 64);
      const count = Math.floor(exportLimits.totalImageBytes / big.length) + 2;
      recording.steps = Array.from({ length: count }, (_, i) => ({
        ...template,
        id: `st_${String(i).padStart(8, "0")}`,
        action:
          i === 0
            ? template.action
            : { type: "unsupported", reason: "double_click", label: null },
        screenshot: {
          ...template.screenshot,
          assetId: `sc_${String(i).padStart(8, "0")}`,
        },
      }));
      const content: ExportContent = { kind: "recording", recording };
      const images = Object.fromEntries(
        referencedScreenshots(content).map((shot) => [
          shot.assetId,
          { mime: "image/webp", bytes: big },
        ]),
      );
      const result = await buildExport(content, options(images));
      if (!result.ok) throw new Error(result.error);
      expect(result.embedded).toBe(count - 2);
      const file = JSON.parse(result.text) as ExportFile;
      expect(file.omittedAssets.map((asset) => asset.reason)).toEqual([
        "export_limit",
        "export_limit",
      ]);
      expect(parseExport(result.text).ok).toBe(true);
    },
  );

  it("refuses runs still in progress and invalid records", async () => {
    const run = exampleRun("stopped");
    const running: ExportContent = {
      kind: "run",
      run: {
        ...run,
        status: "running",
        endedAt: null,
        stop: null,
        steps: run.steps.map((step) => ({ ...step, status: "pending" })),
      },
    };
    expect(await buildExport(running, options({}))).toEqual({
      ok: false,
      error: "invalid",
    });
    const broken = recordingContent();
    if (broken.kind === "recording") broken.recording.name = "";
    expect(await buildExport(broken, options({}))).toEqual({
      ok: false,
      error: "invalid",
    });
  });

  it("contains nothing but the stored records and images", async () => {
    const file = await exported(runContent("completed"));
    expect(Object.keys(file).sort()).toEqual([
      "assets",
      "content",
      "exportedAt",
      "exporter",
      "format",
      "omittedAssets",
      "schemaVersion",
    ]);
    // Input definitions carry no value field; the run carries none either.
    const text = JSON.stringify(file.content);
    expect(text).not.toMatch(/"value"\s*:/);
    expect(text).not.toMatch(/token|pairing/i);
  });
});

describe("parseExport", () => {
  const valid = async (): Promise<ExportFile> =>
    exported(runContent("stopped"));
  const parse = (value: unknown) => parseExport(JSON.stringify(value));

  it("rejects oversized text before parsing it", () => {
    expect(parseExport(" ".repeat(exportLimits.fileBytes + 1))).toEqual({
      ok: false,
      error: "too_large",
    });
  });

  it("measures the limit in UTF-8 bytes, as File.size does, not in characters", () => {
    // Under the limit in characters (UTF-16 code units), over it in bytes.
    const text = "é".repeat(Math.floor(exportLimits.fileBytes / 2) + 1);
    expect(text.length).toBeLessThan(exportLimits.fileBytes);
    expect(parseExport(text)).toEqual({ ok: false, error: "too_large" });
  });

  it("counts UTF-8 bytes exactly as TextEncoder writes them", () => {
    for (const sample of [
      "",
      "plain ascii",
      "café · naïve",
      "日本語のテキスト",
      "emoji 🍕 and 👩‍💻",
      "lone \ud800 surrogate \udc00 halves \ud83d",
      `"quoted" \\ \n`,
    ])
      expect(utf8ByteLength(sample)).toBe(
        new TextEncoder().encode(sample).length,
      );
  });

  it("rejects malformed JSON and other files", () => {
    expect(parseExport("{not json")).toEqual({ ok: false, error: "not_json" });
    expect(parse({ hello: 1 })).toEqual({ ok: false, error: "not_an_export" });
    expect(parse([1, 2])).toEqual({ ok: false, error: "not_an_export" });
    expect(parse(exampleRecording())).toEqual({
      ok: false,
      error: "not_an_export",
    });
  });

  it("rejects unsupported versions of the export and of the records inside", async () => {
    const file = await valid();
    expect(parse({ ...file, schemaVersion: 2 })).toEqual({
      ok: false,
      error: "unsupported_version",
    });
    if (file.content.kind !== "run") throw new Error("fixture");
    const run = file.content.run;
    expect(
      parse({
        ...file,
        content: { kind: "run", run: { ...run, schemaVersion: 9 } },
      }),
    ).toEqual({ ok: false, error: "unsupported_version" });
    expect(
      parse({
        ...file,
        content: {
          kind: "run",
          run: { ...run, recording: { ...run.recording, schemaVersion: 2 } },
        },
      }),
    ).toEqual({ ok: false, error: "unsupported_version" });
  });

  it("rejects unknown fields, missing and unreferenced assets", async () => {
    const file = await valid();
    expect(parse({ ...file, extra: true }).ok).toBe(false);
    expect(parse({ ...file, assets: file.assets.slice(1) })).toEqual({
      ok: false,
      error: "invalid",
    });
    const first = file.assets[0];
    if (first === undefined) throw new Error("fixture");
    expect(parse({ ...file, assets: [...file.assets, first] })).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(
      parse({
        ...file,
        omittedAssets: [{ assetId: "sc_unknown01", reason: "not_found" }],
      }),
    ).toEqual({ ok: false, error: "invalid" });
    expect(
      parse({
        ...file,
        omittedAssets: [{ assetId: first.assetId, reason: "not_found" }],
      }),
    ).toEqual({ ok: false, error: "invalid" });
  });

  it("rejects invalid image data and images that do not match their metadata", async () => {
    const file = await valid();
    const withFirst = (data: string, mime = "image/webp") =>
      parse({
        ...file,
        assets: file.assets.map((asset, i) =>
          i === 0 ? { ...asset, data, mime } : asset,
        ),
      });
    expect(withFirst("not base64!")).toEqual({
      ok: false,
      error: "invalid_image",
    });
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    expect(withFirst(bytesToBase64(png))).toEqual({
      ok: false,
      error: "invalid_image",
    });
    expect(withFirst(bytesToBase64(fakeWebp(641, 400)))).toEqual({
      ok: false,
      error: "invalid_image",
    });
    expect(withFirst(bytesToBase64(fakeWebp(640, 400)), "image/png").ok).toBe(
      false,
    );
    expect(
      withFirst(bytesToBase64(fakeWebp(640, 400, exportLimits.imageBytes))).ok,
    ).toBe(false);
  });

  it("rejects highlights outside the screenshot and mismatched aspect ratios", async () => {
    const file = await exported(recordingContent());
    if (file.content.kind !== "recording") throw new Error("fixture");
    const recording = file.content.recording;
    const withShot = (screenshot: object) =>
      parse({
        ...file,
        content: {
          kind: "recording",
          recording: {
            ...recording,
            steps: recording.steps.map((step, i) =>
              i === 0 ? { ...step, screenshot } : step,
            ),
          },
        },
      });
    const shot = recording.steps[0]?.screenshot;
    if (shot?.status !== "captured") throw new Error("fixture");
    expect(withShot(shot).ok).toBe(true);
    expect(
      withShot({
        ...shot,
        highlight: { x: 1200, y: 10, width: 200, height: 10 },
      }),
    ).toEqual({ ok: false, error: "invalid_image" });
    expect(
      withShot({ ...shot, viewport: { width: 800, height: 800 } }),
    ).toEqual({
      ok: false,
      error: "invalid_image",
    });
  });

  it("rejects secret-like and oversized text through the record schemas", async () => {
    const file = await exported(recordingContent());
    if (file.content.kind !== "recording") throw new Error("fixture");
    const recording = file.content.recording;
    const named = (name: string) =>
      parse({
        ...file,
        content: { kind: "recording", recording: { ...recording, name } },
      });
    expect(named("ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8").ok).toBe(
      false,
    );
    expect(named("x".repeat(121)).ok).toBe(false);
    // Markup is ordinary text: valid, and rendered as text by the viewer.
    expect(named('<img src=x onerror="alert(1)">').ok).toBe(true);
  });

  it("rejects values smuggled into input definitions or run steps", async () => {
    const file = await valid();
    if (file.content.kind !== "run") throw new Error("fixture");
    const run = file.content.run;
    expect(
      parse({
        ...file,
        content: {
          kind: "run",
          run: {
            ...run,
            recording: {
              ...run.recording,
              inputs: run.recording.inputs.map((input) => ({
                ...input,
                value: "Grace Hopper",
              })),
            },
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      parse({
        ...file,
        content: {
          kind: "run",
          run: { ...run, values: { customer_name: "Grace Hopper" } },
        },
      }).ok,
    ).toBe(false);
  });

  it("decodes each embedded image once and keeps the bytes", async () => {
    const file = await valid();
    const parsed = parse(file);
    if (!parsed.ok) throw new Error(parsed.error);
    for (const asset of file.assets)
      expect(parsed.value.images.get(asset.assetId)).toEqual(
        base64ToBytes(asset.data),
      );
  });
});

describe("exportFileName", () => {
  const at = new Date(2026, 11, 12, 10, 5);

  it("is descriptive and bounded", () => {
    expect(exportFileName(recordingContent(), at)).toBe(
      "show-me-once-recording-order-a-pizza-2026-12-12-1005.json",
    );
    expect(exportFileName(runContent("stopped"), at)).toBe(
      "show-me-once-run-order-a-pizza-stopped-2026-12-12-1005.json",
    );
  });

  it("keeps only ASCII letters, digits and hyphens", () => {
    const content = recordingContent();
    if (content.kind !== "recording") throw new Error("fixture");
    const named = (name: string): string =>
      exportFileName(
        { ...content, recording: { ...content.recording, name } },
        at,
      );
    expect(named("Crème brûlée / ../../etc\\passwd: <ok>")).toBe(
      "show-me-once-recording-creme-brulee-etc-passwd-ok-2026-12-12-1005.json",
    );
    expect(named("A".repeat(120))).toBe(
      `show-me-once-recording-${"a".repeat(40)}-2026-12-12-1005.json`,
    );
    expect(named("日本語")).toBe(
      "show-me-once-recording-untitled-2026-12-12-1005.json",
    );
    expect(named("ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")).toBe(
      "show-me-once-recording-untitled-2026-12-12-1005.json",
    );
  });
});
