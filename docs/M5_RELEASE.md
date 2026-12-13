# M5 — Product polish and release

M5 turns the accepted M0–M4 implementation into the submission. Checkpoints: M5.1 UX polish (this document so
far), M5.2 installation and CI, M5.3 hosting and samples, M5.4 final acceptance and release, M5.5 submission
materials. No recording, export or run format, bridge protocol, replay behaviour or target resolution changed in
M5.1.

## M5.1 — UX polish

### Changes

- Typography: Chrome gives extension pages `body { font-size: 75% }`, which made panel text 9.75 px. The panel and
  the viewer now set their font on `html, body` and share one type scale (11/12/13/15/17 px), colour tokens, button
  sizes (32–36 px) and a visible `:focus-visible` ring.
- Hierarchy: a full-width primary **Record** button and **Run** button; Completed is a success banner, Stopped an
  error banner, Cancelled and Interrupted warning banners; a progress bar and "Step N of M" while running; run
  history entries read "Name · Status" with "N of M steps passed · date".
- Wording (`packages/shared/src/wording.ts`, shared by panel and viewer): "Fill in “Customer name”" when the input is
  named after its field, otherwise "Type ‹Input› into “Field”"; "Click the “Submit order” button"; "Choose “Medium”";
  "Check the checkbox for ‹New todo›" or "an unlabeled checkbox" instead of "Check unnamed". Inputs are always ‹…›,
  page elements “…”; no `{{in_…}}` reference, value or template identifier is shown. Plurals are correct.
- Input labels: a new recording's default input label drops trailing `:`, `*` and spaces ("Customer name:" →
  "Customer name"). Only the label for people changes; the target fingerprint, its accessible name and
  verification are unchanged. Stored labels are shown the same way.
- Screenshots: a focused view zooms to the step's element using the existing sanitized image and highlight geometry
  (`focusRegion`, `focusLayout` in `packages/shared/src/highlight.ts`); one toggle switches to the full screenshot.
  The region always contains the whole highlight and is clamped to the image, so cropping cannot hide or shift the
  outlined element. Without a highlight the full screenshot is shown with the existing explanation. Recorded and
  run evidence are tagged ("Recorded" / "Run", "Recorded evidence" / "Run evidence"); run frames have an accent
  border. The viewer keeps the zoom/full choice across steps.
- Viewer layout: the header stays on one line on narrow screens (product name and mark only below 640 px); long
  file names and URLs are truncated with the full text in a tooltip.
- Agent access: a status dot and "Connected · N tools", the **Allow agent runs** switch, **Show setup command**, and
  **Reset pairing…** visible without opening the setup command. Reset keeps its confirmation and never shows the
  token.
- Icons: an extension icon (16/32/48/128 px) and the viewer favicon share one mark.

### Follow-up observations (2026-12-13)

| Observation                                                            | Finding                                                                                                                                      | Change                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "2 stored recordings could not be read and are not shown."             | Not a compatibility regression; see below                                                                                                    | None: the warning, validation and stored data are unchanged                                                                                                                                                                                                         |
| "Verified: checkbox state confirmed" for a radio button                | The run records the generic `checked` verification; the recording's `check` action already says `radio` or `checkbox` and the recorded state | `verificationPhrase(kind, action)` in `wording.ts`: radio → "option chosen", checkbox → "checkbox checked" / "checkbox unchecked"; generic fallback "selection state confirmed". Panel and viewer use it. No schema or executor change                              |
| "Run deleted." stayed visible during later runs and recording review   | Run and recording notices were only replaced by the next notice of the same channel                                                          | Confirmation notices are cleared when the user sends a command (record, run, save, stop, delete, …), opens or leaves a recording or run, and when a run starts (also an agent's run). Error notices stay until dismissed (`clearSuccessNotices` in `use-worker.ts`) |
| Chrome autofill offered a saved personal email address while recording | Chrome's own autofill, outside the extension                                                                                                 | Documented: final acceptance, samples and the demo use a clean profile (below). No workaround in the extension                                                                                                                                                      |

#### Unreadable stored recordings

The library counts stored records that fail `parseRecording` (strict schema, version 1) and never shows them
(M1, validation of stored records). Findings:

- Since the first commit of the recording schema (`440b4c9`, 2026-12-12) its changes only added optional fields
  (`verifyUrl`, `textAppeared`, `fieldCleared`, text scopes) and new omission and stop reasons (`f487dc5`). A record
  written by any committed build therefore still validates. Checked by running the M1-era (`440b4c9`) and M2-era
  (`0baf27d`) schema test files unchanged against the current schema: 8 of 8 passed each.
- M5.1 changed no validation: `recording.ts`, `sanitize.ts` and `storage/db.ts` are unchanged; the label clean-up
  applies only when a new recording is created.
- Before that commit, M1 was developed and accepted in installed Chrome on 2026-12-11 with intermediate builds. The
  privacy corrections that followed (ADR-013, ADR-014) changed what a recording stores; for example navigation
  evidence gained the required `inputDependent` flag. The strict schema rejects records from those builds that
  lack such fields, e.g. any 2026-12-11 recording with a navigation step (form submissions, logins, searches).

Conclusion: the two records are almost certainly obsolete development recordings from before the M1 commit. This is
inferred from the repository history; it was not confirmed by inspecting the Chrome profile, which was not read. To
confirm it without changing anything, open DevTools on the side panel and run this read-only listing; it prints
dates and counts only, no names or page text:

```js
const db = await new Promise((ok, no) => {
  const r = indexedDB.open("show-me-once");
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const all = await new Promise((ok, no) => {
  const q = db.transaction("recordings").objectStore("recordings").getAll();
  q.onsuccess = () => ok(q.result);
  q.onerror = () => no(q.error);
});
db.close();
console.table(
  all.map((r) => ({
    createdAt: r?.createdAt,
    steps: r?.steps?.length,
    navigationWithoutInputDependent: (r?.steps ?? []).filter(
      (s) =>
        s?.effects?.navigation && !("inputDependent" in s.effects.navigation),
    ).length,
  })),
);
```

Expected: two entries created before 2026-12-12 that do not appear in the library. They can be removed only by
deleting the extension's data (or reinstalling it); the panel offers no deletion for records it cannot read, by
design. Release builds are installed fresh, so evaluators do not see this warning.

### Clean Chrome profile for final acceptance, samples and the demo

Chrome's own autofill can offer saved personal data (an email address appeared during manual testing). The
extension neither reads nor records autofill suggestions, but a suggestion can be visible on screen or, if
accepted, become a typed value. Final acceptance (M5.4), the sample exports (M5.3) and the demo recording therefore
use a new, clean Chrome profile: not signed in, sync off, no saved addresses, payment methods or passwords, and no
other extensions; fictional input values only. Chrome settings are not changed by the project, and the extension has no
autofill workaround.

### Validation

Full-suite evidence for the M5.1 tree (2026-12-13, before the follow-up changes): `pnpm build`,
`pnpm format:check`, `pnpm typecheck`, `pnpm lint` pass; `pnpm test` 335 passed (30 files); `pnpm test:e2e`
99 passed, 1 skipped (the known headless background-tab skip), 0 failed. Rendered review: side panel at 360 and
420 px, viewer at 390, 768 and 1440 px (empty library, saved recording with inputs, active recording, active,
completed and stopped runs, MCP connected and disconnected, agent runs off, viewer recording and run evidence,
invalid file).

Final automated evidence (M5.1 tree with the follow-up corrections, 2026-12-13): `pnpm build`,
`pnpm format:check`, `pnpm typecheck` and `pnpm lint` pass; `pnpm test` 338 passed (30 files; 3 new); browser
suite 99 passed, 1 skipped (the known headless background-tab skip), 0 failed (`pnpm build` followed by
`pnpm exec playwright test`, the two parts of `pnpm test:e2e`).

Commits: M5.1 is split into commits along its dependency boundaries; each commit's tree was checked before it
was committed (typecheck, lint, format check and unit tests, plus the build and the browser specs it affects). The
final tree is byte-identical to the one the full suite ran on.

New regression tests: `wording.test.ts` "verificationPhrase" (radio, checkbox both directions, generic fallback);
`replay.spec.ts` side-panel run test asserts "Verified: option chosen" and "Verified: checkbox checked", no
"checkbox state confirmed", and that "Run deleted." is gone after opening another run.

Manual (installed Chrome, performed by the user on 2026-12-13, reported; all passed): live progress bar and step
updates; cancellation at step 2 kept the first verified step and prevented later actions and the form submission;
pairing reset confirmation reachable without revealing the token; keyboard focus indicators; the viewer's
screenshot choice persists across steps; new input labels have no trailing colon; completed, stopped, cancelled,
empty and invalid-file states; the viewer at 390 px; screenshot zoom, full view and evidence labels; MCP connection
and disconnection. The follow-up radio wording and notice-clearing corrections are verified automatically only, not
manually in installed Chrome.

### Limitations

- The unreadable-record explanation is inferred from repository history, not confirmed in the Chrome profile; the
  optional read-only listing above can confirm it.
- The brand mark is duplicated in `apps/extension/src/panel/brand.tsx` and `apps/viewer/src/brand.tsx` (two small
  inline SVGs; the apps share no UI package).
