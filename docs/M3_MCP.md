# M3 — Recordings as MCP tools

Every saved recording is offered to MCP clients (Claude Code) as one tool whose parameters are the recording's
inputs. A call runs the recording through the same production replay service as the side panel's **Run** button
(`apps/extension/src/replay/service.ts` and `executor.ts`): same new-tab and foreground policy, target resolution,
verification, cancellation, persistence and run history. The agent gets a compact structured result.

## Setup

Since M5.2 the evaluator distribution needs no source build: see [INSTALL.md](INSTALL.md). From a source checkout
(Node 22, pnpm, Chrome 125 or later and Claude Code):

1. `pnpm install` and `pnpm build`.
2. `chrome://extensions` → Developer mode → **Load unpacked** → `dist/extension` (or **Reload** it).
3. Open the side panel (toolbar icon). At the bottom, **Agent access (MCP)** → **Show setup command** → **Copy**,
   and run the command once **from `dist`** (the folder that contains `mcp-server`; in the distribution, its top
   folder) in PowerShell or Git Bash (cmd.exe: replace the last argument with `"%CD%\mcp-server\index.mjs"`):
   `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=<id> -e SHOW_ME_ONCE_TOKEN=<token> -- node "$PWD/mcp-server/index.mjs"`
   (Until M5.2 the command named `$PWD/dist/mcp-server/index.js` and was run from the repository root; such a
   registration must be removed and added again: see INSTALL.md, "Replace or remove the registration". To keep the
   old entry's token, run the new command's path from the repository root as `"$PWD/dist/mcp-server/index.mjs"`
   (cmd.exe: `"%CD%\dist\mcp-server\index.mjs"`), or use an absolute path, quoted when it contains spaces.)

   A local registration belongs to a project folder. Claude Code 2.1.332 used the git repository root as that
   folder when the command ran in `dist`, so the server was also offered at the repository root and in its
   subfolders (checked with a temporary Claude configuration). If your version keys it by the exact folder, start
   Claude Code in the folder where you ran the command, or register with `--scope user` and an absolute path. Remove
   the entry you no longer use, so only one registration starts the server.
4. Start a new Claude Code session in the same folder. `/mcp` lists `show-me-once`; the panel shows
   **Connected · N tools** within about 30 s.
5. Turn on **Allow agent runs** in the panel (off by default).

The panel shows the connection state (not set up, connecting, connected with the number of tools, not connected,
pairing rejected). **Reset pairing…** stores a new token after a confirmation and, in the same storage write, turns
**Allow agent runs** off: the connection closes, an agent run in progress is cancelled (stopped before its next
action), and a server paired with the new token runs nothing until the user allows agent runs again. The server
holding the old token is refused (`Pairing rejected`) until it is removed (`claude mcp remove show-me-once`) and
added again with the new command. The token is deliberately visible in the command, the shell history and `~/.claude.json`; it is never
logged, returned to the agent or written to repository files (see M0B_BRIDGE_SPIKE.md, "Pairing and setup").

## Tools

- **Name:** `<slug>_<recording id without dashes>`, for example `search_wikipedi_3f2a…` — the first 12 characters of
  the name folded to `[a-z0-9_]` (`recording` when nothing is left) plus the full 32-hex id. Deterministic, unique
  without looking at other entries (identical names get different ids), at most 45 characters, so Claude Code's
  `mcp__show-me-once__<name>` stays within 64. Recordings cannot be renamed, so a name changes only with a new
  recording.
- **Title:** the recording name on one line, control characters removed.
- **Description:** fixed text with the name and input labels as quoted data, the step count and the start origin
  (no path or query). Names and labels are user- and page-derived and treated as untrusted: a description never
  carries anything else from the recording or any run.
- **Parameters:** one required string per input, named by the input's stable name (`search_term`, `name_2`),
  described by its label, `maxLength` from the recording (at most 10,000), `additionalProperties: false`. A
  recording without inputs takes no parameters. An empty string is a value (the field is left empty).

Unreadable recordings (that fail schema validation) are not offered as tools; the panel's library reports them, as
it did before M3.

## Catalog updates

The extension sends its catalog (one entry per readable recording) when the bridge becomes ready and again after
every save and delete, reading the library anew each time. The server keeps the catalog only for the authenticated
connection that sent it, drops it when that connection closes, and sends `notifications/tools/list_changed` when
it changes (`tools.listChanged: true`). The catalog is one bridge frame (64 KiB): a library that does not fit is
offered as **no tools** and the panel says "too many recordings to offer as tools" — never a truncated list. An
entry is at most a few kilobytes, so dozens of typical recordings fit. If the library cannot be read or the catalog
cannot be sent, the extension closes that connection (close code 4503) rather than leave the server offering the
previous catalog as current: the server drops the catalog with the connection, and the normal reconnect publishes
it anew. An agent run on that connection is cancelled like on any disconnect.

**Server catalog vs client refresh:** the server's list is current as soon as the extension reports a change. When
the client re-reads it is up to the client: it may re-list on the notification or only at the next session. A call
to a tool that no longer exists is a protocol error ("Unknown tool … list the tools again"); a stale but existing
tool is executed against the current saved recording, whose inputs are validated again by the extension.

## A call, end to end

1. **Server** (`apps/mcp-server/src/tools.ts`): waits up to 15 s for a catalog after a (re)connect, finds the entry
   by tool name, validates the arguments against its inputs (missing, non-string, too long, line breaks in single-line
   inputs, control characters, arguments the recording does not define; the frame size). Anything wrong is
   rejected with `inputErrors` (the recording's input names and error codes only) and, for undefined arguments,
   `unexpectedArguments: true` — their names are caller text and are never repeated. **Nothing is sent.**
2. **Bridge:** one `run` request with a fresh id (`{id, recordingId, args}`); one pending request at a time, a
   second call gets `busy`. Never resent.
3. **Extension** (`background.ts`, `bridge/client.ts`): reserves the request id in a ledger that survives a worker
   restart (duplicate → `duplicate_request`), checks **Allow agent runs** (`agent_runs_off`), picks the last
   focused normal Chrome window (`no_browser_window`) and calls `runner.run({source: "agent"})` — the panel's
   runner, which loads the current recording, validates the values again, takes the shared run gate (`busy` while
   recording or another run is active), opens the start page in a new tab in that window and brings it to the
   front.
4. The run appears in the panel's live progress with **Stop**, and is saved after every event like any run (no
   values stored). The result is built from the finished run record (`agent.ts`), with `saved` telling whether
   its final state reached the run history (one retry after the run; see Results).

## Results

Each result is JSON text with the same object as `structuredContent`:

| `outcome` | Meaning | `isError` |
|---|---|---|
| `completed` | Every step ran and was verified. | false |
| `completed` with `saved: false` | Every step ran and was verified, but the final state could not be saved (after one retry): the run history does not show this outcome. The message says so. Any outcome can carry `saved: false`. | true |
| `stopped`, `failed` | The run stopped at `stop.stepIndex` (0-based; −1 before the first step) with a typed `stop.reason` and `stop.dispatch` (`none`, `preparatory`, `dispatched`, `in_flight_unknown`) and, for target stops, candidate counts in `stop.detail`. | true |
| `cancelled` | Stopped by the panel's Stop, by switching agent runs off, or by the MCP client cancelling the call. | true |
| `interrupted` | The extension's worker stopped during the run (marked on restart, never resumed). | true |
| `rejected` | Refused before anything ran: `reason` (for example `invalid_inputs`, `busy`, `agent_runs_off`, `extension_not_connected`, `recording_not_found`). | true |
| `unknown` | The request was sent but its result was not observed (`bridge_disconnected`, `timeout`, `cancelled`, `extension_error`): the run may or may not have started. Not retried; check the history. | true |

Run results also carry `runId`, `steps: {total, passed}` and a one-sentence `message`. Never included: input
values, page text, URLs beyond the start origin in the description, screenshots, stack traces or exception
messages. The extension's outcome is validated against a strict allowlist on both sides of the bridge.

**Protocol errors vs outcomes:** only an unknown tool name is an MCP protocol error (`InvalidParams`). Everything
the browser or the user decides — invalid arguments, refusals, stops, cancellations — is an ordinary tool result
with `isError: true`, so the agent can read the reason.

## Authorization

Two independent conditions, both under the user's control:

- **Pairing** authenticates the MCP server to the extension (mutual HMAC over the loopback socket, exact extension
  origin; M0b). It decides who may talk to the extension.
- **Allow agent runs** (side panel, stored in `chrome.storage.local`, **off by default**) is the user's consent that
  agents may run recordings. It is checked for every call; turning it off refuses new calls and cancels an active
  agent run through the same abort path as **Stop**.

Agent runs act only in a tab the run opens itself, so the M0b per-tab authorization of fixture tabs is no longer
needed and was removed. The run is visible and stoppable in the panel like a manual run.

## Lifecycle, timeouts and cancellation

- **One operation:** recording, panel runs and agent runs share the run gate. A call while it is held is rejected
  (`busy`), never queued; a panel run during an agent run is refused the same way.
- **Timeout:** the server waits `60 s × (steps + 1)` for a result, capped at 30 minutes (2 min for one step; the
  cap applies from 29 steps on). This is a backstop, not the primary bound: every executor wait has its own deadline (about 10 s
  per step wait, 5 s per CDP command), and the 20 s heartbeat (server idle limit 60 s) detects a vanished extension
  much sooner. On timeout the server sends `cancel`, frees its slot and reports `unknown / timeout`. A recording
  whose run legitimately takes longer than 30 minutes is reported `unknown / timeout` and cancelled; its saved
  history shows how far it got.
- **Cancellation:** MCP `notifications/cancelled` → server sends `cancel` → the extension aborts the run's signal →
  the runner stops before its next action (an action already dispatched is finished and reported, never undone).
  A call cancelled before it was sent is `rejected / cancelled`. The gate is released only after the runner's
  cleanup (debugger detach, final save) has finished, so a call arriving in between is `busy`, never interleaved.
- **Disconnect / server exit:** the extension aborts a run owned by the closed connection; the run is saved as
  `cancelled`. The server reports `unknown / bridge_disconnected` for a pending call. After reconnecting nothing is
  resent: the ledger refuses a repeated id, and the server never re-issues a request.
- **Late messages:** results are accepted only from the active authenticated socket and only for the pending id; a
  late result after a timeout or from a replaced socket is ignored.
- A client may enforce its own tool-call timeout; if it cancels the call, the run is cancelled as above.

## Bridge protocol v2

Contracts live in `packages/shared/src/bridge.ts` (Zod, strict objects) and are parsed on both sides; the server is
bundled with Vite (`vite.mcp.config.ts`) so it uses the same module (since M5.2 with all its dependencies, ADR-024). The handshake is unchanged from v1; v1
messages are refused with close code 4426.

| Direction | Message |
|---|---|
| server → extension | `challenge`, `ready`, `pong`, `run {id, recordingId, args}`, `cancel {id}` |
| extension → server | `hello`, `auth`, `ping`, `catalog {recordings \| null}`, `result {id, outcome}` |

Bounds: 64 KiB frames; catalog entries (name 120, origin 300, ≤300 steps, ≤100 inputs with the recording schema's
limits); `args` keys ≤64 characters within the frame, then validated by the extension against the recording's
inputs (≤100, each value ≤10,000 characters) exactly as panel runs are; request ids are UUIDs.

## Privacy

Agent-supplied values follow the M2 rules for run values: held in the worker's memory for one run, never stored
in runs, `chrome.storage`, diagnostics or logs, never returned. Screenshots use the same fail-closed sanitizer with
the run's values as echoes. The MCP server logs fixed strings only (stderr), never tokens, arguments or page data.
A recording's name and labels can contain text an agent reads: they are quoted as data in descriptions, but an
agent may still be influenced by them (prompt injection through user-chosen names is a residual risk; no page
content reaches the agent).

## Removed development code

The M0b tool `spike_fill_name`, the fixture-tab authorization (`agent-authorization.ts`), its diagnostics, and the
spike page's pairing controls are removed; pairing moved to the side panel. The spike page
(`chrome-extension://<id>/spike.html`, no longer linked from the panel) keeps the M0 CDP scenarios that
`tests/e2e/cdp-spike.spec.ts` uses. Its transport regressions (authentication, origin, malformed and oversized
messages, one pending request, duplicate ids, stale sockets, timeout, port collision) are now covered by
`apps/mcp-server/src/bridge.test.ts`, `tests/integration/bridge.test.ts` and `tests/e2e/mcp-tools.spec.ts`.

## Verified (automated)

`tests/e2e/mcp-tools.spec.ts` drives the built server through the official MCP SDK client over stdio (not Claude)
against the built extension in Playwright's Chromium and the local fixtures:

- discovery of several recordings; a completed run with new values through the panel's runner, visible in live
  progress and saved history; a TodoMVC duplicate-task call stopped as `ambiguous_target` with dispatch `none`;
  no values in storage, diagnostics or results;
- the tool list following save and delete with list-change notifications; zero-input recordings; empty strings; a
  deleted tool as a protocol error;
- invalid arguments and agent runs switched off refused with no tab and no run; an undefined, secret-like
  argument name refused without being repeated;
- cancellation by the panel's Stop, by switching agent runs off and by the MCP client, each freeing the gate;
- **Reset pairing** clicked in the real side panel during an agent run: the run is saved `cancelled`, the call
  reports `unknown / bridge_disconnected`, the switch is off, and a server started with the new token lists the
  tools but is refused `agent_runs_off` with no tab and no run;
- `busy` while recording, during a panel run, and for a panel run during an agent run;
- the server exiting mid-run (run cancelled, nothing replayed after restart); port collision; a 35 s idle
  connection (Playwright only).

Unit and integration tests cover the protocol, tool names, schemas, argument checks, result mapping, catalog
lifecycle, timeouts, stale sockets and duplicate ids; and, after the source review: a final save that fails after
its retry (reported `saved: false`, `isError: true`, steps still verified), the 30-minute timeout cap, unexpected
argument names never echoed (server and extension side; the bridge refuses any `inputErrors` name that is not an
input name), and a failed catalog publication against the real server (connection closed, the old catalog never
offered again until a publication succeeds). Gate results: see "Gate results" below.

## Gate results

2026-12-12, M3 tree before the source-review fixes (port 47615 free beforehand): `pnpm build`,
`pnpm format:check`, `pnpm typecheck` and `pnpm lint` pass; `pnpm test` 248 passed (24 files); `pnpm test:e2e` 93
passed, 1 skipped (the existing headless background-tab skip), 0 failed. This is SDK-client evidence, not Claude
Code evidence.

2026-12-12, after the source-review fixes: `pnpm build`, `pnpm format:check`, `pnpm typecheck` and `pnpm lint`
pass; `pnpm test` 254 passed (24 files); `pnpm test:e2e` 94 passed, 1 skipped (the same headless background-tab
skip), 0 failed (port 47615 free beforehand).

## Claude Code and installed-Chrome acceptance

Performed by the user in installed Chrome with Claude Code as the MCP client (not automated). Reported results:

| Scenario | Result |
|---|---|
| Production pairing and connection (setup command from the panel) | Passed |
| Discovery | Exactly the three saved recordings, with correct input definitions |
| Call with **Allow agent runs** off | Rejected `agent_runs_off`; nothing executed |
| "Pizza Order M2 Final" | `completed`, 8 of 8 steps verified |
| "Wikipedia M2 Final" | `completed`, 2 of 2 steps verified |
| "TodoMVC M2 Final" (identical task names) | `stopped` at step 5 of 6, 4 steps verified, `ambiguous_target`, dispatch `none`, identity 2, matches 2 |
| Panel **Stop** during an agent run | `cancelled` at step 2 of 8, 1 step verified, dispatch `preparatory`; the second action was not performed |
| Saved run history in the panel | Passed |
| Tool catalog after a save and a delete | Updated; passed |
| Privacy of the results the user supplied | No input values or tokens in the MCP results |
| **Reset pairing** after the source-review fix (retest) | Passed: the old credential was invalidated (server refused), re-pairing with the new setup command worked, a call was rejected until **Allow agent runs** was turned on again, and a call then completed |

The rows above the retest were obtained before the source-review fixes (final-save reporting, reset turning agent
runs off, generic unexpected-argument errors, catalog publication failure, 30-minute timeout cap), which are covered
by the automated tests above; the pairing-reset retest was performed by the user after the fixes. Cancellation of an
agent run that is in progress when the pairing is reset is verified by the automated test only. Not performed
manually: forced service-worker termination during an agent run, a final-save failure, and a catalog publication
failure (both are hard to provoke in installed Chrome).

## Limitations

- Fixed port 47615: one MCP server (one Claude session with the server) at a time; a second reports `port_in_use`.
- Whether a client re-lists tools on `list_changed` is client behaviour; otherwise new tools appear in a new
  session.
- The catalog is one 64 KiB frame; a larger library is offered as no tools (stated in the panel).
- Agent runs open in the last focused normal Chrome window, which is brought to the front; the user should not use
  that window during the run (M2 foreground contract).
- Progress is shown in the side panel only; MCP progress notifications are not sent.
- A run longer than 30 minutes is reported `unknown / timeout` and cancelled, even if it is still making progress
  (no inactivity watchdog).
- A failed catalog publication repeats on each reconnect while the library stays unreadable; meanwhile no tools are
  offered.
- Results report the stop step and reason, not per-step details; the full run is in the panel's history.
- All M2 replay limitations apply (M2_REPLAY.md); Windows only verified.
