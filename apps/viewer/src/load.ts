import {
  exportLimits,
  parseExport,
  type AssetOmissionReason,
  type ExportContent,
  type ExportError,
} from "@show-me-once/shared";

/**
 * Reads a local file chosen by the user and validates it entirely in this page. Nothing is uploaded
 * or fetched. The file is untrusted: it is rejected as a whole when anything fails validation, and
 * no part of it is echoed in errors.
 */

export interface LoadedExport {
  fileName: string;
  exportedAt: string;
  extensionVersion: string;
  content: ExportContent;
  /** Validated WebP screenshots by asset id. Not decoded until one is shown. */
  images: ReadonlyMap<string, Blob>;
  omitted: ReadonlyMap<string, AssetOmissionReason>;
}

export type LoadError = ExportError | "read_failed" | "failed";

export type LoadResult =
  { ok: true; value: LoadedExport } | { ok: false; error: LoadError };

/** Never rejects: anything unexpected becomes the fixed "failed" error, without its message. */
export async function loadExportFile(file: File): Promise<LoadResult> {
  if (file.size > exportLimits.fileBytes)
    return { ok: false, error: "too_large" };
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { ok: false, error: "read_failed" };
  }
  try {
    return processText(file.name, text);
  } catch {
    return { ok: false, error: "failed" };
  }
}

function processText(fileName: string, text: string): LoadResult {
  const parsed = parseExport(text);
  if (!parsed.ok) return parsed;
  // Bytes move into Blobs (browser-managed memory); the text and decoded arrays are not kept.
  const images = new Map<string, Blob>();
  for (const [assetId, bytes] of parsed.value.images)
    images.set(assetId, new Blob([bytes], { type: "image/webp" }));
  return {
    ok: true,
    value: {
      fileName,
      exportedAt: parsed.value.exportedAt,
      extensionVersion: parsed.value.extensionVersion,
      content: parsed.value.content,
      images,
      omitted: parsed.value.omitted,
    },
  };
}

const megabytes = String(Math.round(exportLimits.fileBytes / 1024 / 1024));

export const loadErrorText: Record<LoadError, string> = {
  too_large: `This file is larger than ${megabytes} MB, the largest export the viewer opens.`,
  not_json: "This file is not a JSON file, or it is damaged.",
  not_an_export:
    "This is not a Show Me Once export. Export a recording or run from the extension's side panel.",
  unsupported_version:
    "This export uses a format version this viewer does not support.",
  invalid:
    "This file does not match the Show Me Once export format (it may have been edited or damaged). Nothing from it is shown.",
  invalid_image:
    "A screenshot in this file is not a valid image, is too large, or does not match its description. Nothing from it is shown.",
  read_failed: "The file could not be read.",
  failed: "The file could not be processed. Nothing from it is shown.",
};
