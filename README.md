# Show Me Once
Local-first browser task recording and replay with parameterized text inputs, a standalone timeline viewer and MCP tools.

Status: recording (M1) implemented; replay (M2), recording MCP tools (M3) and the viewer (M4) are in progress.
Nothing leaves the machine: no backend, telemetry or external AI service.

## Try the recorder

Requires Node 22, pnpm and Chrome 125 or later.

```
pnpm install
pnpm build
```

Load `dist/extension` in `chrome://extensions` (Developer mode → Load unpacked), open a page, click the toolbar icon
and choose **Record this tab**. See [docs/M1_RECORDING.md](docs/M1_RECORDING.md) for what is captured, what is not,
and how screenshots are sanitized. Typed values are never stored.

Checks: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`.
