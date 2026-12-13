# Architecture

Show Me Once records a browser task once and runs it again with new text inputs. A recording is also offered to MCP
clients as a tool. Everything runs on the user's computer: there is no backend, telemetry or external AI service.

This note answers the assignment's questions. The milestone documents (`M0` to `M5`) and
[TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) keep the engineering history and the evidence; they are linked where a
topic needs more detail.

## Overview

```
 MCP client (Claude Code)
        │  MCP over stdio
        ▼
 MCP server (Node.js, one file: mcp-server/index.mjs)
        │  WebSocket server on 127.0.0.1:47615; the extension connects to it
        │  as a client and both sides authenticate with the pairing token
        ▼
 ┌──────────────────────────────── Chrome ────────────────────────────────┐
 │  Service worker ◄── runtime messages ──► Side panel, preview page       │
 │   recording state, the one executor,         (React: library, record,   │
 │   IndexedDB, bridge client                    run, history, export)     │
 │       │                      │                                          │
 │       │ chrome.scripting     │ chrome.debugger (CDP)                    │
 │       ▼                      ▼                                          │
 │  Recorded tab:          Run tab (opened by the run):                    │
 │  content script         trusted Input.* events, page script in an       │
 │  (recording only)       isolated world, banner "started debugging"      │
 └─────────────────────────────────────────────────────────────────────────┘

 Export file (one JSON) ──► static viewer, any browser, no extension or backend
```

## What runs where

| Part | Runs in | Responsibility |
|---|---|---|
| Web page | The user's tab | Untrusted. It is never given the extension's data or an API. |
| Content script (`content.js`) | The recorded tab, top frame, isolated world | Registered with `chrome.scripting` only while a recording runs. Turns trusted DOM events into semantic steps, measures the regions a screenshot must cover. Not used for replay. |
| Page script (`replay-page.js`) | The run tab, a CDP isolated world named `show-me-once` | Evaluated by the service worker. Finds candidate elements and reads page state (identity, geometry, effects) as data. Replay needs no content script. |
| Service worker (`background.js`) | Extension | Owns the single active operation (recording, panel run or agent run), the executor, the CDP session, IndexedDB and the bridge client. Marks interrupted runs on restart and never resumes them. |
| Extension pages | Side panel (`sidepanel.html`), screenshot preview (`preview.html`) | The user interface: library, recording review, run form and progress, history, agent access, export. The pages hold no engine of their own. |
| MCP server (`index.mjs`) | A Node.js process started by the MCP client | Speaks MCP on stdio and the bridge protocol to the extension. It offers one tool per saved recording and has no browser access of its own. |
| Static viewer | Any browser, from `dist/viewer` (hosted on Vercel) | Loads as an ordinary static site, then opens a local export file, validates it and shows the timeline. No extension, backend or login; the file's contents are never uploaded. |

Storage is local: IndexedDB holds recordings, runs and their sanitized screenshots; `chrome.storage.local` holds the
pairing token and the **Allow agent runs** switch; `chrome.storage.session` holds a draft checkpoint without values or
images.

## How the agent reaches the extension

1. The MCP client starts `node mcp-server/index.mjs` with two environment variables, the extension id and a pairing
   token. The side panel generates both and shows them in a setup command (**Agent access (MCP)**).
2. The server listens on `127.0.0.1:47615`. The extension's service worker is the client and connects out to it, so the extension needs no host
   permission for it. A reconnect backoff and a 30 s alarm restore the connection, and a 20 s heartbeat keeps it alive.
3. Both sides prove they know the token with a mutual HMAC-SHA256 challenge-response; the token never crosses the
   socket. The server also checks the exact extension origin. Only an authenticated socket is served. Messages are
   strict, bounded (64 KiB frames) and versioned (bridge protocol v2).
4. After connecting, and after every save or delete, the extension sends a catalog of its recordings. The server turns it
   into tools named `<name>_<recording id>` with one required string parameter per input and notifies the client that
   the list changed.
5. A tool call is validated by the server, then sent as one `run` request. The extension checks **Allow agent runs**
   (off by default, checked on every call), opens its own tab and runs the recording through the same service as the
   panel's **Run** button. It returns an allowlisted summary: run id, status, step counts, stop step, reason and dispatch
   codes. It never returns input values, page text or screenshots.

Pairing decides which server may talk to the extension; **Allow agent runs** decides whether agents may run anything.
They are separate: a connected server runs nothing until the user turns the switch on. At most one request is pending,
and a request is never resent after a disconnect or timeout; the server then reports an unknown outcome. Native
Messaging was considered and not needed (ADR-001). Details: [M3_MCP.md](M3_MCP.md), [SECURITY.md](SECURITY.md).

## Recordings, runs and exports

All three formats are strict Zod schemas in `packages/shared`, validated when read from and written to storage and versioned
independently of the application and of the bridge protocol. [RECORDING_SCHEMA.md](RECORDING_SCHEMA.md) has the field
reference.

- **Recording v1:** name, start page, a list of **inputs** (definitions) and ordered **steps**. A step has an action
  (`click`, `fill`, `select`, `check`, `press` Enter, `navigate`, or an `unsupported` marker), a target fingerprint, the
  effects observed when it was recorded, and a sanitized screenshot with the highlighted element, or an explicit reason
  why there is none.
- **Run v1:** a full snapshot of the recording it ran, a status (`running`, `completed`, `stopped`, `cancelled`,
  `interrupted`), one entry per step (`passed`, `stopped`, `not_run`, with timing, dispatch state, candidate counts and
  the kinds of verification that held) and, for a run that did not complete, a stop: step, typed reason and dispatch
  state. A run holds no input values and no text taken from the page during the run; the embedded recording keeps its sanitized names, labels and display URLs. It is saved after every event, so it survives the worker.
- **Export v1:** one JSON file around a recording or a finished run, with its screenshots embedded as base64 WebP, or
  listed as omitted with a reason. A run export is self-contained: it still opens after its recording is deleted.
  Everything the viewer shows comes from this file.

## Inputs: how they are defined and supplied

Every text field the user edits becomes an input definition: an id, a snake_case name derived from the field's label, a
label, and `multiline` and `maxLength` hints. Exactly one `fill` step refers to each input. **The schema has no field for
a value.** The original typed text is never stored, not even as a default (ADR-010).

This is a privacy decision of this project, not something the assignment demands for ordinary text: it reduces how much of
what was typed is exposed by a recording, a run or an export. The cost is that a stored run shows which inputs a recording
has and how each step went, but not what was entered on the run.

Values arrive at run time: as one field per input in the run form, or as the arguments of an MCP tool call. They are
validated (length, line breaks, control characters), held in the service worker's memory for one run, handed to the
page script as data, and released when the run ends (the references are dropped; this is not a guarantee of secure memory erasure). Where the recording refers to a typed value, for example in a
destination URL, it stores a reference `{{in_…}}`, and replay substitutes the run's value. The engine uses the real
values to type, to find elements whose text depends on them and to verify results; what is stored stays sanitized.

## Finding an element again

The recorder stores a **fingerprint** for each target: tag, role, input type, a simplified accessible name with its
source, stable attributes (id, name, test id unless it looks generated, placeholder, autocomplete, link target) and its
context (form, landmark, nearest section heading, container label). Text that came from a typed value is stored as a
`{{in_…}}` reference.

At run time the page script lists every element with the recorded tag and keeps those that match the role, type, name,
attributes and context, substituting the run's values into the references. **Exactly one candidate must remain.** Hidden
and disabled elements count as candidates, so a duplicate cannot be skipped by accident. There is no ordinal, coordinate,
first-match or best-score fallback.

| Situation | Behaviour |
|---|---|
| The page redraws while loading, or the element is replaced | The step waits, polling every 100 ms up to 10 s. A replaced element is looked up again and counts as a redraw, never followed blindly. |
| Two elements look the same | Identity includes context, so ordinary duplicates (the same "Delete" in different rows or sections) are told apart. When more than one match remains, the step stops with `ambiguous_target` and the candidate count. Nothing is sent. |
| The element moves | Three geometry samples must agree before input (`target_moving` otherwise). The point to click is hit-tested to be on the target and not covered (`target_obstructed`), tested again after the pointer moves there, and the identity is confirmed once more before typing. |

The TodoMVC sample shows the second row on purpose. Its run was given the same text for both items, so two checkbox targets
matched the same parameterized context: the checkboxes are unnamed, and their container context is the item text. The run stopped at step 5 with two matching elements and nothing clicked, which is
the intended behaviour: the target was not unique, so the engine refused to guess.

## Dispatching an action and checking that it worked

One engine, `replay/executor.ts`, serves every run. For each step:

1. **Plan.** A step that cannot be verified is refused before any input: a marker for an unsupported control
   (`unsupported_step`), or a click or Enter with no recorded effect to check (`effect_unverifiable`).
2. **Resolve and prepare.** Unique target (above), scrolled into view, stable, not covered. The tab must be the active
   tab of a focused window (`target_not_foreground`).
3. **Read the before-state** of every recorded effect.
4. **Dispatch once** with trusted browser input. A step that was dispatched is never retried.
5. **Verify delivery.** A temporary listener in the isolated world records the events the action produced. A click must
   reach the intended element as one trusted click; otherwise the step stops with `delivery_not_verified`.
6. **Verify the effect.** The engine polls until every effect that was recorded holds, or the step's 10 s deadline passes
   (`effect_not_verified`).
7. **Save progress**, then take a screenshot. A missing or failed screenshot never changes a verified step.

The three checks answer different questions, and none stands in for another:

| Check | Establishes | Does not establish |
|---|---|---|
| Target resolution | Which element the recording means, and that it is unique and reachable now. | That the action will work. |
| Delivery | That the browser's input reached that element as a trusted event. | That the application did anything with it. |
| Observable effect | That the page changed as recorded: the field holds the run value; the checkbox, radio or option is in the requested state; the document navigated to the recorded destination (compared component by component, with run values substituted); an `aria-expanded`, `aria-pressed`, `aria-selected`, `aria-checked` or `open` state changed; the target was removed; or a list gained an item with the run's text. | Anything the recording has no evidence about. A step with no such evidence is refused, not assumed to work. |

## Stopping safely and cancelling

Every stop has a typed reason (one of 34, such as `ambiguous_target`, `target_not_found`, `effect_not_verified`,
`unexpected_navigation`, `tab_closed`, `debugger_detached`, `cancelled`) and a **dispatch state**, which says what may
have reached the page: `none`, `preparatory` (scroll, pointer move or focus only), `dispatched`, or
`in_flight_unknown`. The run is saved with that state, and the viewer and MCP results report it.

- **Uncertainty stops the run.** An unknown target, an unverifiable step, an unexpected navigation or an error that
  leaves the outcome unknown ends the run. A step that was sent is not repeated, and a run is never resumed.
- **Cancellation** (Stop button, switching **Allow agent runs** off, the MCP client cancelling, or a disconnected
  server) aborts the run's signal. Waits end, and the CDP session refuses every further query and new input, so no
  later action is sent.
- **What cancellation cannot do.** It cannot undo an action already delivered. If the first half of a gesture (button
  press, key down) was sent, its second half is still sent so Chrome is not left holding a button or key. That release
  can itself complete the action, so such a step is reported `in_flight_unknown`, not "cancelled safely".
- **Cleanup.** The run releases the page script's objects and detaches the debugger, each with a short bound (1 s). The
  final state is saved, and the shared run gate is released only after that, so another recording or run cannot start
  halfway through.
- A closed tab, a dismissed debugger banner, or a progress save that fails stops the run (`tab_closed`,
  `debugger_detached`, `checkpoint_failed`). If the service worker or browser stops during a run, the run is marked
  `interrupted` at the next start.

## Real clicks: what the hint means and how it is handled

Pages can tell a click made by a script from a user's click. Events from `element.click()` and `dispatchEvent()` have
`isTrusted === false`, and some sites ignore or block them. Assigning `input.value` is a different problem: it changes the
property but does not fire the `input` or `change` events a page may rely on.

Show Me Once never uses those. Replay sends input through the Chrome DevTools Protocol (`chrome.debugger`) at the browser's
input layer, which is a different path from page script:

- A click is a pointer move, `mousePressed` and `mouseReleased` at the element's measured centre. Chrome turns them into
  the usual `pointerdown`, `mousedown`, `focusin`, `pointerup`, `mouseup` and `click`, all with `isTrusted === true`.
  Checkboxes and radio buttons are clicked the same way.
- Text is typed by focusing the field with a trusted click, selecting its contents with a trusted select-all key
  gesture, and `Input.insertText` (or Backspace for an empty value). The field's value is never assigned.
- Enter is a trusted key event. A native `<select>` is changed with trusted arrow-key gestures while it is closed, and the
  chosen option is then read back.
- The engine checks the result. The delivery check above requires the click to arrive as a trusted event on the intended
  element.

What this does not mean:

- It is **not undetectable**, and it is not the same as a person at a keyboard. Chrome shows a "started debugging this
  browser" banner for the whole run, and the debugger can be seen by anything that looks for it. Timing and the absence of
  hardware characteristics can distinguish the input from a person's. No claim is made that a site cannot tell.
- `Input.insertText` produces an `input` event but no `keydown` or `keyup`. A page that reacts only to key events, such as
  some autocompletes, may not respond to typed text.
- A run must act in the foreground: the run tab is activated and its window focused, and every new input is refused if
  it is no longer the active tab of a focused window. The user should leave that window alone while a run is in progress.
- The select path was verified on Windows only; macOS and Linux may differ.

Trusted delivery was observed in Chromium 159 (automated tests) and in installed Chrome 158 (by hand), on Windows; see
[M0_CDP_SPIKE.md](M0_CDP_SPIKE.md).

## One engine

The side panel's **Run** button and an MCP tool call both call `replay/service.ts`, which holds the run gate, opens the
tab, persists the run and calls the one executor. An agent run differs only in where its values come from, who may start
it (the **Allow agent runs** switch) and the result it returns. There is no second executor, and a run started by an
agent appears in the panel with the same progress and **Stop** button and is saved in the same history.

## Design decisions and trade-offs

- **Definitions, not values** (ADR-010, ADR-013): shareable files and a smaller privacy surface, at the cost of
  historical debugging detail.
- **Strict identity, no guessing** (ADR-016): more stops on unusual pages, but the engine matches strictly and refuses ambiguity rather than guessing. This does not guarantee that every element is identified correctly.
- **Evidence before dispatch** (ADR-017): a step the recording cannot verify is refused. Recordings with a click that
  changes nothing observable cannot be replayed.
- **CDP for replay, a content script for recording** (ADR-002, ADR-007, ADR-009): no debugger banner while recording, and
  replay does not use the recording content script, though it evaluates its replay bundle in a CDP isolated world. The price is the banner during runs.
- **Loopback WebSocket with a pairing token instead of Native Messaging** (ADR-001): simple setup, with the limits listed
  in [SECURITY.md](SECURITY.md).
- **Screenshots fail closed** (ADR-011): when safe redaction cannot be established, a step has no screenshot.
- **Single tab, top frame, one operation at a time:** the supported scope is listed in the [README](../README.md).

## Where to read more

| Topic | Document |
|---|---|
| Recording, inputs, typed-value screening, screenshots | [M1_RECORDING.md](M1_RECORDING.md) |
| Replay, target resolution, verification, cancellation | [M2_REPLAY.md](M2_REPLAY.md) |
| MCP tools, bridge protocol, authorization | [M3_MCP.md](M3_MCP.md) |
| Export format and viewer | [M4_EXPORT_VIEWER.md](M4_EXPORT_VIEWER.md) |
| Data formats | [RECORDING_SCHEMA.md](RECORDING_SCHEMA.md) |
| Privacy and security model | [SECURITY.md](SECURITY.md) |
| Decisions | [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) |
| Installation and what was tested | [INSTALL.md](INSTALL.md) |
