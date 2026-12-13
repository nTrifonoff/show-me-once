// What the hosted viewer may serve (pnpm check:viewer, after pnpm build:viewer): the built page and
// the approved sample files, nothing else. Vercel publishes exactly dist/viewer, so this list is
// the whole public surface. Pure functions, unit tested in viewer-site.test.ts.
import { sampleCatalogue } from "../apps/viewer/src/sample-catalogue.ts";
import { forbiddenText, type LocalIdentity } from "./distribution.ts";

const sampleStems = sampleCatalogue.map((sample) =>
  sample.file.replace(/\.json$/, ""),
);

/** Every file the site may contain, relative to dist/viewer. Anything else fails. */
const allowedFiles: readonly RegExp[] = [
  /^index\.html$/,
  /^favicon\.svg$/,
  /^assets\/[a-z0-9_-]+\.(js|css)$/i,
  // Sample downloads: an approved name plus Vite's content hash.
  new RegExp(`^assets/(${sampleStems.join("|")})-[A-Za-z0-9_-]{6,}\\.json$`),
];

/** Files the site must contain. */
const requiredFiles: readonly RegExp[] = [
  /^index\.html$/,
  /^favicon\.svg$/,
  /^assets\/[a-z0-9_-]+\.js$/i,
  /^assets\/[a-z0-9_-]+\.css$/i,
];

const textFile = /\.(html|svg|js|css|json)$/;

/** A path or name in each spelling it may take in a file (both separators). */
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
 * Problems with a built viewer: unexpected or missing files (source maps, extension or server
 * builds, the distribution ZIP and anything else), and text that only a development build or a
 * leak would contain. A metadata and text scan only: it cannot tell whether a screenshot shows
 * personal data, which is why every sample screenshot is inspected by hand before it is published.
 */
export function inspectViewerSite(
  files: ReadonlyMap<string, Uint8Array>,
  identity: LocalIdentity,
): string[] {
  const problems: string[] = [];
  for (const required of requiredFiles)
    if (![...files.keys()].some((name) => required.test(name)))
      problems.push(`missing a file matching ${required.source}`);
  const personal = identity.values
    .filter((value) => value.length >= 4)
    .flatMap(variants)
    .map((value) => value.toLowerCase());
  for (const [name, bytes] of files) {
    if (!allowedFiles.some((pattern) => pattern.test(name)))
      problems.push(`unexpected file ${name}`);
    if (!textFile.test(name)) continue;
    const text = new TextDecoder().decode(bytes);
    for (const { pattern, reason } of forbiddenText)
      if (pattern.test(text)) problems.push(`${reason} in ${name}`);
    const lower = text.toLowerCase();
    if (personal.some((value) => lower.includes(value)))
      problems.push(`local machine or personal identity in ${name}`);
  }
  return problems.sort();
}
