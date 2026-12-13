# M5 — Product polish and release

M5 turns the accepted M0–M4 implementation into the submission. Checkpoints: M5.1 UX polish, M5.2 installation
and CI, M5.3 hosting and samples (this document, last section), M5.4 final acceptance and release, M5.5 submission
materials. No recording, export or run format, bridge protocol, replay behaviour or target resolution changed in
M5.1 or M5.2.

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

## M5.2 — Distribution, installation and CI

An evaluator installs Show Me Once from one ZIP with Chrome, Node.js 22 and an MCP client: no source checkout,
pnpm or package installation. Decisions: ADR-024. Instructions for evaluators: [INSTALL.md](INSTALL.md) (also in the
ZIP). No recording, run, export or bridge format, replay behaviour, permission or privacy rule changed.

### What changed

- **Standalone MCP server.** `vite.mcp.config.ts` bundles every runtime dependency (`ssr.noExternal`) into
  `dist/mcp-server/index.mjs` (ES module; `.mjs` needs no `package.json`). Bundled: `@modelcontextprotocol/sdk`,
  ajv, ajv-formats, fast-deep-equal, fast-uri, json-schema-traverse, ws, zod-to-json-schema, zod; the SDK's HTTP
  dependencies (express, hono, …) are never reached and not included. ws's optional native add-ons are build-time
  stubs that throw inside ws's own try/catch (JavaScript fallback). The server's version comes from the root
  `package.json` (`__APP_VERSION__`) instead of a literal. Source, SDK use, stdio, bridge and tools are unchanged.
- **Production and spike builds.** `pnpm build` builds the production extension (`dist/extension`: side panel,
  worker, content script, replay page, icons). The spike page's handlers moved from `background.ts` unchanged into
  `spike/worker.ts`; the spike build (`pnpm build:spike`, `dist/extension-spike`) uses the worker entry
  `spike/background.ts`, which imports the production worker and registers them. The production bundles contain no
  spike page, handlers, M0 scenarios, M0 executor (`cdp/run.ts`) or diagnostics; the build fails if they do.
- **Tests.** Product browser specs run on the production build, with the side panel page as the harness's port page
  (the panel sends commands only on clicks). `cdp-spike.spec.ts` runs on the spike build. The M1 test "recording and
  runs exclude each other" used the spike page's `run`/`cancel` messages, which the production worker no longer has
  (`sendMessage` resolved `undefined`): it now checks the production path (a side-panel `run_start` refused `busy`
  while recording, besides the second start and the tab closure), and the spike-message check moved to a test that
  states it runs on the spike build.
- **Notices.** `scripts/bundle-report.ts` (Vite plugin) records the packages actually rendered into each production
  bundle (modules tree-shaken to nothing do not count), refuses licenses other than MIT, ISC, BSD-2/3-Clause and
  Apache-2.0 and refuses development or test modules. `pnpm package` writes each artifact's
  `THIRD_PARTY_NOTICES.txt` with every package's LICENSE/LICENCE/COPYING/NOTICE files in full and fails for a
  package without one.
- **Packaging.** `pnpm package` (after `pnpm build`) checks that the root, workspace and manifest versions agree
  (0.1.0), stages `dist/package/show-me-once-<version>/` and checks it (`scripts/distribution.ts`): an exact file
  allowlist; no source map reference, spike or fixture marker, pairing token, real extension id in a setup command,
  local user path (Windows, MSYS and Unix forms), this machine's home or repository path or the git user's name and
  e-mail. Then it writes `dist/package/show-me-once-<version>.zip` with fflate 0.8.4 (new pinned dev dependency,
  MIT, no dependencies): sorted entries and fixed timestamps; two packagings of the same build gave the same
  SHA-256. A planted source map, token and home path (`C:\…`, `C:/…` and Git Bash `/c/…` forms) made it fail.
- **Setup command.** The side panel's command names `"$PWD/mcp-server/index.mjs"` and its text says to run it in the
  folder that contains `mcp-server` (the extracted folder; in a source checkout, `dist`) and to start Claude Code
  there. A registration made before M5.2 names `dist/mcp-server/index.js`, which no longer exists: remove it and add
  the new command (INSTALL.md).
- **CI.** `.github/workflows/ci.yml`: Windows (`windows-2025`), Node.js 22.24.0, pnpm from `packageManager`, frozen
  lockfile, format, typecheck, lint, unit tests, production and spike builds, packaging, Playwright Chromium, the
  browser suite, and the ZIP as a 14-day artifact. `contents: read` only, actions pinned to commit SHAs
  (checkout v7.0.1, pnpm/action-setup v6.1.1, setup-node v7.2.0, upload-artifact v7.0.2), 45-minute timeout,
  superseded runs cancelled. No release, tag, publishing or deployment.

### Distribution

> Layout and figures as of M5.2 (version 0.1.0, 16 files). The M5.2 follow-up added the screenshot preview page and
> the version is now 1.0.0: the accepted package is `show-me-once-1.0.0.zip` with 20 files (see "M5.4").

```
show-me-once-0.1.0.zip
└─ show-me-once-0.1.0/
   ├─ INSTALL.md
   ├─ extension/   manifest.json, background.js, content.js, replay-page.js, sidepanel.html,
   │               assets/{messages.js, sidepanel.js, sidepanel.css}, icons/icon-{16,32,48,128}.png,
   │               THIRD_PARTY_NOTICES.txt
   └─ mcp-server/  index.mjs, THIRD_PARTY_NOTICES.txt
```

`show-me-once-0.1.0.zip`: 571.9 KiB, 16 files; `mcp-server/index.mjs`: 915,230 bytes (893.8 KiB, unminified, no
source map). SHA-256 of the archive from the final tree:
`5442341d85e7eb87455004717d577f860ad2f5da706fc7a808d732f81d4e0162`, identical when built from a fresh copy.

### Evidence (automated, 2026-12-13)

- In the repository: `pnpm format:check`, `pnpm typecheck`, `pnpm lint` pass; `pnpm test` 348 passed (31 files;
  10 new in `scripts/distribution.test.ts`); `pnpm test:e2e` (production build, spike build, package, browser suite)
  103 passed, 1 skipped (the known headless background-tab skip, `cdp-spike.spec.ts:788`), 0 failed.
- Workflow-equivalent, locally: the files a commit would contain (`git ls-files -co --exclude-standard`) copied to a
  new folder, then every workflow step in order: `pnpm install --frozen-lockfile`, format, typecheck, lint, unit
  tests (348 passed), `pnpm build`, `pnpm build:spike`, `pnpm package` (same SHA-256), `playwright install
chromium`, browser suite (103 passed, 1 skipped). **This is not a GitHub Actions run**: the workflow has not run on
  GitHub (that needs a push).
- After these runs the Vite configs' import of `scripts/bundle-report` gained its `.ts` extension (Vite warned that
  its future native config loader needs it); every built file, the spike build and the ZIP were byte-identical
  before and after, and format, typecheck, lint and unit tests were run again.
- `tests/e2e/distribution.spec.ts`: Expand-Archive into `%TEMP%\smo dist …` (no `node_modules` or `package.json`
  above it), every extracted file byte-equal to the checked staging folder, the packaged server byte-equal to the one
  the MCP regression suite runs (cancellation, disconnects, busy, pairing reset: `mcp-tools.spec.ts`), manifest
  version and permissions unchanged; handshake over stdio with only JSON-RPC on stdout, `serverInfo` 0.1.0,
  `tools.listChanged`, the bridge listening with a fictional pairing, exit 0 when stdin closes, and only Node
  built-ins requested at run time (resolve hooks; observed: buffer, crypto, events, http, https, net, node:crypto,
  node:module, node:process, querystring, stream, tls, url, util, zlib; never bufferutil or utf-8-validate); the
  evaluator flow with the extracted extension and server (setup command parsed from the real side panel, its path
  resolved in the extracted folder, "Connected · 0 tools", a saved recording offered with a list-change
  notification, `agent_runs_off` before consent, the switch turned on in the panel, `completed` 6 of 6 without
  `saved: false` and without the values in the result, "Place order · Completed" in the panel's history after a
  reload, the token absent from the server's stderr).
- Packaging negative controls (manual, then reverted): a planted source map and a 43-character token in
  `content.js` made `pnpm package` fail; so did the home folder in Windows, forward-slash and Git Bash forms (the
  Git Bash form was missed by the first pattern and is now covered and unit-tested).

### Setup command (Claude Code 2.1.332, separate test configuration)

Run with `CLAUDE_CONFIG_DIR` pointing to a new empty folder (checked first: the user's registration is not visible
there; the user's configuration was not changed), fictional id and token (with `-` and `_`), from an extracted copy
in a folder with spaces. The command text was the side panel's, literally:

| Shell                                   | Stored argument                                                                                   | Health check                  | Notes                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------- | ---------------------------------------------------- |
| Windows PowerShell 5.1                  | `C:\…\m52 evidence\Extracted Copy\show-me-once-0.1.0/mcp-server/index.mjs` (one argument)         | Connected                     | `claude mcp remove show-me-once` worked              |
| Git Bash                                | `C:/…/m52 evidence/Extracted Copy/show-me-once-0.1.0/mcp-server/index.mjs` (MSYS converts `/c/…`) | Connected                     | remove worked                                        |
| cmd.exe (`"%CD%\mcp-server\index.mjs"`) | `C:\…\show-me-once-0.1.0\mcp-server\index.mjs`                                                    | —                             | stored id and token byte-identical to the input      |
| PowerShell, `--scope user`              | as above, user config                                                                             | Connected from another folder | `claude mcp remove --scope user show-me-once` worked |

The project-local entry was not offered from another folder (as INSTALL.md says). PowerShell 7 is not installed and
was not tested. One read of the user's own configuration (`claude mcp get show-me-once` without the test folder,
exit code only) let Claude Code rewrite its own `~/.claude.json` (same size, with its usual backup); a later
identical read once reported the server as missing, then found it again (unexplained, transient); the entry was
confirmed present by reading the file's keys only.

### Manual acceptance (installed Chrome, user-run 2026-12-13): passed

Performed by the user with the ZIP above (before the follow-up below):

- Extracted to `C:\SMO Acceptance\show-me-once-0.1.0` and loaded in a new Chrome profile: empty library, no
  unreadable-recording warning, no extension errors.
- The side panel's PowerShell setup command, copied and run as is, succeeded; Claude Code started in the extracted
  folder connected without installing anything.
- Recorded "Wikipedia Search" (searching Isaac Newton): two steps, one input; offered as one MCP tool.
- Claude's first call omitted the required argument and was rejected; a valid call (Albert Einstein) was rejected
  because agent runs were off, and nothing ran.
- With agent runs allowed, one call completed both steps; the Albert Einstein article loaded; the panel showed the
  completed run (2 of 2 passed) and its history and screenshots. The second step's run screenshot was omitted
  because the page changed during capture; its destination was verified independently.

Not performed: Claude Desktop (documented in INSTALL.md as untested).

### Follow-up (2026-12-13)

Four observations from the manual acceptance.

**1. Preflight warning before the run.** The run form showed "The run will stop before step 2: This step's result
cannot be checked with what was recorded, so it was not performed.", yet the agent's run completed with the
destination verified. Cause: the warning is computed by `firstRefusal` (`replay/plan.ts`) from the values currently
in the run form, which are empty until typed. The executor plans each step with the same `planStep`. An Enter
step whose recorded destination contains the input can be verified only when that input has a non-empty value that
no other input shares (`destinationVerifiable`). The empty form is therefore refused at step 2; the agent's call
carried "Albert Einstein" and was planned normally. The two cannot disagree for the same values, and the agent's
call does not use the panel form. A regression test pins this (`plan.test.ts`: refused while empty, planned with a
value); `replay.spec.ts` already covers the warning disappearing once a value is typed. Not established: the form's
contents when the user saw the warning, and the recorded destination's exact form (the user's recording was not
read). No code change: the warning is correct for the values it is shown with. It does not say that the run
would proceed with a value; changing its wording or hiding it while required inputs are empty is left for review.

**2. Enlarged screenshots.**
- Viewer: "Enlarge", or a click on the screenshot, opens a modal dialog (`<dialog>`, `showModal`). It shows the
  step title, the Run or Recorded evidence label and the whole screenshot fitted to the window at its own
  proportions, with the same outline. Escape or Close closes it and focus returns to Enlarge. The enlarged copy is
  rendered only while the dialog is open, from the same validated Blob.
- Extension: "Enlarge" on a saved recording's step or a run step (and a click on the image) opens
  `preview.html?recording|run=<id>&step=<n>` in a new tab. The address holds only ids (validated: one UUID and a
  step number, no other keys). The page reads the validated record and its stored, already sanitized image from
  IndexedDB, then shows the recording name, the step title, the evidence label and caption, and the screenshot
  fitted to the window. It keeps the outline and the zoom control. Escape or Close closes the tab. A run's preview
  uses only that run's screenshot (passed or stopped steps), never the recorded one. A deleted record or a
  malformed address shows "not available".
- Nothing is recaptured, no image data is in an address, and no permission is added (`chrome.tabs.create` and
  `remove` need none). `preview.html` and its script are in the packaging allowlist and required files.
- Not manually tested by the user yet.

**3. Source checkouts after the change to `index.mjs`.** The README now explains how to replace a registration
that names `dist/mcp-server/index.js`: remove it, then add the panel's command from `dist` or from the repository
root with `dist/` in the path, or with an absolute path. With a temporary Claude configuration (Claude Code
2.1.332, fictional id and token), a local registration made in `dist` or at the repository root was stored under
the git repository root. It was offered at the root, in `dist` and in `apps`, but not
outside the repository. The extracted distribution is not in a git repository, so its registration belongs to that
folder, as INSTALL.md says. The user's own registration was not changed; it still names the removed `index.js`.

**Validation of the follow-up (automated, 2026-12-13).** `pnpm format:check`, `pnpm typecheck`, `pnpm lint` pass;
`pnpm test` 354 passed (32 files; new: 5 in `preview/target.test.ts`, 1 in `plan.test.ts`); `pnpm test:e2e`
(production build, spike build, package, browser suite) 103 passed, 1 skipped (the known `cdp-spike.spec.ts:788`),
0 failed. The preview checks extend existing tests (`export-viewer.spec.ts`: viewer lightbox for recorded and run
evidence, panel preview tabs for a recording and a run, deleted and malformed targets; `distribution.spec.ts`: the
extracted extension opens its run screenshot in the preview page), so the count is unchanged. While fitting the
preview tab to the window, a first version overflowed it by 6 px; the fit now uses a size container instead of a
fixed allowance for the heading.

The new archive: `show-me-once-0.1.0.zip`, 592,002 bytes (578.1 KiB), 20 files. Added: `extension/preview.html`
and `assets/preview.js`, plus the shared chunks `assets/db.js`, `panel.js` and `panel.css`, which the side panel and
the preview page now share (previously all in `sidepanel.js`/`sidepanel.css`). `mcp-server/index.mjs` is unchanged
(915,230 bytes). SHA-256: `a626a0a41043e205ebd9549d1aeb92b055c8b072d708bcc641eb793a9fb74df5`. Extracted with
Expand-Archive and searched: no source maps, spike or fixture markers, tokens, local paths or git identity; the
notices list the same 14 packages.

**4. Production manifest.** Its only host permission is `<all_urls>`, which recording on any site needs. The M0b
fixture permission `http://127.0.0.1:4178/*` was removed in M1 (`585e7f1`) and appears in neither manifest. Every
other permission is used by production code: `debugger` (replay input), `storage`, `alarms`, `scripting` (content
script injection), `sidePanel`, `webNavigation` (navigation tracking), and `captureVisibleTab` through host
access. No change.


### Manual follow-up acceptance (user-run, 2026-12-13)

Performed with the updated extracted distribution in the existing QA Chrome profile (not a new profile):

- The updated extension loaded and kept the existing Wikipedia recording and its completed run.
- A recording screenshot and a run screenshot each opened in the preview tab, fitted to the window without
  distortion, with the correct step title, recording name, evidence label and outline. A step whose screenshot
  was omitted had no Enlarge control.
- Running Wikipedia Search with an empty input stopped safely before step 2 (1 of 2 passed, no Enter sent).
  With "Marie Curie" both steps completed and the correct article opened.
- The completed run exported and opened in the static viewer; Escape closed the lightbox and focus returned to
  Enlarge. The final navigation screenshot was omitted because the page could not be checked for sensitive
  content; the destination was verified independently.
- Not confirmed by hand: opening by clicking the image, the Close buttons, the zoom control in the preview tab,
  keyboard opening, the viewer's As recorded evidence, deleted or malformed preview addresses. These are covered by
  automated tests only.

Two observations, addressed:

**Preflight wording.** The warning now reads "With the current input values, the run will stop before step N:"
followed by the existing reason, so it says it depends on the values in the form. The warning is still shown for
empty inputs. Input requirements and execution are unchanged.

**Focus rings.** Both pages draw focus outlines only for `:focus-visible` (`panel.css`, `viewer.css`), so Chrome
decides when a focused control shows its ring. Measured in the built viewer and preview page, and now asserted in
`export-viewer.spec.ts`:

- Viewer lightbox opened with the mouse: Close is focused without a ring. Closed with the mouse: focus returns to
  Enlarge without a ring.
- Opened with Enter: Close shows the ring. Closed with Escape: Enlarge shows the ring. Escape is keyboard input, so
  the ring the user saw after Escape is the indicator a keyboard user needs. The viewer is correct as it is.
- Preview tab: Close receives the initial focus and shows the ring. The tab is a new document that has seen no
  pointer input, so Chrome treats the focus as keyboard focus. The page cannot know whether Enlarge was clicked or
  pressed without tracking input modality across pages; suppressing the ring (`focus({ focusVisible: false })` or
  a blur) would hide it from keyboard users too.

No change to focus behaviour or styles. Escape closes both the lightbox and the preview tab (automated; the user's
manual check covered the lightbox).

**Validation (2026-12-13, after these changes).** `pnpm format:check`, `pnpm typecheck`, `pnpm lint` pass; `pnpm
test` 354 passed (32 files); `pnpm build`, `pnpm build:spike` and `pnpm package` succeed. Focused browser tests: 6
passed (the three distribution tests, both export and viewer tests with the preview and focus checks, and the
side-panel replay test with the new wording). The full browser suite was **not** re-run after these changes; its
last complete run (103 passed, 1 skipped) is the one recorded above, before the wording change. New archive: 592,009
bytes, 20 files, SHA-256 `bbff086b4ed7e3415ef7a47c4070044984218dcb2f474206d2881e8f1a81582d`. The fixture server on
port 4178 was already running outside this session and was reused by Playwright, as configured.
### Commit validation (2026-12-13)

Each M5.2 commit was checked out alone in a separate git worktree, installed with `pnpm install
--frozen-lockfile` and validated there. Doing so found one defect: there was no `.gitattributes`, so a fresh Windows
checkout with `core.autocrlf=true` (the Windows default and the setting on GitHub's Windows runners) had CRLF line
endings and `pnpm format:check` failed on every file. Earlier local runs used the LF working copy and missed it.
`.gitattributes` (`* text=auto eol=lf`) fixes it without changing any file content: the index already stored LF.
A fresh checkout then had LF in all text files, renormalizing changed nothing, and the format check passed.

### Limitations

- The workflow has not run on GitHub; pnpm 12 with `pnpm/action-setup` v6, the `windows-2025` image and the
  runner's timing are unverified until it does. Windows runners cost more minutes on private repositories.
- Verified on Windows only (Expand-Archive in the distribution test; the test skips elsewhere). macOS and Linux
  unverified. Node.js 22 only; other majors untested.
- Branded Chrome ignores `--load-extension`, so loading is automated in Playwright's Chromium; installed Chrome is
  manual.
- Moving the unpacked folder creates a new extension (empty library, new pairing); documented, not prevented.
- The bundles are unminified (readable for reviewers; 571.9 KiB compressed) and include `data-testid` attributes the
  browser tests use.
- The notices list is limited to bundled packages; build tools (Vite, fflate, TypeScript, …) are not distributed.
- Registrations made before M5.2 name `dist/mcp-server/index.js` and must be added again.

## M5.3 — Hosted viewer (Vercel) and samples

Satisfies the assignment's hosted static viewer. Owner decision (ADR-025, superseding the GitHub Pages hosting of
ADR-006): Vercel Hobby, the GitHub repository stays private, no GitHub Pro, no Vercel Pro, no custom domain. No
recording, export, run, bridge or replay contract changed. **Implemented and validated locally; not deployed.** No
Vercel project exists yet.

> **Superseded (2026-12-13):** the viewer was deployed to Vercel Hobby at https://show-me-once-delta.vercel.app from
> commit a7c9fac, and the five samples were generated and committed in 06c8d60 (not yet deployed). See "M5.3
> deployment acceptance evidence" and "M5.4" at the end of this file. The statements in this section that describe the
> state before deployment are kept as written.

### CI test-harness corrections (first CI run 49112089190)

The first CI run failed 4 of 104 browser tests; none was a product defect. No production code changed.

| Failure | Cause | Correction |
|---|---|---|
| 3 distribution tests | `Expand-Archive` failed. **Confirmed:** the extraction passes on the runner after the fix (run 49115561612). **Hypothesis, not reproduced** (no PowerShell 7 on the development machine): the runner starts the suite from PowerShell 7, whose `PSModulePath` made Windows PowerShell 5.1 load PowerShell 7's `Archive` module, which the runner's error path names. | The test starts the independent extractor without `PSModulePath`. The extractor and assertions are unchanged. |
| Burst screenshot test | The test slept between clicks and assumed the second capture was within the 550 ms limit; a slow runner exceeded it. The limiter is correct. | The test freezes the worker's `Date.now` (0 ms apart: rate limited), advances it past the limit (allowed again) and waits for each capture decision. |
| Two spike cancellation tests (one failed in run 49115561612, `cdp-spike.spec.ts` "cancel while waiting"; its twin "closing the tab while running" had the same assumption) | Both slept 300 ms and assumed the run was waiting for its target; on the runner the cancel arrived during startup (`stepIndex: -1`). | The spike worker (spike build only) runs with a recording transport and answers a `progress` message with the debugger commands the active run has sent. The tests wait for `Runtime.callFunctionOn`, the first query of step 0's target resolution, before cancelling or closing the tab. Two more tests that slept for a phase now wait for their phase the same way (a press in flight; the session held while the target is awaited). Assertions are unchanged. |

With the attach step deliberately delayed by 1.5 s (a temporary change), the old tests reproduced `stepIndex: -1` and
the new ones passed. The spike code is absent from the production bundle.

### Public viewer and private repository

| | Public viewer | Private repository |
|---|---|---|
| What | The static files in `dist/viewer`: `index.html`, `favicon.svg`, one script, one stylesheet and, from M5.4, five sample downloads | All source, history, documentation, the extension, the MCP server and the distribution |
| Who can open it | Anyone with the link: no login, no extension, no backend, incognito works | The owner; the evaluator receives access separately |
| Data | Files the user chooses are read and checked in the browser only; nothing is uploaded and no recording is ever fetched (`connect-src 'none'`) | Not served |

Vercel's GitHub integration reads the private repository to build; it publishes only the output folder. Source files,
the extension build, the MCP server and the distribution ZIP are not in the output and are never served.

### What changed

- `package.json`: `build:viewer` (the existing `vite build --config vite.viewer.config.ts`, nothing else) and
  `check:viewer`. `build`, `build:spike` and `package` are unchanged.
- `vercel.json` (all deployment settings are in this file): `framework: vite`; an install command that prints Node and
  pnpm versions, stops unless Node is 22 and pnpm equals `packageManager` (12.29.0), then runs
  `pnpm install --frozen-lockfile`; `buildCommand: pnpm build:viewer`; `outputDirectory: dist/viewer`; headers.
  No rewrites, redirects, functions, routes, environment or analytics settings.
- Headers on every path: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Content-Security-Policy: frame-ancestors 'none'`, `Permissions-Policy` (camera, microphone, geolocation, payment,
  USB off), `Cross-Origin-Opener-Policy: same-origin`. The page keeps its own meta CSP (`default-src 'none'`,
  `script-src 'self'`, `style-src 'self'`, `img-src 'self' blob:`, `connect-src 'none'`, `base-uri 'none'`,
  `form-action 'none'`); no directive is in both policies. Vercel adds HSTS itself.
- `vite.viewer.config.ts`: `assetsInlineLimit: 0`, so a sample is never inlined into the script.
- Viewer empty state: an example-download section (`SampleDownloads.tsx`) from a fixed catalogue
  (`sample-catalogue.ts`). `sample-files.ts` finds the files in `apps/viewer/samples/` at build time
  (`import.meta.glob` with `?url`); `samples.ts` keeps only catalogue entries whose file exists. With no files the
  section is not rendered, so there is no broken link. A link is an ordinary `<a href download>` to a separate static
  file: nothing is fetched by script and `connect-src` is untouched.
- `scripts/viewer-site.ts` and `scripts/check-viewer-site.ts` (`pnpm check:viewer`, also a CI step after `pnpm build`):
  see "Only the viewer is served".

### Exact Vercel dashboard settings (owner)

Do **not** click Deploy until `vercel.json` is on `main` (the first deployment of a project is always a production
deployment; without the file Vercel's Vite defaults would publish `dist/`, which holds the extension, the MCP server
and the distribution). Import or re-import the repository, then:

| Setting | Value |
|---|---|
| Team / plan | Trifonoff, Hobby |
| Project name | `show-me-once` |
| Git repository / Production Branch | `nTrifonoff/show-me-once` (private) / `main` |
| Root Directory | `./` (the repository root; not `apps/viewer`: `vite` and the Vite config are at the root) |
| Application Preset | Vite |
| Build Command, Output Directory, Install Command overrides | **All off**: `vercel.json` provides them |
| Environment Variables (all environments) | `ENABLE_EXPERIMENTAL_COREPACK` = `1` (the only variable; lets Vercel use the pnpm version from `packageManager`) |
| Node.js Version (Settings, Build and Deployment, after the project exists) | `22.x` |
| Deployment Protection (Settings) | Vercel Authentication must not block the production URL: see "Production protection check" |
| Web Analytics, Speed Insights, Observability | Not enabled |
| Vercel Toolbar | Off for production |
| Git, pull request comments | Off |
| Domains | Only the generated `*.vercel.app` domain |

If the first build uses another Node.js version, set Node.js Version to `22.x` and redeploy.

### Node and pnpm verification (after the first deployment)

The install command makes the versions visible and enforced: the build log starts with the Node version and the pnpm
version, and the build fails unless Node is 22.x and pnpm is exactly 12.29.0. Check in the log: both lines, the
frozen-lockfile install, `pnpm build:viewer`, and that only `dist/viewer` is the output. Not verified before
deployment: Vercel's Corepack is documented as experimental, its documentation example uses pnpm 7.5.1, and older
bundled Corepack versions have failed to verify newer pnpm releases. If the build fails at the version check or at
Corepack, report the log; the documented alternatives are a newer pnpm-compatible Corepack setting or an install
command that runs `npx pnpm@12.29.0 install --frozen-lockfile` (pinned, still not unpinned), chosen then, not now.

### Production protection check (incognito)

New Vercel projects start with Vercel Authentication, and the documentation is inconsistent about whether the
generated production URL is covered. After the first deployment: open the production URL in an incognito window
with no Vercel or GitHub session. It must show the viewer, not a Vercel login. If it asks for a login, turn Vercel
Authentication off in Settings, Deployment Protection. Preview URLs of non-production deployments may stay protected;
the submitted link is the production URL.

### Only the viewer is served

Vercel publishes exactly the output folder. `pnpm check:viewer` (after `pnpm build:viewer` or `pnpm build`) fails on
any file other than `index.html`, `favicon.svg`, `assets/<name>.js|css` and `assets/<approved-sample>-<hash>.json`
(so source maps, extension and server builds, the distribution ZIP, fixtures and an unapproved sample all fail), and on
text that only a development build or a leak would contain: source map references, spike and fixture code, pairing
tokens, extension ids, local user paths and this machine's home folder, repository path and Git identity. It does not
scan for general secrets or personal data, and it cannot find personal data in a screenshot. After deployment, verify
from outside: the page and its assets load; `/package.json`, `/vercel.json`, `/apps/viewer/src/App.tsx`,
`/dist/package/show-me-once-0.1.0.zip`, `/extension/manifest.json` and a `.map` file of the script all return 404;
`curl -I` on the page shows the five headers.

### Samples

Five fixed files in `apps/viewer/samples/`, generated manually from real websites with the final release build in M5.4
(clean Chrome profile, M5.1 rule): `pizza-order-recording.json`, `pizza-order-run.json` (completed),
`todomvc-recording.json`, `todomvc-run-stopped.json` (stopped, `ambiguous_target`) and `wikipedia-search-run.json`
(completed). None exists yet: no export was fabricated and no earlier development or HTTPBin export is published
(those show an IP address, or were made before the privacy corrections). `scripts/sample-check.test.ts` checks every
file present against the catalogue: approved name, the export parser, expected kind, expected run status and stop
reason, every step of a completed run passed, the size limit, and no IPv4 address, local path or e-mail address in the
record. Automated checks do not replace looking at each screenshot: every screenshot of every sample is inspected by
hand before the file is committed. Downloading a real sample in a browser and opening it in the viewer is M5.4
acceptance.

> **Superseded (2026-12-13):** the five files now exist in `apps/viewer/samples/` (commit 06c8d60) and passed the
> checks and the manual screenshot inspection described in "M5.4". They are not yet on the deployed site.

### Deployment matches a validated commit

Vercel's GitHub integration deploys every push to `main` and, as documented, does not wait for GitHub Actions. Nothing
here gates it (no tokens, no deployment from Actions, no branch protection on a private repository without GitHub
Pro). The submitted deployment is tied to a validated commit by checking, for the final commit `X`:

1. The CI run for `X` on `main` is green (all gates and the browser suite).
2. The Vercel production deployment's source commit is `X` (project Overview or the deployment's details in the
   dashboard; the dashboard layout was not verified).
3. `X` is recorded here with the CI run URL and the production URL.

If a later push breaks CI, promote or roll back to the deployment of the last green commit; do not submit a URL whose
commit has no green run. The viewer shows no build identifier.

### Evidence (local, 2026-12-13)

See PROJECT_STATUS.md, "Last verification results", for commands and outcomes. Remote CI evidence for the
test-harness fixes is recorded there separately.

### Limitations

- (Superseded: deployed and verified on 2026-12-13, see "M5.3 deployment acceptance evidence".) Not deployed: Vercel's build environment (Node selection, Corepack with pnpm 12.29.0, the headers, the production
  protection behaviour, the 404s) is unverified until the first deployment.
- Hobby terms: Vercel's terms limit the Hobby plan to "personal or non-commercial use" and allow removal of Hobby
  deployments without notice. Whether a hiring-assignment demo is within them is the owner's decision. The viewer is
  plain static files and can be hosted elsewhere.
- Private repository on Hobby: the owner's import screen accepted it; the documentation read did not state it.
- Vercel runs preview deployments for other branches and pull requests unless disabled; none is configured.
- Sample screenshots: masking is pattern-based (SECURITY.md); manual inspection is the control.
- Deployment verification against the final commit is a manual check by design.

## M5.3 deployment acceptance evidence (2026-12-13)

Owner-confirmed (not re-checked in this record): GitHub Actions run 49118471073 succeeded (12m 35s); the Vercel
production deployment was Ready for branch `main`, commit a7c9fac, Node v22.24.0, pnpm 12.29.0,
`ENABLE_EXPERIMENTAL_COREPACK=1` detected, frozen-lockfile install and supply-chain policies passed, `vite.viewer.config.ts`
build into `dist/viewer` (HTML 0.77 kB, CSS 10.10 kB, JS 368.07 kB) with only the `lucide-react` "use client"
`MODULE_LEVEL_DIRECTIVE` warnings (not suppressed, dependencies untouched). Hobby plan, Standard Deployment Protection,
Node 22.x from `package.json`, Web Analytics not enabled, no custom domain, no paid features. The production URL opens in
Chrome incognito without authentication.

Checked with the GitHub CLI, curl and a fresh Chromium context against the production URL (nothing in the repository
changed):

- **CI run 49118471073:** completed, success, head a7c9fac4a7dd. Every step succeeded: frozen install, `format:check`,
  `typecheck`, `lint`, `test` (36 files, 368 tests), `build`, `check:viewer` ("4 files, no problems"), `build:spike`,
  `package`, Playwright install, the Playwright suite and the upload. Browser suite: **103 passed, 1 skipped** (the known
  headless background-tab skip, `cdp-spike.spec.ts:809`), 0 failed, 10.5 min. One artifact, `show-me-once-distribution`
  (590,657 bytes).
- **Page and assets:** `/`, `/index.html`, `/favicon.svg` and the hashed script (368,074 B) and stylesheet (10,106 B)
  return 200 with the right types. The served script is byte-identical to the one built from the final local tree.
  HTTP redirects (308) to HTTPS.
- **Headers** on the page, the script and the 404 page: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Content-Security-Policy: frame-ancestors 'none'`, `Permissions-Policy` (camera, microphone, geolocation, payment, usb
  off), `Cross-Origin-Opener-Policy: same-origin`; Vercel adds `Strict-Transport-Security`. Vercel also adds
  `Access-Control-Allow-Origin: *` to static files (not configured by this project; the files are public and hold no
  user data). No `Set-Cookie`.
- **Meta CSP** in the served HTML is intact (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'
  blob:; connect-src 'none'; base-uri 'none'; form-action 'none'`); no CSP violation occurred in the browser test.
- **Isolation:** 38 non-viewer paths (package and workspace files, `vercel.json`, docs, sources, tests, `.git`
  files, the workflow, editor and tool settings, the distribution ZIP, extension and MCP server builds, both `.map` files,
  `node_modules`, `/assets/`) returned 404 with Vercel's plain body.
- **Hosted viewer in a fresh browser context** (no extension, cookies or storage): the empty state rendered with 0 sample
  sections (no approved samples existed then). The page loaded exactly 3 requests (page, script, stylesheet). Two throwaway
  exports built from the repository's fictional test fixtures (a recording and a stopped run with `ambiguous_target`, with a
  drawn WebP screenshot; not published, not samples) were opened through the file picker: timeline, inputs, step detail,
  the "Stopped" outcome with per-step statuses, the decoded screenshot, the highlight and the Enlarge view rendered
  correctly.
- **Network and privacy during use:** after choosing the files the only new requests were two `blob:` image loads: 0
  requests with a body, 0 non-GET requests, 0 requests to another origin, 0 requests containing file content, 0 cookies,
  no `localStorage`, `sessionStorage`, service workers or IndexedDB databases, no console messages and no CSP
  violations.
- **Tracking:** no analytics or tracking script in the page. `/_vercel/insights/*` returns 404. The page neither
  references nor loads `/_vercel/speed-insights/script.js` (which exists on Vercel hosts). Vercel's server-side
  infrastructure metrics exist for any deployment and are not client-side tracking.

Not verified: the dashboard toggles for Speed Insights, Observability and the Toolbar (the owner confirmed Web Analytics
only); the Vercel Hobby terms question and the experimental-Corepack risk stand (see "M5.3 Limitations").

## M5.4 — Final audit, release preparation and real samples

State on 2026-12-13: release preparation and samples are committed locally (four commits ahead of `origin/main`,
nothing pushed). **No tag and no GitHub Release exist.** The final sample catalogue is not deployed. The full browser
regression suite, remote CI and the Vercel check for the final commit, and the release itself are pending (see
"Outstanding release gates").

### Release preparation

- Version 1.0.0 in the root, extension, viewer and shared `package.json` files and the manifest (42fa54d), `CHANGELOG.md`
  (still "not yet released"), the Node wording in `INSTALL.md`. Recording v1, Run v1, Export v1, bridge protocol v2
  and the lockfile are unchanged. `.prettierignore` keeps only `apps/viewer/samples/*.json` out of the format check
  (33e0d65).
- The image-budget export test had its own 15 s timeout because it took 4.1 to 5.1 s against Vitest's 5 s default
  and timed out in 3 of 7 full runs (c7e58a6). The global timeout, assertions and coverage are unchanged.
- Accepted distribution: `dist/package/show-me-once-1.0.0.zip`, 20 files, 592,189 bytes, SHA-256
  `2afa3f5630749ef23c91e7abe45d16135796df7b63076bce16478f32ed68abc0` (identical when built from a clean worktree and from
  the main tree). It was not rebuilt after 42fa54d: later commits changed tests and samples, which are not packaged.
  `INSTALL.md` inside it is byte-identical to `docs/INSTALL.md`.
- Decisions: the ZIP is attached to a GitHub Release `v1.0.0` created after M5.5 on the final validated commit, with its
  SHA-256 and notes; the repository stays private; no tag or release before then. The sample for Wikipedia starts at
  https://www.wikipedia.org/ (the established search interaction); raw exports stay outside the repository until reviewed
  and are never edited.

### Manual acceptance with the extracted 1.0.0 ZIP (owner, 2026-12-13)

Environment: the extracted folder was byte-identical to the accepted package (20 files), loaded unpacked in installed
Chrome with a fresh, signed-out profile (no sync, autofill off, no other extensions), on Windows 10, with a real Claude
Code client. The records of this acceptance do not state the Chrome or Claude Code build; see "Versions" below.

- The extension installed with an empty library and no errors. The bundled MCP server was registered from the extracted
  folder and connected.
- **Pizza Order** (`https://httpbin.org/forms/post`): 8 steps, 4 inputs, no markers. A run with changed input values
  completed 8 of 8, and the real httpbin response was checked. The "Preferred delivery time" control (a time input) was
  flagged during the recording review as an unsupported step with a warning and an explanation that a run would stop
  there. That temporary recording was discarded. **Replay of that control was not tried by hand**; the detection was
  verified at recording review only.
- **TodoMVC** (`https://todomvc.com/examples/react/dist/`): 6 steps, 2 inputs. A control run with distinct values
  completed 6 of 6 (not exported). A run with the same value for both items stopped at step 5: two matching targets,
  nothing clicked, step 6 not run.
- **Wikipedia Search** (from `https://www.wikipedia.org/`): 2 steps, 1 input. Claude Code (Sonnet 5.5, Medium effort)
  listed all three tools; its deferred schema loading through ToolSearch is client behaviour. With **Allow agent runs
  off**, the call returned `rejected` / `agent_runs_off` and nothing ran. With it on, two separate, intentional calls
  with a fictional search term both completed 2 of 2 with no automatic retries: the first run id
  `bd251da9-df89-448a-bad9-1e45cedb30e3` (not exported) and the second, `b79e3ea2-7198-41ec-b843-7ee5a974d5b1`, which
  is the exported sample. Agent runs were turned off afterwards.

### Sample exports

Raw originals are kept unchanged outside the repository. The committed files are byte-for-byte copies (06c8d60); the
committed blobs, the `dist/viewer` assets and the viewer's downloads hash identically.

| File | Content | Bytes | SHA-256 |
|---|---|---|---|
| `pizza-order-recording.json` | Pizza Order recording | 89582 | `de36cb377fa9d0d75e35990dbbe62f6e9e2cb451f7e2bd5f9575087d606e8b06` |
| `pizza-order-run.json` | Pizza Order run, completed 8 of 8 | 195662 | `8518d8731e630be5ca7eba8db9d17ee07b6a065efc7c2c18ca5199dd832cc90d` |
| `todomvc-recording.json` | TodoMVC recording | 154709 | `980eb9b356667c6cd1f032b07f40ea21db5ca742bbda0ac6656b1c2966058b5a` |
| `todomvc-run-stopped.json` | TodoMVC run stopped at step 5 (`ambiguous_target`) | 278869 | `2e395a68cf05a780ed7a76a4cd8e1a546e7a1a107baac511ed69ed966f99d8f9` |
| `wikipedia-search-run.json` | Wikipedia Search run, completed 2 of 2 | 210213 | `0094dc2a677d6e0ce9e15949b707b00565ef9cc67c72680c403fe143e45c60e8` |

Read-only audit of the five files:

- `parseExport` and the sample checks pass for all; Export, Recording and Run schema version 1 and extension version
  1.0.0 throughout.
- The Pizza run (`e2f7744d…`) and the TodoMVC run (`31ebcbfc…`) embed recordings deep-equal to the published recordings,
  with byte-identical shared screenshots.
- TodoMVC stop: `{stepIndex 4, reason ambiguous_target, dispatch none, identity 2, matches 2}`; steps 1 to 4 passed and
  step 6 `not_run`.
- The Wikipedia run id in the file is `b79e3ea2-7198-41ec-b843-7ee5a974d5b1`, the id the actual Claude Code tool
  result returned. Run v1 has no field for who started a run, so the file itself does not record that an agent did.
- Every distinct record string was reviewed. Typed values appear only as `{{in_…}}` references. There were no hits for the
  planned input values (also with `_` and `%20` variants), owner identity, local paths, extension URLs, tokens,
  credentials, key patterns, IP addresses or e-mail addresses. There are no CR or LF bytes in the files.
- All 45 embedded screenshots (31 unique) were decoded and inspected at full size and at 2 to 4 times zoom: every field and
  value echo was masked, and the httpbin "origin" line was fully covered. One omission: TodoMVC run step 6 (not run)
  has the reason `superseded`, which the viewer shows as "not executed".

Documented boundaries:

- Literal-value masking does not anonymise the surrounding page. A Wikipedia autocomplete thumbnail, suggestion suffixes
  and article text can identify a search term whose literal text was masked.
- Both intentional, authorised Wikipedia calls completed; nothing was retried automatically.
- `tests/fixtures/serve.mjs` has no `.json` content type, so it returns 404 for sample assets. No test downloads samples
  through it. This is a test-infrastructure gap, not a product issue; local acceptance used a static server with the
  `vercel.json` headers.

### Local and hosted sample checks (commit 06c8d60)

- `scripts/sample-check.test.ts` 4/4; `pnpm format:check`, `pnpm typecheck`, `pnpm lint` pass; `pnpm test` 36 files, 368
  tests; `pnpm build:viewer` and `pnpm check:viewer` (9 files, no problems); `dist/viewer/assets` holds exactly the five
  sample files.
- Local download and open in Playwright Chromium (static server with the `vercel.json` headers): five real link clicks,
  downloads named as catalogued and hash-equal to the raw files. Each opened through the file input: the Pizza run showed
  Completed 8 of 8; the TodoMVC run Stopped 4 of 6 with "Stopped at step 5: Several elements match… Nothing was clicked. 2
  matching elements." and step 6 "Not executed"; the Wikipedia run Completed 2 of 2. Every step's screenshot loaded at its
  recorded size, with no CSP violations and no requests besides same-origin GETs and `blob:` images.
- **Hosted viewer** (https://show-me-once-delta.vercel.app, the deployment of a7c9fac, which has no sample links): the raw
  `pizza-order-recording.json` opened through the file picker. One document, one script and one stylesheet request, all
  same-origin GETs; 9 `blob:` images; no request bodies, no cross-origin or WebSocket traffic; no cookies, storage,
  IndexedDB, caches or service workers; no CSP violations; the rendering matched the local one. The five sample
  downloads on the hosted site have not been checked because the catalogue is not deployed.

### Node.js 24 compatibility smoke test (automated only)

Before the 1.0.0 version bump, with the 0.1.0 package built from 33e0d65 (ZIP SHA-256 `bbff086b…`, unchanged): the
official `node-v24.24.0-win-x64.zip`, whose `SHASUMS256.txt` signature verified with the key listed in Node's v24.x
README (temporary keyring) and whose archive hash matched. Playwright run by Node 24 (no PATH change):
`distribution.spec.ts` (3 tests) and `mcp-tools.spec.ts` (9 tests) passed 12 of 12, and a process watcher confirmed
that Node 24's `node.exe` ran the extracted ZIP's server in both distribution tests and all 11 `dist/mcp-server`
launches. The 1.0.0 package under Node 22 passed the same 12 tests. This is automated evidence for the server only; a
complete manual acceptance on Node 24, including Claude Code, was not performed. Node.js 22 remains the supported
runtime.

### Versions

- Installed on the development machine when checked on 2026-12-13: Windows 10 Pro 10.0.19045, Chrome
  158.0.8127.108, Claude Code 2.1.332, Node.js v22.24.0, pnpm 12.29.0. Claude Code 2.1.332 is also the build named in
  the M5.2 setup-command tests.
- The M5.4 manual acceptance records do not state which Chrome or Claude Code build was used, so the documentation
  says "installed Chrome on Windows 10" and "Claude Code". Chrome 158 is the build named in the earlier M0b installed-Chrome
  acceptance; Playwright's bundled Chromium 159 runs the automated browser suite.
- The manifest declares `minimum_chrome_version` 125. That is a compatibility floor, not a statement that every
  version from 125 on was tested.

### Outstanding release gates

1. Push the local commits; confirm a green CI run (all gates and the full browser suite, expected 103 passed and 1
   skipped) on the final commit; confirm the CI artifact's SHA-256 against the accepted ZIP.
2. Confirm that the Vercel production deployment is built from the same commit; download all five samples from the hosted
   site and open them; spot-check headers and the 404 behaviour.
3. Run the final validation on the submission candidate in a clean worktree (gates, builds, packaging, the full
   browser suite, local download-and-open of the five samples).
4. Owner dashboard checks for Speed Insights, Observability and the Toolbar.
5. Create the tag `v1.0.0` and the GitHub Release with the accepted ZIP, its SHA-256 and release notes; verify the asset
   downloads and hashes correctly. Submission must not happen before this.
6. Date the 1.0.0 changelog entry when the release is published.
7. The candidate's demo video and personal report are the owner's work and are supplied separately.
