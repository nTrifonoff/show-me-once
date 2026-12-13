import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { bundleReport, developmentModules } from "./scripts/bundle-report.ts";

const { version } = JSON.parse(
  readFileSync(new URL("package.json", import.meta.url), "utf8"),
) as { version: string };

/**
 * The MCP server (Node 22, ES module): one standalone file with every runtime dependency bundled
 * (MCP SDK, ws, zod and what they import), so it runs outside the repository without node_modules.
 * Node built-ins stay imports. `.mjs` makes it an ES module without a package.json next to it.
 * ws's optional native add-ons (bufferutil, utf-8-validate) are not bundled; ws loads them in a
 * try/catch and uses its JavaScript implementation. Output: dist/mcp-server/index.mjs.
 */
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: true, target: "node" },
  plugins: [
    bundleReport({
      report: fileURLToPath(
        new URL("dist/licenses/mcp-server.json", import.meta.url),
      ),
      forbidden: developmentModules,
    }),
  ],
  build: {
    ssr: fileURLToPath(
      new URL("apps/mcp-server/src/index.ts", import.meta.url),
    ),
    outDir: fileURLToPath(new URL("dist/mcp-server", import.meta.url)),
    emptyOutDir: true,
    target: "node22",
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: "index.mjs", format: "es" },
    },
  },
});
