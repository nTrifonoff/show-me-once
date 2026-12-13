# Milestones
Numbering as used since M1 (the original plan grouped recording and replay as milestone 1).
0. M0 / M0b (done): minimal MV3 CDP spike (trusted mouse/key/input, native controls, rerender, detach, Playwright coexistence); authenticated MCP bridge spike and actual Claude invocation.
1. M1 Production recording (implemented): workspace, side panel, recording lifecycle, semantic capture, fingerprints, inputs without values, safe screenshots, IndexedDB.
2. M2 Replay (accepted): run form with input values, target resolution with ambiguity stops, action verification from recorded evidence, cancellation, interruption, run timeline with explicit stop reasons.
3. M3 MCP integration (accepted; source-review fixes automated-tested): one dynamic tool per recording, same executor, authentication and lifecycle; bridge contracts in packages/shared.
4. M4 Export/viewer (accepted; automated gates and manual real-site acceptance passed): one-file exports of recordings and finished runs from the side panel, standalone static viewer in apps/viewer (not yet deployed).
5. Release: real-site samples, fresh install, CI, docs, demo and candidate report.
Deadline Monday: do not sacrifice required functionality for polish.
