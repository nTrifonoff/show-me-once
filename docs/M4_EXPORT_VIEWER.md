# M4 — Single-file exports and the standalone viewer

A saved recording or a finished run can be exported from the side panel as one JSON file. The static viewer
(`apps/viewer`) opens such a file in any browser, without the extension, the MCP server, a backend or a login, and
shows it as a timeline with screenshots, element highlights, inputs and, for runs, outcomes and stop reasons.

## Export format v1

Source of truth: `packages/shared/src/export.ts` (Zod, strict objects). Versioned independently of Recording v1 and
Run v1, which it embeds unchanged.

```json
{
  "format": "show-me-once/export", "schemaVersion": 1,
  "exportedAt": "2026-12-12T12:00:00.000Z", "exporter": { "extensionVersion": "0.1.0" },
  "content": { "kind": "recording", "recording": { "…": "Recording v1" } },
  "assets": [{ "assetId": "sc_…", "mime": "image/webp", "data": "<base64>" }],
  "omittedAssets": [{ "assetId": "sc_…", "reason": "not_found" }]
}
```

- `content` is `{kind: "recording", recording}` or `{kind: "run", run}`. A run embeds the recording snapshot it ran
  (Run v1), so a run export is viewable on its own, also after the recording was changed or deleted. Only finished
  runs (`status` other than `running`) are exported.
- `assets` holds the stored, sanitized screenshots the record references: for a run, the run's own screenshots first,
  then its recording's. `omittedAssets` lists every other referenced screenshot with a reason: `not_found` (no longer
  stored), `unreadable` (the stored image is not a WebP within bounds that matches its metadata; this includes any
  stored JPEG), `export_limit` (the image budget below was used up). Screenshots the record itself marks as
  `omitted` keep their own reasons (RECORDING_SCHEMA.md).
- Nothing else: no input values (none are stored), no pairing data, no raw page data, no error messages. The export
  is built from the persisted record only, never from live panel or worker state, so a step appears as passed only if
  it was saved as passed; a run whose final state could not be saved is exported as it was last saved.

### Limits

| Limit | Value | Basis |
|---|---|---|
| File | 72 MiB, in UTF-8 bytes | at most 48 MiB of images in base64 (64 MiB) plus the record |
| One image | 600 KiB | the screenshot sanitizer's cap (`screenshotLimits`, shared) |
| Image size | width ≤ 1280 px, height ≤ 4096 px | the sanitizer downscales to 1280 px wide |
| All images | 48 MiB decoded | recordings have no total screenshot budget (300 steps × 600 KiB would be 176 MiB); runs have 8 MiB |
| Images per file | 600 | 300 recording steps + 300 run steps |
| Steps, inputs, text | 300, 100, 120/200 characters | Recording v1 |

Past the image budget, later screenshots are listed as `export_limit` instead of failing the export.

## Validation (`parseExport`)

Every file is untrusted. The viewer and the exporter run the same checks; the first failure rejects the whole file
with a typed error (`too_large`, `not_json`, `not_an_export`, `unsupported_version`, `invalid`, `invalid_image`) and
nothing from it is shown or echoed.

1. Size before reading (`File.size`) and again on the text's UTF-8 byte length (`utf8ByteLength`, the same measure
   as `File.size`, so non-ASCII text cannot exceed the limit unnoticed); then `JSON.parse`.
2. Format marker, export version, and the versions of the embedded recording or run.
3. The strict schema: Recording v1 and Run v1 including their invariants and secret screening of all text
   (secret-like text is rejected); unknown fields anywhere are rejected, so a smuggled `value` cannot pass. A finished
   run must be internally consistent (RECORDING_SCHEMA.md, "Finished run consistency"): no passed step after the stop,
   the stopped step at the stop position with the stop's dispatch state, no execution evidence on a step that never
   ran, and statuses that match their stop reasons.
4. Every captured screenshot referenced exactly once across `assets` and `omittedAssets`, nothing unreferenced.
5. Each image: canonical base64, at most 600 KiB, and a WebP container checked before any decoding (`webpSize`):
   - the RIFF size equals the data, and the chunks (with their pad bytes) fill it exactly, at most 16 of them;
   - simple format: exactly one VP8 (key frame, shown, start code, partition inside the chunk) or VP8L (signature,
     version 0) chunk;
   - extended format (what Chrome writes): VP8X, not animated, then exactly one VP8 or VP8L chunk whose own
     dimensions equal the VP8X canvas; ALPH only directly before VP8 and only with the alpha flag; one ICCP only
     with the ICC flag and before the image; EXIF and XMP allowed; animation frames and any other chunk rejected;
   - dimensions within bounds and equal to the screenshot's `image` metadata, the image's aspect ratio equal to the
     recorded viewport's (3 %), the highlight inside the viewport; total within budget.

   This proves the container's structure only, not that the compressed pixel data decodes; the viewer still treats a
   decoding failure as an explicit error.

## Extension side

`apps/extension/src/panel/export.tsx`: an **Export** button in the recording detail and in the run detail (disabled
while the run is going). It reads the record and its screenshots from IndexedDB (`db.ts`), builds the file with
`buildExport`, validates it, and starts a download through a Blob link in the panel page (no `downloads`
permission, no manifest change). Feedback is "Download started · N screenshots · M omitted" — a started download is
not proof that the file was saved — or a specific error (not found, unreadable, not finished or not saved, invalid,
too large, failed). File names: `show-me-once-<recording|run>-<name>[-<status>]-<YYYY-MM-DD-HHMM>.json`; the name
part is ASCII letters, digits and hyphens, at most 40 characters, and `untitled` when nothing remains or the name
screens as secret-like.

## Viewer

`apps/viewer` (React 19, Vite; no new dependencies). `load.ts` reads the chosen file with `File.text()` in the page,
validates it with `parseExport` and turns the validated image bytes into Blobs; `model.ts` derives timeline rows,
statuses, input links and the screenshot to show (pure, unit-tested); `Viewer.tsx` renders.

- Summary: Recording or Run badge, name, dates, start page (as text), step and input counts; for runs the status,
  "N of M verified" and the outcome: completed, or `<status> at step N` / `before the first step` / `after the last
  step` (every step passed, then the final save failed or the run was interrupted) with the stop reason, detail and
  dispatch state in words.
- Timeline: for runs a start-page row, then one row per recording step in order with its action label and status
  (recorded; passed · verified; stopped here; not executed). Arrow keys, Home and End move along it.
- Selected step: status, a Run / As recorded switch for runs, the screenshot, the run result (verifications,
  dispatch state, candidate counts, or the stop reason), and the recorded step's page, input, option and effects.
- Inputs: parameter definitions (label, parameter name, single or multi-line, length limit) linked to the step they
  were typed in and to steps that refer to them. No values exist to show.
- States: empty, checking, error (one fixed message per error code), loaded. A file chosen while another is read
  replaces it. Loading never rejects: an unexpected exception while parsing, validating or building image Blobs
  becomes the fixed error "The file could not be processed", without the exception's message or any file content.

### Screenshot rendering

- Only the selected screenshot is decoded: a Blob URL is created for it and revoked when the selection or file
  changes or the view unmounts. A decoding failure, or a decoded size that differs from the metadata, is shown as an
  explicit message instead of the image.
- The source is always named in the caption ("Run screenshot, taken after this step passed", "…when the run stopped
  at this step", "Recorded screenshot, taken when this step was recorded"). Run steps show run evidence by default;
  recording evidence only when **As recorded** is chosen. A not-executed step says it has no run screenshot or
  verification; recorded evidence is never substituted for it.
- The highlight comes from the recorded geometry only (`highlightBox`, shared with the panel): CSS pixels of the
  capture viewport mapped to percentages of the image, so it follows responsive scaling. With no geometry (for
  example an ambiguous or removed target) no highlight is drawn and the caption says so.

### Static hosting and CSP

`pnpm build` writes `dist/viewer` (`vite.viewer.config.ts`, `base: "./"`): `index.html`, `favicon.svg` and hashed
assets with relative paths, so it works from any directory, including a project subpath (the browser
tests serve it under `/viewer/`). The built page carries a CSP meta tag: `default-src 'none'; script-src 'self';
style-src 'self'; img-src 'self' blob:; connect-src 'none'; base-uri 'none'; form-action 'none'`. Highlight
positions are set through React style properties (CSSOM), which the policy allows; Zod runs in `jitless` mode so its
eval probe does not trigger the policy. The development server (`vite --config vite.viewer.config.ts`) runs without
the CSP. Hosting: Vercel, see [M5_RELEASE.md](M5_RELEASE.md#m53--hosted-viewer-vercel-and-samples) (deployed on 2026-12-13; this paragraph was written before the deployment).

## Security and privacy

- Exports contain only what storage already holds: records that never contained values, and screenshots that
  passed the fail-closed sanitizer when they were taken. Nothing is recaptured or re-redacted at export, and no
  redaction or verification rule was relaxed.
- The viewer never renders imported text as HTML (React text nodes only), never uses imported strings as URLs
  (URLs are shown as text, not links) or image sources, makes no network requests and uploads nothing.
- Screenshot masking covers fields, entered values and visible text that matches a known pattern: secret formats,
  IPv4 and IPv6 addresses, and credential-bearing text (authorization schemes with a credential; `Authorization`,
  `Cookie`, API key, token, client secret and password fields with their values) within one text run. It is
  pattern-based and cannot find every sensitive item: names, e-mail addresses, account details and a credential
  split across elements (for example a table's name and value cells) can remain visible. The panel and the viewer
  say "recognized sensitive text", not "all sensitive content". Inspect an export before sharing it.
- Masking applies when a screenshot is taken. Screenshots stored before a masking change are exported as they were
  stored: they are not re-redacted, rewritten or deleted.

## Limitations

- An export of a large recording can omit later screenshots (`export_limit`); the viewer says so per step.
- No import back into the extension, no editing, one file format.
- The viewer shows what the record holds: run screenshots exist only for passed steps and the stop step; recording
  screenshots taken too close together are `superseded`.
- Dates are shown in the viewer's local time zone.
- Screenshots taken before the correction pass (IP address and credential masking) are not covered retroactively.
- Verified in Chromium (Playwright) and installed Chrome on Windows only; not yet checked on the deployed static host (M5.3).
  Superseded: the hosted viewer was checked on 2026-12-13 (M5_RELEASE.md, "M5.3 deployment acceptance evidence" and "M5.4").

## Acceptance evidence

Automated (gate results in PROJECT_STATUS.md):

- `tests/e2e/export-viewer.spec.ts` (built extension and built viewer): recording export with captured screenshots,
  file name, Node validation, no typed values or pairing token, viewer timeline, inputs, highlight alignment at
  1400 and 700 px, single decoded image, keyboard, markup shown as text, no CSP violations and no requests outside the
  viewer; malformed, other, future-version, tampered-image and oversized files rejected without rendering; a
  completed run export opened after its recording was deleted (status, 6 of 6 verified, verifications, labelled
  screenshots); a stopped run export (TodoMVC identical tasks: stopped at step 5, `ambiguous_target`, dispatch `none`,
  2 matching elements, no highlight, step 6 not executed with no run evidence).
- Unit: `packages/shared/src/export.test.ts`, `image.test.ts`, `apps/viewer/src/model.test.ts`.

Manual (performed by the user on 2026-12-12, reported):

- Wikipedia and Pizza Order recording exports; a completed Pizza Order run (8 of 8 verified); a stopped TodoMVC run
  (4 of 6 verified, ambiguous target at step 5 with 2 matching elements, step 6 not executed).
- Run / As recorded switching, highlights and verification wording; desktop, tablet and mobile layouts (minor mobile
  header polish deferred to M5).
- Typed values, run values and the pairing token absent from the inspected JSON files.
- The viewer with the extension disabled and offline; DevTools showed only local `blob:` image requests. Chrome
  DevTools' own request for `/.well-known/appspecific/com.chrome.devtools.json` is blocked by `connect-src 'none'`;
  that is expected and the policy stays as it is.
- Screenshot privacy only partially accepted: entered values and their echoes were covered, but an HTTPBin response
  screenshot showed the user's public IP address. Fixed for new screenshots in the correction pass below, and
  accepted in the regression check after it.

### Correction pass (2026-12-12)

Changes after an independent source review; each finding was confirmed in the source before it was changed.

| Finding | Correction | Automated evidence |
|---|---|---|
| WebP validation read only the first chunk; a VP8X header without image data passed | The structural walk above | `image.test.ts`: genuine Chromium lossy, alpha and lossless samples accepted; header-only VP8X, canvas mismatch, animation, extra or misplaced chunks, truncation, overlong chunks, missing pad byte rejected. `export-viewer.spec.ts`: fresh Chromium output at 8 sizes and qualities accepted, truncated, extended, header-only and resized variants rejected |
| Run schema did not tie terminal status, stop position and step outcomes together | `terminalInconsistency` in `run.ts` (rules in RECORDING_SCHEMA.md) | `run.test.ts` "finished run consistency"; `run-state.test.ts`: 11 real end sequences (cancel, start failure, checkpoint failures, target not found, interruption before, between, during and after the steps) all validate |
| An unexpected exception while loading left the viewer in "checking" | `loadExportFile` never rejects (fixed `failed` error); `App` also catches | `apps/viewer/src/load.test.ts` |
| Screenshots showed IP addresses and credential text | `findScreenshotTextSpans` (screenshots only) in `content/measure.ts`; wording qualified | `sanitize.test.ts` "screenshot text"; `recording.spec.ts` pixel test covers an IPv4 line and an `Authorization: Bearer …` line (fails with the previous masking: 0.05 % covered) |
| The file limit counted UTF-16 code units, not bytes | `utf8ByteLength` in `parseExport` and `buildExport` | `export.test.ts`: non-ASCII text over the byte limit rejected; byte counts equal `TextEncoder`'s |

Compatibility: no format or schema version changed. Stored runs written by the extension satisfy the consistency
rules (every transition the run state machine can produce is covered by the tests above); a stored or imported run
that contradicts itself is now reported as unreadable or invalid instead of being shown. Existing screenshots are
unchanged.

Final automated evidence (correction-pass tree): `pnpm build`, `pnpm format:check`, `pnpm typecheck` and
`pnpm lint` pass; `pnpm test` 320 passed (28 files); `pnpm test:e2e` 99 passed, 1 skipped (the known headless
background-tab skip), 0 failed.

Manual regression after the correction pass (installed Chrome, performed by the user on 2026-12-13, reported; all
passed):

- Runs saved before the stricter consistency rules still open as before; none became unreadable.
- A new Pizza Order recording on HTTPBin (8 steps, 4 inputs) and a run of it with different inputs, completed with
  8 of 8 steps verified; both exports open in the viewer.
- The HTTPBin response screenshot covers the IP address and all four entered values; the fixed pizza size and
  toppings stay readable.
- The recorded **Submit order** button is outlined. Recording exports have no Run / As recorded switch; run exports
  have both views. The run screenshot taken after the navigation has no highlight, as expected: the target no longer
  exists on that page.

Samples: HTTPBin exports made before the correction pass show the IP address and must not be published; screenshots
are never re-redacted after the fact. Choosing and publishing the final samples belongs to M5.

Manual steps (originally performed by the user; listed for repeating):

1. `pnpm build`; load `dist/extension` unpacked (reload the extension if it was loaded before).
2. Record a task on a real website, save it, open it in the side panel and click **Export**. Expect "Download started
   · N screenshots · M omitted" and a file named `show-me-once-recording-…json` in the download folder.
3. Run the recording with different inputs until it completes; open the run and click **Export**.
4. Produce a stopped run (for example change the page so a target is missing, or press **Stop**) and export it.
5. Serve the built viewer statically: `pnpm fixture:serve` serves `dist/viewer` at
   `http://127.0.0.1:4178/viewer/` (any static file server works). Open each file with **Open export file**.
6. Check: correct kind, name, status and verified count; every step in order with a readable label; screenshots with
   the element outlined where the recording or run had a position; the stop step with its reason; not-executed steps
   without run evidence; inputs listed without values; the browser's network panel shows no requests after opening
   a file.
7. Open each export in a text editor and search for the values you typed and gave the runs, and for the pairing
   token: none should appear.
