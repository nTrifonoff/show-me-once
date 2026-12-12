import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("apps/extension", import.meta.url));

/**
 * Extension pages and the service worker, as ES modules. The service worker must stay at
 * dist/extension/background.js (manifest) and may only use static imports. The content script is
 * built separately as a classic script (vite.content.config.ts).
 */
export default defineConfig({
  root,
  base: "./",
  publicDir: "public",
  build: {
    outDir: fileURLToPath(new URL("dist/extension", import.meta.url)),
    emptyOutDir: true,
    target: "chrome125",
    minify: false,
    modulePreload: { polyfill: false },
    rolldownOptions: {
      input: {
        background: `${root}/src/background.ts`,
        spike: `${root}/spike.html`,
        sidepanel: `${root}/sidepanel.html`,
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "background" ? "background.js" : "assets/[name].js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
