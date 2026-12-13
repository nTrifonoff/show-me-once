import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { bundleReport, developmentModules } from "./scripts/bundle-report.ts";

const root = fileURLToPath(new URL("apps/extension", import.meta.url));

/**
 * The recording content script. Content scripts are classic scripts, so this is a single
 * self-contained IIFE bundle (no imports), written next to the extension build output.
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
              new URL("dist/licenses/extension-content.json", import.meta.url),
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
      input: `${root}/src/content/recorder.ts`,
      output: {
        format: "iife",
        entryFileNames: "content.js",
      },
    },
  },
}));
