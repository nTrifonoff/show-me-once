// pnpm check:viewer (after pnpm build:viewer): checks dist/viewer, the only folder Vercel serves,
// against scripts/viewer-site.ts. Nothing is written or published.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectViewerSite } from "./viewer-site.ts";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const site = path.join(root, "dist", "viewer");

function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(directory).flatMap((entry) =>
    statSync(path.join(directory, entry)).isDirectory()
      ? listFiles(path.join(directory, entry), `${prefix}${entry}/`)
      : [`${prefix}${entry}`],
  );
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

let names: string[];
try {
  names = listFiles(site);
} catch {
  console.error(
    "check:viewer: dist/viewer does not exist; run pnpm build:viewer",
  );
  process.exit(1);
}
const files = new Map(
  names.map((name) => [
    name,
    new Uint8Array(readFileSync(path.join(site, name))),
  ]),
);
const identity = [
  homedir(),
  root,
  gitValue("user.email"),
  gitValue("user.name"),
].filter((value): value is string => value !== undefined);
const problems = inspectViewerSite(files, { values: identity });
if (problems.length > 0) {
  console.error(`check:viewer failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`check:viewer: ${String(files.size)} files, no problems`);
for (const name of [...files.keys()].sort()) console.log(`  ${name}`);
