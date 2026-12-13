import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { viewerCsp } from "../vite.viewer.config.ts";

const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

interface VercelConfig {
  framework: string;
  installCommand: string;
  buildCommand: string;
  outputDirectory: string;
  headers: { source: string; headers: { key: string; value: string }[] }[];
  [key: string]: unknown;
}

const config = read("vercel.json") as VercelConfig;
const pkg = read("package.json") as {
  packageManager: string;
  engines: { node: string };
  scripts: Record<string, string>;
};
const viewerConfig = readFileSync("vite.viewer.config.ts", "utf8");

describe("vercel.json", () => {
  it("builds only the viewer, from the repository root, into the folder Vite writes", () => {
    expect(config.framework).toBe("vite");
    expect(config.buildCommand).toBe("pnpm build:viewer");
    expect(pkg.scripts["build:viewer"]).toBe(
      "vite build --config vite.viewer.config.ts",
    );
    expect(config.outputDirectory).toBe("dist/viewer");
    expect(viewerConfig).toContain('new URL("dist/viewer", import.meta.url)');
  });

  it("stops unless Node 22 and the pinned pnpm are used, then installs from the frozen lockfile", () => {
    const pinned = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager)?.[1];
    expect(pinned).toBeDefined();
    expect(config.installCommand).toContain(
      `test "$(pnpm --version)" = "${String(pinned)}"`,
    );
    expect(config.installCommand).toContain("startsWith('v22.')");
    expect(
      config.installCommand.endsWith(" && pnpm install --frozen-lockfile"),
    ).toBe(true);
    expect(pkg.engines.node).toBe(">=22.13.0 <23");
  });

  it("has only static settings: no rewrites, redirects, functions, routes, builds, env or crons", () => {
    expect(Object.keys(config).sort()).toEqual([
      "$schema",
      "buildCommand",
      "framework",
      "headers",
      "installCommand",
      "outputDirectory",
    ]);
  });

  it("sets the minimal headers; the only CSP header adds frame-ancestors to the page's own policy", () => {
    expect(config.headers).toHaveLength(1);
    expect(config.headers[0]?.source).toBe("/(.*)");
    const headers = Object.fromEntries(
      (config.headers[0]?.headers ?? []).map((h) => [h.key, h.value]),
    );
    expect(headers).toEqual({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "Permissions-Policy":
        "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      "Cross-Origin-Opener-Policy": "same-origin",
    });
    // No directive appears in both policies, and the page's policy keeps connect-src 'none'.
    expect(viewerCsp).not.toContain("frame-ancestors");
    expect(viewerCsp).toContain("connect-src 'none'");
  });
});
