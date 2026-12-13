import { describe, expect, it } from "vitest";
import { sampleCatalogue } from "./sample-catalogue.js";
import { availableSamples, samplesFolder } from "./samples.js";

describe("sample catalogue", () => {
  it("lists the five approved samples once each", () => {
    expect(sampleCatalogue.map((spec) => spec.file)).toEqual([
      "pizza-order-recording.json",
      "pizza-order-run.json",
      "todomvc-recording.json",
      "todomvc-run-stopped.json",
      "wikipedia-search-run.json",
    ]);
    expect(
      sampleCatalogue.find((s) => s.stopReason !== undefined),
    ).toMatchObject({ file: "todomvc-run-stopped.json", status: "stopped" });
  });

  it("offers a file only when it exists, in catalogue order, and ignores other files", () => {
    expect(availableSamples(sampleCatalogue, {})).toEqual([]);
    const urls = {
      [`${samplesFolder}wikipedia-search-run.json`]: "./assets/w.json",
      [`${samplesFolder}pizza-order-recording.json`]: "./assets/p.json",
      [`${samplesFolder}old-httpbin.json`]: "./assets/o.json",
    };
    expect(
      availableSamples(sampleCatalogue, urls).map((s) => [s.spec.file, s.href]),
    ).toEqual([
      ["pizza-order-recording.json", "./assets/p.json"],
      ["wikipedia-search-run.json", "./assets/w.json"],
    ]);
  });
});
