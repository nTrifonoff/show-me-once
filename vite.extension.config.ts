import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { bundleReport, developmentModules } from "./scripts/bundle-report.ts";

const root = fileURLToPath(new URL("apps/extension", import.meta.url));

/**
 * Extension pages and the service worker, as ES modules. The service worker must stay at
 * background.js (manifest) and may only use static imports. The content script is built separately
 * as a classic script (vite.content.config.ts).
 *
 * Production (default): the side panel, the screenshot preview page and the worker, in
 * dist/extension. The spike build
 * (`--mode spike`, in dist/extension-spike, used only by tests/e2e/cdp-spike.spec.ts) adds the
 * M0 spike page, and its worker entry (src/spike/background.ts) adds the spike page's handlers to
 * the production worker.
 */
export default defineConfig(({ mode }) => {
  const spike = mode === "spike";
  return {
    root,
    base: "./",
    publicDir: "public",
    plugins: [
      bundleReport({
        report: spike
          ? undefined
          : fileURLToPath(
              new URL("dist/licenses/extension-pages.json", import.meta.url),
            ),
        forbidden: spike ? [] : developmentModules,
      }),
    ],
    build: {
      outDir: fileURLToPath(
        new URL(
          spike ? "dist/extension-spike" : "dist/extension",
          import.meta.url,
        ),
      ),
      emptyOutDir: true,
      target: "chrome125",
      minify: false,
      modulePreload: { polyfill: false },
      rolldownOptions: {
        input: {
          background: `${root}/src/${spike ? "spike/" : ""}background.ts`,
          sidepanel: `${root}/sidepanel.html`,
          preview: `${root}/preview.html`,
          ...(spike ? { spike: `${root}/spike.html` } : {}),
        },
        output: {
          entryFileNames: (chunk) =>
            chunk.name === "background" ? "background.js" : "assets/[name].js",
          chunkFileNames: "assets/[name].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  };
});
