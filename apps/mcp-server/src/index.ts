// M0b spike: MCP server over stdio with one experimental tool, forwarded to the extension through
// the loopback bridge. stdout carries MCP protocol messages only; diagnostics go to stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createBridge, defaultTimeouts, type CallOutcome } from "./bridge.js";
import {
  extensionIdPattern,
  maxTextLength,
  tokenPattern,
  toolName,
} from "./protocol.js";

export const bridgeHost = "127.0.0.1";
export const bridgePort = 47615;

const log = (message: string): void => {
  console.error(`[show-me-once] ${message}`);
};

const unavailableMessage = {
  not_paired:
    "The MCP server is not paired. Copy the pairing command from the extension's spike page, re-add the server and restart the session.",
  port_in_use: `Port ${String(bridgePort)} on ${bridgeHost} is already in use, probably by another Show Me Once MCP server (for example a second Claude session). Close it and restart this server.`,
  listen_failed: `The bridge could not listen on ${bridgeHost}:${String(bridgePort)}. Restart the server.`,
  extension_not_connected:
    "The extension is not connected. Make sure Chrome is running with the extension loaded and paired; it reconnects within about 30 seconds. Nothing was executed.",
  busy: "Another request is still in progress. Nothing was executed.",
  cancelled:
    "The call was cancelled before anything was sent. Nothing was executed.",
} as const;

const rejectedMessage = {
  busy: "The extension is already running something. Nothing was executed.",
  duplicate_request:
    "The extension refused a repeated request id. Nothing was executed.",
  no_target_tab:
    "No tab is authorized for agent runs. Open the fixture, click the extension's toolbar icon and choose 'Allow agent runs on this tab'. Nothing was executed.",
  target_page_mismatch:
    "The authorized tab is not on the expected fixture page; authorization was revoked. Nothing was executed.",
  invalid_request: "The extension rejected the request. Nothing was executed.",
} as const;

const interruptedMessage =
  "The request reached the extension but its outcome was not observed: the browser action may or may not have happened, and execution may still be finishing. It was not retried; check the page before calling again.";

const extensionId = process.env.SHOW_ME_ONCE_EXTENSION_ID ?? "";
const token = process.env.SHOW_ME_ONCE_TOKEN ?? "";
const paired = extensionIdPattern.test(extensionId) && tokenPattern.test(token);

const bridge = paired
  ? createBridge({
      host: bridgeHost,
      port: bridgePort,
      token,
      allowedOrigin: `chrome-extension://${extensionId}`,
      ...defaultTimeouts,
      log,
    })
  : undefined;

if (bridge === undefined) {
  log(
    "not paired: SHOW_ME_ONCE_EXTENSION_ID and SHOW_ME_ONCE_TOKEN are missing or malformed. Copy the pairing command from the extension's spike page.",
  );
} else {
  void bridge.listening.then((state) => {
    if (state === "listening")
      log(`bridge listening on ${bridgeHost}:${String(bridgePort)}`);
    else log(unavailableMessage[state]);
  });
}

function toToolResult(outcome: CallOutcome) {
  let summary: Record<string, unknown>;
  let isError = true;
  switch (outcome.kind) {
    case "unavailable":
    case "rejected":
      summary = {
        outcome: outcome.kind,
        reason: outcome.reason,
        executed: false,
        message:
          outcome.kind === "unavailable"
            ? unavailableMessage[outcome.reason]
            : rejectedMessage[outcome.reason],
      };
      break;
    case "interrupted":
      summary = {
        outcome: "interrupted",
        reason: outcome.reason,
        executed: "unknown",
        message: interruptedMessage,
      };
      break;
    case "run":
      isError = outcome.result.status !== "completed";
      summary = { outcome: outcome.result.status, run: outcome.result };
      break;
    default:
      return assertNever(outcome);
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(summary) }],
    structuredContent: summary,
    isError,
  };
}

const server = new McpServer({ name: "show-me-once", version: "0.1.0" });

server.registerTool(
  toolName,
  {
    title: "Fill the Name field (M0b spike)",
    description:
      "Experimental spike tool. In the Chrome tab the user explicitly authorized (the Show Me Once local test fixture), replaces the Name field with the given text using real browser input, then verifies the page echoed it. Returns a structured result; never retries.",
    inputSchema: {
      text: z
        .string()
        .max(maxTextLength)
        .describe("Text to type into the Name field."),
    },
  },
  async ({ text }, extra) =>
    toToolResult(
      bridge === undefined
        ? { kind: "unavailable", reason: "not_paired" }
        : await bridge.call(text, extra.signal),
    ),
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

function assertNever(value: never): never {
  throw new Error(`Unhandled outcome: ${JSON.stringify(value)}`);
}
