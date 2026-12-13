import { z } from "zod";
import {
  base64Length,
  base64ToBytes,
  bytesToBase64,
  screenshotImageSize,
  screenshotLimits,
  type ImageSize,
} from "./image.js";
import {
  assetId,
  recordingSchema,
  recordingSchemaVersion,
  type Recording,
  type Screenshot,
} from "./recording.js";
import { runSchema, runSchemaVersion } from "./run.js";
import { containsSecret } from "./sanitize.js";

/**
 * Export format v1: one self-contained JSON file for a saved recording or a finished run, for the
 * standalone viewer. It embeds the Recording v1 or Run v1 record unchanged (a run includes its
 * recording snapshot) and the sanitized screenshots it references, base64-encoded. Versioned
 * independently of the records it carries. It holds nothing a stored record does not: no input
 * values, no pairing data, no raw page data.
 *
 * Every captured screenshot referenced by the record is accounted for exactly once: embedded in
 * `assets`, or listed in `omittedAssets` with a reason. Images are checked as WebP containers
 * (bounds, dimensions equal to the screenshot metadata) before anything decodes them.
 */
export const exportFormat = "show-me-once/export";
export const exportSchemaVersion = 1;

export const exportLimits = {
  /** Whole file, in UTF-8 bytes. Images in base64 (at most 64 MiB) plus the record (a few MiB). */
  fileBytes: 72 * 1024 * 1024,
  /** One image: the sanitizer's cap. */
  imageBytes: screenshotLimits.maxBytes,
  /** All images of one export, decoded. Later screenshots are omitted as `export_limit`. */
  totalImageBytes: 48 * 1024 * 1024,
  /** 300 recording steps plus 300 run steps. */
  assets: 600,
} as const;

export const assetOmissionReasons = [
  /** The stored screenshot was not found. */
  "not_found",
  /** The stored screenshot is not a WebP within bounds matching its metadata. */
  "unreadable",
  /** Embedding it would exceed the export's image budget. */
  "export_limit",
] as const;
export type AssetOmissionReason = (typeof assetOmissionReasons)[number];

const exportedAsset = z.strictObject({
  assetId,
  mime: z.literal("image/webp"),
  data: z.string().min(1).max(base64Length(exportLimits.imageBytes)),
});

const omittedAsset = z.strictObject({
  assetId,
  reason: z.enum(assetOmissionReasons),
});

const finishedRun = runSchema.refine(
  (run) => run.status !== "running",
  "only finished runs are exported",
);

export const exportContentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("recording"), recording: recordingSchema }),
  z.strictObject({ kind: z.literal("run"), run: finishedRun }),
]);
export type ExportContent = z.infer<typeof exportContentSchema>;

export const exportSchema = z.strictObject({
  format: z.literal(exportFormat),
  schemaVersion: z.literal(exportSchemaVersion),
  exportedAt: z.iso.datetime(),
  exporter: z.strictObject({
    extensionVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  }),
  content: exportContentSchema,
  assets: z.array(exportedAsset).max(exportLimits.assets),
  omittedAssets: z.array(omittedAsset).max(exportLimits.assets),
});
export type ExportFile = z.infer<typeof exportSchema>;

export type ExportError =
  | "too_large"
  | "not_json"
  | "not_an_export"
  | "unsupported_version"
  | "invalid"
  | "invalid_image";

/** A validated export. Image bytes are decoded once; the base64 text is not kept. */
export interface ParsedExport {
  exportedAt: string;
  extensionVersion: string;
  content: ExportContent;
  /** Embedded screenshots by asset id: WebP bytes, already checked against their metadata. */
  images: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  omitted: ReadonlyMap<string, AssetOmissionReason>;
}

export type ExportParse =
  { ok: true; value: ParsedExport } | { ok: false; error: ExportError };

type CapturedScreenshot = Extract<Screenshot, { status: "captured" }>;

/** The recording behind the content (a run's snapshot for a run). */
export const contentRecording = (content: ExportContent): Recording =>
  content.kind === "recording" ? content.recording : content.run.recording;

/**
 * Captured screenshots the content references, run screenshots first (the run's own evidence),
 * then the recording's, each in step order.
 */
export function referencedScreenshots(
  content: ExportContent,
): CapturedScreenshot[] {
  const recording = contentRecording(content);
  const run = content.kind === "run" ? content.run.steps : [];
  return [
    ...run.map((step) => step.screenshot),
    ...recording.steps.map((step) => step.screenshot),
  ].filter((shot): shot is CapturedScreenshot => shot.status === "captured");
}

const sameAspect = (a: ImageSize, b: ImageSize): boolean => {
  const ratio = a.width / a.height;
  return Math.abs(ratio - b.width / b.height) / ratio <= 0.03;
};

/** The highlight lies inside the viewport the screenshot shows (1 CSS pixel of rounding). */
const highlightInside = (shot: CapturedScreenshot): boolean => {
  const { highlight, viewport } = shot;
  return (
    highlight === null ||
    (highlight.x >= -1 &&
      highlight.y >= -1 &&
      highlight.x + highlight.width <= viewport.width + 1 &&
      highlight.y + highlight.height <= viewport.height + 1)
  );
};

/** True when the bytes are a WebP within bounds that matches the screenshot's metadata. */
function matchingImage(bytes: Uint8Array, shot: CapturedScreenshot): boolean {
  const size = screenshotImageSize(bytes);
  return (
    size !== undefined &&
    size.width === shot.image.width &&
    size.height === shot.image.height &&
    sameAspect(shot.image, shot.viewport) &&
    highlightInside(shot)
  );
}

/** Validates an export already parsed from JSON. Treats it as untrusted. */
export function parseExportValue(value: unknown): ExportParse {
  if (
    typeof value !== "object" ||
    value === null ||
    !("format" in value) ||
    value.format !== exportFormat
  )
    return { ok: false, error: "not_an_export" };
  if (
    !("schemaVersion" in value) ||
    value.schemaVersion !== exportSchemaVersion
  )
    return { ok: false, error: "unsupported_version" };
  if (embeddedVersionUnsupported(value))
    return { ok: false, error: "unsupported_version" };
  const parsed = exportSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const file = parsed.data;

  const references = referencedScreenshots(file.content);
  const byId = new Map(references.map((shot) => [shot.assetId, shot]));
  const listed = [
    ...file.assets.map((asset) => asset.assetId),
    ...file.omittedAssets.map((asset) => asset.assetId),
  ];
  if (
    byId.size !== references.length ||
    new Set(listed).size !== listed.length ||
    listed.length !== byId.size ||
    listed.some((id) => !byId.has(id))
  )
    return { ok: false, error: "invalid" };

  const images = new Map<string, Uint8Array<ArrayBuffer>>();
  let total = 0;
  for (const asset of file.assets) {
    const shot = byId.get(asset.assetId);
    const bytes = base64ToBytes(asset.data);
    if (shot === undefined || bytes === undefined)
      return { ok: false, error: "invalid_image" };
    total += bytes.length;
    if (total > exportLimits.totalImageBytes || !matchingImage(bytes, shot))
      return { ok: false, error: "invalid_image" };
    images.set(asset.assetId, bytes);
  }
  return {
    ok: true,
    value: {
      exportedAt: file.exportedAt,
      extensionVersion: file.exporter.extensionVersion,
      content: file.content,
      images,
      omitted: new Map(
        file.omittedAssets.map((asset) => [asset.assetId, asset.reason]),
      ),
    },
  };
}

/** A recording or run of another schema version is reported as such, not as invalid. */
function embeddedVersionUnsupported(value: object): boolean {
  const field = (from: unknown, key: string): unknown =>
    typeof from === "object" && from !== null && key in from
      ? (from as Record<string, unknown>)[key]
      : undefined;
  const differs = (record: unknown, expected: number): boolean => {
    const version = field(record, "schemaVersion");
    return version !== undefined && version !== expected;
  };
  const content = field(value, "content");
  const run = field(content, "run");
  return (
    differs(field(content, "recording"), recordingSchemaVersion) ||
    differs(run, runSchemaVersion) ||
    differs(field(run, "recording"), recordingSchemaVersion)
  );
}

/**
 * The size of `text` encoded as UTF-8, as a saved file's `File.size` reports it, without encoding
 * it. A lone surrogate counts as U+FFFD (3 bytes), as `TextEncoder` writes it.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Validates the text of an export file. Never echoes anything from it. */
export function parseExport(text: string): ExportParse {
  if (utf8ByteLength(text) > exportLimits.fileBytes)
    return { ok: false, error: "too_large" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "not_json" };
  }
  return parseExportValue(value);
}

// ---- Building ----

/** A stored screenshot as the exporter finds it. */
export interface StoredImage {
  mime: string;
  bytes: Uint8Array;
}

export interface BuildOptions {
  exportedAt: string;
  extensionVersion: string;
  /** Reads a stored screenshot: a run's own or its recording's, by asset id. */
  load: (assetId: string) => Promise<StoredImage | undefined>;
}

export type BuildResult =
  | {
      ok: true;
      text: string;
      /** Screenshots embedded and omitted (for the user's feedback). */
      embedded: number;
      omitted: number;
    }
  | { ok: false; error: "invalid" | "too_large" };

/**
 * Builds the export text of a saved recording or finished run from stored, sanitized screenshots.
 * Never captures anything. A screenshot that is missing, not a matching WebP, or over the budget
 * is listed as omitted. The result is validated as the viewer will validate it.
 */
export async function buildExport(
  content: ExportContent,
  options: BuildOptions,
): Promise<BuildResult> {
  const checked = exportContentSchema.safeParse(content);
  if (!checked.success) return { ok: false, error: "invalid" };
  const assets: ExportFile["assets"] = [];
  const omittedAssets: ExportFile["omittedAssets"] = [];
  let total = 0;
  for (const shot of referencedScreenshots(checked.data)) {
    const stored = await options.load(shot.assetId).catch(() => undefined);
    if (stored === undefined) {
      omittedAssets.push({ assetId: shot.assetId, reason: "not_found" });
      continue;
    }
    if (stored.mime !== "image/webp" || !matchingImage(stored.bytes, shot)) {
      omittedAssets.push({ assetId: shot.assetId, reason: "unreadable" });
      continue;
    }
    if (
      total + stored.bytes.length > exportLimits.totalImageBytes ||
      assets.length >= exportLimits.assets
    ) {
      omittedAssets.push({ assetId: shot.assetId, reason: "export_limit" });
      continue;
    }
    total += stored.bytes.length;
    assets.push({
      assetId: shot.assetId,
      mime: "image/webp",
      data: bytesToBase64(stored.bytes),
    });
  }
  const file: ExportFile = {
    format: exportFormat,
    schemaVersion: exportSchemaVersion,
    exportedAt: options.exportedAt,
    exporter: { extensionVersion: options.extensionVersion },
    content: checked.data,
    assets,
    omittedAssets,
  };
  if (!parseExportValue(file).ok) return { ok: false, error: "invalid" };
  const text = JSON.stringify(file);
  if (utf8ByteLength(text) > exportLimits.fileBytes)
    return { ok: false, error: "too_large" };
  return {
    ok: true,
    text,
    embedded: assets.length,
    omitted: omittedAssets.length,
  };
}

// ---- File names ----

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/**
 * A descriptive, bounded file name: `show-me-once-<kind>-<name>[-<status>]-<local date-time>.json`.
 * The name part is ASCII letters, digits and hyphens (at most 40); a name that screens as
 * secret-like, or leaves nothing, becomes "untitled".
 */
export function exportFileName(content: ExportContent, date: Date): string {
  const recording = contentRecording(content);
  const slug = recording.name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const name =
    slug === "" || containsSecret(recording.name) || containsSecret(slug)
      ? "untitled"
      : slug;
  const status = content.kind === "run" ? `-${content.run.status}` : "";
  const stamp = `${String(date.getFullYear())}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}-${twoDigits(date.getHours())}${twoDigits(date.getMinutes())}`;
  return `show-me-once-${content.kind}-${name}${status}-${stamp}.json`;
}
