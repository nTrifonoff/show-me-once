import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/**
 * The MCP server (Node 22, ES module) bundled with the shared bridge contracts it imports from
 * packages/shared. Its npm dependencies (MCP SDK, ws, zod) stay external and resolve from the
 * repository's node_modules, as before. Output: dist/mcp-server/index.js.
 */
export default defineConfig({
  build: {
    ssr: fileURLToPath(
      new URL("apps/mcp-server/src/index.ts", import.meta.url),
    ),
    outDir: fileURLToPath(new URL("dist/mcp-server", import.meta.url)),
    emptyOutDir: true,
    target: "node22",
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: "index.js", format: "es" },
    },
  },
});
