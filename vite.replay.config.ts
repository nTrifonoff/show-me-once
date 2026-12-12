import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("apps/extension", import.meta.url));

/**
 * Replay helpers evaluated by the service worker into its private CDP isolated world
 * (Runtime.evaluate), not a content script. A single self-contained IIFE bundle.
 */
export default defineConfig({
  root,
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("dist/extension", import.meta.url)),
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
});
