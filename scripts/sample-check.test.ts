import { readdirSync, readFileSync } from "node:fs";
import {
  buildExport,
  type ExportContent,
  type StoredImage,
} from "../packages/shared/src/index.js";
import {
  exampleRecording,
  exampleRun,
  fakeWebp,
} from "../packages/shared/src/test-fixtures.js";
import { describe, expect, it } from "vitest";
import { sampleCatalogue } from "../apps/viewer/src/sample-catalogue.ts";
import { sampleProblems } from "./sample-check.ts";

const samplesDirectory = new URL("../apps/viewer/samples/", import.meta.url);

async function exportOf(content: ExportContent): Promise<string> {
  const image: StoredImage = { mime: "image/webp", bytes: fakeWebp(640, 400) };
  const result = await buildExport(content, {
    exportedAt: "2026-12-12T12:00:00.000Z",
    extensionVersion: "0.1.0",
    load: () => Promise.resolve(image),
  });
  if (!result.ok) throw new Error(result.error);
  return result.text;
}

describe("sample file checks", () => {
  const stopped = sampleCatalogue[3];
  const completed = sampleCatalogue[1];
  const recording = sampleCatalogue[0];
  if (
    stopped === undefined ||
    completed === undefined ||
    recording === undefined
  )
    throw new Error("catalogue");

  it("accept a matching recording and runs", async () => {
    const recordingText = await exportOf({
      kind: "recording",
      recording: exampleRecording(),
    });
    expect(sampleProblems(recording, recordingText)).toEqual([]);
    const stoppedText = await exportOf({
      kind: "run",
      run: exampleRun("stopped"),
    });
    expect(sampleProblems(stopped, stoppedText)).toEqual([]);
  });

  it("reject the wrong kind, outcome or stop reason, and damaged files", async () => {
    const stoppedText = await exportOf({
      kind: "run",
      run: exampleRun("stopped"),
    });
    expect(sampleProblems(completed, stoppedText)).toEqual([
      "run is stopped, expected completed",
      "stop reason is ambiguous_target, expected none",
      "2 steps did not pass",
    ]);
    const recordingText = await exportOf({
      kind: "recording",
      recording: exampleRecording(),
    });
    expect(sampleProblems(stopped, recordingText)).toEqual([
      "is a recording, expected a run",
    ]);
    expect(sampleProblems(recording, "{}")).toEqual([
      "not a valid export (not_an_export)",
    ]);
  });

  it("find an address, a local path or an e-mail address in the record", async () => {
    const dirty = exampleRecording();
    dirty.name = "Order from C:\\Users\\x at 10.0.0.1 by a@b.example";
    const text = await exportOf({ kind: "recording", recording: dirty });
    expect(sampleProblems(recording, text)).toEqual([
      "an IPv4 address in the record",
      "a local path in the record",
      "an e-mail address in the record",
    ]);
  });
});

describe("the samples folder", () => {
  const present = readdirSync(samplesDirectory).filter((name) =>
    name.endsWith(".json"),
  );

  it("holds only approved names, and each file passes its checks", () => {
    const approved = new Map(sampleCatalogue.map((spec) => [spec.file, spec]));
    for (const name of present) {
      const spec = approved.get(name);
      expect(spec, `${name} is not an approved sample`).toBeDefined();
      if (spec === undefined) continue;
      expect(
        sampleProblems(
          spec,
          readFileSync(new URL(name, samplesDirectory), "utf8"),
        ),
        name,
      ).toEqual([]);
    }
  });
});
