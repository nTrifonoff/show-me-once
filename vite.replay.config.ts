import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { bundleReport, developmentModules } from "./scripts/bundle-report.ts";

const root = fileURLToPath(new URL("apps/extension", import.meta.url));

/**
 * Replay helpers evaluated by the service worker into its private CDP isolated world
 * (Runtime.evaluate), not a content script. A single self-contained IIFE bundle.
 */
export default defineConfig(({ mode }) => ({
  root,
  publicDir: false,
  plugins: [
    bundleReport({
      report:
        mode === "spike"
          ? undefined
          : fileURLToPath(
              new URL("dist/licenses/extension-replay.json", import.meta.url),
            ),
      forbidden: developmentModules,
    }),
  ],
  build: {
    outDir: fileURLToPath(
      new URL(
        mode === "spike" ? "dist/extension-spike" : "dist/extension",
        import.meta.url,
      ),
    ),
    emptyOutDir: false,
    target: "chrome125",
    minify: false,
    rolldownOptions: {
      input: `${root}/src/replay/page.ts`,
      output: {
        format: "iife",
        entryFileNames: "replay-page.js",
      },
    },
  },
}));
