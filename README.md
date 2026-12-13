# Show Me Once
Local-first browser task recording and replay with parameterized text inputs, a standalone timeline viewer and MCP tools.

Status: recording (M1), replay (M2), recordings as MCP tools (M3), and single-file exports with a standalone viewer
(M4) implemented.
Nothing leaves the machine: no backend, telemetry or external AI service.

## Try the recorder

Requires Node 22, pnpm and Chrome 125 or later.

```
pnpm install
pnpm build
```

Load `dist/extension` in `chrome://extensions` (Developer mode → Load unpacked), open a page, click the toolbar icon
and choose **Record this tab**. See [docs/M1_RECORDING.md](docs/M1_RECORDING.md) for what is captured, what is not,
and how screenshots are sanitized. Typed values are never stored. Open a saved recording to run it with new values
([docs/M2_REPLAY.md](docs/M2_REPLAY.md)).

## Use recordings from Claude Code

In the side panel, **Agent access (MCP)** → **Show setup command**; run the copied command once from the repository
root, start a new Claude Code session and turn on **Allow agent runs**. Every saved recording is then a tool whose
parameters are its inputs. Details: [docs/M3_MCP.md](docs/M3_MCP.md).

## Export and view

Open a saved recording or a finished run in the side panel and click **Export**: one JSON file with the steps,
inputs (definitions only, never values), outcomes and sanitized screenshots. `pnpm build` also writes the static
viewer to `dist/viewer`; serve it with any static file server (for example `pnpm fixture:serve`, then
`http://127.0.0.1:4178/viewer/`) and choose **Open export file**. The file is checked and shown in the browser only.
Details: [docs/M4_EXPORT_VIEWER.md](docs/M4_EXPORT_VIEWER.md).

Checks: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`.
