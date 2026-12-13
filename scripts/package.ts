// pnpm package (after pnpm build): stages the evaluator distribution in
// dist/package/show-me-once-<version>/, checks it (scripts/distribution.ts) and writes
// dist/package/show-me-once-<version>.zip. Nothing is published.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync, type Zippable } from "fflate";
import {
  inspectDistribution,
  mergePackages,
  noticeFilePattern,
  parseBundleReport,
  renderNotices,
  type PackageNotice,
} from "./distribution.ts";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const dist = path.join(root, "dist");

function fail(message: string): never {
  console.error(`package: ${message}`);
  process.exit(1);
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function versionOf(file: string): string {
  const json = readJson(file);
  const version =
    typeof json === "object" && json !== null && "version" in json
      ? json.version
      : undefined;
  if (typeof version !== "string") fail(`no version in ${file}`);
  return version;
}

/** Relative paths (with "/") of all files below a directory. */
function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(path.join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

function notices(reports: readonly string[]): PackageNotice[] {
  const packages = mergePackages(
    reports.map((report) => {
      const file = path.join(dist, "licenses", report);
      if (!existsSync(file)) fail(`missing ${file}; run pnpm build first`);
      return parseBundleReport(readJson(file));
    }),
  );
  return packages.map((bundled) => ({
    bundled,
    files: readdirSync(bundled.directory)
      .filter((name) => noticeFilePattern.test(name))
      .sort()
      .map((name) => ({
        name,
        text: readFileSync(path.join(bundled.directory, name), "utf8"),
      })),
  }));
}

function gitValue(key: string): string | undefined {
  try {
    const value = execFileSync("git", ["config", key], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

// --- Versions: application, workspace packages and extension manifest agree ---

const version = versionOf(path.join(root, "package.json"));
for (const file of [
  "apps/extension/package.json",
  "apps/viewer/package.json",
  "packages/shared/package.json",
  "apps/extension/public/manifest.json",
  "dist/extension/manifest.json",
])
  if (versionOf(path.join(root, file)) !== version)
    fail(`${file} is not at version ${version}`);

// --- Inputs: the production build ---

const extensionBuild = path.join(dist, "extension");
const serverBuild = path.join(dist, "mcp-server", "index.mjs");
if (!existsSync(serverBuild))
  fail("missing dist/mcp-server/index.mjs; run pnpm build first");
if (existsSync(path.join(extensionBuild, "spike.html")))
  fail("dist/extension is not a production build (spike.html); run pnpm build");

// --- Staging ---

const name = `show-me-once-${version}`;
const output = path.join(dist, "package");
const staged = path.join(output, name);
rmSync(output, { recursive: true, force: true });
mkdirSync(path.join(staged, "mcp-server"), { recursive: true });
cpSync(extensionBuild, path.join(staged, "extension"), { recursive: true });
cpSync(serverBuild, path.join(staged, "mcp-server", "index.mjs"));
cpSync(path.join(root, "docs", "INSTALL.md"), path.join(staged, "INSTALL.md"));
writeFileSync(
  path.join(staged, "extension", "THIRD_PARTY_NOTICES.txt"),
  renderNotices(
    "extension",
    notices([
      "extension-pages.json",
      "extension-content.json",
      "extension-replay.json",
    ]),
  ),
);
writeFileSync(
  path.join(staged, "mcp-server", "THIRD_PARTY_NOTICES.txt"),
  renderNotices("MCP server", notices(["mcp-server.json"])),
);

// --- Checks ---

const files = new Map(
  listFiles(staged).map((file) => [
    file,
    new Uint8Array(readFileSync(path.join(staged, file))),
  ]),
);
const identity = [
  homedir(),
  root,
  gitValue("user.email"),
  gitValue("user.name"),
].filter((value): value is string => value !== undefined);
const problems = inspectDistribution(files, { values: identity });
if (problems.length > 0)
  fail(`distribution check failed:\n  ${problems.join("\n  ")}`);

// --- Archive: one top folder, files in a stable order, fixed timestamps ---

const entries: Zippable = {};
for (const file of [...files.keys()].sort())
  entries[`${name}/${file}`] = [
    files.get(file) ?? fail(`lost ${file}`),
    { mtime: new Date(2026, 0, 1) },
  ];
const archive = path.join(output, `${name}.zip`);
writeFileSync(archive, zipSync(entries, { level: 9 }));

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;
console.log(
  `package: ${path.relative(root, archive)} (${kib(statSync(archive).size)})`,
);
console.log(`  files: ${String(files.size)}`);
console.log(`  mcp-server/index.mjs: ${kib(statSync(serverBuild).size)}`);
console.log(
  `  sha256: ${createHash("sha256").update(readFileSync(archive)).digest("hex")}`,
);
