import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const root = fileURLToPath(new URL("apps/viewer", import.meta.url));

/**
 * Content Security Policy of the built viewer (production only: the dev server injects inline
 * scripts). Scripts and styles from the viewer's own files only; images only from its own favicon
 * ('self', which Chrome applies to favicons) and from Blob URLs the viewer creates from validated
 * bytes; no network access, forms or base URL changes. Imported strings are never used as image
 * sources. Highlight positions are set through the CSSOM (React style properties), which
 * style-src does not restrict.
 */
export const viewerCsp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const csp: Plugin = {
  name: "viewer-csp",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: viewerCsp },
      injectTo: "head-prepend",
    },
  ],
};

/**
 * The standalone viewer: static files only. Relative asset paths (`base: "./"`) so it works from
 * any directory (the browser tests serve it under /viewer/; Vercel serves dist/viewer as the site
 * root). Nothing is inlined into the script, so the sample downloads stay separate static files.
 * Output: dist/viewer.
 */
export default defineConfig({
  root,
  base: "./",
  publicDir: "public",
  plugins: [csp],
  build: {
    outDir: fileURLToPath(new URL("dist/viewer", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
