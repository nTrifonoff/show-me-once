import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  // One browser at a time: each test owns a persistent context with the extension loaded.
  workers: 1,
  timeout: 30_000,
  reporter: "list",
  webServer: {
    command: "node tests/fixtures/serve.mjs",
    url: "http://127.0.0.1:4178/cdp-spike.html",
    reuseExistingServer: true,
  },
});
