// Local MCP server over stdio: every saved recording is one tool, forwarded to the extension
// through the loopback bridge. stdout carries MCP protocol messages only; diagnostics go to stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createBridge, defaultTimeouts, type Bridge } from "./bridge.js";
import {
  bridgeHost,
  bridgePort,
  extensionIdPattern,
  tokenPattern,
} from "./protocol.js";
import { callTool, listTools, rejectionMessage } from "./tools.js";

const log = (message: string): void => {
  console.error(`[show-me-once] ${message}`);
};

const extensionId = process.env.SHOW_ME_ONCE_EXTENSION_ID ?? "";
const token = process.env.SHOW_ME_ONCE_TOKEN ?? "";
const paired = extensionIdPattern.test(extensionId) && tokenPattern.test(token);

// The tools change with the extension's library, so they are served from the bridge's catalog by
// the protocol handlers below rather than registered one by one. McpServer is used for its
// underlying Server (the bare Server class is deprecated for direct use).
const server = new McpServer(
  { name: "show-me-once", version: __APP_VERSION__ },
  { capabilities: { tools: { listChanged: true } } },
);

const bridge: Bridge | undefined = paired
  ? createBridge({
      host: bridgeHost,
      port: bridgePort,
      token,
      allowedOrigin: `chrome-extension://${extensionId}`,
      ...defaultTimeouts,
      log,
      onCatalogChange: () => {
        if (server.isConnected())
          server.server.sendToolListChanged().catch(() => {
            log("could not send the tool list change");
          });
      },
    })
  : undefined;

if (bridge === undefined) {
  log(
    "not paired: SHOW_ME_ONCE_EXTENSION_ID and SHOW_ME_ONCE_TOKEN are missing or malformed. Copy the setup command from the extension's side panel.",
  );
} else {
  void bridge.listening.then((state) => {
    if (state === "listening")
      log(`bridge listening on ${bridgeHost}:${String(bridgePort)}`);
    else log(rejectionMessage[state]);
  });
}

server.server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: listTools(bridge?.catalog()),
}));
server.server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
  callTool(bridge, request.params, extra.signal),
);

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const exit = setTimeout(() => process.exit(0), 1000);
  exit.unref();
  await bridge?.close();
  await server.close();
  process.exit(0);
}

process.stdin.once("end", () => void shutdown());
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

await server.connect(new StdioServerTransport());
