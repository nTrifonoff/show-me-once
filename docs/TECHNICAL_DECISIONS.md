# Decisions
- ADR-001 (provisional): authenticated loopback WebSocket. Simpler than Chrome-registered Native Messaging host plus MCP process coordination. Bind 127.0.0.1; configurable port, pairing token, extension-origin validation, reconnect/heartbeat, message limits. Test lifecycle and install friction; reconsider Native Messaging if spike fails.
- ADR-002 (provisional): chrome.debugger CDP Input commands for genuine browser-level events. Test trusted mouse/key/input, native select and rerender; disclose indicator and automation detection limitations. No DOM click fallback.
- ADR-003: strict TS, React/Vite, Zod, pnpm, Node 22, stable official MCP SDK, ws, Vitest, Playwright, ESLint/Prettier. Verify versions before pinning. Avoid extra frameworks.
- ADR-004: semantic locators with positive identity evidence, context and uniqueness; no coordinate-only fallback or highest-score guessing. Resolve anew before dispatch.
- ADR-005: action-specific verification, not arbitrary DOM mutation. Unknown effect stops; no retry after dispatch.
- ADR-006: static GitHub Pages viewer, local-only data; private repo initially. Confirm hosting/visibility before publishing.
