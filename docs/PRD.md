# Product requirements (derived specification)
The original assignment is authoritative. This is a working interpretation, not a verbatim copy.

| ID | Requirement / acceptance criterion |
|---|---|
| R1 | MV3 TypeScript extension: start/stop recording in a chosen tab; capture ordered supported interactions. |
| R2 | Every typed text value becomes a named input; repeated edits retain order. Clicks, dropdown choices and checkboxes remain fixed actions. |
| R3 | Save locally; export a single self-contained versioned file. |
| R4 | Run saved recording with replacement inputs; show progress; stop at any point, with no subsequent action dispatched. |
| R5 | Persist/export successful and stopped runs with passed steps and explicit stop reason. |
| R6 | Static hosted viewer opens local recording/run files without extension, backend or login; timeline includes screenshots, target highlights and input references. |
| R7 | Local MCP server exposes each saved recording as a distinct tool with text parameters; invocation uses the same executor and returns structured outcome. |
| R8 | Resolve moved/redrawn targets and distinguish duplicates; verify every action effect; stop on ambiguity or unverifiable effect. |
| R9 | Passwords/secrets never recorded, saved, exported, shown in screenshots, logged or returned to agent. Conservative fail-closed policy; document detection limitations. |
| R10 | Browser-level replay input, not synthetic DOM clicks; demonstrate trusted event behavior. |
| D1 | GitHub full unsquashed history; unpacked extension or ZIP; one MCP configuration entry; hosted viewer. |
| D2 | Real-site sample recordings, at least one stopped run, demo <=5 minutes including agent invocation. |
| D3 | Architecture note and candidate-authored personal report. |

Priority: Record > Run > MCP > Export/viewer. All are required. Initial scope: single tab, ordinary top-level DOM, text inputs/textareas, buttons/links, native select, checkbox/radio, navigation. Unsupported interactions stop explicitly; scope limits are not employer-approved exemptions.
