import { Bot, Copy } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { BridgeStatus, CatalogState } from "../bridge/client.js";
import { isToken, randomToken } from "../bridge/protocol.js";

/**
 * Agent access (MCP): connection status, number of tools, the "Allow agent runs" switch (off by
 * default) and the one-time setup command with the pairing token. The token is shown only on
 * request and never logged.
 */

interface AgentSettings {
  status: BridgeStatus | undefined;
  catalog: CatalogState | undefined;
  allowed: boolean;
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
  const local = await chrome.storage.local.get("agentRunsAllowed");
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
  `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=${chrome.runtime.id} -e SHOW_ME_ONCE_TOKEN=${token} -- node "$PWD/dist/mcp-server/index.js"`;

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

  return (
    <section className="agent stack" aria-label="Agent access">
      <div className="agent-header">
        <Bot size={14} aria-hidden />
        <span className="strong">Agent access (MCP)</span>
      </div>
      <p
        className={`small ${settings.status === "connected" ? "ok" : "muted"}`}
        role="status"
      >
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
          Allow agent runs
          <span className="muted small block">
            Agents can run saved recordings in a new tab, shown and stoppable
            here. Turning this off stops an agent run.
          </span>
        </span>
      </label>
      {command === undefined ? (
        <button
          type="button"
          className="link-button small align-start"
          onClick={() => {
            pairingToken().then((token) => {
              setCommand(setupCommand(token));
            }, report);
          }}
        >
          Show setup command
        </button>
      ) : (
        <div className="stack setup">
          <p className="small">
            After <code>pnpm build</code>, run once from the repository root
            (PowerShell or Git Bash), then start a new Claude Code session:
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
              <Copy size={12} aria-hidden /> Copy
            </button>
            <button
              type="button"
              className="link-button small"
              onClick={() => {
                setCommand(undefined);
              }}
            >
              Hide
            </button>
          </div>
          <p className="muted small">
            In cmd.exe, end with <code>"%CD%\dist\mcp-server\index.js"</code>{" "}
            instead. The command contains a secret token: it stays in your shell
            history and Claude&apos;s configuration (~/.claude.json). Do not
            share it.
          </p>
          {confirmReset ? (
            <div className="actions small">
              New token? Then run <code>claude mcp remove show-me-once</code>{" "}
              and add the server again. Agent runs are turned off (an agent run
              in progress stops) until you allow them again.
              <button
                type="button"
                className="button danger"
                onClick={() => {
                  setConfirmReset(false);
                  setCommand(undefined);
                  setSettings((previous) => ({ ...previous, allowed: false }));
                  // One write: a server paired with the new token never finds agent runs still
                  // allowed. The worker reconnects and aborts agent runs on this change.
                  chrome.storage.local
                    .set({
                      pairingToken: randomToken(),
                      agentRunsAllowed: false,
                    })
                    .catch(report);
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="link-button small"
                onClick={() => {
                  setConfirmReset(false);
                }}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="link-button small muted align-start"
              onClick={() => {
                setConfirmReset(true);
              }}
            >
              Reset pairing…
            </button>
          )}
        </div>
      )}
      {failed && (
        <p className="small bad">The setting could not be saved or read.</p>
      )}
    </section>
  );
}
