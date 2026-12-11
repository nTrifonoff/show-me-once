# Architecture — replay path validated in M0; recording, bridge and viewer proposed
pnpm workspace: apps/extension, apps/mcp-server, apps/viewer, packages/shared; tests/fixtures and tests/e2e. Create only needed files. Currently a single root package with apps/extension; the workspace is introduced with the second package.
- Extension side panel (React): recording/run controls, inputs, progress, exports.
- Content script: capture events and inspect DOM during recording only. Not used for replay (ADR-007); no synthetic DOM events.
- Service worker: owns session state, executor, CDP attachment, persistence and bridge. One active session. Persist checkpoints; mark interrupted runs on restart, never automatically resume.
- CDP adapter (apps/extension/src/cdp, validated in M0): isolated world; resolve; scroll into view; three geometry samples must agree; hit-test immediately before input (DOM.getNodeForLocation takes document coordinates, content quads and Input use viewport coordinates); browser-level input; temporary delivery probe plus effect verification; bounded best-effort cleanup; detach in finally. Chrome debugger banner is expected.
- IndexedDB: local recordings/runs and sanitized screenshot assets; no external database.
- MCP Node process: stdio official SDK, authenticated loopback WebSocket server; forwards requests to same extension executor. stdout reserved for MCP; diagnostics sanitized on stderr.
- Viewer: static React/Vite, local file input, shared schema validation, no extension or server dependency; never render imported HTML or external image URLs.
- Shared package: versioned data contracts, bridge messages, typed outcomes. No browser/Node dependencies in shared schemas.

Execution: prepare -> resolve -> validate/hit-test -> dispatch once -> verify -> persist progress -> next; terminal completed/stopped/failed/interrupted. AbortController for bounded waits; cancellation refuses new actions but cannot undo an action already dispatched. Every stop carries a typed reason and a dispatch state (none, preparatory, dispatched, in_flight_unknown). No automatic replay after uncertain side effects.
