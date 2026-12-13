import { describe, expect, it } from "vitest";
import { highlightBox } from "./highlight.js";
import {
  base64ToBytes,
  bytesToBase64,
  screenshotImageSize,
  screenshotLimits,
  webpSize,
} from "./image.js";
import { chromiumWebp, fakeWebp } from "./test-fixtures.js";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

type Chunks = [fourcc: string, data: Uint8Array][];

/** A RIFF/WEBP container around the given chunks (odd sizes padded). */
function riff(chunks: Chunks): Uint8Array {
  const parts = chunks.map(([kind, data]) => {
    const part = new Uint8Array(8 + data.length + (data.length % 2));
    part.set(encode(kind), 0);
    new DataView(part.buffer).setUint32(4, data.length, true);
    part.set(data, 8);
    return part;
  });
  const bytes = new Uint8Array(12 + parts.reduce((n, p) => n + p.length, 0));
  bytes.set(encode("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set(encode("WEBP"), 8);
  let offset = 12;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** The chunks of a well-formed container (test helper; no validation). */
function chunksOf(bytes: Uint8Array): Chunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const chunks: Chunks = [];
  for (let offset = 12; offset < bytes.length;) {
    const size = view.getUint32(offset + 4, true);
    chunks.push([
      new TextDecoder().decode(bytes.subarray(offset, offset + 4)),
      bytes.slice(offset + 8, offset + 8 + size),
    ]);
    offset += 8 + size + (size % 2);
  }
  return chunks;
}

const genuine = (kind: keyof typeof chromiumWebp): Uint8Array => {
  const bytes = base64ToBytes(chromiumWebp[kind]);
  if (bytes === undefined) throw new Error("fixture");
  return bytes;
};

/** A genuine file with one change to its chunk list. */
const variant = (
  kind: keyof typeof chromiumWebp,
  change: (chunks: Chunks) => Chunks,
): Uint8Array => riff(change(chunksOf(genuine(kind))));

const withData = (
  chunks: Chunks,
  fourcc: string,
  change: (data: Uint8Array) => void,
): Chunks =>
  chunks.map(([kind, data]) => {
    if (kind !== fourcc) return [kind, data];
    const copy = data.slice();
    change(copy);
    return [kind, copy];
  });

describe("base64", () => {
  it("round-trips bytes, including large inputs", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 31) % 256);
    const text = bytesToBase64(bytes);
    expect(base64ToBytes(text)).toEqual(bytes);
  });

  it("rejects non-canonical text", () => {
    for (const text of ["abc", "ab c", "ab==cd==", "a===", "@@@@", "YQ==\n"])
      expect(base64ToBytes(text)).toBeUndefined();
    expect(base64ToBytes("")).toEqual(new Uint8Array());
  });
});

describe("webpSize", () => {
  it("accepts genuine Chromium output: lossy, lossy with alpha and lossless", () => {
    for (const kind of ["lossy", "alpha", "lossless"] as const)
      expect(webpSize(genuine(kind))).toEqual({ width: 24, height: 16 });
    // Rebuilding the same chunks gives the same bytes: the helpers model the container exactly.
    expect(riff(chunksOf(genuine("alpha")))).toEqual(genuine("alpha"));
  });

  it("accepts simple (single-chunk) lossy and lossless files", () => {
    const vp8 = chunksOf(genuine("lossy")).find(([kind]) => kind === "VP8 ");
    if (vp8 === undefined) throw new Error("fixture");
    expect(webpSize(riff([vp8]))).toEqual({ width: 24, height: 16 });
    expect(webpSize(fakeWebp(640, 400))).toEqual({ width: 640, height: 400 });
    expect(webpSize(fakeWebp(1, 1, 33))).toEqual({ width: 1, height: 1 });
  });

  it("refuses an extended header without its image data", () => {
    expect(
      webpSize(
        variant("lossy", (chunks) => chunks.filter(([k]) => k === "VP8X")),
      ),
    ).toBeUndefined();
    expect(
      webpSize(
        variant("alpha", (chunks) => chunks.filter(([k]) => k !== "VP8 ")),
      ),
    ).toBeUndefined();
  });

  it("refuses a canvas size that differs from the image data", () => {
    const wider = variant("lossy", (chunks) =>
      withData(chunks, "VP8X", (data) => {
        data[4] = 30;
      }),
    );
    expect(webpSize(wider)).toBeUndefined();
    const taller = variant("lossless", (chunks) =>
      withData(chunks, "VP8L", (data) => {
        data[3] = (data[3] ?? 0) ^ 0x40;
      }),
    );
    expect(webpSize(taller)).toBeUndefined();
  });

  it("refuses animation and unexpected chunks", () => {
    const animatedFlag = variant("lossy", (chunks) =>
      withData(chunks, "VP8X", (data) => {
        data[0] = (data[0] ?? 0) | 0x02;
      }),
    );
    expect(webpSize(animatedFlag)).toBeUndefined();
    for (const extra of ["ANIM", "ANMF", "JUNK"])
      expect(
        webpSize(
          variant("lossy", (chunks) => [...chunks, [extra, new Uint8Array(6)]]),
        ),
      ).toBeUndefined();
    // Two images, alpha data in the wrong place or without the alpha flag.
    expect(
      webpSize(
        variant("lossy", (chunks) => [
          ...chunks,
          ...chunks.filter(([k]) => k === "VP8 "),
        ]),
      ),
    ).toBeUndefined();
    expect(
      webpSize(variant("alpha", (chunks) => [...chunks].reverse())),
    ).toBeUndefined();
    expect(
      webpSize(
        variant("alpha", (chunks) =>
          withData(chunks, "VP8X", (data) => {
            data[0] = (data[0] ?? 0) & ~0x10;
          }),
        ),
      ),
    ).toBeUndefined();
    // A simple file has exactly one chunk.
    const vp8 = chunksOf(genuine("lossy")).find(([kind]) => kind === "VP8 ");
    if (vp8 === undefined) throw new Error("fixture");
    expect(webpSize(riff([vp8, ["EXIF", new Uint8Array(4)]]))).toBeUndefined();
  });

  it("refuses frames that are not shown key frames or have a bad start code", () => {
    for (const change of [
      (data: Uint8Array) => {
        data[0] = (data[0] ?? 0) | 0x01; // inter frame
      },
      (data: Uint8Array) => {
        data[0] = (data[0] ?? 0) & ~0x10; // not shown
      },
      (data: Uint8Array) => {
        data[3] = 0; // start code
      },
      (data: Uint8Array) => {
        data[7] = (data[7] ?? 0) | 0x40; // upscaling bits
      },
    ])
      expect(
        webpSize(
          variant("lossy", (chunks) => withData(chunks, "VP8 ", change)),
        ),
      ).toBeUndefined();
    expect(
      webpSize(
        variant("lossless", (chunks) =>
          withData(chunks, "VP8L", (data) => {
            data[0] = 0x2e; // signature
          }),
        ),
      ),
    ).toBeUndefined();
  });

  it("refuses truncated, padded-out and mis-sized containers", () => {
    const good = genuine("lossy");
    expect(webpSize(good.subarray(0, good.length - 1))).toBeUndefined();
    expect(webpSize(good.subarray(0, 40))).toBeUndefined();
    const extra = new Uint8Array(good.length + 2);
    extra.set(good);
    expect(webpSize(extra)).toBeUndefined();
    // RIFF size covering the extra bytes: then they form a broken chunk header.
    new DataView(extra.buffer).setUint32(4, extra.length - 8, true);
    expect(webpSize(extra)).toBeUndefined();
    // A chunk claiming more data than the file holds.
    const long = good.slice();
    new DataView(long.buffer).setUint32(16, 10_000, true);
    expect(webpSize(long)).toBeUndefined();
    // Missing pad byte after an odd-sized chunk.
    const odd = riff([["VP8L", fakeWebp(4, 4).subarray(20, 25)]]);
    expect(webpSize(odd)).toEqual({ width: 4, height: 4 });
    const unpadded = odd.subarray(0, odd.length - 1).slice();
    new DataView(unpadded.buffer).setUint32(4, unpadded.length - 8, true);
    expect(webpSize(unpadded)).toBeUndefined();
    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    expect(webpSize(png)).toBeUndefined();
    expect(webpSize(new Uint8Array(12))).toBeUndefined();
  });

  it("bounds screenshot images by bytes and dimensions", () => {
    expect(screenshotImageSize(fakeWebp(1280, 4096))).toEqual({
      width: 1280,
      height: 4096,
    });
    expect(screenshotImageSize(fakeWebp(1281, 10))).toBeUndefined();
    expect(screenshotImageSize(fakeWebp(10, 4097))).toBeUndefined();
    expect(
      screenshotImageSize(fakeWebp(10, 10, screenshotLimits.maxBytes)),
    ).toBeUndefined();
  });
});

describe("highlightBox", () => {
  const viewport = { width: 1280, height: 800 };

  it("maps viewport pixels to percentages of the screenshot", () => {
    expect(
      highlightBox({ x: 128, y: 200, width: 320, height: 40 }, viewport),
    ).toEqual({ left: 10, top: 25, width: 25, height: 5 });
  });

  it("is independent of the rendered size (same percentages at any width)", () => {
    const box = highlightBox(
      { x: 640, y: 400, width: 64, height: 80 },
      viewport,
    );
    if (box === undefined) throw new Error("no box");
    for (const rendered of [320, 777, 1920]) {
      const scale = rendered / viewport.width;
      expect((box.left / 100) * rendered).toBeCloseTo(640 * scale);
      expect((box.width / 100) * rendered).toBeCloseTo(64 * scale);
    }
  });

  it("clamps to the viewport", () => {
    expect(
      highlightBox({ x: -100, y: 780, width: 200, height: 100 }, viewport),
    ).toEqual({ left: 0, top: 97.5, width: (100 / 1280) * 100, height: 2.5 });
  });

  it("never invents a box", () => {
    expect(highlightBox(null, viewport)).toBeUndefined();
    expect(
      highlightBox({ x: 2000, y: 0, width: 10, height: 10 }, viewport),
    ).toBeUndefined();
    expect(
      highlightBox({ x: 10, y: 10, width: 0, height: 10 }, viewport),
    ).toBeUndefined();
    expect(
      highlightBox({ x: Number.NaN, y: 0, width: 1, height: 1 }, viewport),
    ).toBeUndefined();
    expect(
      highlightBox(
        { x: 0, y: 0, width: 1, height: 1 },
        { width: 0, height: 1 },
      ),
    ).toBeUndefined();
  });
});
