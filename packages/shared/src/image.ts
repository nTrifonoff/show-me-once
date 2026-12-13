/**
 * Screenshot bytes as they cross a file boundary (export and viewer). Pure: no decoding of pixels.
 * Every stored screenshot is a sanitized WebP of at most `maxBytes` and `maxWidth` pixels wide
 * (recording/screenshot.ts); the height bound is generous and only keeps a forged header from
 * asking the browser to decode an enormous image.
 */
export const screenshotLimits = {
  maxBytes: 600 * 1024,
  maxWidth: 1280,
  maxHeight: 4096,
} as const;

const base64Pattern =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Canonical (padded, no whitespace) base64 to bytes; undefined for anything else. */
export function base64ToBytes(
  text: string,
): Uint8Array<ArrayBuffer> | undefined {
  if (!base64Pattern.test(text)) return undefined;
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  return btoa(chunks.join(""));
}

/** Largest canonical base64 text of `bytes` bytes. */
export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

const ascii = (bytes: Uint8Array, offset: number, text: string): boolean =>
  new TextEncoder().encode(text).every((code, i) => bytes[offset + i] === code);

const u16 = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
const u24 = (bytes: Uint8Array, offset: number): number =>
  u16(bytes, offset) | ((bytes[offset + 2] ?? 0) << 16);
const u32 = (bytes: Uint8Array, offset: number): number =>
  (u24(bytes, offset) | ((bytes[offset + 3] ?? 0) << 24)) >>> 0;

export interface ImageSize {
  width: number;
  height: number;
}

interface Chunk {
  fourcc: string;
  /** Offset of the chunk's data. */
  data: number;
  size: number;
}

const maxChunks = 16;

/**
 * The chunks of a RIFF/WEBP container: each header and its data (plus the pad byte of an odd
 * size) inside the file, and together exactly filling it. Undefined for anything else.
 */
function webpChunks(bytes: Uint8Array): Chunk[] | undefined {
  if (bytes.length < 20 || !ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WEBP"))
    return undefined;
  if (u32(bytes, 4) + 8 !== bytes.length) return undefined;
  const chunks: Chunk[] = [];
  let offset = 12;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length || chunks.length === maxChunks)
      return undefined;
    const size = u32(bytes, offset + 4);
    const next = offset + 8 + size + (size % 2);
    if (next > bytes.length) return undefined;
    chunks.push({
      fourcc: String.fromCharCode(...bytes.subarray(offset, offset + 4)),
      data: offset + 8,
      size,
    });
    offset = next;
  }
  return chunks;
}

/** Size from a lossy (VP8) key frame header: frame tag, start code and unscaled dimensions. */
function vp8Size(bytes: Uint8Array, chunk: Chunk): ImageSize | undefined {
  const { data, size } = chunk;
  if (size < 10) return undefined;
  const tag = u24(bytes, data);
  const keyFrame = (tag & 0x01) === 0;
  const shown = (tag & 0x10) !== 0;
  const firstPartition = tag >>> 5;
  if (!keyFrame || !shown || firstPartition > size - 10) return undefined;
  if (
    bytes[data + 3] !== 0x9d ||
    bytes[data + 4] !== 0x01 ||
    bytes[data + 5] !== 0x2a
  )
    return undefined;
  const width = u16(bytes, data + 6);
  const height = u16(bytes, data + 8);
  // The top two bits are an upscaling hint; the browser's encoder never sets them.
  if (width >>> 14 !== 0 || height >>> 14 !== 0) return undefined;
  return { width, height };
}

/** Size from a lossless (VP8L) header: signature and version 0. */
function vp8lSize(bytes: Uint8Array, chunk: Chunk): ImageSize | undefined {
  if (chunk.size < 5 || bytes[chunk.data] !== 0x2f) return undefined;
  const bits = u32(bytes, chunk.data + 1);
  if (bits >>> 29 !== 0) return undefined;
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

function imageChunkSize(
  bytes: Uint8Array,
  chunk: Chunk,
): ImageSize | undefined {
  if (chunk.fourcc === "VP8 ") return vp8Size(bytes, chunk);
  if (chunk.fourcc === "VP8L") return vp8lSize(bytes, chunk);
  return undefined;
}

const sameSize = (a: ImageSize, b: ImageSize): boolean =>
  a.width === b.width && a.height === b.height;

/** Metadata chunks an extended still image may carry besides its image data. */
const metadataChunks = new Set(["ICCP", "EXIF", "XMP "]);

/**
 * Size of a still WebP image, from its container structure, without decoding it:
 * - simple: exactly one image chunk, VP8 (lossy key frame) or VP8L (lossless);
 * - extended (what Chrome's encoder writes): a VP8X header (not animated), then exactly one image
 *   chunk whose size equals the canvas, an ALPH chunk only directly before a VP8 chunk and only
 *   when the alpha flag is set, an ICCP chunk only when the ICC flag is set, EXIF and XMP; no
 *   animation frames or unknown chunks.
 * Every chunk must lie inside the file, and the chunks must fill it exactly. This checks
 * structure only: it does not prove that the compressed pixel data is valid.
 */
export function webpSize(bytes: Uint8Array): ImageSize | undefined {
  const chunks = webpChunks(bytes);
  const [first, ...rest] = chunks ?? [];
  if (first === undefined) return undefined;
  let size: ImageSize | undefined;
  if (first.fourcc !== "VP8X") {
    size = rest.length === 0 ? imageChunkSize(bytes, first) : undefined;
  } else {
    if (first.size !== 10) return undefined;
    const flags = bytes[first.data] ?? 0;
    const animated = (flags & 0x02) !== 0;
    const alpha = (flags & 0x10) !== 0;
    const icc = (flags & 0x20) !== 0;
    const canvas = {
      width: u24(bytes, first.data + 4) + 1,
      height: u24(bytes, first.data + 7) + 1,
    };
    const images = rest.filter(
      (c) => c.fourcc === "VP8 " || c.fourcc === "VP8L",
    );
    const image = images[0];
    if (animated || images.length !== 1 || image === undefined)
      return undefined;
    const imageAt = rest.indexOf(image);
    const ok = rest.every((chunk, i) => {
      if (chunk === image) return true;
      if (chunk.fourcc === "ALPH")
        return alpha && i === imageAt - 1 && image.fourcc === "VP8 ";
      if (chunk.fourcc === "ICCP")
        return (
          icc &&
          i < imageAt &&
          rest.filter((c) => c.fourcc === "ICCP").length === 1
        );
      return metadataChunks.has(chunk.fourcc);
    });
    const imageSize = imageChunkSize(bytes, image);
    size =
      ok && imageSize !== undefined && sameSize(imageSize, canvas)
        ? canvas
        : undefined;
  }
  return size !== undefined && size.width > 0 && size.height > 0
    ? size
    : undefined;
}

/** A WebP within the screenshot bounds, or undefined. */
export function screenshotImageSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes.length > screenshotLimits.maxBytes) return undefined;
  const size = webpSize(bytes);
  if (
    size === undefined ||
    size.width > screenshotLimits.maxWidth ||
    size.height > screenshotLimits.maxHeight
  )
    return undefined;
  return size;
}
