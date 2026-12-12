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
- Effects (evidence, not proof): `navigation {kind: document | same_document, displayUrl, inputDependent}`,
  `targetRemoved`, `stateChanges [{property, before, after}]` for `aria-expanded/pressed/selected/checked` and
  `open`.
- Screenshot: `{status: "captured", assetId (sc_…), mime, image, viewport, highlight | null, redactions}` or
  `{status: "omitted", reason}`. Reasons: `capture_failed`, `rate_limited`, `superseded`, `tab_not_visible`,
  `page_changed`, `scan_incomplete`, `viewport_mismatch`, `sanitize_failed`, `storage_failed`, `sensitive_step`,
  `not_applicable`, `privacy_context_unavailable` (defensive: a sensitive value was typed on another page; normally the recording has already stopped). Image bytes live in the IndexedDB `screenshots` store, keyed by `assetId`; M4 export embeds them.
- URLs: `displayUrl` keeps origin, path and parameter *names*, with every value blanked. An executable `url` is the
  full URL only if sanitization removed nothing (no credentials, secret-like path segments, sensitive or
  secret-like parameters or fragments); otherwise it is `null`, and a navigation that needs it is an
  `unsafe_navigation_url` marker. A changed URL is never replayed.
- Typed values in page-derived text and URLs: every persisted string that comes from the page (fingerprint name,
  attributes, context, selector, option and marker labels, display URLs) has typed values replaced by
  `{{in_…}}` (the value of that input, exactly one input typed it) or `[typed]` (not attributable). Every
  referenced input must exist. A URL with a replaced part is never `executable`.
- Navigation destinations, three kinds:
  - display metadata: `displayUrl` (blank query values, typed values as references) — for people, never for
    navigation;
  - fixed destination: a `navigate` step's `url`, only when nothing was removed and nothing typed appeared in it;
  - input-dependent evidence: `effects.navigation` with `inputDependent: true`. M2 may compare a destination only
    after substituting the run's values for `{{in_…}}`; it never navigates to or expects the recorded destination.
    A URL change alone does not prove that an action succeeded; when the result cannot be established, M2 stops.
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

## Still to be designed

- Run (M2): recording snapshot or equivalent self-contained timeline, per-step outcome, safe timestamps, sanitized
  evidence, terminal status and typed reason. No supplied input values in persisted runs or agent results. The
  verification policy per action is decided in M2 from the effects recorded here.
- Bridge (M3): version, request ID, message kind, validated payload; correlate responses, reject duplicate execution
  requests, bound message sizes. Consolidated into `packages/shared` in M3.
