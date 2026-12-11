# Acceptance and test plan
Unit: schema validation, capture coalescing, locator ambiguity, verification, redaction, lifecycle, cancellation, bridge authentication and correlation.
Browser fixtures: trusted click/key/input events; fill with changed text; checkbox/radio/select; navigation; delayed redraw and moved target; duplicate labels; hidden/covered targets; no observable effect; cancellation during wait; debugger detach; sensitive fields. Assert no duplicate dispatch and no next action after stop.
MCP: actual Claude tool discovery and invocation; dynamic recording list; wrong token/origin; reconnect and server restart; malformed messages; cancellation and structured stop reason.
Viewer: standalone recording/run import, timeline and target overlay, invalid/oversized file rejection, no network dependency, screenshot omissions explicit.
Release: fresh unpacked install, one MCP config entry, real-site workflows, stopped run export, hosted viewer, inspect exported data for fake secrets, full build/typecheck/lint/tests. Manual Chrome evidence required where Playwright conflicts with debugger. Record actual results; no invented passes.
