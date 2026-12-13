# Show Me Once — installation

Record a browser task once, run it again with new inputs, and call each saved recording as an MCP tool. Everything
runs on your computer: no account, backend or telemetry.

You need:

- Google Chrome 125 or later (desktop)
- Node.js 22 (`node --version` prints `v22.…`) to run the MCP server. Node.js 24 passed the automated server tests
  only; see "What was tested" below.
- Claude Code, Claude Desktop or another MCP client that starts local servers over stdio

No source code, pnpm or `npm install` is needed (building from source needs Node.js 22 and pnpm). Tested on Windows 10
with Node.js 22; see "What was tested" below.

## 1. Extract

Extract the ZIP to a folder you will keep, for example `C:\Tools`. You get one folder, `show-me-once-<version>`, with
`extension`, `mcp-server`, this file and the third-party notices. Paths with spaces are fine.

Keep the folder where it is after step 2: Chrome derives an unpacked extension's identity from its folder path. Moved
or copied elsewhere, it becomes a new extension with an empty library and a new pairing.

## 2. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. **Load unpacked** → choose the `extension` folder inside `show-me-once-<version>` (the folder that contains
   `manifest.json`).
3. Click the Show Me Once toolbar icon (pin it from the puzzle-piece menu) to open the side panel.

Runs drive the page through Chrome's debugger, so Chrome shows a "started debugging this browser" banner during a run.

## 3. Connect Claude Code

1. In the side panel, under **Agent access (MCP)**, click **Show setup command** → **Copy**.
2. Open PowerShell or Git Bash **in the `show-me-once-<version>` folder** (the one that contains `mcp-server`) and run
   the copied command once. It has this form:

   ```
   claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=<extension id> -e SHOW_ME_ONCE_TOKEN=<token> -- node "$PWD/mcp-server/index.mjs"
   ```

   In cmd.exe, replace the last part with `"%CD%\mcp-server\index.mjs"`.

3. Start Claude Code **in the same folder** (`claude`). This is a project-local registration: Claude Code offers the
   server only in sessions started in that folder. `/mcp` lists `show-me-once`, and the side panel shows
   **Connected · N tools** within about 30 seconds.
4. Turn on **Allow agent runs** in the side panel (off by default).

**Every project (user scope):** to use the tools from any folder, add `--scope user` instead. Run it in the same
folder, because `$PWD` must point to it:

```
claude mcp add --scope user show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=<extension id> -e SHOW_ME_ONCE_TOKEN=<token> -- node "$PWD/mcp-server/index.mjs"
```

Do not use `--scope project`: it writes the entry, including the token, to a `.mcp.json` file that is meant to be
committed and shared. Never commit or share a configuration that contains the token.

## 4. Use it

Record a task in the side panel and save it. Each saved recording becomes a tool named after it, with one text
parameter per input. A recording saved while a Claude Code session is open may only appear in the next session. An agent
run opens a new tab in the Chrome window you used last and brings it to the front. Leave that window alone until the
run ends. You can follow the run in the side panel and stop it there; it appears in the run history.

## Claude Desktop (not tested)

Open Claude Desktop → **Settings** → **Developer** → **Edit Config** and add the server to
`claude_desktop_config.json`. Take the extension id and the token from the setup command (step 3.1), and use the
absolute path of `index.mjs`, written with forward slashes (or doubled backslashes):

```json
{
  "mcpServers": {
    "show-me-once": {
      "command": "node",
      "args": ["C:/Tools/show-me-once-<version>/mcp-server/index.mjs"],
      "env": {
        "SHOW_ME_ONCE_EXTENSION_ID": "<extension id>",
        "SHOW_ME_ONCE_TOKEN": "<token>"
      }
    }
  }
}
```

Restart Claude Desktop. If it cannot find `node`, set `"command"` to the full path of `node.exe`, for example
`"C:/Program Files/nodejs/node.exe"`. Other MCP clients need the same three things: the command
`node <absolute path>/mcp-server/index.mjs` and the two environment variables.

## The pairing token

The token lets the local MCP server connect to this extension. It is a secret. It appears in the setup command, in
your shell history (PowerShell keeps a history file, Git Bash `~/.bash_history`) and in the client's configuration
(`~/.claude.json`, `claude_desktop_config.json`). Do not share it. **Reset pairing…** in the side panel replaces it,
disconnects the old server and turns **Allow agent runs** off.

## Replace or remove the registration

After **Reset pairing…**, a new version in another folder, or a moved folder, remove the old registration and add
the new setup command again:

```
claude mcp remove show-me-once
```

If you added it with `--scope user`, remove it with `claude mcp remove --scope user show-me-once`. In Claude Desktop,
edit the entry. To update in place and keep your recordings, replace the files inside the same folder, then click
**Reload** on the extension in `chrome://extensions`. The extension id, the pairing and the registration stay valid.

To uninstall, remove the extension in `chrome://extensions`, remove the registration and delete the folder.

## Troubleshooting

- **Pairing rejected:** the server has an old token. Remove the registration and add the current setup command.
- **Not connected:** no Claude session with the server is running, or it was started in another folder (project-local
  registration). Only one server can run at a time; it listens on `127.0.0.1:47615`.
- **A tool call is refused with `agent_runs_off`:** turn on **Allow agent runs**.

## What was tested

On Windows 10 with Node.js 22.24, except where Node.js 24 is named:

- Automated: the ZIP extracted by Windows' own Expand-Archive into a folder with spaces; the extension loaded in
  Playwright's Chromium; the setup command read from its side panel; the server it names started from the extracted
  folder and driven by the official MCP SDK client: discovery after a save, refusal while agent runs are off, a
  completed run with new values, the run in the history.
- Automated with Node.js 24.24 running the server: the tests above and the MCP tool tests (clean stdout, discovery,
  refused calls, completed and cancelled runs, pairing reset, server loss and restart, port collision). Claude Code
  and the manual steps below used Node.js 22 only.
- The setup command with Claude Code 2.1.332, using a separate test configuration: in Windows PowerShell 5.1, Git
  Bash and cmd.exe (`%CD%` form) from a folder with spaces; project-local (offered only in that folder) and user scope
  (offered from another folder); Claude Code started the server ("Connected"); `claude mcp remove`.
- By hand, in installed Google Chrome with a new profile: this ZIP extracted to a folder with spaces, the copied
  PowerShell command, Claude Code started in the extracted folder, a recording on Wikipedia offered as a tool, a
  refused call while agent runs were off and a completed run with a new value in the history.
- Not yet tested: Claude Desktop, other MCP clients, macOS and Linux.

Third-party notices: `extension/THIRD_PARTY_NOTICES.txt` and `mcp-server/THIRD_PARTY_NOTICES.txt`.
