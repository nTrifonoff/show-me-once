import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

/**
 * A third-party package whose code a build bundled. The packaging step (scripts/package.ts)
 * reproduces the license and notice files of every reported package next to the artifact.
 */
export interface BundledPackage {
  name: string;
  version: string;
  license: string;
  /** Absolute package directory on the build machine; read by the packaging step, never shipped. */
  directory: string;
}

/** Licenses of the packages the artifacts may bundle; anything else stops the build for review. */
const acceptedLicenses = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
]);

/** Directory of the package a module file belongs to (the last node_modules segment wins). */
function packageDirectory(moduleId: string): string | undefined {
  const normalized = moduleId.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const at = normalized.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = normalized.slice(at + marker.length).split("/");
  const scoped = rest[0]?.startsWith("@") === true;
  const nameParts = rest.slice(0, scoped ? 2 : 1);
  if (nameParts.length !== (scoped ? 2 : 1)) return undefined;
  return normalized.slice(0, at + marker.length) + nameParts.join("/");
}

function readPackage(directory: string): BundledPackage {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(directory, "package.json"), "utf8"),
  );
  if (typeof manifest !== "object" || manifest === null)
    throw new Error(`unreadable package.json in ${directory}`);
  const { name, version, license } = manifest as Record<string, unknown>;
  if (
    typeof name !== "string" ||
    typeof version !== "string" ||
    typeof license !== "string"
  )
    throw new Error(
      `package.json without name, version or license in ${directory}`,
    );
  return { name, version, license, directory };
}

/** Development and test sources that no distributed build may contain. */
export const developmentModules: readonly RegExp[] = [
  /\/apps\/extension\/src\/spike\//,
  /\/apps\/extension\/src\/diagnostics\.ts$/,
  /\/apps\/extension\/src\/cdp\/run\.ts$/,
  /\/apps\/mcp-server\/src\/testing\.ts$/,
  /\/packages\/shared\/src\/test-fixtures\.ts$/,
  /\.test\.tsx?$/,
  /\/tests\//,
];

export interface BundleReportOptions {
  /** JSON file that receives the bundled packages; omitted for builds that are never distributed. */
  report: string | undefined;
  /** Source modules that must not be part of this build (development and test code). */
  forbidden: readonly RegExp[];
}

/**
 * Lists the third-party packages in the build's chunks (from the bundler's module ids, so exactly
 * what was bundled, not what is installed) and fails the build if a package has an unexpected
 * license or a forbidden source module was bundled.
 */
export function bundleReport(options: BundleReportOptions): Plugin {
  return {
    name: "show-me-once-bundle-report",
    apply: "build",
    generateBundle(_output, bundle) {
      const directories = new Set<string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        for (const [moduleId, rendered] of Object.entries(output.modules)) {
          // Bundler runtime and virtual modules; modules tree-shaken to nothing are not shipped.
          if (moduleId.startsWith("\0") || rendered.renderedLength === 0)
            continue;
          const normalized = moduleId.replaceAll("\\", "/");
          const forbidden = options.forbidden.find((pattern) =>
            pattern.test(normalized),
          );
          if (forbidden !== undefined)
            this.error(
              `${path.basename(normalized)} matches ${String(forbidden)} and must not be bundled`,
            );
          const directory = packageDirectory(moduleId);
          if (directory !== undefined) directories.add(directory);
        }
      }
      const packages = [...directories]
        .map(readPackage)
        .sort((a, b) =>
          `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
        );
      for (const bundled of packages)
        if (!acceptedLicenses.has(bundled.license))
          this.error(
            `${bundled.name}@${bundled.version} has license ${bundled.license}; review it before bundling`,
          );
      if (options.report === undefined) return;
      mkdirSync(path.dirname(options.report), { recursive: true });
      writeFileSync(options.report, `${JSON.stringify(packages, null, 2)}\n`);
    },
  };
}
