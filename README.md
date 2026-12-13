# Show Me Once
Local-first browser task recording and replay with parameterized text inputs, a standalone timeline viewer and MCP tools.

Status: recording (M1), replay (M2), recordings as MCP tools (M3), single-file exports with a standalone viewer
(M4) and the evaluator distribution (M5.2) implemented.
Nothing leaves the machine: no backend, telemetry or external AI service.

## Install the distribution

The distribution ZIP (`pnpm package`, or the CI workflow's artifact) needs only Chrome, Node.js 22 and an MCP client:
no source checkout or package installation. Follow [docs/INSTALL.md](docs/INSTALL.md), which is also inside the ZIP.

## Build from source

Requires Node 22, pnpm and Chrome 125 or later.

```
pnpm install
pnpm build
```

Load `dist/extension` in `chrome://extensions` (Developer mode → Load unpacked), open a page, click the toolbar icon
and choose **Record this tab**. See [docs/M1_RECORDING.md](docs/M1_RECORDING.md) for what is captured, what is not,
and how screenshots are sanitized. Typed values are never stored. Open a saved recording to run it with new values
([docs/M2_REPLAY.md](docs/M2_REPLAY.md)).

`pnpm package` (after `pnpm build`) writes the distribution to `dist/package/show-me-once-<version>.zip`.

## Use recordings from Claude Code

In the side panel, **Agent access (MCP)** → **Show setup command**; run the copied command once from `dist` (in the
distribution: its top folder), start Claude Code in that folder and turn on **Allow agent runs**. Every saved
recording is then a tool whose parameters are its inputs. Details: [docs/INSTALL.md](docs/INSTALL.md) and
[docs/M3_MCP.md](docs/M3_MCP.md).

### Source checkout: registering again after the change to `index.mjs`

Until M5.1 the command was run from the repository root and named `dist/mcp-server/index.js`, which the build no
longer writes, so that registration fails to start. To replace it (the token is unchanged unless you reset pairing):

1. In the repository root: `claude mcp remove show-me-once`.
2. Either run the panel's command unchanged from `dist`, or run it from the repository root with the path changed
   to `"$PWD/dist/mcp-server/index.mjs"` (cmd.exe: `"%CD%\dist\mcp-server\index.mjs"`). An absolute path, such as
   `node "C:/Code/show-me-once/dist/mcp-server/index.mjs"`, works whichever folder you run it in; quote it when it
   contains spaces.
3. Start a new Claude Code session; `/mcp` lists `show-me-once`.

A local registration belongs to a project folder. Claude Code 2.1.332 used the git repository root as that folder
when the command ran in `dist`, so the server was also offered at the repository root and in its subfolders
(checked with a temporary Claude configuration). If your version keys it by the exact folder instead, start Claude
Code in the folder where you ran the command, or register with `--scope user` and the absolute path to use it from
any folder. Remove the entry you no longer use, so only one registration starts the server.

## Export and view

Open a saved recording or a finished run in the side panel and click **Export**: one JSON file with the steps,
inputs (definitions only, never values), outcomes and sanitized screenshots. `pnpm build` also writes the static
viewer to `dist/viewer`; serve it with any static file server (for example `pnpm fixture:serve`, then
`http://127.0.0.1:4178/viewer/`) and choose **Open export file**. The file is checked and shown in the browser only.
Details: [docs/M4_EXPORT_VIEWER.md](docs/M4_EXPORT_VIEWER.md).

Checks: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e` (production and spike
builds, the distribution and the browser suite). CI: `.github/workflows/ci.yml` (Windows, Node.js 22).
