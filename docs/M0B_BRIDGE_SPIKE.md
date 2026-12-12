# M0b — MCP bridge spike: findings

Status: **accepted for milestone closure (2026-12-11).** Verified automatically (Vitest, Playwright's Chromium 159),
through an actual headless Claude Code session (CLI 2.1.332), by an independent static source review, and by
user-run acceptance in installed Chrome 158 with an interactive Claude Code session
([results](#installed-chrome-acceptance-2026-12-11)). Several installed-Chrome lifecycle scenarios were not performed
and are carried forward to final product acceptance ([list](#carried-forward-to-final-product-acceptance)).

## What was tested

A local MCP server (Node, stdio, official SDK) exposes one experimental tool. A Claude Code session calls it; the
server forwards the call over an authenticated loopback WebSocket to the extension's service worker, which runs an
existing M0 scenario (replace the fixture's Name field) through the unchanged M0 CDP executor and returns an
allowlisted result.

| Part | Location |
| --- | --- |
| MCP server: env pairing, tool, stdio, shutdown | `apps/mcp-server/src/index.ts` |
| Bridge server: upgrade checks, handshake, heartbeat timeout, one pending request | `apps/mcp-server/src/bridge.ts` |
| Server protocol: Zod schemas, HMAC (`node:crypto`) | `apps/mcp-server/src/protocol.ts` |
| Extension client: connect, handshake, heartbeat, reconnect, request-id ledger | `apps/extension/src/bridge/client.ts` |
| Extension protocol: strict parsers, HMAC (WebCrypto), result allowlist | `apps/extension/src/bridge/protocol.ts` |
| Shared execution gate (spike page and agent) | `apps/extension/src/run-gate.ts` |
| Wiring: tab authorization, storage, alarms, browser socket | `apps/extension/src/background.ts` |
| Pairing and authorization UI | `apps/extension/spike.html`, `src/spike/page.ts` |
| Tests | `apps/mcp-server/src/bridge.test.ts`, `tests/integration/bridge.test.ts`, `apps/extension/src/**/*.test.ts`, `tests/e2e/mcp-bridge.spec.ts` |

The tool `spike_fill_name({ text })` (≤ 1000 characters) has no navigation, JavaScript or CDP surface. Its steps
come from `fillNameSteps(text)`, which the M0 `replace-text` scenario also uses.

## Protocol v1

JSON text frames on `ws://127.0.0.1:47615/bridge`, every message carrying `v: 1`; at most 64 KiB per frame; both
sides validate strictly (unknown fields rejected).

1. **Upgrade** (HTTP 403 before any WebSocket traffic): `Origin` must equal `chrome-extension://<paired id>`,
   `Host` must be `127.0.0.1:47615`, path `/bridge`.
2. **Handshake** (5 s deadline): `hello {clientNonce}` → `challenge {serverNonce, serverProof}` →
   `auth {clientProof}` → `ready`. Nonces are 32 random bytes. A proof is
   `HMAC-SHA256(token, "show-me-once-bridge-v1|<role>|<clientNonce>|<serverNonce>")`, role `server` or `client`,
   compared in constant time (`timingSafeEqual`; WebCrypto `verify`). The extension verifies the server's proof
   **before** sending its own, and accepts no request before `ready`. The token never crosses the socket.
3. **After `ready`:** `ping`/`pong` (extension every 20 s); server → `run {id, tool, args: {text}}`, `cancel {id}`;
   extension → `result {id, outcome}` with `rejected {reason}` or `run {AgentRunResult}`.
4. **Close codes:** 4400 malformed, 4401 authentication failed, 4408 handshake timeout, 4409 replaced, 4410 idle
   or heartbeat timeout, 4426 unsupported version; 1009 oversized (from `ws`).

`AgentRunResult` is `status`, per-step `{index, action, status, reason?, dispatch?}`, `stop {stepIndex, reason,
dispatch}`, `failure: "internal_error"` for programming errors, and `durationMs`. Input text, stop details (which
can hold Chrome error text), raw exceptions, command logs, evidence and page data are dropped in the extension and
rejected by the server's strict schema.

The handshake authenticates **connection establishment only**. Traffic is not encrypted (plain `ws://` on
loopback) and later frames are not individually authenticated; integrity after the handshake rests on the TCP
connection between two local endpoints.

## Lifecycle

**MCP server.** Always serves MCP on stdio; diagnostics are fixed strings on stderr (`no-console` lint rule allows
only `console.error` in `apps/mcp-server`). Missing or malformed pairing variables, or a taken port, do not crash
the process: every tool call then returns `not_paired` or `port_in_use` with an actionable message. One
authenticated connection at a time; a newer one replaces the older (4409). No ping for 60 s closes the connection.
On stdin end, SIGINT or SIGTERM it closes the bridge and exits, freeing the port.

**Calls.** One pending request; a concurrent call returns `busy` without being sent. If the extension is not
connected, a call waits up to 15 s (nothing is sent meanwhile); a call cancelled during that wait returns
`cancelled` and is never sent later. A sent call ends as the extension's result, or as `interrupted` with
`executed: "unknown"` on disconnect, client cancellation or the 60 s timeout. Timeout and cancellation send
`cancel {id}`. **No request is ever resent.** A timeout or closed socket proves neither that the action did not
happen nor that execution has finished.

**Extension.** On every service-worker start it reads the token and connects; retries after 1, 2, 4, then every
10 s while the worker runs; a `chrome.alarms` alarm every 30 s reconnects after the worker was stopped. While
connected the 20 s ping keeps the worker alive (Chrome 116+ extends worker lifetime on WebSocket traffic); a missing
pong within 10 s closes and reconnects. A changed token (pairing reset) closes the connection and reconnects.

**Execution.** One gate for the spike page and the agent (`run-gate.ts`), held until `runSteps` returns — that is,
after its cancellation and cleanup path. Closing or replacing a connection aborts the run it owns; that run's
result is dropped and never sent on a later connection. Callbacks from an old socket (messages, close events,
late results) are ignored once a newer connection exists. Agent runs use a 40 s step timeout (spike scenarios:
5 s), below the server's 60 s request timeout.

**Request deduplication.** Each run id is reserved in `chrome.storage.session` before execution, through one
promise chain, so two requests cannot interleave check-and-reserve even with slow storage. The last 100 ids are
kept. Retention: survives service-worker restarts; cleared on browser restart, extension reload or update. An id
is consumed even when the run is then rejected (`busy`). This is duplicate suppression, not exactly-once
delivery: the server never resends, and the extension refuses an id it has seen.

## Target authorization

The user clicks **Allow agent runs on this tab** on the spike page. The extension accepts only a tab on
`http://127.0.0.1:4178/cdp-spike.html` (host permission limited to that origin, needed to read the tab URL),
checks it again immediately before every run, and never chooses another tab. Authorization (in
`chrome.storage.session`) is revoked, and an agent run on that tab aborted, when the tab starts loading, changes URL
(including `pushState` and fragment changes) or closes. No authorized tab → `no_target_tab`; wrong page →
`target_page_mismatch` and revocation.

Authorization fails closed if the tab navigates, reloads or closes **while it is being authorized**
(`src/agent-authorization.ts`): the tab listeners bump an in-memory per-tab navigation generation synchronously,
and an authorization is refused (`target_changed`), or removed again after saving, if that generation changed
since the request arrived — also when the navigation already finished. A tab that is still loading is refused.
All reads and writes of the stored authorization go through one serialized queue, so an authorization in
progress cannot overwrite a revocation requested after it. The stored authorization (`chrome.storage.session`)
is unchanged and still survives service-worker and MCP server restarts; the generations only guard operations in
flight, which do not outlive the worker.

**Gaps:** a page that replaces its content without changing the URL is not detected (the executor's locator and
verification are the remaining safety net); there is a small window between the URL check and the debugger attach,
covered only by the navigation listener; the expected page is hard-coded for the spike.

## Foreground execution contract

Every run (spike page and agent) first brings the target to the foreground, in `src/foreground.ts`, inside the run
gate and before the debugger attaches: activate exactly the target tab (`chrome.tabs.update`), focus its window
(`chrome.windows.update`), and verify that this tab is active, still in that window, and the window focused and not
minimized (waiting for `windows.onFocusChanged`, at most 2 s per step; no sleeps). Agent runs then re-check the
authorization, the fixture page and the tab's navigation generation, because activation and focus are asynchronous.
Failures stop before any input with `stepIndex: -1`, `dispatch: "none"` and `target_not_foreground` (tab gone,
activation or focus failed, focus not reported, tab moved window), `target_changed` (navigation, reload, close or
revocation during preparation) or `cancelled`. Another tab is never chosen; nothing is retried.

**Execution brings the target Chrome window to the front, and focus is not given back afterwards. Do not use the
mouse or keyboard in that window while a run is in progress.** Focus taken away after preparation is not detected
(the executor's own focus, sensitivity, hit-test and postcondition checks still apply). Headless Chromium does not
model OS window focus, so focus behaviour is validated manually in installed Chrome.

## Pairing and setup (Windows)

> **Superseded in M3** (see M3_MCP.md): pairing moved to the side panel's **Agent access** section, the spike tool
> `spike_fill_name` and the per-tab authorization were removed, and the protocol is v2. The steps below describe the
> spike as it was accepted.

> Since M1 the toolbar icon opens the side panel: wherever these steps say "click the extension's toolbar icon on
> that tab", open the side panel on that tab and click **Developer: CDP spike page** at its bottom.

Prerequisites: Node 22, pnpm, Chrome, Claude Code. From the repository root: `pnpm install` and `pnpm build`.

1. `chrome://extensions` → Developer mode → **Load unpacked** → `dist/extension` (or **Reload** if already
   loaded).
2. Start the fixture server: `pnpm fixture:serve` (keep it running). Open
   `http://127.0.0.1:4178/cdp-spike.html` and click the extension's toolbar icon **on that tab**. The spike page
   opens; its **Agent bridge (M0b)** section shows the bridge status.
3. Click **Show pairing command** (the token is hidden until then; **Hide** clears it from the page). Copy the
   command and run it **from the repository root**:
   - **PowerShell or Git Bash** (as shown on the page):
     `claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=<id> -e SHOW_ME_ONCE_TOKEN=<token> -- node "$PWD/dist/mcp-server/index.js"`
   - **cmd.exe:** replace the last argument with `"%CD%\dist\mcp-server\index.js"`.
   The quoted `$PWD`/`%CD%` path is expanded by the shell into one absolute argument, also when it contains spaces
   (verified in PowerShell 5.1; `claude` is a native executable there, so `--` is passed through). The extension
   cannot know the repository path, so the command relies on the current directory. The default `local` scope
   stores the entry in `~/.claude.json`, not in a committed `.mcp.json`.
4. Start a new Claude Code session in the repository. `/mcp` lists `show-me-once`; the spike page's bridge status
   becomes `connected` within about 30 s.
5. Click **Allow agent runs on this tab**, then ask Claude to call `spike_fill_name`.

**Reset:** click **Reset pairing** and confirm. A new token is stored; the extension closes its connection
(aborting any run it owns) and refuses the server, which still holds the old token (`auth_failed`). Then run
`claude mcp remove show-me-once`, show the new pairing command, re-add it and restart the Claude session.

**Deliberate exposure of the token:** the pairing command shows it on screen; it stays in the shell history
(PowerShell: PSReadLine history file; Git Bash: `~/.bash_history`), in plain text in `~/.claude.json`, in the output
of `claude mcp get show-me-once`, in the MCP server's environment and in the extension's `chrome.storage.local`.
Reset pairing to invalidate it. The token is never logged, returned to the agent or written to repository files;
tests and headless experiments use disposable tokens.

## Security limitations

- Threat model: web pages and other origins, unrelated local software, accidental misuse. Not: a hostile process
  running as the same user. Such a process can read `~/.claude.json` or the Chrome profile and impersonate either
  side, or bind port 47615 first (then Claude gets `port_in_use`; it cannot make the extension execute without the
  token).
- No encryption and no per-frame authentication after the handshake (see Protocol).
- Origin checking only stops browsers' web pages; non-browser clients can send any `Origin`. Authentication is the
  handshake.
- The fixed port and the spike-specific page check are not production designs.

## Results

Evidence classes: **Automated** = Vitest (Node) and Playwright with bundled Chromium 159 (headless) driving the
built server through the official MCP SDK client — a real MCP client, not Claude. **Headless Claude** = actual
Claude Code CLI 2.1.332 (`claude -p --strict-mcp-config --mcp-config <disposable file>`), extension in Playwright's
Chromium 159. **Installed Chrome** = user-run in Chrome 158 with an interactive Claude session.

Playwright's worker-lifetime results are weak evidence: automation may keep the service worker alive.

| # | Scenario | Automated | Headless Claude | Installed Chrome |
| --- | --- | --- | --- | --- |
| 1 | Server started from one Claude Code config entry | n/a | PASS (equivalent `--mcp-config` entry) | PASS (interactive session started the server from its config entry) |
| 2 | Extension connects to the local server | PASS | PASS | PASS |
| 3 | Mutual authentication | PASS (also WebCrypto ↔ node:crypto parity) | PASS | PASS (successful handshake only) |
| 4 | Missing/wrong token, forged server proof, wrong origin/host/path rejected | PASS | — | NOT TESTED |
| 5 | Malformed, binary, oversized, unknown-field, unsupported-version messages rejected (both sides) | PASS | — | — |
| 6 | Tool discovered by a Claude Code session | PASS (SDK `listTools`) | PASS (`init` lists only `mcp__show-me-once__spike_fill_name`) | PASS |
| 7 | Tool invoked with a text parameter | PASS | PASS | PASS |
| 8 | Existing M0 executor runs the scenario | PASS | PASS | PASS (three consecutive runs) |
| 9 | Effect verified independently; structured result | PASS (page value, echo, trusted events) | PASS | PASS |
| 10 | Typed stop for a failing scenario (`?steal=password` → `sensitive_target`, nothing typed) | PASS | PASS | PASS |
| 11a | Idle connection > 30 s | PASS (Playwright only: 35 s idle, one connection) | — | NOT TESTED |
| 11b | One agent run > 30 s (`?nameDelay=32000`) | PASS (Playwright only: completed, durationMs > 30 000) | — | NOT TESTED |
| 12a | Reconnect after server restart | PASS (Vitest, Playwright) | — | NOT TESTED |
| 12b | Reconnect after service-worker restart | NOT TESTED (see finding 4) | — | NOT TESTED |
| 13 | Disconnect during execution: run aborted, outcome unknown, never replayed | PASS (Vitest; Playwright: server exits mid-run, nothing typed) | — | NOT TESTED |
| 14 | Concurrent calls rejected; duplicate ids rejected (slow storage, worker restart); ledger bounded | PASS | — | — |
| 15 | Port collision: actionable `port_in_use` | PASS (Vitest, Playwright: second server) | — | NOT TESTED |
| — | Pairing reset closes the connection, aborts its run, holds the gate until cleanup; old token refused | PASS (Vitest with real server) | — | NOT TESTED |
| — | Cancellation while waiting for a connection never sends later | PASS | — | — |
| — | Late callbacks from a replaced socket cannot affect the new connection | PASS | — | — |
| — | Authorization: wrong page refused; `pushState` and reload revoke | PASS | — | PASS for revocation before and after an execution; wrong page and `pushState` not tested manually |
| — | Authorization fails closed when the tab changes during authorization; a revocation is never overwritten | PASS (Vitest, deterministic) | — | — |
| — | Foreground contract: target tab activated and its window focused before input; exact tab among several tabs and windows | PASS (Vitest; Playwright: tab selection only, headless does not model OS window focus) | — | PASS: unfocused window, inactive target tab, multiple windows, minimized window |
| — | No token, input text, details, logs or evidence in results or server stderr | PASS | PASS (token absent from transcript) | — |
| — | M0 regression suite | PASS | — | — |

Headless Claude results (fake values): `"Grace Hopper"` → `{"outcome":"completed","run":{"status":"completed",
"steps":[{"index":0,"action":"replaceText","status":"passed"}],"durationMs":246}}`; the page showed value and echo
`Grace Hopper` and the trusted events `pointerdown, mousedown, focusin, pointerup, mouseup, click, keydown, keyup,
beforeinput(insertText), input(insertText)` on `#name`. With `?steal=password`: `stop {stepIndex: 0, reason:
"sensitive_target", dispatch: "dispatched"}`, `is_error: true`; value unchanged, no `beforeinput`/`input`. The
`dispatched` state is the executor's: the click and select-all were sent before the field turned sensitive.

## Findings

1. An MV3 service worker can open `ws://127.0.0.1:<port>` without host permissions in Chromium 159; the server sees
   `Origin: chrome-extension://<id>` and `Host: 127.0.0.1:<port>`. The extension also connected in installed Chrome
   158 during acceptance; Local Network Access behaviour was not examined separately.
2. Claude Code 2.1.332 discovered and called the tool registered with MCP SDK 1.32.2 and Zod 4.6.7 (no schema
   problems). Tool results carry both `structuredContent` and the same JSON as text.
3. PowerShell 5.1 passes `--` and a quoted `"$PWD/..."` (with spaces) unchanged to a native executable, so one
   pairing command works in PowerShell and Git Bash.
4. Playwright could not reliably stop the extension's service worker: `Target.closeTarget` reported success while
   the worker kept running, and `ServiceWorker.stopWorker` gave inconsistent results. Service-worker restart is
   therefore a manual check.
5. `ws` 8.23.2 fixes two DoS advisories (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr); older 8.x versions were not
   used. All four new packages passed pnpm's release-age policy; `pnpm audit --prod` reported none.
6. Lifecycle races found and fixed during implementation: a request could start for a connection that closed while
   its id was being reserved; a challenge could be answered on a connection replaced during proof verification;
   a call cancelled while waiting for a connection was reported as not connected rather than cancelled.

## Deviations from the original plan (approved)

- Host permission `http://127.0.0.1:4178/*` (to read the authorized tab's URL).
- Calls wait up to 15 s for the extension to connect.
- Agent runs use a 40 s step timeout.
- No pnpm workspace or shared package; the extension (no bundler) uses hand-written parsers, the server Zod;
  cross-side tests in `tests/integration`. Fixed port. Revisit with the production extension build.

## Remaining production requirements

- One tool per saved recording with its inputs as parameters (dynamic tool list, `tools/list_changed`).
- Authorization bound to the recording's start origin and an explicit user choice in the side panel; detection of
  content replacement without URL change.
- Configurable port; Claude Desktop setup; token rotation without manual config edits.
- Result content for real recordings (per-step outcome, no page data), progress reporting, MCP-side cancellation in
  the UI.
- Re-verify worker lifetime for multi-step runs in installed Chrome, and on macOS and Linux.
- Workspace and shared protocol package once the extension has a bundler.

Independent review follow-ups, deferred to the relevant production milestones (not implemented in M0b):

- Bound or safely prune the in-memory per-tab navigation generations (currently one entry per tab ever changed
  while the worker runs).
- Check foreground conditions at the appropriate production input boundaries, not only once before attaching.
- Account for late completion of a timed-out `chrome.tabs.update` / `chrome.windows.update` (Chrome cannot cancel
  them).
- Harden server socket readiness and disconnect handling.
- Return sanitized structured errors from extension message handlers.
- Consolidate the shared protocol contracts (stop reasons, results) during production workspace setup; today they
  are duplicated in the extension parsers and the server's Zod schema.

## Installed-Chrome acceptance (2026-12-11)

User-run in installed Chrome 158 with an interactive Claude Code session, after the foreground contract:

| Check | Result |
| --- | --- |
| Unfocused Chrome window | PASS |
| Inactive target tab | PASS |
| Multiple Chrome windows | PASS |
| Minimized Chrome window | PASS |
| Three consecutive normal executions | PASS |
| Authorization revocation after execution | PASS |
| Sensitive-target protection (`?steal=password`, earlier run) | PASS |
| Authorization revocation before execution (earlier run) | PASS |
| Actual interactive Claude Code MCP invocation | PASS |

Final automated evidence: 94 Vitest tests passed; 39 Playwright tests passed, 0 failed, 1 skipped (the existing
headless background-tab skip); build, lint, typecheck and format checks passed.

**Automated-suite anomaly:** one earlier full Playwright run had 28 failures (the first 11 tests passed, then
failures across both spec files). Its error output was not captured and its cause is unknown; no code changed
before the next run, and the three following full runs were clean (39 passed, 1 skipped each).

**Test prerequisite:** the bridge browser tests (`tests/e2e/mcp-bridge.spec.ts`) bind port 47615. Any running
Show Me Once MCP server — for example one started by a Claude Code session that has `show-me-once` configured —
makes all of them fail at the 20 s wait for the extension to connect (observed 2026-12-11: 8 failed, the 31
direct-run tests passed). Close such sessions before `pnpm test:e2e`. This does not explain the 28-failure run
above, which also failed direct-run tests that do not use the port.

### Carried forward to final product acceptance

Not performed in installed Chrome during M0b (manual checklist row numbers below); **not passed**:

- Wrong token, forged server proof, wrong origin/host/path rejected (results row 4).
- Idle connection > 2 minutes (row 7) and one agent run > 30 s (row 8).
- Reconnect after a service-worker stop (row 9) and after an MCP server restart (row 10).
- Server restart during execution: nothing typed later (row 11).
- Port collision with a second Claude session (row 12).
- Pairing reset and re-pairing (rows 13–14).
- Same-document URL change (`pushState`) and cross-document navigation revocation, and tab-close revocation.
- Worker lifetime during multi-step runs; macOS and Linux.

## Installed-Chrome issues (2026-12-11)

1. **Intermittent `dispatch_outcome_unknown` / `in_flight_unknown` on `replaceText`** (3 of many agent runs, each
   ≈ 5.24 s; successes 255–1057 ms). The local diagnostics identified one failure as `Input.dispatchMouseEvent`
   (`mouseMoved`) timing out after 5009 ms (run 5244 ms); no press, release or text was dispatched; cleanup and
   detach succeeded. Controlled installed-Chrome 158 experiment: active tab + unfocused window failed, inactive
   tab + unfocused window failed, active tab + focused window completed in 250 ms. Earlier unfocused and covered
   runs succeeded, so **window focus is a leading hypothesis, not a confirmed root cause**. Not reproduced in
   Playwright Chromium 159. **Decision:** foreground execution contract (ADR-008) rather than a promise of reliable
   background execution; acceptance passed with it. **The root cause of the `mouseMoved` timeout remains unknown;
   foreground execution is an accepted mitigation, not a proven explanation of the underlying Chrome behaviour.**
2. **Reload did not revoke authorization** (one observation, not reproduced). The automated regression (authorize →
   reload the same tab → call the real MCP tool → `no_target_tab`, no input, no debugger) passes, as do navigation and
   tab-close revocation. One real race was found and fixed (a reload starting during the authorization's
   check-then-save could leave a stale authorization; see Target authorization); it needs millisecond timing and is
   not shown to be the cause of the observation. Revocation before and after execution passed in installed
   Chrome acceptance; the original observation stays unexplained.

**Local diagnostics** (`src/diagnostics.ts`): the service worker records the last 20 runs (both sources) and
authorization events in `chrome.storage.session`. They are shown on the spike page with **Show diagnostics** and
logged as one fixed-format line on the service-worker console. A run record holds the command sequence (the last
200 commands, with the total count; the failing and slowest commands are always kept)
— method, input event type, kind, outcome, duration, send offset since attach — the first failing command, the stop
reason and dispatch state, the cleanup report, the time since the previous run, and tab/window visibility (active,
focused, minimized) before and after. Authorization records hold the cause (`granted`, `revoked_loading`,
`revoked_url_changed`, `revoked_tab_removed`, `refused_target_changed`, …). They contain no parameters, input text,
stop details, URLs, page data or tokens, and they are never part of the agent result. Recording is fire-and-forget
after the run has finished its cleanup; a recording failure is logged as a fixed string and does not affect
execution.

## Manual validation (installed Chrome 158 + interactive Claude Code)

Prerequisites: `pnpm install`, `pnpm build`; terminal A: `pnpm fixture:serve`. Do **not** open DevTools for the
extension's service worker (it keeps the worker alive and invalidates lifecycle checks). "Call the tool" means: ask
Claude *"Call spike_fill_name once with text 'Ada Manual'"* and allow the tool when prompted. Before each step that
names a fixture query, load the fixture tab with it and click **Allow agent runs on this tab** again (navigation
revokes authorization). Record for each: pass/fail, Chrome version, and the tool result for any failure.

| # | Steps | Expected |
| --- | --- | --- |
| 1 | Reload/load `dist/extension`; open the fixture; toolbar icon on that tab | Spike page `Spike — tab <id>`; Bridge `not_paired` (or `disconnected` if paired before) |
| 2 | **Show pairing command**; run it from the repository root in PowerShell; then in Git Bash run `claude mcp get show-me-once` (do not paste the output anywhere) | Command hidden until clicked; `claude mcp add` succeeds; the entry's path is absolute and correct |
| 3 | Start `claude` in the repository; `/mcp` | `show-me-once` connected; spike page Bridge `connected` within ≈ 30 s |
| 4 | **Allow agent runs on this tab**; call the tool | Claude shows `outcome: completed`; fixture Name and Echo `Ada Manual`; fixture log shows `"trusted":true` events on `name` |
| 5 | Fixture `?steal=password`; allow; call the tool | `stopped`, `sensitive_target`; Name unchanged, field became a password field |
| 6 | Reload the fixture (do not re-allow); call the tool | `rejected`, `no_target_tab`; nothing typed |
| 7 | Allow; leave everything idle for 2 minutes; call the tool | Bridge stayed `connected` throughout; `completed` |
| 8 | Fixture `?nameDelay=35000`; allow; call the tool at once | `completed` after ≈ 35 s, `durationMs` > 30 000; Name updated |
| 9 | `chrome://serviceworker-internals` → find the extension's worker → **Stop** | Bridge `disconnected`, then `connected` again within ≈ 30 s (alarm); calling the tool (after allowing) works |
| 10 | In Claude: `/mcp` → `show-me-once` → reconnect/restart | Bridge reconnects within ≈ 10 s; the tool works |
| 11 | Fixture `?nameDelay=10000`; allow; call the tool; within 10 s restart the server as in 10 | Claude gets no completed result (interrupted or an error); after 10 s Name still `Prefilled value`; spike **Status** shows `running: false`; nothing is typed later |
| 12 | Start a second `claude` session in another terminal in the repository; call the tool there; then exit it | `unavailable`, `port_in_use`, message names port 47615; first session still works |
| 13 | **Reset pairing** → confirm; call the tool | Bridge `auth_failed`; tool returns `extension_not_connected` after ≈ 15 s; nothing typed |
| 14 | `claude mcp remove show-me-once`; **Show pairing command**; re-add; restart Claude; allow; call the tool | Bridge `connected`; `completed` |
| 15 | Optional cleanup: `claude mcp remove show-me-once`; remove the command from shell history | — |
