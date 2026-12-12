# M2 — Production replay

A saved recording runs again with new input values. The run opens the recording's start page in a new tab, finds
each step's element by its recorded identity, acts once through trusted browser input (CDP), confirms every
recorded effect, saves its progress after every step, and stops with a typed reason whenever it cannot establish
the target or the result. The same engine (`apps/extension/src/replay/executor.ts`) serves the side panel now and
agent tools in M3.

## Using it

1. Open a recording in the side panel. The **Run** form shows one labelled field per input. An empty field is an
   empty value (the field is cleared); every input is sent explicitly.
2. The form states where the run acts: a new tab at the start page, in the panel's window, brought to the front.
   The run acts only while that tab is the active tab of a focused window; if it loses the front, the next input is
   refused (`target_not_foreground`). The Chrome debugging banner appears while the run controls the tab.
3. Before running, the form names the first step the run would refuse (for example a sensitive-field marker, or a
   click whose result was not recorded).
4. While it runs, the panel shows "Step k of N", each step's status and what was confirmed, and a **Stop** button.
5. Finished runs show the outcome: the reason, the step, and what happened on the page in that step (nothing, only
   scrolling/focus, performed, or unknown). Runs are listed under the recording and under "Recent runs" (newest 10;
   older runs stay saved) and can be reopened and deleted.

## Data flow

```
panel  ──run_start{recordingId, values by name, windowId}──▶  worker: validate inputs (validateRunInputs)
                                                                 │ gate (one operation: recording, spike, agent, run)
                                                                 │ putRun(running)  ── quota → "storage_full", no tab
                                                                 │ tabs.create(start.url) → runAttachment{runId, tabId}
                                                                 │ prepareForeground (activate, focus, verify)
                                                                 ▼
                         executeRun: attach CDP ─ isolated world + replay-page.js bundle ─ per step:
                         plan → page precondition → resolve → before-state → dispatch once → verify
                           → record(step_passed) [saved before the next step] → screenshot (sanitized;
                             target looked up only now, failures never change the passed step)
                         on a stop: screenshot of the page as left (read-only) or an explicit omission
panel  ◀──{type:"run", run} after every event (validated Run v1, no values)──┘
```

Run values exist only in the worker's memory for the duration of one run (a `Map` cleared when it ends) and in the
panel form until submitted. They are passed to the page only as call arguments to the isolated world, as data.

## Run lifecycle

| Situation | Outcome |
|---|---|
| All steps passed and verified | `completed` |
| A step cannot be resolved, refused, or its effect not confirmed | `stopped` + reason + dispatch state |
| Stop pressed | `cancelled`; dispatch `none` if nothing of that step was sent; a started gesture is completed (release) and reported `in_flight_unknown` |
| Tab closed | `stopped`, `tab_closed` |
| Debugger detached (banner dismissed, DevTools, extension) | `stopped`, `debugger_detached` |
| Unrecorded document navigation, between or during steps | `stopped`, `unexpected_navigation` (dispatch kept) |
| Progress could not be saved | `stopped`, `checkpoint_failed`; no further action is started |
| Worker stopped (idle, crash, browser restart) | on the next start: `interrupted`; a running step `in_flight_unknown`, otherwise `none`. Never resumed or repeated |

Recovery (`replay/recovery.ts`) detaches a debugger session only when the attachment record in
`chrome.storage.session` names a run that storage still shows as running; it never detaches anything else. Spike
and agent requests wait for this recovery before using the gate.

## Target resolution (strict, deterministic)

A step's element is every element with the recorded tag (no selector built from page or run data; more than 20,000
→ `too_many_candidates`) that matches, all of:

- role, input type and accessible name;
- recorded attributes (id, name, test id, placeholder, autocomplete; links: href after screening with run values);
- context: form, landmark, section heading, and the container text (cut at 80 characters at recording time,
  compared as a prefix when long).

Recorded text is a template: `{{in_…}}` references match only a form of that input's run value (case-insensitive),
at that place; literal text must match exactly; a missing or empty value matches nothing (never a wildcard); a
`[typed]` part is unknown and ignored. Hidden and disabled elements count. Exactly one match is required; no
ordinal, coordinate, first-match or scoring fallback. Two equal run values make otherwise identical elements
ambiguous: the run stops (`ambiguous_target`, detail `identity`/`matches` counts) before sending anything.

Identity is confirmed again after the geometry samples and the hit-test, after hovering, and before typing; a
replaced element is re-resolved (counts as a redraw), never followed blindly. A sensitive element matching the
identity stops the step (`sensitive_target`).

## Verification per action

| Action | Before dispatch | Confirmed after |
|---|---|---|
| fill | identity | the resolved field holds exactly the run value (empty allowed) |
| select | identity; option label template unambiguous; already selected → nothing sent (see below) | the intended option is selected, then every recorded effect |
| checkbox / radio | identity; already in state → nothing sent (see below) | checked state on the same or re-resolved element, then every recorded effect |
| click / Enter | evidence must exist (below), else refused `effect_unverifiable`; recorded `before` state must hold, else `precondition_mismatch` | every recorded effect |
| navigate | — | new document at the recorded destination |

Click/Enter evidence recorded by M1+ (`effects`): `navigation` (document or same-document), `stateChanges`
(aria-expanded/pressed/selected/checked, open), `targetRemoved`, `textAppeared`, `fieldCleared`. `fieldCleared`
alone is not enough. Checks:

- `textAppeared {inputId, scope}`: the number of elements whose whole text is the run value inside the single
  element matching the recorded scope (list, table or landmark, described structurally) must increase. Text
  elsewhere does not count; two matching scopes make it unverifiable.
- `fieldCleared`: the field held text before and is empty after.
- `stateChanges`: each property reaches its recorded value.
- `targetRemoved`: the element is detached and the fingerprint matches nothing.
- Navigation: a document navigation needs a new loaderId and a destination match; a same-document one needs the
  same loaderId, a changed URL and a destination match.

All effects are polled until they all hold or the step deadline (10 s) passes; a URL change, a DOM change or a
successful CDP response alone is never proof.

A select or checkbox/radio already in the requested state is not touched (`already_in_state`, dispatch `none`).
Its recorded effects cannot happen without the transition, so only final-state evidence is accepted: the page is
already at the recorded destination (navigation), state attributes already hold their recorded values. Any other
recorded effect, or a destination not reached, stops the step with `precondition_mismatch` (nothing sent). The
before-state is read only when input is actually needed.

### Recording evidence (change to M1)

The recorder now observes each click and Enter from just before the page handles it until the next trusted
interaction (flushed in capture phase before that interaction is handled), pagehide, or 2.5 s. `textAppeared` is
recorded only when the count of exact-text elements for a value typed in the same document increased and every
occurrence is in one scope; counts, not element identity, so a redraw is not mistaken for new text. The content
script sends the editing session's sequence number; the worker maps it to the input id (a value shared by several
inputs is dropped). Recordings made before M2 lack this evidence: their Enter and generic clicks are refused and
must be recorded again.

### Input-dependent navigation

Destinations are verified through one function used at recording and at replay, `destinationEvidence`
(`navigation.verifyUrl` in the recording): path segments, fragment-route segments and query values that equal one
typed value (decoded, case-insensitive, spaces `_ + -` equivalent) become `{{in_…}}`; parts that merely contain a
typed value become `[typed]`; every other query and fragment parameter value is kept, percent-encoded, with
parameters ordered by name. It is null (and the step refused) when sanitization had to remove anything
(credentials, a secret-like path, a sensitive or secret-like parameter), when the form would look secret-like or
exceed 2048 characters, and after a sensitive field was typed in the recording. The display form
(`destinationDisplay`, fixed values blank) remains for people and for page preconditions only: it cannot tell
`?status=completed` from `?status=cancelled`. At replay the evidence form of the actual destination is computed
with the run's values and compared component by component (origin, path, query, fragment) with exact equality.
Recordings without `verifyUrl` (made before this change) have their navigation steps refused. So `?q=monitor`
passes for the run value "monitor", `?q=keyboard` fails (`navigation_mismatch`, component `query`), and a path
`/article/monitor_arm_extra` fails for "monitor arm" (`path`). A recorded `[typed]`, an empty value, or two inputs
with equal values make the destination unverifiable: the step is refused before dispatch. Runs never navigate to a
display URL; a `navigate` step uses only its fixed executable URL.

## Foreground, cancellation and input boundaries

- Before the run: `prepareForeground` activates the run's tab and focuses its window, verified. Activation or focus
  requests that timed out are tracked (`PendingForeground`, shared by spike, agent and replay); while one may still
  complete, no new operation is prepared. Waiting longer would make late completion less likely, not impossible.
- Before every new input command, the tab must still be active in a focused, unminimized window (guarded session).
  A gesture's release is never refused.
- Cancellation refuses new queries and input; an input in flight is reported `in_flight_unknown`.
- A command refused as "not attached" counts as a detach; later commands are not sent.

## Privacy and persistence

| Boundary | What it holds |
|---|---|
| Run record (IndexedDB `runs`) | Run v1: ids, timestamps (ms offsets), statuses, dispatch states, counts, verification kinds, input ids, a full copy of the recording (itself value-free), screenshot metadata. No values, no page text, no URLs from the run |
| Run screenshots (`runScreenshots`) | sanitized WebP only (`SanitizedScreenshot`), ≤ 600 KB each, ≤ 8 MB per run (`storage_limit` beyond) |
| `chrome.storage.session` | `runAttachment {runId, tabId}` while a run holds the debugger |
| Panel messages | Run v1 records, rejections with input names and error codes, notices |
| Stop details | enums and counts only (`marker`, `identity`, `matches`, `evidence`, `component`) |
| Errors | typed reasons; CDP error text is not stored |

The run snapshot keeps the recording's step screenshots referenced: deleting a recording keeps screenshots that a
saved run shows; deleting the last such run removes them. Nothing is deleted automatically; a full disk is reported
(`storage_full` before start, `run_save_failed` after) and the run does not continue past an unsaved step.

Run screenshots: captured with `Page.captureScreenshot`, clipped to the measured viewport, only when two
measurements in the isolated world agree, the document (loaderId) and the foreground are unchanged across the
capture, and a measurement after the capture agrees. Covered: editable fields, sensitive and masked elements,
frames, media, larger images, secret-like text, and text containing any run value (in any document of the run).
Any failure is an explicit omission; a missing screenshot never changes a verified step: the step is saved as
passed before its highlight target is looked up, and neither that lookup nor the capture nor saving the screenshot
can turn it into a stop (a failed screenshot save is not fatal: the next step's checkpoint precedes any input). The
raw capture never leaves `captureRunScreenshot`.

When a run stops at a step, that step gets the page as the run left it, through the same checks, using only the
session that is still attached: no new attach, no focus change, no input. Explicit omissions instead:
`run_cancelled` (the user stopped it; the session refuses further commands), `session_ended` (tab closed,
debugger detached, attach failed, or the extension restarted), `page_unresponsive` (a command timed out). A page
still settling gives `page_changed`, as for any capture. A stop before the first step has no step to attach it to.

Echo redaction (recording and run screenshots, one scanner in `content/measure.ts`): run values are expanded to
the same forms as typed values (the value and each line), and matched in the text of all text nodes joined in
document order, so a value rendered across adjacent elements (`Zeb<b>edi</b>ah`) is covered; whitespace between
words may differ or be missing. The scan keeps its bounds (elements, text nodes, regions, time, and now 2 M joined
characters); exceeding one means no screenshot.

## Verified (automated)

`tests/e2e/replay.spec.ts` (Chromium, deterministic local fixtures):

- order form recorded through the extension, replayed with other values: 6/6 steps verified, trusted events only,
  no value stored; input validation (missing, unexpected, wrong type) and empty values;
- task list (TodoMVC-like, redraws every change): Enter verified by `text_appeared` + `field_cleared`; the first
  task's checkbox found by its task text; identical task values → `ambiguous_target`, nothing checked; Enter not
  verified when only the field clears, when the text appears outside the list, or when something else changes;
- input-dependent navigation: query value, path segment after a server redirect, fragment route; each also against
  a wrong destination (other value, containing value) → `navigation_mismatch`;
- late form then redraw, moving layout, temporary overlay: completed, nothing clicked through the overlay;
- same-name fields told apart by section; click without evidence refused; sensitive and unsupported markers;
  unexpected navigation;
- stop while waiting and mid-run, tab closed, debugger detached, worker stopped (interrupted, debugger released,
  nothing repeated);
- side panel: form, live progress, stop, history after reload, reopen, delete;
- run screenshots: an echoed run value covered (pixel check), also when rendered across three adjacent elements,
  WebP, no value or raw data stored; the step a run stops at is captured (refused already-correct checkbox) or
  explicitly omitted (`run_cancelled`, `session_ended`); a debugger detached during the screenshot of a passed
  step leaves it passed;
- source-review regressions: a fixed query value that differs (`status=open` vs `closed`) → `navigation_mismatch`;
  an already-checked box is not clicked and passes only when the page is already at the recorded destination,
  otherwise `precondition_mismatch` with nothing sent.

Unit: template matching, destination display and comparison (Amendment 1 cases), input validation, run schema
and transitions, step planning, recovery ownership, foreground late completion, gestures at the input boundary,
session detach mapping (including a command Chrome dropped as "Detached while handling command."), re-resolution
when Chrome refuses to scroll a target that was redrawn after it was found.

Final gates after the source-review fixes (2026-12-12, Windows, port 47615 free): `pnpm format:check`,
`pnpm typecheck`, `pnpm lint` clean; `pnpm test` 22 files, 238 tests passed; `pnpm test:e2e` 93 passed,
1 skipped (the known M0 background-tab test), 0 failed. Before that (first M2 report): 225 unit tests, 90 browser
tests passed. An earlier full run had two timing-dependent failures (a redraw racing the scroll before input, and a
detach while a command was in flight), both classified as `cdp_command_failed`; both were fixed in the code, not
in the tests, and passed 5/5 repeated before the clean full run.

## Installed-Chrome acceptance (user-run, 2026-12-12)

First round, before the source-review fixes: 12 of 13 scenarios passed; forced service-worker termination during a
run was not verified. Targeted retests after the fixes (recordings with navigation made again), all passed:

1. Wikipedia search recorded again and replayed with a different search term, verified with the new navigation
   evidence (`verifyUrl`).
2. httpbin form recorded again and submitted with changed text inputs and the original radio and checkbox
   selections.
3. TodoMVC with distinct task names: the correct task's checkbox was checked and the recorded filter applied.
4. TodoMVC with identical task names: stopped at the ambiguous checkbox without clicking either candidate or running
   later steps; the stopped step's evidence was as expected.
5. Cancellation: earlier verified steps stayed passed, no later action was sent.
6. Full-size saved run screenshots inspected: text input values covered both in the form and in the echoed JSON
   response; fixed radio and checkbox selections visible, as intended.

Still unverified in installed Chrome: forced service-worker termination during a run (non-blocking). Only these
pages and Chrome on Windows were exercised; this is no claim of compatibility with other sites or browsers.

Procedure used (for repeating it):

1. Build (`pnpm build`), load `dist/extension` unpacked, open the side panel.
2. httpbin form (https://httpbin.org/forms/post): record name, telephone, size, toppings, submit; run with other
   values; confirm the result page shows the new values and the run completed.
3. TodoMVC (https://todomvc.com/examples/react/dist/): record two tasks, check the first, click Active; run with two
   new names (completed, correct task checked); run with two identical names (stops ambiguous, nothing checked).
4. A search site: record a search with Enter; run with another term; confirm `destination confirmed`.
5. During a run: switch to another window (run stops `target_not_foreground` at the next input), press Stop, close
   the tab, dismiss the debugging banner; check each outcome text.
6. Service-worker termination during a long run (chrome://serviceworker-internals → Stop): the run shows
   `Interrupted` and nothing more happens in the tab.
7. Inspect IndexedDB (`show-me-once`: `runs`, `runScreenshots`) and `chrome.storage.session` for the values used.

## Limitations

- Evidence covers values typed in the same document as the click or Enter; text that appears only after a further
  navigation, or in several lists at once, is not recorded, and such steps are refused.
- Same-document navigations between steps are detected only through the per-step origin/path precondition.
- Effects that need more than 10 s after an action are reported `effect_not_verified`.
- A run waits up to 10 s per step for its target; pages slower than that stop with the resolution reason.
- Current-tab runs are not offered (every run opens a new tab).
- The replay helper bundle (`replay-page.js`, about 230 KB with the shared schemas) is evaluated into each new
  document's isolated world.
- Top frame only; shadow DOM, frames and rich-text editors remain markers.
- Worker lifetime during long runs in installed Chrome and Linux/macOS behaviour are unverified.
- Destination verification is exact: a page that adds volatile parameters (timestamps, tracking ids, random
  tokens that are not secret-like) to the destination makes the step stop with `navigation_mismatch`, and one
  whose destination carries a sensitive or secret-like parameter makes the step refused. Both are conservative.
- Echo redaction joins text in document order only: text placed next to each other by CSS (order, positioning,
  generated content), separated by hidden text, or inside shadow roots across a boundary is not joined.
