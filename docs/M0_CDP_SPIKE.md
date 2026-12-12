# M0 — CDP input spike: findings

Status: automated validation in Playwright's bundled Chromium 159.0.8154.6 (headless) and user-performed manual validation in installed Chrome 158, both on Windows 10. The changed paths were re-checked manually after the review fixes (see [Review follow-ups](#review-follow-ups-after-manual-validation)).
**Installed-Chrome (158) validation:** every scenario in the manual table and manual checks 6–12 matched their expected results, including the cancel-during-press counters (Freezes 1, Count 0) and the post-run Status probe (user-run, 2026-12-11).

## What was tested

An MV3 extension with only the `debugger` permission (no content script, no host permissions) drives a
tab exclusively through `chrome.debugger` + CDP: target resolution in an isolated world, geometry,
hit-testing, browser-level `Input.*` commands, delivery and effect verification, and cleanup.

| Part | Location | Reusable |
| --- | --- | --- |
| CDP session (attach, timeouts, cancellation, detach, bounded cleanup, command log) | `apps/extension/src/cdp/session.ts` | yes |
| Stop reasons and dispatch states | `apps/extension/src/cdp/stop.ts` | yes |
| `Runtime.*` helpers, isolated world | `apps/extension/src/cdp/protocol.ts` | yes |
| Identity vs interactability, geometry, hit-test | `apps/extension/src/cdp/target.ts` | yes (locator is spike-only) |
| Click, text, checkbox, select, gestures, delivery probe | `apps/extension/src/cdp/input.ts` | yes |
| Step runner (single execution path) | `apps/extension/src/cdp/run.ts` | yes |
| Scenarios, messages, page, service-worker router | `apps/extension/src/spike/*`, `background.ts` | no (spike harness) |
| Fixture and server | `tests/fixtures/` | test-only |

## Per-action flow (as implemented)

`prepare` (poll until deadline) → resolve all identity matches in the isolated world → classify → `DOM.scrollIntoViewIfNeeded`
→ three `DOM.getContentQuads` samples 100 ms apart must agree → centre of the visible part → `DOM.getNodeForLocation`
must hit the target or a descendant → install a temporary delivery probe → `mouseMoved` → hit-test again → press/release
→ read probe → verify the expected application state → remove probe. Run end: `Runtime.releaseObjectGroup`, detach.

Observed CDP sequence for a click (`click-increment`):
`Page.getFrameTree > Page.createIsolatedWorld > Runtime.callFunctionOn ×3 > DOM.scrollIntoViewIfNeeded > DOM.getContentQuads ×3 >
Page.getLayoutMetrics ×2 > DOM.getNodeForLocation > DOM.resolveNode > Runtime.callFunctionOn ×2 > Input.dispatchMouseEvent[mouseMoved] >
Page.getLayoutMetrics > DOM.getNodeForLocation > DOM.resolveNode > Runtime.callFunctionOn > Input.dispatchMouseEvent[mousePressed] >
Input.dispatchMouseEvent[mouseReleased] > Runtime.callFunctionOn ×3 > Runtime.releaseObjectGroup` (≈ 350 ms, of which
200 ms is the stability sampling).
No domain is enabled (`Runtime.enable`, `DOM.enable`, `Page.enable` are never sent).

Page-observed events for that click, all `isTrusted: true`, all on the intended button:
`pointerdown → mousedown → focusin → pointerup → mouseup → click`. `focusin` is Chrome's native mousedown default action.

## Key findings

1. **Coordinate spaces differ.** `DOM.getContentQuads`, `Page.getLayoutMetrics` and `Input.dispatchMouseEvent` use
   viewport CSS pixels; `DOM.getNodeForLocation` takes **document** coordinates (enabling the DOM domain makes no
   difference). The hit-test adds `cssLayoutViewport.pageX/pageY`, read immediately before each hit-test. Regression
   tests cover vertical page scroll, horizontal page scroll, and a nested container scrolled on both axes; each verifies
   the click reached the intended element. Browser zoom is manual-only.
2. **Fixed overlays are detected as obstruction.** A target that Chrome could only scroll to the document edge ended up
   under the fixture's fixed log panel and correctly stopped with `target_obstructed`.
3. **Two-sample stability can be fooled by oscillation.** Two samples 100 ms apart coincided at the turning point of a
   sine animation; the post-hover hit-test still prevented a press. Three samples are now used. Any finite sampling
   can be aliased by periodic motion — final hit-test and post-action verification remain the safety net.
4. **Headless frame production is irregular.** A `requestAnimationFrame` animation was nearly static in headless
   Chromium (the target was clicked because it was not, in fact, moving). The fixture now uses a timer, and the test
   asserts its own precondition that the target moves. Also: headless keeps a backgrounded tab `visible`, so the
   background-tab case is skipped there with a stated reason and is a manual check.
5. **`DOMDebugger.getEventListeners`** on a `window` only reports listeners of the world that owns that wrapper, and
   omits `handler` without an object group. Leak checks therefore count `window` listeners per `show-me-once` world;
   a positive-control test proves the check sees an isolated-world listener.
6. **Isolated worlds do not accumulate.** After three runs Chrome reports one `show-me-once` world.
7. **A timed-out command may still execute.** In the freeze test the probe-removal command timed out (reported as
   `timeout`), yet the listener was gone after the page unfroze: Chrome executed the queued command later.
   Timeouts are reported as "outcome unknown", never as "failed" or "done". The page-side probe additionally
   self-expires (step deadline + 2 s) so its lifetime is bounded even if removal never executes; that expiry path is
   not directly exercised by a test.

## Unicode: `Input.insertText` vs per-code-point `Input.dispatchKeyEvent`

Field initially empty or replaced via select-all. Fake test strings only.

| Sample | insertText | keyEvents (keyDown/keyUp per code point) |
| --- | --- | --- |
| ASCII `Hello World 123` | exact; 1 beforeinput/input | exact; 15 beforeinput/input |
| Whitespace (leading, double, trailing spaces) | exact | exact |
| Punctuation incl. quotes, backslash, backtick | exact | exact |
| Accented incl. precomposed `é Ñ ß` and combining `é` | exact | exact |
| Non-BMP `😀 𝔘𝔫𝔦 👍🏽` (14 UTF-16 units, 8 code points) | exact; 1 input | exact; 8 inputs (emoji + skin-tone modifier arrive separately) |

All events trusted, `inputType: insertText` for both. Differences that matter: insertText produces **no keydown/keyup**
(apps that react to key events, e.g. some autocompletes, will not see them); keyEvents produce key events whose `key`
is the character with no `code`/`keyCode` for non-ASCII — unlike a real keyboard — and expose intermediate states
(half a grapheme cluster). Recommendation: **insertText as the default**, select-all via `rawKeyDown` with
`commands: ["selectAll"]` and Ctrl/Meta, Backspace for empty values. Revisit key events only if a real site needs them.

## Native select

- **Primary (implemented):** `DOM.focus` (no popup) then trusted `ArrowDown`/`ArrowUp` key gestures; the browser applies
  the selection. Observed per press: `keydown → input → change → keyup`, all trusted; no mouse events. Disabled options
  are skipped by the browser and by the press-count plan; selecting a disabled option stops with `target_disabled`.
  Duplicate option labels stop as `ambiguous_target`; options inside a disabled `<optgroup>` count as disabled (see
  review follow-ups). Value is verified after; never assigned. **Platform caveat:** verified on Windows only. Linux and
  macOS are not verified; on macOS arrow keys on a closed select are expected to open the popup.
- **Experiment (script, not product code):** trusted mouse click opening the popup, then `ArrowDown` + `Enter` via CDP,
  also reached the right value in headless Chromium, with page events
  `pointerdown, mousedown, focusin, pointerup, mouseup, click, input, change, click, keyup` (no keydown reaches the
  page; an extra click). Headed popup behaviour must be checked manually.
- `DOM.focus` is programmatic focus (a preparatory step), not a value change. Recorded as such.

## Cancellation, gestures, timeouts and cleanup

Dispatch states reported with every stop: `none` < `preparatory` (scroll / hover / focus sent; page handlers may
have run) < `dispatched` (action delivered) < `in_flight_unknown` (action sent, completion not observed).

| Case | Observed result | Input commands |
| --- | --- | --- |
| Cancel while waiting for a target | `cancelled`, `none`; next step never started; concurrent run rejected `busy` | none |
| Cancel while the press is in flight (mousedown blocks 3 s) | `cancelled`, `in_flight_unknown`, "gesture release: sent"; **the click still happened** (freeze counter 1); next step never started | mouseMoved ok, mousePressed cancelled, mouseReleased ok |
| 1 s command timeout, click handler blocks 3 s | `dispatch_outcome_unknown`, `in_flight_unknown`; click happened once; **no retry**; run returned in ≈ 3.3 s | mouseMoved ok, mousePressed ok, mouseReleased timeout |
| Tab closed while running | `debugger_detached` (`target_closed`); Chrome-side cleanup skipped and reported | none |
| Target replaced on every hover | `target_unstable`, `preparatory`; 7 hover moves, no press | mouseMoved ×7 |
| Target replaced on pointerdown (residual race) | `delivery_not_verified`, `dispatched`; mousedown went to the parent, no click; not retried | mouseMoved, mousePressed, mouseReleased |

Rules as implemented: cancellation refuses every new query and every new action command; a gesture whose start may
have reached the page is completed (release / keyUp) to avoid a held button or key, and **that completion can
produce the action** — this is reported, never described as rolled back or prevented. Cleanup (`probe removal`,
`releaseObjectGroup`, `detach`) is attempted on every terminal path, each bounded (1 s), and local listeners and timers
are always released even when Chrome-side cleanup times out. Unit tests (fake transport, fake timers) cover refusal
after cancel, in-flight timeout/cancel semantics, detach, never-answering cleanup and timer counts.

## Playwright coexistence

Works in Chromium 159: while Playwright is connected (it attaches to every page), the extension attaches to the same
tab; Playwright `evaluate`, `check()` (its own Input) and assertions keep working during the extension's session; the
extension's status probe confirms its session is live meanwhile; after the extension detaches Playwright still clicks
successfully. Playwright's default viewport emulation did not disturb coordinates. In installed Chrome 158 with DevTools
open on the target tab, `click-increment` completed with Count 1 on a freshly loaded fixture (user-run).

## Acceptance criteria

Automated = Playwright/Vitest in bundled Chromium 159. Manual = installed Chrome 158, performed by the user on 2026-12-11 (before the review follow-ups).

| # | Criterion | Automated | Manual |
| --- | --- | --- | --- |
| 1 | Attach to an explicitly selected tab | PASS (tab created by the extension; attach/detach verified) | PASS (user: toolbar action opened `Spike — tab <id>`) |
| 2 | Resolve, scroll into view, viewport coordinates | PASS (vertical, horizontal, nested) | PASS (user: `click-increment`, `click-nested`, `click-far-right` at 100 %, 150 % and 67 % zoom) |
| 3 | Browser-level mouse click | PASS | PASS (user: `click-increment`, Count 1, 5 trusted on-target events) |
| 4 | Trusted delivery on target + independent effect | PASS | PASS (user: delivery probe and fixture log trusted; counter/echo updated) |
| 5 | Text replacement, verified value (incl. empty) | PASS (incl. focus stolen or field turning sensitive mid-preparation: no text entered) | PASS (user: `replace-text`, `clear-text`; re-run after review fixes together with `focus-stolen` and `became-sensitive`) |
| 6 | insertText vs dispatchKeyEvent matrix | PASS (both exact for all samples) | PASS for the two sampled cells (user: `unicode-nonBmp-insertText`, `unicode-accented-keyEvents`) |
| 7 | Checkbox and native select | PASS (select: closed-select keyboard, Windows only; duplicate labels and disabled optgroups stop) | PASS (user, re-run after review fixes, plus `select-duplicate-label`, `select-disabled-group`, `select-across-disabled-group`: `checkbox-toggle`, `checkbox-already`, `select-option`, `select-disabled-option`); no popup opened — the closed select changed in place per arrow press (Choose → France, skipping disabled Germany → Bulgaria) |
| 8 | Delayed target | PASS | PASS (user: `delayed-target`) |
| 9 | Replacement between resolution and dispatch | PASS (hover replacement re-resolved; press replacement detected) | PASS (user: `replace-hover-once`, `replace-hover-always`, `replace-on-press`, each on a freshly loaded fixture) |
| 10 | Continuously moving target | PASS (3/3 repeated runs, no input sent) | PASS (user: `moving-target`) |
| 11 | Ambiguous, disabled, obstructed, sensitive | PASS (no value appears in results or logs) | PASS (user: ambiguous, disabled, obstructed, password, OTP) |
| 12 | Cancellation, timeouts, unexpected detach | PASS for cancel, timeout, tab close | PASS (user: `freeze-timeout`; Chrome-banner Cancel → `debugger_detached`/`canceled_by_user`; spike-page Cancel during the frozen press → `cancelled`/`in_flight_unknown`; tab close → `debugger_detached`/`target_closed`; a later run on the closed tab id stopped `attach_failed` — no silent retargeting) |
| 13 | Cleanup on every terminal path; no accumulation | PASS (probe self-expiry path not directly exercised) | PASS (user: every run ended in a typed result; Status after runs showed `running: false`, `extensionAttached: false`) |
| 14 | Playwright + chrome.debugger coexistence | PASS | n/a |
| — | Target tab in the background | SKIPPED (headless keeps it visible) | PASS (user: `click-increment` completed, Count 1, with the fixture as a background tab in the same window) |
| — | Service worker idle termination during a long run (> 30 s) | NOT TESTED | NOT TESTED |

## Manual validation in installed Chrome

> Since M1 the extension is named "Show Me Once" and its toolbar icon opens the side panel. Wherever these steps
> say "click the toolbar icon on that tab", open the side panel on that tab and click **Developer: CDP spike page**
> at its bottom; the spike page opens bound to that tab, as before.

Prerequisites: `pnpm install`, `pnpm build`. Keep `pnpm fixture:serve` running in a terminal
(serves `http://127.0.0.1:4178/cdp-spike.html` on loopback only).

1. Open `chrome://extensions`, enable **Developer mode**, **Load unpacked** → select `dist/extension`.
   Pin "Show Me Once (M0 CDP spike)" from the puzzle-piece menu.
2. Open the fixture URL for the scenario (table below) in a tab. Click the extension's toolbar icon **on that tab**.
   A spike page opens titled `Spike — tab <id>`: that is the explicitly selected tab.
3. **Drag the spike page tab into its own window** and place both windows side by side, so the fixture tab stays
   visible. (Step 12 covers the background-tab case.)
4. Pick a scenario, click **Run**. Expect Chrome's "started debugging this browser" infobar during the run and the JSON
   result in the spike page. The fixture's right-hand log shows every event with `"trusted":true`.
5. Before each scenario, **load the fixture tab fresh with that row's query** (same tab id; the spike page stays bound). Fixture modes are one-shot (e.g. `replace=hover-once` and `replace=press` replace only the original button) and counters accumulate, so reusing a page can legitimately change the outcome (observed: replacement scenarios completed on a reused page and stopped as expected on a fresh one).
   next fixture query. Click **Status** after any run: expect `"running": false, "extensionAttached": false`.

| Scenario | Fixture query | Expected |
| --- | --- | --- |
| click-increment | — | completed; Count 1 |
| click-nested | — | completed; Nested clicks 1 |
| click-far-right | `?wide=1` | completed; Far-right clicks 1 |
| replace-text / clear-text | — | completed; Name and Echo updated |
| unicode-nonBmp-insertText, unicode-accented-keyEvents | — | completed; field shows the sample exactly |
| checkbox-toggle, checkbox-already | — | completed; second shows `alreadyInState: true` |
| select-option | — | completed; Country = Bulgaria; **note whether any popup appears** |
| select-disabled-option | — | stopped `target_disabled` |
| delayed-target | `?delay=800` | completed |
| replace-hover-once / replace-hover-always / replace-on-press | `?replace=hover-once` / `hover-always` / `press` | completed / `target_unstable` / `delivery_not_verified` |
| moving-target | `?move=1` | stopped `target_moving`; no click on Moving |
| ambiguous-target, disabled-target, obstructed-target | — | stopped with the matching reason |
| sensitive-password, sensitive-otp | — | stopped `sensitive_target`; nothing typed |
| freeze-timeout | `?freeze=3000` | stopped `dispatch_outcome_unknown`; Freezes 1, Count 0 |

Manual-only checks:

6. **Infobar cancel:** run `wait-for-cancel`, click **Cancel** on Chrome's "started debugging this browser" banner (in Chrome 158 a blue button in the bar below the toolbar) → stopped
   `debugger_detached` with detail `canceled_by_user`; cleanup `skipped_detached`.
7. **Spike-page cancel during a press:** open `?freeze=3000&freezeOn=mousedown`, run `cancel-during-press`, click
   **Cancel** within about one second → `cancelled`, `in_flight_unknown`, "gesture release: sent"; Freezes 1, Count 0.
8. **Tab close:** run `wait-for-cancel`, close the fixture tab → `debugger_detached` (`target_closed`).
9. **Zoom:** set the fixture tab to 150 % (Ctrl +), run `click-increment`, `click-nested`, `click-far-right` (`?wide=1`);
   repeat at 67 %. Each must complete with the correct counter, or stop with a typed reason — never click elsewhere.
10. **DevTools open** on the fixture tab during `click-increment` → still completes; note any detach.
11. **Native select popup:** with the fixture visible, run `select-option` and note whether a popup opens or flickers.
12. **Background tab:** keep the spike page in the same window as the fixture (fixture in the background) and run
    `click-increment` → record whether it completes with Count 1 or stops with a typed reason.

Record for each: scenario, Chrome version, pass/fail, and the result JSON for any failure.

## Review follow-ups (after manual validation)

An independent source review found three defects. Each one is fixed and covered by a regression test that was run
against the unfixed code first and failed there. These changes postdate the manual Chrome 158 run, so the changed
paths (`replaceText`, `selectOption`) were re-checked manually afterwards: after rebuilding and reloading the extension, the user
confirmed `replace-text`, `clear-text`, `select-option`, `focus-stolen`, `became-sensitive` and the three Region-select
scenarios behaved as expected in Chrome 158 (2026-12-11). The attach-timeout path cannot be produced manually and is
covered by unit tests only.

| Finding | Unfixed behaviour (observed) | Fix | Regression test |
| --- | --- | --- | --- |
| Late debugger attach | On an attach timeout, `detach` was sent while `attach` was still pending (it would fail as "not attached"), so a late attach stayed orphaned | Detach is chained to the attach promise: sent only if the late attach succeeds; caller is not blocked; stop detail says the outcome is not observed | `session.test.ts`: late success → detached once; late failure → no detach |
| Focus safety in `replaceText` | Page moved focus to another field after select-all: text was **inserted into the other field**. Field turned into a password after select-all: text was **typed into it** and the run reported `completed` | Focus and sensitivity are re-checked (same classifier as resolution) after the click, immediately before Backspace/insertText, and before every character in key-event mode; new stop reason `focus_lost` | e2e `focus-stolen` → `focus_lost`, no input event anywhere; `became-sensitive` → `sensitive_target`, no input event |
| Native-select ambiguity | Duplicate option labels silently resolved to the first; options inside a disabled `<optgroup>` were treated as enabled | Pure `planSelectKeys` refuses duplicate labels (`ambiguous_target`); the page reports `option.matches(":disabled")`; success is verified by selected index | `input.test.ts` (5 cases); e2e Region select: duplicate, disabled optgroup, and selection across the disabled group |

The re-checks narrow but do not eliminate the race: the page can still move focus between the last check and the
dispatch. Delivery and value verification after dispatch remain the backstop.

## Deferred production requirements

Out of scope for M0; to be implemented in later milestones:

- Production clicks need meaningful application-effect verification. A trusted event reaching the target is not
  enough on its own.
- Verification locators must never silently pick the first of several matches.
- Raw exception messages must be sanitized before crossing persistent storage, export or MCP boundaries.
- Sensitive-field detection and screenshot security need a dedicated production implementation. The M0 heuristic
  (type, autocomplete, id/name patterns) is not sufficient.

## Limitations

- Spike locator (`selector` + exact accessible-ish name) only; the production semantic locator is M1 work.
- Top-level frame only; no iframes, shadow DOM pierce, or multi-tab.
- Residual race between the final hit-test and `mousePressed` is detected afterwards (delivery/effect verification),
  not prevented.
- Hover (`mouseMoved`), scrolling and `DOM.focus` are real interactions and can trigger page handlers before an
  action stops; they are reported as `preparatory`.
- Sensitive-field detection is heuristic (type, autocomplete, id/name patterns).
- CDP input is trusted at the DOM level (`isTrusted: true`) but is detectable (debugger infobar, timing, absent
  hardware characteristics). No undetectability is claimed.
- Windows only: Linux and macOS keyboard and native-select behaviour is not verified.
- **Brave (Chromium 159.0.8154.59) — unexplained failure:** `replace-text` stopped with `target_not_found` (safe: no input sent) in the user's Brave, while the same CDP lookup run directly against the Brave binary (headless, no extension) found the field and label exactly as Chrome does. Root cause not identified; Brave is not a target browser for M0.

## Recommendations (evidence-based)

1. Keep the CDP-only replay path (ADR-002): no content script or host permissions are needed for replay-time
   resolution, hit-testing, input or verification. Content scripts remain relevant for **recording**.
2. Keep the session wrapper's semantics as the production contract: refusal after cancel, gesture completion reported
   as `in_flight_unknown`, no retry after dispatch, bounded best-effort cleanup, parameter-free command log.
3. Use `Input.insertText` for text, and closed-select keyboard selection (verified on Windows only; Linux and macOS need
   their own validation, macOS likely a different path).
4. A side panel (as ARCHITECTURE proposes) remains the preferred UI, but is not required for correctness: in installed
   Chrome 158 a run completed with the target as a background tab (one scenario; broader coverage is M1 work).
5. Treat the coordinate-space split as a tested invariant (regression tests are in place).
