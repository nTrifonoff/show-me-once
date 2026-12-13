import { describe, expect, it } from "vitest";
import type { BundledPackage } from "./bundle-report.ts";
import {
  inspectDistribution,
  mergePackages,
  parseBundleReport,
  renderNotices,
  requiredFiles,
} from "./distribution.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A minimal valid distribution; `extra` adds or replaces files. */
function distribution(
  extra: Record<string, string> = {},
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const file of requiredFiles) files.set(file, encode(`// ${file}\n`));
  files.set("extension/assets/sidepanel.js", encode("export {};\n"));
  files.set("extension/icons/icon-16.png", new Uint8Array([137, 80, 78, 71]));
  for (const [file, text] of Object.entries(extra))
    files.set(file, encode(text));
  return files;
}

const noIdentity = { values: [] };
const fakeToken = "A".repeat(43);
const fakeId = "a".repeat(32);

describe("inspectDistribution", () => {
  it("accepts the expected files", () => {
    expect(inspectDistribution(distribution(), noIdentity)).toEqual([]);
  });

  it("reports missing and unexpected files", () => {
    const files = distribution({
      "extension/spike.html": "<!doctype html>",
      "extension/assets/background.js.map": "{}",
      "mcp-server/index.js": "",
      ".env": "",
      "tests/fixtures/todo.html": "",
    });
    files.delete("mcp-server/index.mjs");
    expect(inspectDistribution(files, noIdentity)).toEqual([
      "missing mcp-server/index.mjs",
      "unexpected file .env",
      "unexpected file extension/assets/background.js.map",
      "unexpected file extension/spike.html",
      "unexpected file mcp-server/index.js",
      "unexpected file tests/fixtures/todo.html",
    ]);
  });

  it("reports development, fixture and source map references", () => {
    expect(
      inspectDistribution(
        distribution({
          "extension/background.js":
            "registerSpikePage();\n//# sourceMappingURL=background.js.map",
          "extension/content.js": 'fetch("http://127.0.0.1:4178/todo.html")',
        }),
        noIdentity,
      ),
    ).toEqual([
      "source map reference in extension/background.js",
      "spike code in extension/background.js",
      "test fixture in extension/content.js",
    ]);
  });

  it("reports a pairing token or a real extension id in a setup command", () => {
    expect(
      inspectDistribution(
        distribution({
          "INSTALL.md": `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=${fakeId} -e SHOW_ME_ONCE_TOKEN=${fakeToken}`,
        }),
        noIdentity,
      ),
    ).toEqual([
      "extension id of a real installation in INSTALL.md",
      "pairing token in INSTALL.md",
    ]);
    expect(
      inspectDistribution(
        distribution({
          "INSTALL.md":
            "-e SHOW_ME_ONCE_EXTENSION_ID=<extension id> -e SHOW_ME_ONCE_TOKEN=<token>",
        }),
        noIdentity,
      ),
    ).toEqual([]);
  });

  it("reports local user paths in either separator style", () => {
    expect(
      inspectDistribution(
        distribution({
          "extension/background.js": '"C:\\\\Users\\\\someone\\\\project"',
          "mcp-server/index.mjs": 'import x from "/home/someone/project/x.js"',
          "INSTALL.md": "Run it from /c/Users/someone/tools/ in Git Bash",
        }),
        noIdentity,
      ),
    ).toEqual([
      "local Windows user path in extension/background.js",
      "local user path in INSTALL.md",
      "local user path in mcp-server/index.mjs",
    ]);
  });

  it("reports the machine's paths and the user's identity, also in notices", () => {
    const identity = {
      values: ["D:\\Work\\checkout", "Jane Example", "jane@example.test", "PC"],
    };
    expect(
      inspectDistribution(
        distribution({
          "extension/background.js": "// D:/Work/checkout/apps/x.ts",
          "mcp-server/THIRD_PARTY_NOTICES.txt": "Copyright jane@example.test",
          "INSTALL.md": "Written by JANE EXAMPLE on a PC",
        }),
        identity,
      ),
    ).toEqual([
      "local machine or personal identity in INSTALL.md",
      "local machine or personal identity in extension/background.js",
      "local machine or personal identity in mcp-server/THIRD_PARTY_NOTICES.txt",
    ]);
  });
});

const pkg = (name: string, version = "1.0.0"): BundledPackage => ({
  name,
  version,
  license: "MIT",
  directory: `/deps/${name}`,
});

describe("notices", () => {
  it("reproduces every license and notice file of every package, sorted", () => {
    const text = renderNotices("MCP server", [
      {
        bundled: pkg("zeta"),
        files: [{ name: "LICENSE", text: "MIT License\nCopyright (c) Zeta\n" }],
      },
      {
        bundled: { ...pkg("alpha", "2.0.0"), license: "Apache-2.0" },
        files: [
          { name: "LICENSE", text: "Apache License 2.0" },
          { name: "NOTICE", text: "Alpha notice" },
        ],
      },
    ]);
    expect(text).toContain("Packages: alpha 2.0.0, zeta 1.0.0");
    expect(text.indexOf("alpha 2.0.0 (Apache-2.0)")).toBeLessThan(
      text.indexOf("zeta 1.0.0 (MIT)"),
    );
    expect(text).toContain("--- NOTICE ---\n\nAlpha notice");
    expect(text).toContain("Copyright (c) Zeta");
  });

  it("refuses a package without a license file", () => {
    expect(() =>
      renderNotices("extension", [{ bundled: pkg("bare"), files: [] }]),
    ).toThrow("bare@1.0.0 has no license file");
  });

  it("merges the extension's bundle reports without duplicates", () => {
    expect(
      mergePackages([
        [pkg("zod", "4.0.0"), pkg("react")],
        [pkg("zod", "4.0.0")],
      ])
        .map((bundled) => bundled.name)
        .sort(),
    ).toEqual(["react", "zod"]);
  });

  it("validates bundle reports", () => {
    expect(parseBundleReport([pkg("ws")])).toEqual([pkg("ws")]);
    expect(() => parseBundleReport({})).toThrow();
    expect(() => parseBundleReport([{ name: "ws" }])).toThrow();
  });
});
