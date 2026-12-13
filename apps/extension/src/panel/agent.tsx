import { Bot, Copy } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { BridgeStatus, CatalogState } from "../bridge/client.js";
import { isToken, randomToken } from "../bridge/protocol.js";

/**
 * Agent access (MCP): connection status, number of tools, the "Allow agent runs" switch (off by
 * default), the one-time setup command with the pairing token, and the pairing reset. The token is
 * shown only on request and never logged; resetting does not need to show it.
 */

interface AgentSettings {
  status: BridgeStatus | undefined;
  catalog: CatalogState | undefined;
  allowed: boolean;
  /** A pairing token exists (its value is not read into the panel's state). */
  paired: boolean;
}

const bridgeStatuses: readonly BridgeStatus[] = [
  "not_paired",
  "connecting",
  "connected",
  "disconnected",
  "auth_failed",
];

async function readSettings(): Promise<AgentSettings> {
  const session = await chrome.storage.session.get([
    "bridgeStatus",
    "agentCatalog",
  ]);
  const local = await chrome.storage.local.get([
    "agentRunsAllowed",
    "pairingToken",
  ]);
  const status: unknown = session.bridgeStatus;
  const catalog: unknown = session.agentCatalog;
  return {
    status: bridgeStatuses.find((known) => known === status),
    catalog:
      catalog === "too_large" ||
      (typeof catalog === "number" && Number.isInteger(catalog))
        ? catalog
        : undefined,
    allowed: local.agentRunsAllowed === true,
    paired: isToken(local.pairingToken),
  };
}

/** Creates the pairing token on first use. */
async function pairingToken(): Promise<string> {
  const stored = await chrome.storage.local.get("pairingToken");
  const existing: unknown = stored.pairingToken;
  if (isToken(existing)) return existing;
  const token = randomToken();
  await chrome.storage.local.set({ pairingToken: token });
  return token;
}

const setupCommand = (token: string): string =>
  `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=${chrome.runtime.id} -e SHOW_ME_ONCE_TOKEN=${token} -- node "$PWD/mcp-server/index.mjs"`;

type Tone = "ok" | "warn" | "bad" | "idle";

function statusTone(status: BridgeStatus | undefined): Tone {
  switch (status) {
    case "connected":
      return "ok";
    case "connecting":
      return "warn";
    case "auth_failed":
      return "bad";
    case "disconnected":
    case "not_paired":
    case undefined:
      return "idle";
  }
}

function statusText(settings: AgentSettings): string {
  switch (settings.status) {
    case "connected":
      return settings.catalog === "too_large"
        ? "Connected · too many recordings to offer as tools"
        : `Connected · ${String(settings.catalog ?? 0)} tool${settings.catalog === 1 ? "" : "s"}`;
    case "connecting":
      return "Connecting…";
    case "disconnected":
      return "Not connected · start a Claude session with the server";
    case "auth_failed":
      return "Pairing rejected · add the server again with the current command";
    case "not_paired":
    case undefined:
      return "Not set up";
  }
}

export function AgentAccess(): ReactNode {
  const [settings, setSettings] = useState<AgentSettings>({
    status: undefined,
    catalog: undefined,
    allowed: false,
    paired: false,
  });
  const [command, setCommand] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const refresh = (): void => {
      readSettings().then(setSettings, () => {
        setFailed(true);
      });
    };
    refresh();
    chrome.storage.onChanged.addListener(refresh);
    return () => {
      chrome.storage.onChanged.removeListener(refresh);
    };
  }, []);

  const report = (): void => {
    setFailed(true);
  };

  const resetPairing = (): void => {
    setConfirmReset(false);
    setCommand(undefined);
    setSettings((previous) => ({ ...previous, allowed: false }));
    // One write: a server paired with the new token never finds agent runs still allowed. The
    // worker reconnects and aborts agent runs on this change.
    chrome.storage.local
      .set({ pairingToken: randomToken(), agentRunsAllowed: false })
      .catch(report);
  };

  return (
    <section className="agent stack" aria-label="Agent access">
      <div className="agent-header">
        <Bot size={16} aria-hidden />
        <span className="strong">Agent access (MCP)</span>
      </div>
      <p className="agent-status small" role="status">
        <span
          className={`dot dot-${statusTone(settings.status)}`}
          aria-hidden
        />
        {statusText(settings)}
      </p>
      <label className="agent-switch">
        <input
          type="checkbox"
          checked={settings.allowed}
          onChange={(event) => {
            const allowed = event.target.checked;
            setSettings((previous) => ({ ...previous, allowed }));
            chrome.storage.local
              .set({ agentRunsAllowed: allowed })
              .catch(report);
          }}
        />
        <span>
          <span className="strong">Allow agent runs</span>
          <span className="muted small block">
            Agents can run saved recordings in a new tab, shown and stoppable
            here. Turning this off stops an agent run.
          </span>
        </span>
      </label>
      {confirmReset ? (
        <div
          className="banner banner-warn stack-sm"
          role="group"
          aria-label="Reset pairing"
        >
          <p className="small">
            Reset the pairing? The current server is disconnected and agent runs
            are turned off (an agent run in progress stops). Then run{" "}
            <code>claude mcp remove show-me-once</code>, add the server again
            with the new setup command and allow agent runs again.
          </p>
          <div className="actions">
            <button
              type="button"
              className="button danger"
              onClick={resetPairing}
            >
              Reset
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmReset(false);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button
            type="button"
            className="button"
            aria-expanded={command !== undefined}
            onClick={() => {
              if (command !== undefined) {
                setCommand(undefined);
                return;
              }
              pairingToken().then((token) => {
                setCommand(setupCommand(token));
              }, report);
            }}
          >
            {command === undefined
              ? "Show setup command"
              : "Hide setup command"}
          </button>
          {settings.paired && (
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setConfirmReset(true);
              }}
            >
              Reset pairing…
            </button>
          )}
        </div>
      )}
      {command !== undefined && (
        <div className="stack-sm setup">
          <p className="small">
            Run once in PowerShell or Git Bash from the Show Me Once folder (the
            one that contains <code>mcp-server</code>; in a source checkout,{" "}
            <code>dist</code>), then start Claude Code in that folder:
          </p>
          <pre className="command">{command}</pre>
          <div className="actions">
            <button
              type="button"
              className="button"
              onClick={() => {
                navigator.clipboard.writeText(command).catch(report);
              }}
            >
              <Copy size={14} aria-hidden /> Copy
            </button>
          </div>
          <p className="muted small">
            In cmd.exe, end with <code>"%CD%\mcp-server\index.mjs"</code>{" "}
            instead. The command contains a secret token: it stays in your shell
            history and Claude&apos;s configuration (~/.claude.json). Do not
            share it.
          </p>
        </div>
      )}
      {failed && (
        <p className="small bad">The setting could not be saved or read.</p>
      )}
    </section>
  );
}
