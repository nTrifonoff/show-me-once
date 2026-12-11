# Architecture — proposed until validated
pnpm workspace: apps/extension, apps/mcp-server, apps/viewer, packages/shared; tests/fixtures and tests/e2e. Create only needed files.
- Extension side panel (React): recording/run controls, inputs, progress, exports.
- Content script: capture events, inspect DOM, resolve targets, observe effects; no replay via synthetic DOM events.
- Service worker: owns session state, executor, CDP attachment, persistence and bridge. One active session. Persist checkpoints; mark interrupted runs on restart, never automatically resume.
- CDP adapter: scroll/resolve/hit-test target immediately before browser-level input; bounded operations; detach in finally. Chrome debugger indicator is expected.
- IndexedDB: local recordings/runs and sanitized screenshot assets; no external database.
- MCP Node process: stdio official SDK, authenticated loopback WebSocket server; forwards requests to same extension executor. stdout reserved for MCP; diagnostics sanitized on stderr.
- Viewer: static React/Vite, local file input, shared schema validation, no extension or server dependency; never render imported HTML or external image URLs.
- Shared package: versioned data contracts, bridge messages, typed outcomes. No browser/Node dependencies in shared schemas.

Execution: prepare -> resolve -> validate/hit-test -> dispatch once -> verify -> persist progress -> next; terminal completed/stopped/failed/interrupted. AbortController for bounded waits; cancellation cannot undo an action already dispatched. No automatic replay after uncertain side effects.
