# Security requirements

## Reviewer summary

This summarizes the privacy model as implemented. The sections below are the detailed requirements and record how each
was met; where they differ in detail, they are authoritative.

**Input definitions, not input values.** A recording stores what each text input is (id, name, label, whether it is
multi-line, a length limit), never what was typed. The schema has no field for a value, and an input has no "example"
or default. Values are supplied when a run starts, through the side panel's run form or the arguments of an MCP tool
call. They are held in the service worker's memory for that one run, used to type, to find elements whose text depends
on them and to verify results, and then cleared. They are not stored in run history, `chrome.storage`, logs, MCP
results or exports. While recording, typed values exist only in memory, to keep them out of everything that is saved
(for example a search term that comes back in a page title, a URL or a screenshot).

Consequently an export, and the viewer that shows it, display parameter definitions, the highlighted target and each
step's verification outcome, not the values a run used. This trades some historical debugging detail for a smaller
privacy surface. It is a conservative design decision of this project: the assignment requires that passwords and
secrets are never recorded, saved, exported, shown in a screenshot or returned to an agent, and does not itself require
every ordinary text value to be withheld.

**Sensitive fields and secrets.** Password fields, fields with sensitive `autocomplete` tokens or sensitive words in
their id, name, label or placeholder, and fields the page marks as masked (`data-private`, `.fs-mask`) become markers
with no label, fingerprint or screenshot. Replay stops at a marker before sending any input. After a sensitive value
was typed, the recording stops (`privacy_stop`) as soon as another document loads, so a task that starts with a login
must be recorded from after the login. All persisted text is screened for secret patterns (prefixed API keys, JWTs, PEM
blocks, Luhn-valid card numbers, high-entropy tokens) and the schemas reject text that matches.

**Screenshots.** A screenshot is stored only if every check passes: the redaction scan finished within its bounds, the
tab was the active tab of a focused window, the layout and the document did not change between measuring and capturing,
and the image size matches the viewport. Otherwise the step records an explicit omission reason (for example
`scan_incomplete`, `page_changed`, `tab_not_visible`, `sensitive_step`). Opaque boxes cover editable fields, sensitive and
masked elements, frames, canvas, video, embeds, images of 32 px or more, text that matches a secret pattern, IP addresses,
credential-bearing text (such as `Bearer …` and values after `Authorization`, `Cookie` or `password`), and text that
repeats a typed or run value. The image is re-encoded as WebP and only then stored; the raw capture is never stored, logged
or sent to the panel. Run screenshots go through the same sanitizer.

**What this does not guarantee.**

- Detection is pattern-based. Secrets and personal data in ordinary page text that match no pattern can remain visible:
  names, e-mail and postal addresses, account numbers, a credential whose name and value sit in separate elements, text
  inside small images, and echoes of a typed value that were transformed (truncated, reformatted, translated).
- Literal-value masking is not semantic anonymization. Hiding the exact text a user typed does not hide what the
  surrounding page reveals about it. In the Wikipedia sample, the search term's literal text is masked, but an
  autocomplete thumbnail, suggestion suffixes or the article that follows can still identify the term.
- Screenshots stored before a masking rule existed are exported as they were stored, not re-redacted.
- Do not record on pages that show confidential information, and inspect an export before sharing it. The panel and the
  viewer say "recognized sensitive text", not "all sensitive content".

**Local MCP bridge.** The MCP server and the extension talk over a WebSocket on `127.0.0.1:47615` (loopback only). The
extension generates a pairing token. The server proves it knows the token, and so does the extension, with a mutual
HMAC-SHA256 challenge-response that never sends the token; the extension origin is checked as well. The token is
deliberately visible in the setup command, in the shell history and in the MCP client's configuration (`~/.claude.json`,
`claude_desktop_config.json`): do not share it, and use **Reset pairing…** to replace it. Pairing and permission are
separate. A paired server can run recordings only while the user has turned on **Allow agent runs** (off by default,
checked on every call). Turning it off, or resetting pairing, cancels an active agent run.

Limits of this transport: the handshake authenticates the server but frames are not encrypted or individually
authenticated, and software already running as the same user is outside the threat model. The port is fixed, so only one
server can connect. Recording names and input labels are shown to the agent as tool metadata and are user-chosen text, so
they can influence an agent (a residual prompt-injection risk); page content, screenshots and run values never reach it.
Results are an allowlist of ids, counts, status and reason codes.

**Permissions.** `debugger` (replay input), `scripting` and `<all_urls>` (the recording content script on any site),
`sidePanel`, `storage`, `alarms` and `webNavigation`. `webNavigation` adds Chrome's "Read your browsing history" install
warning; the extension uses one event from it, only for the recorded tab, to tell a page-opened tab from one the user
opened. The hosted viewer reads a chosen file in the browser, never uploads it, and has no network access.

## Requirements and implementation notes

Treat page content, imported files and MCP messages as untrusted. Do not capture passwords, OTPs, payment credentials, tokens or known sensitive fields. Block sensitive workflows before persistence; do not capture raw keystrokes globally. Do not persist input values; sanitize URLs, labels, attributes, errors and logs. Fixed option values also require screening.
Screenshots: redact sensitive regions and entered values before persistence/export; suppress capture when safe redaction cannot be established. Never persist raw capture. Avoid authenticated/sensitive sites in demos. Arbitrary secrets in images or page content cannot be reliably detected; document residual risk and conservative exclusions rather than claim universal protection.
Recording (M1, implemented): no typed value is stored, exported, logged or sent to the panel; every text field
becomes an input supplied at replay. Typed values exist only in memory while recording, to keep them out of what
is persisted: values of ordinary text fields in the recorded page and in the service worker (which hands them to
each later document of the same recording and drops them when recording ends); values of sensitive fields only in
the page where they were typed. Every page-derived string (names, attributes, context, selectors, option and marker
labels, page and destination URLs) is screened for typed values before it reaches state, replacing them with an
input reference `{{in_…}}` or `[typed]`; a destination URL that contained a typed value is never a fixed
destination. If the in-memory values are lost (worker restart after typing) or exceed their bounds, the recording
ends (`interrupted` or `privacy_stop`) rather than continue unscreened. After a sensitive value was typed, the
recording stops with `privacy_stop` when another document loads, before anything from it is read; within the same
page it continues with the sensitive value screened out of screenshots, events and URLs, and stops if the page URL
comes to contain it. Values entered in unsupported controls (date, time, range, color, rich text, file names) are
tracked and screened like typed text. The worker keep-alive (an extension API call every 20 s) runs only while
recording. Only literal echoes are recognized (see M1_RECORDING.md, "Typed values"). Sensitive fields (password type, sensitive autocomplete tokens, sensitive
words in id/name/label/placeholder, page masking conventions such as `data-private` or `.fs-mask`) become markers
with no label, fingerprint or screenshot. URLs are stored as a display form with parameter values blanked (a part
that was exactly one typed value is the reference `{{in_…}}`, other typed parts `[typed]`), and as an executable
form only when sanitization removed nothing and no typed value appeared in it. Page titles are not stored per step. All persisted
text is screened for secret patterns (prefixed API keys, JWT, PEM, Luhn-valid card numbers, high-entropy tokens)
and validated again by the schema. The draft checkpoint in `chrome.storage.session` holds no values or images.
Permissions: recording needs `scripting` and `<all_urls>` host access to run the content script on the user's page
across navigations and `captureVisibleTab`; `sidePanel` for the UI; `webNavigation` for
`onCreatedNavigationTarget`, the only signal that a new tab was opened *by the page* (link target, `window.open`)
rather than by the user (Ctrl+T also sets `openerTabId`). It adds the "Read your browsing history" install warning;
the extension uses only that event, only for the recorded tab, and stores nothing from it but a marker. The broad host permission is a trade-off for
recording on arbitrary sites: the content script is registered (top frames only) only while a recording runs; in any
tab other than the recorded one the worker gives it no session and it installs no listeners. Replay still uses only `debugger`.

Screenshot guarantees (M1): a screenshot is stored only if all checks pass, otherwise the step records an omission
reason. Checks: the redaction scan finished within its bounds (time, elements, text nodes, regions); the recorded
tab was the active tab of its focused, unminimized window before and after `captureVisibleTab` (which captures the
window, not a tab), with no activation, focus or navigation event in between; the regions were measured only once two consecutive
animation frames agreed (the layout was painted), and every frame from the capture request to the re-measure after
the capture measured the same geometry, scroll and viewport in the same document; the image size matches the
viewport. Opaque boxes
(with padding) then cover every editable field whatever it contains, sensitive selects, masked elements, iframes,
canvas, video, embeds and images ≥ 32 px, text matching secret patterns, IPv4 and IPv6 addresses and
credential-bearing text (since the M4 correction pass: an authorization scheme with a credential such as
`Bearer …`/`Basic …`, and the value after `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, API key,
auth/access/refresh/id token, client secret or password names in header, JSON or query form), and text containing a
value typed earlier in the recording (substring for 3+ characters, whole token for shorter values). The image is downscaled, re-encoded as WebP and only then stored; the raw
capture is never stored, logged or sent to the panel. Address and credential patterns apply to screenshots only
(`findScreenshotTextSpans`); stored text and URLs keep the secret screening, where an address such as
`http://127.0.0.1/` is legitimate. Pattern matching is per text node. Residual risk, not detected: secrets and
personal data in ordinary page text that match no pattern (names, e-mail and postal addresses, account numbers), a
credential name and value in separate elements when the value is not itself recognizable, addresses written in
unusual forms (leading zeros, IPv6 with an embedded IPv4 part only partly covered), text inside images smaller than 32 px, transformed echoes of typed values (truncated,
reformatted, translated), values typed into date/time/range/color controls or rich-text editors, content that
changes without changing any measured geometry (for example new text inside an unchanged box). Do not record on pages
showing confidential information.

Replay (M2, implemented; see M2_REPLAY.md): run input values exist only in the worker's memory for the duration of
one run (validated, bounded, cleared when the run ends) and in the side panel's form until it is submitted. They are
never stored in run records, `chrome.storage.session`, logs, error details or messages to the panel; a run record
holds a snapshot of the recording, step statuses, dispatch states, candidate counts and verification kinds, but no
page-derived text from the run (no URL, title, label or element text). Values reach the page only as data:
compared with page text inside the private isolated world, never put into selectors, scripts or URLs to navigate
to. A `{{in_…}}` reference matches only the exact run value; an unresolved or empty one is never a wildcard. Marker
steps (sensitive fields, unsupported controls) stop the run before any input, and a target that looks sensitive at
replay is refused before dispatch. Run screenshots go through CDP `Page.captureScreenshot` of the run tab and the
same fail-closed sanitizer as recording: document identity (loader id), foreground and an identical measurement
before and after capture are checked, editable fields, sensitive elements and any text containing a run value are
covered, and a failed check is an explicit omission; a screenshot failure never changes a step's verification.
The step a run stops at is captured the same way through the session still attached (never a new attach, focus
change or input), or gets an explicit omission. Run screenshots are bounded per run (8 MB, then `storage_limit`).
Only literal echoes of typed and run values are recognized; since M2 they are matched in the text of adjacent text
nodes joined in document order (a value split across inline elements is covered; whitespace between words may
differ), within the existing scan bounds. Not joined: text adjacent only through CSS, separated by hidden text, or
across shadow-root boundaries. Navigation verification evidence (`verifyUrl`) keeps fixed query values, which
executable URLs already store, after the same screening; it is null whenever sanitization removed anything or a
sensitive field was typed earlier. Recovery after a worker restart detaches the debugger only from the tab recorded for a run that
storage still shows as running, never from another session.

Bridge: loopback only, cryptographically random pairing token, exact approved extension origin, authenticate before accepting requests, no token in URLs/logs, validate messages, size/time bounds, reject unauthorized connections. Origin alone is insufficient; local malware is outside threat model. No remote endpoints.
Agent runs (M3, see M3_MCP.md): pairing authenticates the server; the user's "Allow agent runs" switch (off by default) is checked for every call and turning it off cancels an active agent run. A run opens its own tab at the recording's start page (never another tab, no silent retargeting) through the same runner, gate and foreground contract as panel runs, visible and stoppable in the panel. Arguments are validated by the server before sending and again by the extension against the current recording; agent values follow the M2 run-value rules (memory only, never stored, logged or returned). Tool metadata contains only the recording name, input labels and names, step count and start origin; names and labels are untrusted and quoted as data, but may still influence an agent (residual prompt-injection risk through user-chosen text; no page content reaches the agent). Results are allowlisted on both sides: ids, counts, status, stop step, reason and dispatch codes, candidate counts.
Exports and viewer (M4, see M4_EXPORT_VIEWER.md): an export holds only persisted data: records that never contained
values and screenshots that already passed the fail-closed sanitizer; nothing is recaptured, and no redaction or
verification rule is relaxed for exports. The pairing token, run values and page data outside the records are never
read by the exporter. File names keep only ASCII letters, digits and hyphens of the recording name and fall back to
`untitled` when it screens as secret-like. The viewer treats every file as untrusted: size, JSON, versions, strict
schemas (including the secret-pattern screening of all text) and WebP container headers (bounds, dimensions equal to
the metadata) are checked before anything is rendered or decoded; one failure rejects the whole file without echoing
it. Imported text is rendered as React text only, never as HTML, link targets or image sources; images come only
from Blob URLs the viewer creates from validated bytes. The built page's CSP forbids network access, inline and
eval scripts, and images other than its own favicon and Blob URLs. WebP checks walk the whole container (one image chunk, canvas equal to it,
no animation, chunks filling the file) but prove structure only, not that the pixel data decodes; a decoding failure
is shown as an error. A run whose status, stop position and step outcomes contradict each other is rejected.
Residual risk: as for screenshots generally, an export can show page content that no rule recognized as sensitive,
and secret screening of text is pattern-based; the panel and viewer say "recognized sensitive text", not "all".
Masking rules apply when a screenshot is taken: screenshots stored before a rule was added (for example the IP and
credential masking) are exported unchanged, never re-redacted, rewritten or deleted; record again to get new ones.
Inspect exports before sharing them.
Test negative cases with fake secrets; inspect storage, export, logs, screenshots and MCP output. Never use real credentials in tests.

Hosted viewer (M5.3): the public site is the static viewer only (`dist/viewer`, served by Vercel Hobby); the source repository stays private. The page needs no login, extension or backend, opens only files the user chooses in the browser, never uploads them and never fetches a recording (`connect-src 'none'`). Sample downloads are ordinary static links to five approved files. Analytics, telemetry, Speed Insights and the toolbar are not used. `pnpm check:viewer` fails the build on any other file (source maps, extension or server builds, the distribution ZIP, fixtures) and on local paths, the owner's identity, pairing tokens and source map references; it is a metadata and text scan and cannot show that a screenshot is free of personal data, so every sample screenshot is inspected by hand before publication. Details: M5_RELEASE.md.
