import { describe, expect, it } from "vitest";
import { inspectViewerSite } from "./viewer-site.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const identity = { values: ["C:\\Users\\someone", "someone@example.test"] };

const site = (extra: Record<string, string> = {}): Map<string, Uint8Array> =>
  new Map(
    Object.entries({
      "index.html": "<!doctype html>",
      "favicon.svg": "<svg/>",
      "assets/index-AbCd1234.js": "console.log(1)",
      "assets/index-AbCd1234.css": "body{}",
      ...extra,
    }).map(([name, value]) => [name, text(value)]),
  );

describe("inspectViewerSite", () => {
  it("accepts the built page, with or without approved samples", () => {
    expect(inspectViewerSite(site(), identity)).toEqual([]);
    expect(
      inspectViewerSite(
        site({
          "assets/pizza-order-recording-AbCd1234.json": "{}",
          "assets/todomvc-run-stopped-Zy_-9876.json": "{}",
        }),
        identity,
      ),
    ).toEqual([]);
  });

  it("rejects anything that is not the page or an approved sample", () => {
    const problems = inspectViewerSite(
      site({
        "assets/index-AbCd1234.js.map": "{}",
        "extension/manifest.json": "{}",
        "mcp-server/index.mjs": "",
        "show-me-once-0.1.0.zip": "PK",
        "assets/old-httpbin-AbCd1234.json": "{}",
        "assets/pizza-order-recording.json": "{}",
        "samples/pizza-order-recording.json": "{}",
        ".env": "A=1",
      }),
      identity,
    );
    expect(problems).toEqual([
      "unexpected file .env",
      "unexpected file assets/index-AbCd1234.js.map",
      "unexpected file assets/old-httpbin-AbCd1234.json",
      "unexpected file assets/pizza-order-recording.json",
      "unexpected file extension/manifest.json",
      "unexpected file mcp-server/index.mjs",
      "unexpected file samples/pizza-order-recording.json",
      "unexpected file show-me-once-0.1.0.zip",
    ]);
  });

  it("reports missing parts of the page", () => {
    expect(inspectViewerSite(new Map(), identity)).toHaveLength(4);
  });

  it("finds source map references, local paths, tokens and the owner's identity", () => {
    const problems = inspectViewerSite(
      site({
        "assets/other-AbCd1234.js": "//# sourceMappingURL=other.js.map",
        "assets/path-AbCd1234.js": 'x="C:\\\\Users\\\\someone\\\\app"',
        "assets/token-AbCd1234.js": `SHOW_ME_ONCE_TOKEN=${"a".repeat(43)}`,
        "assets/mail-AbCd1234.css": "/* someone@example.test */",
      }),
      identity,
    );
    expect(problems).toEqual([
      "local Windows user path in assets/path-AbCd1234.js",
      "local machine or personal identity in assets/mail-AbCd1234.css",
      "pairing token in assets/token-AbCd1234.js",
      "source map reference in assets/other-AbCd1234.js",
    ]);
  });
});
