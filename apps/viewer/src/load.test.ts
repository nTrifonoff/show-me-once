import { buildExport, type StoredImage } from "@show-me-once/shared";
import { exampleRecording, fakeWebp } from "@show-me-once/shared/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadErrorText, loadExportFile } from "./load.js";

async function exportText(): Promise<string> {
  const image: StoredImage = { mime: "image/webp", bytes: fakeWebp(640, 400) };
  const result = await buildExport(
    { kind: "recording", recording: exampleRecording() },
    {
      exportedAt: "2026-12-12T12:00:00.000Z",
      extensionVersion: "0.1.0",
      load: () => Promise.resolve(image),
    },
  );
  if (!result.ok) throw new Error(result.error);
  return result.text;
}

const file = (text: string): File =>
  new File([text], "export.json", { type: "application/json" });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loadExportFile", () => {
  it("loads a valid export with its screenshots as Blobs", async () => {
    const result = await loadExportFile(file(await exportText()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.fileName).toBe("export.json");
    expect([...result.value.images.keys()]).toEqual([
      "sc_rec00001",
      "sc_rec00002",
    ]);
  });

  it("reports a file that cannot be read", async () => {
    const unreadable = file("{}");
    vi.spyOn(unreadable, "text").mockRejectedValue(new Error("disk gone"));
    expect(await loadExportFile(unreadable)).toEqual({
      ok: false,
      error: "read_failed",
    });
  });

  it("turns an unexpected failure while processing into a fixed error, without its message", async () => {
    const text = await exportText();
    const secret = "sk_live_should_not_be_shown";
    vi.stubGlobal(
      "Blob",
      vi.fn(function throwingBlob() {
        throw new Error(secret);
      }),
    );
    const result = await loadExportFile(file(text));
    expect(result).toEqual({ ok: false, error: "failed" });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(loadErrorText.failed).not.toContain(secret);
  });
});
