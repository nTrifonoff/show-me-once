// M5.2: the evaluator distribution (pnpm package), used the way INSTALL.md describes it. The ZIP is
// extracted by an independent extractor (Windows PowerShell's Expand-Archive) into a temporary
// folder with spaces, outside the repository and without node_modules or package.json above it.
// The extracted extension is loaded into a disposable Chromium profile, the setup command is read
// from its side panel, and the extracted server named by that command is started and called
// through the official MCP SDK client. Fictional values and a token generated in the disposable
// profile only; the token is never printed.
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect } from "@playwright/test";
import { toolNameFor } from "../../packages/shared/src/bridge.js";
import { inspectDistribution } from "../../scripts/distribution.js";
import { test as base } from "./harness.js";
import { recordOrder } from "./recordings.js";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as {
  version: string;
};
const name = `show-me-once-${version}`;
const staged = path.resolve("dist/package", name);
const archive = path.resolve("dist/package", `${name}.zip`);

interface Distribution {
  /** The extracted show-me-once-<version> folder. */
  root: string;
  extension: string;
  server: string;
}

/** Relative paths (with "/") of all files below a directory. */
function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(path.join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

/**
 * The environment without PSModulePath. When this suite is started from PowerShell 7 (the default
 * shell of GitHub's Windows runners), the variable lists PowerShell 7's module folders first, and
 * Windows PowerShell 5.1 then loads PowerShell 7's incompatible Microsoft.PowerShell.Archive
 * module (CI run 49112089190: "Cannot find an overload for ExtractToDirectory"). Without the
 * variable, Windows PowerShell uses its own modules, as it does for a user at a normal prompt.
 * The extractor itself is unchanged.
 */
function withoutPowerShellModulePath(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => key.toLowerCase() !== "psmodulepath",
    ),
  );
}

const test = base.extend<object, { distribution: Distribution }>({
  distribution: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires an object pattern
    async ({}, use) => {
      const parent = mkdtempSync(path.join(tmpdir(), "smo dist "));
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $env:SMO_ARCHIVE -DestinationPath $env:SMO_DESTINATION",
        ],
        {
          env: {
            ...withoutPowerShellModulePath(process.env),
            SMO_ARCHIVE: archive,
            SMO_DESTINATION: parent,
          },
        },
      );
      const root = path.join(parent, name);
      await use({
        root,
        extension: path.join(root, "extension"),
        server: path.join(root, "mcp-server", "index.mjs"),
      });
      rmSync(parent, { recursive: true, force: true });
    },
    { scope: "worker" },
  ],
  extensionPath: async ({ distribution }, use) => {
    await use(distribution.extension);
  },
});

test.skip(
  process.platform !== "win32",
  "extracts with Windows PowerShell; the distribution is verified on Windows",
);

test("the extracted archive holds exactly the checked distribution, outside any Node project", ({
  distribution,
}) => {
  expect(distribution.root).toContain(" ");
  // Nothing above the folder could supply modules or a module type.
  for (
    let directory = path.dirname(distribution.root);
    path.dirname(directory) !== directory;
    directory = path.dirname(directory)
  ) {
    expect(existsSync(path.join(directory, "node_modules"))).toBe(false);
    expect(existsSync(path.join(directory, "package.json"))).toBe(false);
  }

  const extracted = listFiles(distribution.root).sort();
  expect(extracted).toEqual(listFiles(staged).sort());
  for (const file of extracted)
    expect(
      readFileSync(path.join(distribution.root, file)).equals(
        readFileSync(path.join(staged, file)),
      ),
      file,
    ).toBe(true);
  // The packaged server is the one the MCP regression suite runs (dist/mcp-server/index.mjs).
  expect(
    readFileSync(distribution.server).equals(
      readFileSync("dist/mcp-server/index.mjs"),
    ),
  ).toBe(true);
  const files = new Map(
    extracted.map((file) => [
      file,
      new Uint8Array(readFileSync(path.join(distribution.root, file))),
    ]),
  );
  expect(inspectDistribution(files, { values: [process.cwd()] })).toEqual([]);
  const manifest = JSON.parse(
    readFileSync(path.join(distribution.extension, "manifest.json"), "utf8"),
  ) as { version: string; permissions: string[]; host_permissions: string[] };
  expect(manifest.version).toBe(version);
  expect(manifest.permissions).toEqual([
    "debugger",
    "storage",
    "alarms",
    "scripting",
    "sidePanel",
    "webNavigation",
  ]);
  expect(manifest.host_permissions).toEqual(["<all_urls>"]);
});

test("the extracted server answers an MCP handshake on clean stdout and loads only Node built-ins", async ({
  distribution,
}) => {
  // Observes every module request the running server makes (import and require alike).
  const hooks = mkdtempSync(path.join(tmpdir(), "smo hooks "));
  const trace = path.join(hooks, "requests.txt");
  writeFileSync(
    path.join(hooks, "trace.mjs"),
    [
      'import { registerHooks } from "node:module";',
      'import { appendFileSync } from "node:fs";',
      "registerHooks({ resolve(specifier, context, next) {",
      "  if (context.parentURL !== undefined && !context.parentURL.includes('/smo%20hooks%20'))",
      "    appendFileSync(process.env.SMO_TRACE, specifier + '\\n');",
      "  return next(specifier, context);",
      "} });",
    ].join("\n"),
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(path.join(hooks, "trace.mjs")).href,
      distribution.server,
    ],
    {
      cwd: distribution.root,
      env: {
        ...getDefaultEnvironment(),
        SMO_TRACE: trace,
        // Fictional pairing, so the bridge (and ws) start as in a real setup.
        SHOW_ME_ONCE_EXTENSION_ID: "abcdefghijklmnopabcdefghijklmnop",
        SHOW_ME_ONCE_TOKEN: "f".repeat(43),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", resolve);
  });
  const lines = (): string[] => stdout.split("\n").filter(Boolean);
  const send = (message: object): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "m5-distribution", version: "0.0.0" },
    },
  });
  await expect.poll(() => lines().length).toBe(1);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await expect.poll(() => lines().length).toBe(2);
  await expect
    .poll(() => stderr)
    .toContain("bridge listening on 127.0.0.1:47615");
  child.stdin.end();
  expect(await exited).toBe(0);

  // stdout carries JSON-RPC messages only.
  const messages = lines().map((line) => JSON.parse(line) as unknown);
  expect(messages).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "show-me-once", version },
      },
    },
    { jsonrpc: "2.0", id: 2, result: { tools: [] } },
  ]);
  expect(stderr).not.toContain("f".repeat(43));

  // At run time the server asked only for its own file and Node built-ins. ws's optional native
  // add-ons were replaced by the bundler with stubs that throw inside ws's try/catch, so ws runs
  // its JavaScript implementation without looking for them on disk.
  const requests = [
    ...new Set(readFileSync(trace, "utf8").split("\n").filter(Boolean)),
  ];
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((specifier) => !isBuiltin(specifier))).toEqual([]);
  rmSync(hooks, { recursive: true, force: true });
});

test("an evaluator pairs the extracted extension with the extracted server and an agent runs a recording", async ({
  distribution,
  recorder,
  context,
}) => {
  test.setTimeout(120_000);
  // The side panel as the evaluator sees it.
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${recorder.extensionId}/sidepanel.html`);
  await panel.getByRole("button", { name: "Show setup command" }).click();
  const command = (await panel.locator("pre.command").textContent()) ?? "";
  const parsed =
    /^claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=([a-p]{32}) -e SHOW_ME_ONCE_TOKEN=([A-Za-z0-9_-]{43}) -- node "\$PWD\/mcp-server\/index\.mjs"$/.exec(
      command,
    );
  // Asserted without printing the command: it contains the token.
  expect(parsed !== null, "setup command has the documented form").toBe(true);
  const [, extensionId = "", token = ""] = parsed ?? [];
  expect(extensionId).toBe(recorder.extensionId);
  // Run from the extracted folder, as INSTALL.md says, "$PWD/mcp-server/index.mjs" is the server.
  const serverPath = path.join(distribution.root, "mcp-server", "index.mjs");
  expect(existsSync(serverPath)).toBe(true);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: distribution.root,
    env: {
      ...getDefaultEnvironment(),
      SHOW_ME_ONCE_EXTENSION_ID: extensionId,
      SHOW_ME_ONCE_TOKEN: token,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "m5-distribution", version: "0.0.0" });
  let listChanges = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChanges += 1;
  });
  await client.connect(transport);
  try {
    expect(client.getServerVersion()).toEqual({
      name: "show-me-once",
      version,
    });
    await expect(panel.getByText("Connected · 0 tools")).toBeVisible({
      timeout: 40_000,
    });

    // A saved recording becomes a tool (catalog update with a list-change notification).
    const recordingId = await recordOrder(recorder);
    const toolName = toolNameFor(recordingId, "Place order");
    await expect
      .poll(
        async () => (await client.listTools()).tools.map((tool) => tool.name),
        {
          timeout: 40_000,
        },
      )
      .toEqual([toolName]);
    expect(listChanges).toBeGreaterThan(0);
    await expect(panel.getByText("Connected · 1 tool")).toBeVisible();

    const values = {
      customer_name: "Grace Hopper",
      email: "grace@example.test",
    };
    // Agent runs are off by default: refused before anything runs.
    const refused = await client.callTool({
      name: toolName,
      arguments: values,
    });
    expect(refused.structuredContent).toMatchObject({
      outcome: "rejected",
      reason: "agent_runs_off",
    });

    await panel.getByLabel(/Allow agent runs/).check();
    const result = await client.callTool({ name: toolName, arguments: values });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      outcome: "completed",
      steps: { total: 6, passed: 6 },
    });
    // Only a run whose final state could not be saved carries `saved` (false).
    expect(result.structuredContent).not.toHaveProperty("saved");
    expect(JSON.stringify(result)).not.toContain("Grace Hopper");

    // The run is in the side panel's history.
    await panel.reload();
    await expect(
      panel.getByRole("button", { name: /Place order · Completed/ }),
    ).toBeVisible();
    // Its run screenshot opens enlarged in the extracted extension's preview page.
    await panel
      .getByRole("button", { name: /Place order · Completed/ })
      .click();
    const [preview] = await Promise.all([
      context.waitForEvent("page"),
      panel
        .getByRole("button", {
          name: "Enlarge the run screenshot in a new tab",
        })
        .first()
        .click(),
    ]);
    await preview.waitForLoadState();
    expect(preview.url()).toMatch(
      new RegExp(
        `^chrome-extension://${recorder.extensionId}/preview\\.html\\?run=[0-9a-f-]{36}&step=\\d+$`,
      ),
    );
    await expect(preview.getByRole("heading", { level: 1 })).toHaveText(
      /^Step \d of 6: /,
    );
    await expect(preview.locator(".shot-tag")).toHaveText("Run");
    await expect(preview.locator(".shot img")).toBeVisible();
    await expect(preview.locator("body")).not.toContainText("Grace");
    await preview.close();
  } finally {
    await client.close();
  }
  expect(stderr).not.toContain(token);
});
