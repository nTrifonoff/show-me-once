# Changelog

Application versions follow Semantic Versioning. The file formats and the bridge protocol have their own versions.

## 1.0.0 (not yet released)

First release.

- **Recording:** the Chrome extension's side panel records clicks, typing, Enter, checkboxes, radio buttons and
  dropdowns in the top frame of one tab. Typed text becomes a named input; everything else stays fixed. Each step keeps
  the element's semantic identity and context, and a screenshot with the target highlighted and editable fields and
  detected secrets masked. Typing into a password or other sensitive field is kept only as a marker, without its
  value, label or screenshot.
- **Runs:** a recording runs in a new tab with new input values, through real browser input from the Chrome DevTools
  Protocol. A step acts only when exactly one element matches the recorded identity and passes only when its expected
  effect is observed. Otherwise the run stops with a reason and whether input was sent; nothing is retried after input
  was sent. Runs can be stopped and are kept in the history.
- **MCP:** a local stdio server in one file. Each saved recording is a tool with one parameter per input, run by the
  same engine as the side panel and only while **Allow agent runs** is on. The server pairs with the extension by a
  token over `127.0.0.1:47615`.
- **Export and viewer:** a recording or run exports as one JSON file with its screenshots. The static viewer opens it
  offline and shows the timeline, the screenshots and, for a stopped run, where and why it stopped.
- **Distribution:** `show-me-once-1.0.0.zip` with the unpacked extension, the MCP server, `INSTALL.md` and third-party
  notices.

Formats: Recording v1, Run v1, Export v1. Bridge protocol v2.

Limits: tested on Windows 10 with Chrome; Node.js 24 in the automated server tests only; top frame only; screenshot
masking is pattern-based. See `docs/INSTALL.md` ("What was tested") and `docs/SECURITY.md`.
