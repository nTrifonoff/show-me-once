# M1 — Production recording

The user opens the side panel, records a task in one explicitly selected tab, reviews the captured steps and
inputs, names the recording and saves it locally. Saved recordings can be reopened and deleted. Replay (M2),
recording MCP tools (M3) and export/viewer (M4) are not part of M1.

## Using it

1. `pnpm install`, `pnpm build`; `chrome://extensions` → Developer mode → **Load unpacked** → `dist/extension`.
2. Go to the page where the task starts and click the toolbar icon: the side panel opens.
3. **Record this tab.** The recording is bound to that tab. Interactions in other tabs are never recorded.
   A tab or window the page opens (link with `target=_blank`, `window.open`, "open in new tab") becomes a
   "new tab" marker and is not followed; a tab you open yourself (Ctrl+T) is ignored.
4. Do the task. The steps appear in the panel as they are captured. If the recorded tab is not in front, the
   panel says so; steps are still recorded, but without screenshots.
5. **Stop** → review: name the recording, rename the inputs if needed (labels only, never values), **Save**, or
   **Discard**. Steps cannot be edited or removed in M1.
6. The library lists saved recordings; open one to see its inputs and steps, or delete it.

The toolbar icon now opens the side panel. The M0/M0b spike page is reached with **Developer: CDP spike page**
at the bottom of the panel (bound to the panel window's active tab).

## Data flow

```
page (content script, isolated world)          service worker                          side panel
trusted DOM events ──► semantic events ──seq──► screen typed values ─► session reducer ──state──► React UI
typed values (ordinary fields) ── memory ─────► typed-value store (memory only, never checkpointed)
measurement for a screenshot ─────────────────► capture + check + redact ──► IndexedDB (sanitized only)
                                                 chrome.storage.session checkpoint (no values, no images)
```

- `apps/extension/src/content/recorder.ts`: listens to trusted events, turns them into semantic steps; keeps typed
  values in memory (see "Typed values"). `content/measure.ts`: the regions a screenshot must cover.
- `apps/extension/src/recording/state.ts`: pure session reducer (ordering, consolidation, inputs, markers,
  navigation). `session.ts`: lifecycle, listeners, run-gate, checkpoint. `screenshot.ts`: capture pipeline.
- `apps/extension/src/storage/db.ts`: IndexedDB (`recordings`, `screenshots`); validates on read and write.
- `packages/shared`: the versioned recording contract and the sanitizers (`RECORDING_SCHEMA.md`).
- Recording holds the same run gate as replay and agent runs, so they exclude each other.

## Lifecycle

`idle → recording → review → idle` (save or discard). Recording ends with a reason: `stopped` (user), `tab_closed`,
`interrupted`, or `privacy_stop` (what came next could not be screened for something typed; see "Typed values"). Starting is refused (typed notice) if another recording or a run is active, or if the page cannot
host a content script (chrome://, the Web Store, PDF viewer, non-http(s) pages).

Continuity and ordering:

- Every content message carries the recording session id, Chrome's `documentId` and a per-document sequence
  number. The reducer applies only the next number of the current document; duplicates and stale messages
  (earlier documents, other sessions) are dropped, a gap ends the recording as `interrupted`.
- All processing in the worker runs through one serialized queue; the checkpoint is written after every change
  to `chrome.storage.session` (memory only).
- While recording (and only then: started with the recording, cleared when it ends for any reason), the worker
  calls a trivial extension API every 20 s. Without it Chrome stops an idle worker after about 30 s, and a user
  pausing on a page would lose the typed values held in memory, ending the recording as interrupted.
- After a service-worker restart the checkpoint is restored and recording continues only if nothing was typed yet
  (the typed values lived in the old worker's memory, so later pages could no longer be screened), the gate can be
  held again and the next message continues the sequence. Otherwise, or if the page reports a message that could
  not be delivered, the draft ends as `interrupted` and is kept for review. Nothing is reconstructed or guessed.
- Navigation: a document announced by the recorded page as caused by a step (link activation, form submission,
  Navigation API source element) is attached to that step as evidence, with `inputDependent` set when the
  destination contained a typed value. A navigation without evidence becomes a `navigate` step to its URL, or an
  `unsafe_navigation_url` marker when the URL cannot be stored safely or depends on a typed value (including a
  page's own early script redirect, which happens before the recorder is ready).
  Back/forward and restored pages become `history_navigation` markers. Causality is structural, never inferred from
  timing.

## Capture rules

| Interaction | Recorded as |
|---|---|
| Click on a button, link, labelled control or element with an interactive role | `click` |
| Typing in text, search, email, url, tel, number inputs and textareas | one `fill` per editing session, referencing an input |
| Native single `<select>` | `select` with option label and index (diagnostic) |
| Checkbox, radio (incl. clicks on their labels) | `check` with the resulting state |
| Enter in a single-line field | `press` Enter; the implicit submit click is not recorded |
| Navigation between documents and SPA route changes | evidence on the causing step, or `navigate` |

Duplicates: a click that only focuses or toggles a control already recorded by `input`/`change` is not recorded;
typing continues the open `fill` only when the worker sees the same field (per-document element identity) as the
last step. Two fields with identical fingerprints are never merged, and A → B → A editing produces three fills.

Unsupported, kept as markers (replay will stop there): sensitive fields, iframes/frames, shadow DOM, rich text
(contenteditable), file inputs, date/time/range/color controls, multi-select, double-click, new tab, back/forward,
pages where the recorder cannot run, URLs that cannot be stored safely, Escape/arrow keys in widgets. A sensitive
marker carries no label, fingerprint or screenshot.

Verification evidence (cheap, observed during recording): navigation (document or same-document, display URL),
target removed, and changes of `aria-expanded`, `aria-pressed`, `aria-selected`, `aria-checked`, `open` on the target
within 500 ms, unless another interaction happens first. It is evidence for M2, not proof of success; M2 must stop
when an effect cannot be verified.

## Inputs

Every recorded text field becomes an input: a stable id (`in_…`), a unique snake_case name derived from the
field's label (`customer_name`, `name_2`), a human label and `multiline`/`maxLength` hints. Identical labels are
disambiguated by their section ("Name (Billing)"). **No typed value is stored**, not even as an example: the value
of each input is supplied when the recording is replayed (M2 run form, M3 tool arguments).

## Typed values

Typed text often comes back: a results page says "PrivateProjectZebra7291 does not exist", a to-do list shows the
item, a URL becomes `/wiki/Nikola_Tesla`, a button is named "Delete Buy milk". Typed values are therefore kept **in
memory only** while recording and used to keep them out of everything persisted:

- Ordinary text fields, and values entered in controls the recorder does not replay (date, time, range, color,
  rich-text editors, chosen file names; replay stops at their marker, but the value can still be echoed): the
  page keeps the latest value and sends it to the worker's memory (`recorder/value`). The worker gives earlier
  values to each new document of the recording (hello reply). Neither copy is ever written to `chrome.storage`,
  IndexedDB, a recording, the panel or a log; the worker drops them when recording ends for any reason, the page
  when it stops recording.
- Sensitive fields: the value stays in the page that has the field. Within that page it is screened out of
  screenshots and of every event before it is sent (as `[typed]`); a navigation URL containing it is not sent, and
  if the page's own URL comes to contain it the page stops the recording (`privacy_stop`) instead of sending.
- Screenshots cover page text that contains any known value: case-insensitive substrings for values of 3+
  characters, whole tokens (letter/digit boundaries) for shorter ones, also each line of a multi-line value.
- The worker screens every string of every event before it reaches state: accessible names, attributes, form,
  landmark, section and container context, selectors, option and marker labels, page and destination URLs
  (path segments, query values, fragments; compared decoded with spaces, `_`, `+`, `-` equivalent). A value is
  replaced by `{{in_…}}` when it belongs to exactly one input, otherwise by `[typed]`. Page text can never forge a
  reference. Structural fields (tag, role, type, enum values) are not rewritten.
- After a sensitive value was typed, the recording ends with `privacy_stop` as soon as **another document**
  announces itself, before the worker reads anything from it (URL, names, screenshots): it could not be checked for
  a value the worker never received, and replay stops at the sensitive marker anyway. The marker and every step
  up to the navigation are kept. Steps on the same page continue, with screenshots.
- Bounds: 200 values, 20,000 characters per value, 200,000 in total. Beyond them the recording ends with
  `privacy_stop`; after a worker restart with inputs, or when a screened event no longer validates, it ends as
  `interrupted`. Values are never dropped to make room.

## Element identity (fingerprint v1)

Tag, type, role, a simplified accessible name with its source, stable attributes (id, name, test ids only when they
do not look generated; display href; placeholder; autocomplete), and context: form, landmark, nearest section
heading/legend and container label. Plus diagnostic `selector` and `evidence` (`sameRoleName`,
`sameRoleNameContext` counts and `ordinal`), all secret-screened.

For M2: candidates are matched on identity (role + name + stable attributes) and narrowed by context, with each
`{{in_…}}` replaced by the run's value for that input. `[typed]` matches nothing: such text is weaker evidence,
and if the rest does not single out one candidate the step stops as ambiguous. If more than one candidate
remains, the step stops as ambiguous. Ordinal position, an unchanged candidate count, coordinates or
a unique CSS selector are never sufficient on their own. The panel flags steps whose target was not unique when
recorded.

## Screenshots

See SECURITY.md for guarantees and limits. Each captured step has a WebP of the visible viewport (≤ 1280 px wide,
≤ 600 KB) with a highlight rectangle in viewport coordinates. Opaque boxes cover all editable fields, sensitive
and masked elements, frames, canvas, video, images ≥ 32 px, secret-like text and page text that repeats a value
typed earlier in the recording (see "Typed values"). Regions are measured only once two consecutive animation frames measure the same
(the measured layout has been painted); a page that does not settle before the next step or a page load gets
`superseded`. Until the worker's re-measure after the capture, the page measures every frame; any difference
gives `page_changed`. Any failed check gives an explicit omission reason instead of an image.

## Verified (automated)

`tests/e2e/recording.spec.ts` (Chromium, extension loaded, trusted Playwright input):

- fills, select, checkbox, radio and a navigating GET submit; no typed value anywhere in the state or checkpoint;
- consolidation, A-B-A editing, identical labels; Enter with implicit submit;
- sensitive fields as metadata-free markers; rerender, toggle and target-removal evidence; unsupported markers;
- mutual exclusion with runs; tab closure; unrecordable page; `target=_blank` and `window.open` tabs become
  markers; a tab created by the browser with the recorded tab as opener does not;
- typed-value privacy with canaries: a value echoed on the next page is covered in its screenshot (pixel
  check) and appears in the button name only as `{{in_…}}`; a value in the URL path (server redirect to
  `/article/<value>`) becomes `/article/{{in_…}}` with `inputDependent: true`; a to-do item and a 2-character
  value appear in checkbox container context only as references and are covered in screenshots; none of the
  canaries is in the panel state, the checkpoint or IndexedDB after saving;
- a value too long to track ends with `privacy_stop`, a worker restart after typing with `interrupted`; after a
  password was typed, the same page still gets screenshots and the recording stops (`privacy_stop`) when the next
  page loads; a GET login whose next page repeats the password in its URL, text and a button name leaves no trace
  of it in state, checkpoint or IndexedDB; a range value repeated in a button name is stored as `[typed]`;
- side panel: record, review, name, save, reload, reopen; discard and delete remove recordings and screenshots;
  malformed and unknown-version stored records are counted, not shown;
- pixel checks: password, one-time code, card, masked field, secret text and typed-value echo are covered;
  `rate_limited` and `tab_not_visible` omissions; on a page whose layout keeps moving, either an explicit
  omission or a capture with nothing sensitive uncovered; no image data in state or checkpoint;
- service-worker stop during recording (CDP `ServiceWorker.stopAllWorkers`): the draft survives and the next
  interaction continues the sequence.

Unit: schema, sanitizer and typed-value tests (`packages/shared`: matching, short tokens, references, forged
references, clipping, URL paths/queries/fragments), session reducer (`recording/state.test.ts`).

## Installed-Chrome evidence (user-run)

Final acceptance, 2026-12-12 (after the privacy corrections; all passed):

1. Wikipedia search for `PrivateProjectZebra7291`: the term on the results page is covered in the screenshot.
2. Wikipedia search for Nikola Tesla: the destination shows the input reference instead of the term.
3. Ctrl+T during recording: no marker; exactly the two expected actions.
4. Multiple Windows test page: a click step followed by an explicit new-tab marker.
5. Login with a fake password: username recorded, password a sensitive marker with no screenshot, Login captured on
   the original page, recording stopped at the next document with the privacy warning.
6. httpbin form: four actions, two parameters, four sanitized screenshots.
7. TodoMVC: exactly six ordered actions, the checkbox at step five.

Not verified: installed-Chrome service-worker termination (the worker could not be confirmed stopped); the final
persistence boundaries were not inspected manually in DevTools; the encoded input reference in navigation
metadata is shown as raw `{{in_…}}`/encoded text (UI polish deferred, as are screenshot readability, typography
and action wording).

Earlier acceptance, 2026-12-11:

Passed: httpbin form (7 actions, 4 inputs, screenshots, persistence); native dropdown (2 selects); password
(marker, no parameter or screenshot); tab closure (partial recording kept); unsupported Chrome pages (refused);
TodoMVC retest (6 ordered actions including the checkbox). Failed, fixed since: a Wikipedia search term visible
in a later page's screenshot, and Ctrl+T recorded as a new tab. Not tested: worker termination.

TodoMVC and M2: the to-do checkbox's container context is the item text, which is typed text. It is now stored as
`{{in_…}}` of the input that created the item, so M2 can tell two to-do checkboxes apart by substituting the run's
values. If a run supplies the same value for both items, the candidates are indistinguishable and the step must stop
as ambiguous.

## Installed-Chrome acceptance procedure

Use only fake data. Load or reload `dist/extension`. For each scenario: record, stop, review, save, reopen.
Afterwards open DevTools on the side panel → Application → IndexedDB → `show-me-once` and confirm that no value you
typed appears in `recordings`, and look at the screenshots in the panel.

| # | Site / action | Expected |
|---|---|---|
| 1 | `https://httpbin.org/forms/post`: name, telephone, email, size, toppings, delivery time, comments, Submit | fills become inputs; radio/checkbox steps; time → unsupported marker; Submit step shows document navigation |
| 2 | `https://demo.playwright.dev/todomvc`: type two todos with Enter, complete one | fill + press per todo; todo texts covered in screenshots |
| 3 | `https://the-internet.herokuapp.com/login`: type a username and the public demo password, click Login | username input; password as "Sensitive field (not recorded)" with no screenshot; navigation evidence |
| 4 | `https://en.wikipedia.org`: search `PrivateProjectZebra7291` with Enter, wait for the results page, click Search again; then a second recording searching `Nikola Tesla` and clicking a link in the article | on the results page the sentence with the term is covered; step texts show the input label instead of the term; the article URL shows as `/wiki/{{in_…}}`; IndexedDB contains neither term |
| 4b | httpbin: type a customer name, press Ctrl+T, open example.com, close that tab, back to httpbin, choose Large | exactly "Type … into Customer name" and "Choose Large"; no new-tab marker |
| 4c | the-internet login: type username and password, click Login, then click on the next page | recording ends when the next page loads: review says it stopped to protect what you typed; steps are the username fill, "Sensitive field (not recorded)" and the Login click; nothing from the next page |
| 4d | httpbin form: choose a delivery time, then continue with comments and Submit | time → unsupported marker as before; the rest of the form is recorded as before |
| 5 | While recording, switch to another tab, interact there, come back | other tab not recorded; panel warns; steps made while away have no screenshot |
| 6 | While recording, before typing anything, `chrome://serviceworker-internals` → find the extension's worker → **Stop** (it shows STOPPED), then click on the page; repeat after typing into a field | without typing: recording continues; after typing: it ends as interrupted ("typed values could no longer be kept out of later pages") |
| 7 | Close the recorded tab while recording | review says the recorded tab was closed and earlier steps were kept |
| 8 | Try to record on `chrome://extensions` | refused with a notice |

## Limitations

- Top frame only; iframes, shadow DOM and rich-text editors are markers.
- The accessible name is a simplified computation, not the full specification.
- Only literal echoes are recognized (case-insensitive; URL parts also with `_ + -` for spaces). Truncated,
  reformatted ("1,000"), translated or otherwise transformed echoes are not; values typed into date, time, range or
  color controls and rich-text editors are not tracked. Short values are matched as whole tokens, which can also
  replace unrelated tokens in names (weaker evidence for M2, never a leak).
- A sensitive value never leaves its page, so a recording cannot continue past a page change after one was typed
  (`privacy_stop`). Workflows that log in first must be recorded starting after the login.
- Values of unsupported controls are tracked as entered (`2026-12-12`, `51`, `#ff0000`); a page showing them
  differently ("Dec 12") is not recognized.
- Screenshots are taken only while the recorded tab is in front of a focused window.
- Service-worker restart was tested in Playwright, where automation can keep the worker alive differently from a
  real browser; scenario 6 covers it manually.
- `webNavigation` adds Chrome's "Read your browsing history" install warning (see SECURITY.md).
- Recordings cannot be edited; a marker cannot be removed.
