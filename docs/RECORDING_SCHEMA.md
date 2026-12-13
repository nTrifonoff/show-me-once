# Data contract

## Recording v1 (implemented in M1)

Source of truth: `packages/shared/src/recording.ts` (Zod, strict objects: unknown fields are rejected).
`parseRecording` returns `unsupported_version` for another `schemaVersion` and `invalid` for anything that does not
validate; there is no migration code until a second version exists. IndexedDB writes and reads validate; records
that fail are counted and not shown.

- Envelope: `format: "show-me-once/recording"`, `schemaVersion: 1`, `id` (UUID), `name`, `createdAt`,
  `recorder.extensionVersion`, `start {displayUrl, url | null, title}`, `end.reason` (`stopped`, `tab_closed`,
  `interrupted`, `privacy_stop`), `inputs`, `steps` (≥ 1, ordered).
- Input definition: `id` (`in_…`), `name` (`^[a-z][a-z0-9_]{0,63}$`, unique), `label`, `multiline`, `maxLength`.
  No value field exists. Every input is referenced by exactly one `fill` step.
- Step: `id` (`st_…`), `at` (ms since start), `page {displayUrl, title}`, `action`, optional `effects`,
  `screenshot`.
- Actions: `click`, `fill {inputId}`, `select {option {label, index}}`, `check {control, checked}`,
  `press {key: "Enter"}`, `navigate {url}`, `unsupported {reason, label}`. All but `navigate` and `unsupported`
  carry a `target` fingerprint.
- Fingerprint v1: `tag`, `type`, `role`, `name`, `nameSource`, `attributes {id, name, testId, href, placeholder,
  autocomplete}` (each optional), `context {form, landmark, section, container}`, `selector` and
  `evidence {sameRoleName, sameRoleNameContext, ordinal}` (diagnostic only, never sufficient for identity),
  `frame: "top"`.
- Effects (evidence, not proof): `navigation {kind: document | same_document, displayUrl, verifyUrl?,
  inputDependent}` (`verifyUrl`, added in M2: the verification form, see Navigation destinations),
  `targetRemoved`, `stateChanges [{property, before, after}]` for `aria-expanded/pressed/selected/checked` and
  `open`; added in M2 (optional, backward compatible): `textAppeared [{inputId, scope}]` (more elements whose
  whole text is that input's value than before, all inside one list, table or landmark `scope {tag, role, id,
  testId, classes, label, section}`) and `fieldCleared` (Enter on a field that held text left it empty; supporting
  evidence only). Observed per click and Enter until the next user interaction, unload or 2.5 s. Recordings made
  before M2 lack them; their click and Enter steps are refused at replay and must be recorded again.
- Screenshot: `{status: "captured", assetId (sc_…), mime, image, viewport, highlight | null, redactions}` or
  `{status: "omitted", reason}`. Reasons: `capture_failed`, `rate_limited`, `superseded`, `tab_not_visible`,
  `page_changed`, `scan_incomplete`, `viewport_mismatch`, `sanitize_failed`, `storage_failed`, `sensitive_step`,
  `not_applicable`, `privacy_context_unavailable` (defensive: a sensitive value was typed on another page; normally the recording has already stopped); run screenshots only: `storage_limit`, and for the step a run stopped at
  `run_cancelled`, `session_ended`, `page_unresponsive`. Image bytes live in the IndexedDB `screenshots` store, keyed by `assetId`; Export v1 embeds them.
- URLs: `displayUrl` keeps origin, path and parameter *names*; a part (path segment, fragment-route segment, query
  value) that is exactly one typed value becomes `{{in_…}}`, one that contains typed text `[typed]`, and every
  other query value is blank (`destinationDisplay`, `packages/shared/src/destination.ts`). An executable `url` is the
  full URL only if sanitization removed nothing (no credentials, secret-like path segments, sensitive or
  secret-like parameters or fragments); otherwise it is `null`, and a navigation that needs it is an
  `unsafe_navigation_url` marker. A changed URL is never replayed.
- Typed values in page-derived text and URLs: every persisted string that comes from the page (fingerprint name,
  attributes, context, selector, option and marker labels, display URLs) has typed values replaced by
  `{{in_…}}` (the value of that input, exactly one input typed it) or `[typed]` (not attributable). Every
  referenced input must exist. A URL with a replaced part is never `executable`.
- Navigation destinations, four forms:
  - display metadata: `displayUrl` (blank query values except typed ones, which are references) — for people, never for
    navigation;
  - fixed destination: a `navigate` step's `url`, only when nothing was removed and nothing typed appeared in it;
  - verification evidence: `effects.navigation.verifyUrl` (`destinationEvidence`): as the display form, but every
    query and fragment parameter value that held no typed value is kept, percent-encoded, parameters ordered by
    name. `null` when it cannot be recorded safely: sanitization removed something (credentials, secret-like path,
    sensitive or secret-like parameter), the form looks secret-like or exceeds 2048 characters, or a sensitive
    field was typed earlier in the recording. Kept values are of the same kind an executable URL already keeps:
    screened for typed values and secrets;
  - input-dependent evidence: `inputDependent: true` says the destination held a typed value. Replay computes
    the verification form of the actual destination with the run's values and requires it to equal `verifyUrl`
    component by component (origin, path, query, fragment). A `{{in_…}}` matches only the exact run value, never a
    part that merely contains it; a `[typed]` part, an empty run value for a referenced input, a value that two
    inputs share, or a missing or null `verifyUrl` makes the step `effect_unverifiable` before dispatch. Replay
    never navigates to a display URL and never expects the recorded value.
- Text limits: 120 characters for recording names and input labels, 200 for other text, 2048 for URLs, 300 steps,
  100 inputs. All persisted text
  (names, labels, option text, titles, attributes, selectors) is secret-screened; schema validation also rejects
  secret-like text.
- A `sensitive_field` marker has `label: null`, no target, no effects and an omitted screenshot (`sensitive_step`).

Example (abridged):

```json
{
  "format": "show-me-once/recording", "schemaVersion": 1,
  "id": "3b0e5d0c-58f4-4c1e-9b7a-1d2c3e4f5a6b", "name": "Order a pizza",
  "createdAt": "2026-12-12T10:15:02.120Z", "recorder": { "extensionVersion": "0.1.0" },
  "start": { "displayUrl": "https://example.com/form", "url": "https://example.com/form", "title": "Form" },
  "end": { "reason": "stopped" },
  "inputs": [{ "id": "in_5c1a0000", "name": "customer_name", "label": "Customer name", "multiline": false, "maxLength": null }],
  "steps": [
    { "id": "st_00000001", "at": 2140, "page": { "displayUrl": "https://example.com/form", "title": "Form" },
      "action": { "type": "fill", "inputId": "in_5c1a0000",
        "target": { "v": 1, "tag": "input", "type": "text", "role": "textbox", "name": "Customer name", "nameSource": "label",
          "attributes": { "name": "custname" },
          "context": { "form": { "id": null, "name": null, "label": null }, "landmark": null, "section": "Customer", "container": null },
          "selector": "input[name=\"custname\"]", "evidence": { "sameRoleName": 1, "sameRoleNameContext": 1, "ordinal": 0 }, "frame": "top" } },
      "screenshot": { "status": "captured", "assetId": "sc_9f000001", "mime": "image/webp", "image": { "width": 1180, "height": 760 },
        "viewport": { "width": 1180, "height": 760 }, "highlight": { "x": 212, "y": 88, "width": 260, "height": 24 }, "redactions": 4 } },
    { "id": "st_00000003", "at": 9100, "page": { "displayUrl": "https://example.com/form", "title": null },
      "action": { "type": "unsupported", "reason": "sensitive_field", "label": null },
      "screenshot": { "status": "omitted", "reason": "sensitive_step" } }
  ]
}
```

## Run v1 (implemented in M2)

Source of truth: `packages/shared/src/run.ts` (strict Zod objects; `parseRun` gives `unsupported_version` or
`invalid`). Stored in the IndexedDB `runs` store, validated on write and read.

- Envelope: `format: "show-me-once/run"`, `schemaVersion: 1`, `id` (UUID), `startedAt`, `endedAt | null`,
  `runner.extensionVersion`, `target: new_tab | current_tab` (M2 offers only `new_tab`), `recording` (a full
  Recording v1 snapshot: the run stays interpretable after the recording is renamed, changed or deleted, and the
  recording's screenshots are kept while a run references it), `status`, `start {status, endedMs}`, `stop`,
  `steps`.
- Status: `running`, `completed`, `stopped`, `cancelled`, `interrupted` (the worker or browser stopped mid-run;
  set at the next worker start, never resumed).
- Step (one per recording step, same order): `stepId`, `status` (`pending`, `running`, `passed`, `stopped`,
  `not_run`), `startedMs`/`endedMs` (since run start), `dispatch` (`none`, `preparatory`, `dispatched`,
  `in_flight_unknown`), `resolution {identity, matches}` (candidate counts only), `verification [{kind, inputId?}]`
  (`value`, `checked`, `selected`, `navigation`, `state`, `removed`, `text_appeared`, `field_cleared`,
  `already_in_state`), `screenshot` (same shape as recordings; assets in the `runScreenshots` store).
- Stop: `{stepIndex, reason, dispatch, detail}`; `stepIndex` -1 means outside the steps: before the first one, or,
  when every step passed, after the last one (the final save failed, or the run was interrupted after it); `detail` holds only a marker kind,
  candidate counts, the evidence kind or the URL component that failed. Reasons are listed in `stopReasons`.
- Contains no runtime input values and no page-derived text from the run: no URLs, titles, labels or element text.
  Screenshots are redacted with the run's values treated as typed text.
- Invariants checked by the schema: steps follow the recording; one running step at most; terminal runs have an
  end time and no unfinished steps; a completed run has every step passed and no stop; any other terminal run has
  a stop.
- Finished run consistency (`terminalInconsistency`, added in the M4 correction pass; same schema version):
  - the start is not `pending`; `cancelled` status if and only if the reason is `cancelled`, `interrupted` status if
    and only if the reason is `interrupted`;
  - a `not_run` step has no timing, dispatch `none`, no resolution, no verification and no captured screenshot;
    `passed` and `stopped` steps have both timings; a `stopped` step has no verification;
  - stop at step k: the start passed, steps before k passed, step k is `stopped` with the stop's dispatch state,
    steps after k are `not_run`;
  - stop at -1: dispatch `none`, and either no step ran or the start and every step passed.

  These are the states the run state machine produces (`run-state.test.ts` replays every way a run ends); a run that
  contradicts them is rejected as `invalid` on read and in an export.

## Export v1 (implemented in M4)

Source of truth: `packages/shared/src/export.ts`; details, limits and validation in M4_EXPORT_VIEWER.md. One JSON
file per export, versioned independently of the records it embeds:

- Envelope: `format: "show-me-once/export"`, `schemaVersion: 1`, `exportedAt`, `exporter.extensionVersion`,
  `content`, `assets`, `omittedAssets` (strict: unknown fields are rejected).
- `content`: `{kind: "recording", recording: Recording v1}` or `{kind: "run", run: Run v1}` (finished runs only; the
  run's recording snapshot makes it self-contained). Both are embedded unchanged and validated by their own schemas.
- `assets [{assetId, mime: "image/webp", data}]`: base64 of the stored sanitized WebP; `omittedAssets [{assetId,
  reason}]` with `not_found`, `unreadable` or `export_limit`. Every captured screenshot the content references
  appears in exactly one of them.
- Limits: file 72 MiB (UTF-8 bytes, as `File.size` counts them), image 600 KiB and 1280 × 4096 px, all images 48 MiB decoded, 600 images. Each image's WebP
  container is walked chunk by chunk (one image chunk, VP8X canvas equal to it, no animation, chunks filling the
  file) and must match the screenshot metadata (size, viewport aspect ratio, highlight inside the viewport).
- `parseExport` returns `too_large`, `not_json`, `not_an_export`, `unsupported_version` (also for an embedded record
  of another version), `invalid` or `invalid_image`; no migration code until a second version exists.

## Bridge protocol v2 (implemented in M3)

Defined in `packages/shared/src/bridge.ts` and described in M3_MCP.md ("Bridge protocol v2"): every message has
`v: 2` and a `type`; server → extension `challenge`, `ready`, `pong`, `run {id, recordingId, args}`, `cancel {id}`;
extension → server `hello`, `auth`, `ping`, `catalog {recordings | null}`, `result {id, outcome}`. A catalog entry
is `{recordingId, name, origin, steps, inputs}` with the recording's own limits and input definitions; an outcome is
`rejected {reason, inputErrors, unexpectedArguments?}` (input-error names are recording input names only),
`run {runId, status, steps {total, passed}, saved, stop}` or `error`. Strict objects,
64 KiB frames, UUID request ids; versioned independently of Recording and Run.
