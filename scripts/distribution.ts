// Contents and checks of the evaluator distribution (scripts/package.ts): which files it may hold,
// what their text must not contain, and the third-party notices it ships. Pure functions, unit
// tested in distribution.test.ts.
import type { BundledPackage } from "./bundle-report.ts";

/** Every file the distribution may contain, relative to its top folder. Anything else fails. */
const allowedFiles: readonly RegExp[] = [
  /^INSTALL\.md$/,
  /^extension\/(manifest\.json|background\.js|content\.js|replay-page\.js|sidepanel\.html|preview\.html)$/,
  /^extension\/assets\/[a-z0-9_-]+\.(js|css)$/i,
  /^extension\/icons\/icon-(16|32|48|128)\.png$/,
  /^extension\/THIRD_PARTY_NOTICES\.txt$/,
  /^mcp-server\/index\.mjs$/,
  /^mcp-server\/THIRD_PARTY_NOTICES\.txt$/,
];

/** Files the distribution must contain. */
export const requiredFiles: readonly string[] = [
  "INSTALL.md",
  "extension/manifest.json",
  "extension/background.js",
  "extension/content.js",
  "extension/replay-page.js",
  "extension/sidepanel.html",
  "extension/preview.html",
  "extension/THIRD_PARTY_NOTICES.txt",
  "mcp-server/index.mjs",
  "mcp-server/THIRD_PARTY_NOTICES.txt",
];

/** Text that only development builds, tests or a leaked credential would put into a file (also used by viewer-site.ts). */
export const forbiddenText: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /sourceMappingURL/, reason: "source map reference" },
  {
    pattern: /spike\.html|registerSpikePage|findScenario/,
    reason: "spike code",
  },
  {
    pattern: /cdp-spike|tests\/fixtures|127\.0\.0\.1:4178/,
    reason: "test fixture",
  },
  {
    pattern: /SHOW_ME_ONCE_TOKEN=[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/,
    reason: "pairing token",
  },
  {
    pattern: /SHOW_ME_ONCE_EXTENSION_ID=[a-p]{32}(?![a-p])/,
    reason: "extension id of a real installation",
  },
  {
    pattern: /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]/i,
    reason: "local Windows user path",
  },
  {
    pattern: /(?:^|[\s"'`(])(?:\/[A-Za-z])?\/(?:home|Users)\/[\w.-]+/,
    reason: "local user path",
  },
];

/** Values of this machine and user (home folder, repository path, git identity) to search for. */
export interface LocalIdentity {
  /** Literal strings; each is also searched with the other path separator. */
  values: readonly string[];
}

const textExtensions = /\.(md|json|js|mjs|css|html|txt)$/;

function variants(value: string): string[] {
  return [
    ...new Set([
      value,
      value.replaceAll("\\", "/"),
      value.replaceAll("/", "\\"),
    ]),
  ];
}

/**
 * Problems with a staged distribution: unexpected or missing files, and forbidden or personal text
 * in any text file. Third-party notices are checked like everything else: license texts name
 * their authors, but never this machine's paths or this user's identity.
 */
export function inspectDistribution(
  files: ReadonlyMap<string, Uint8Array>,
  identity: LocalIdentity,
): string[] {
  const problems: string[] = [];
  for (const required of requiredFiles)
    if (!files.has(required)) problems.push(`missing ${required}`);
  const personal = identity.values
    .filter((value) => value.length >= 4)
    .flatMap(variants)
    .map((value) => value.toLowerCase());
  for (const [name, bytes] of files) {
    if (!allowedFiles.some((pattern) => pattern.test(name)))
      problems.push(`unexpected file ${name}`);
    if (!textExtensions.test(name)) continue;
    const text = new TextDecoder().decode(bytes);
    for (const { pattern, reason } of forbiddenText)
      if (pattern.test(text)) problems.push(`${reason} in ${name}`);
    const lower = text.toLowerCase();
    if (personal.some((value) => lower.includes(value)))
      problems.push(`local machine or personal identity in ${name}`);
  }
  return problems.sort();
}

/** A bundled package with the text of its license and notice files. */
export interface PackageNotice {
  bundled: BundledPackage;
  /** File name and text of each LICENSE, LICENCE, COPYING or NOTICE file in the package. */
  files: readonly { name: string; text: string }[];
}

export const noticeFilePattern = /^(licen[cs]e|copying|notice)(\.[a-z]+)?$/i;

/** THIRD_PARTY_NOTICES.txt of one artifact: every bundled package with its full license texts. */
export function renderNotices(
  artifact: string,
  notices: readonly PackageNotice[],
): string {
  const sorted = [...notices].sort((a, b) =>
    `${a.bundled.name}@${a.bundled.version}`.localeCompare(
      `${b.bundled.name}@${b.bundled.version}`,
    ),
  );
  const sections = sorted.map(({ bundled, files }) => {
    if (files.length === 0)
      throw new Error(`${bundled.name}@${bundled.version} has no license file`);
    const texts = files.map(({ name, text }) =>
      files.length === 1 ? text.trim() : `--- ${name} ---\n\n${text.trim()}`,
    );
    return [
      "=".repeat(78),
      `${bundled.name} ${bundled.version} (${bundled.license})`,
      "=".repeat(78),
      "",
      texts.join("\n\n"),
    ].join("\n");
  });
  return [
    `Show Me Once ${artifact}: third-party software notices`,
    "",
    `The ${artifact} includes the following third-party packages. Their license and notice`,
    "files are reproduced below as distributed with each package.",
    "",
    `Packages: ${sorted.map(({ bundled }) => `${bundled.name} ${bundled.version}`).join(", ")}`,
    "",
    ...sections.map((section) => `${section}\n`),
  ].join("\n");
}

/** One list per artifact, without duplicates (the extension is built in three bundles). */
export function mergePackages(
  lists: readonly (readonly BundledPackage[])[],
): BundledPackage[] {
  const byKey = new Map<string, BundledPackage>();
  for (const list of lists)
    for (const bundled of list)
      byKey.set(`${bundled.name}@${bundled.version}`, bundled);
  return [...byKey.values()];
}

/** Validates a bundle report written by scripts/bundle-report.ts. */
export function parseBundleReport(json: unknown): BundledPackage[] {
  if (!Array.isArray(json)) throw new Error("bundle report is not a list");
  return json.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null)
      throw new Error("bundle report entry is not an object");
    const { name, version, license, directory } = entry as Record<
      string,
      unknown
    >;
    if (
      typeof name !== "string" ||
      typeof version !== "string" ||
      typeof license !== "string" ||
      typeof directory !== "string"
    )
      throw new Error("bundle report entry is incomplete");
    return { name, version, license, directory };
  });
}
