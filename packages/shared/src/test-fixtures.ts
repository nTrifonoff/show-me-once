import type { Fingerprint, Recording } from "./recording.js";
import type { Run, RunStep } from "./run.js";

/**
 * Deterministic records for unit tests of the export and the viewer (not part of the runtime
 * exports). Fake data only.
 */

/** A WebP container with a lossless (VP8L) header of the given size. Header-valid, not decodable. */
export function fakeWebp(
  width: number,
  height: number,
  padding = 32,
): Uint8Array {
  const chunk = 5 + padding + (padding % 2 === 0 ? 1 : 0);
  const bytes = new Uint8Array(20 + chunk + (chunk % 2));
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode("WEBPVP8L"), 8);
  view.setUint32(16, chunk, true);
  bytes[20] = 0x2f;
  view.setUint32(
    21,
    ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14),
    true,
  );
  return bytes;
}

/**
 * Genuine 24 × 16 WebP files written by Chromium's encoder (`OffscreenCanvas.convertToBlob`,
 * Playwright's Chromium, 2026-12-12): lossy (VP8X, ICCP, VP8), lossy with alpha (VP8X, ICCP,
 * ALPH, VP8) and lossless (VP8X, ICCP, VP8L). Base64.
 */
export const chromiumWebp = {
  lossy:
    "UklGRoYCAABXRUJQVlA4WAoAAAAgAAAAFwAADwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdC" +
    "IFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAA" +
    "AADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlk" +
    "ZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAA" +
    "ABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAA" +
    "AAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAA" +
    "AABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEA" +
    "AAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAA" +
    "ACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggmAAAALAFAJ0BKhgAEAA+" +
    "bSqSRaQioZgEAEAGxLYATplBDgH9A2wDegP6Bpo/7AfAb5LQGuFRmQAwAAD+4yKECGTmJN6vPSnL" +
    "f/Hb2ZDb5VoAcn3FCK6xPnR2kZ/87X9cvwDFT9+13vAXf4N53Av/3A4fPhTYuqrAlG3o//GJhDCE" +
    "ZqirZ41c56LUdyx78PUg/prt8REKb+pwAAAA",
  alpha:
    "UklGRogCAABXRUJQVlA4WAoAAAAwAAAAFwAADwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdC" +
    "IFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAA" +
    "AADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlk" +
    "ZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAA" +
    "ABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAA" +
    "AAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAA" +
    "AABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEA" +
    "AAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAA" +
    "ACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIGQAAAAEPMIAREUIh2wjQ" +
    "zOZvcxQPQkT/J4A6bk8AVlA4IHgAAAAQBACdASoYABAAPm0skUWkIqGYBABABsS2AE6HvM6Ut+wH" +
    "wW+SaCZ4AAD+8JtCksXBJTU9QFvDo7hKDZfpIYq5L//af87A8Qbwr61nN/ybT/VPv1//GA2luBXh" +
    "UQq/xpduByEf7Kku/9Yac3yasov/zRlEe9YAAAA=",
  lossless:
    "UklGRhICAABXRUJQVlA4WAoAAAAgAAAAFwAADwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdC" +
    "IFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAA" +
    "AADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlk" +
    "ZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAA" +
    "ABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAA" +
    "AAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAA" +
    "AABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEA" +
    "AAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAA" +
    "ACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDhMJAAAAC8XwAMAD/At8L9A" +
    "v2t6/oMHBIEgme1vM8UrRPR/HACg+YB5Aw==",
} as const;

const target = (
  name: string,
  role = "textbox",
  tag = "input",
): Fingerprint => ({
  v: 1,
  tag,
  type: tag === "input" ? "text" : null,
  role,
  name,
  nameSource: "label",
  attributes: {},
  context: {
    form: { id: null, name: null, label: null },
    landmark: null,
    section: "Order",
    container: null,
  },
  selector: `${tag}[name="x"]`,
  evidence: { sameRoleName: 1, sameRoleNameContext: 1, ordinal: 0 },
  frame: "top",
});

const page = { displayUrl: "https://shop.example/order", title: "Order" };

/** Three steps: a fill and a select with screenshots, a navigating click without one. */
export function exampleRecording(): Recording {
  return {
    format: "show-me-once/recording",
    schemaVersion: 1,
    id: "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b",
    name: "Order a pizza",
    createdAt: "2026-12-12T10:15:02.120Z",
    recorder: { extensionVersion: "0.1.0" },
    start: {
      displayUrl: page.displayUrl,
      url: page.displayUrl,
      title: "Order",
    },
    end: { reason: "stopped" },
    inputs: [
      {
        id: "in_5c1a0000",
        name: "customer_name",
        label: "Customer name",
        multiline: false,
        maxLength: null,
      },
    ],
    steps: [
      {
        id: "st_00000001",
        at: 1000,
        page,
        action: {
          type: "fill",
          target: target("Customer name"),
          inputId: "in_5c1a0000",
        },
        screenshot: {
          status: "captured",
          assetId: "sc_rec00001",
          mime: "image/webp",
          image: { width: 640, height: 400 },
          viewport: { width: 1280, height: 800 },
          highlight: { x: 100, y: 200, width: 300, height: 40 },
          redactions: 1,
        },
      },
      {
        id: "st_00000002",
        at: 2000,
        page,
        action: {
          type: "select",
          target: target("Size", "combobox", "select"),
          option: { label: "Large", index: 2 },
        },
        screenshot: {
          status: "captured",
          assetId: "sc_rec00002",
          mime: "image/webp",
          image: { width: 640, height: 400 },
          viewport: { width: 1280, height: 800 },
          highlight: null,
          redactions: 1,
        },
      },
      {
        id: "st_00000003",
        at: 3000,
        page,
        action: {
          type: "click",
          target: target("Place order", "button", "button"),
        },
        effects: {
          navigation: {
            kind: "document",
            displayUrl: "https://shop.example/done?order=",
            verifyUrl: "https://shop.example/done?order=",
            inputDependent: false,
          },
        },
        screenshot: { status: "omitted", reason: "superseded" },
      },
    ],
  };
}

const passed = (stepId: string, assetId: string, at: number): RunStep => ({
  stepId,
  status: "passed",
  startedMs: at,
  endedMs: at + 300,
  dispatch: "dispatched",
  resolution: { identity: 1, matches: 1 },
  verification: [{ kind: "value" }],
  screenshot: {
    status: "captured",
    assetId,
    mime: "image/webp",
    image: { width: 640, height: 400 },
    viewport: { width: 1280, height: 800 },
    highlight: { x: 100, y: 200, width: 300, height: 40 },
    redactions: 2,
  },
});

export function exampleRun(kind: "completed" | "stopped"): Run {
  const recording = exampleRecording();
  const base = {
    format: "show-me-once/run" as const,
    schemaVersion: 1 as const,
    id: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a",
    startedAt: "2026-12-12T11:00:00.000Z",
    endedAt: "2026-12-12T11:00:09.000Z",
    runner: { extensionVersion: "0.1.0" },
    target: "new_tab" as const,
    recording,
    start: { status: "passed" as const, endedMs: 400 },
  };
  if (kind === "completed")
    return {
      ...base,
      status: "completed",
      stop: null,
      steps: [
        passed("st_00000001", "sc_run00001", 500),
        {
          ...passed("st_00000002", "sc_run00002", 900),
          verification: [{ kind: "selected" }],
        },
        {
          ...passed("st_00000003", "sc_run00003", 1300),
          verification: [{ kind: "navigation" }],
          screenshot: { status: "omitted", reason: "superseded" },
        },
      ],
    };
  return {
    ...base,
    status: "stopped",
    stop: {
      stepIndex: 1,
      reason: "ambiguous_target",
      dispatch: "none",
      detail: { identity: 2, matches: 2 },
    },
    steps: [
      passed("st_00000001", "sc_run00001", 500),
      {
        stepId: "st_00000002",
        status: "stopped",
        startedMs: 900,
        endedMs: 4000,
        dispatch: "none",
        resolution: { identity: 2, matches: 2 },
        verification: [],
        screenshot: {
          status: "captured",
          assetId: "sc_run00002",
          mime: "image/webp",
          image: { width: 640, height: 400 },
          viewport: { width: 1280, height: 800 },
          highlight: null,
          redactions: 1,
        },
      },
      {
        stepId: "st_00000003",
        status: "not_run",
        startedMs: null,
        endedMs: null,
        dispatch: "none",
        resolution: null,
        verification: [],
        screenshot: { status: "omitted", reason: "not_applicable" },
      },
    ],
  };
}
