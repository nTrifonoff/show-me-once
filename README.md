# Show Me Once

Show Me Once is a Chrome extension that records a browser task once and runs it again later with different text
inputs. Each recording is also offered to AI agents as a tool through a local MCP server. Everything runs on your
computer: no backend, account, telemetry or external AI service.

- **Record:** click through a task in one tab. Every ordinary text field you type in becomes an input (password
  and other sensitive fields and unsupported controls do not); clicks, checkboxes, radio buttons and dropdown choices are
  replayed as recorded.
- **Run:** pick a recording, change the inputs and run it in a new tab. Each step finds its element again, acts
  through real browser input and checks that it worked. If it cannot tell which element to use or whether a step
  worked, it stops and says why.
- **Agent tools:** with the MCP server connected, each saved recording is one tool whose parameters are its inputs.
- **Export and view:** recordings and runs export as one JSON file, which a static viewer shows as a timeline with
  screenshots, highlighted targets and per-step outcomes.

Version 1.0.0. Hosted viewer: https://show-me-once-delta.vercel.app

| | |
|---|---|
| Architecture note | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Privacy and security | [docs/SECURITY.md](docs/SECURITY.md) |
| Installation guide (also inside the ZIP) | [docs/INSTALL.md](docs/INSTALL.md) |
| Changelog | [CHANGELOG.md](CHANGELOG.md) |

## Quick start

You need no source checkout, pnpm or build: only the distribution ZIP, Chrome, Node.js and an MCP client.

### 1. Prerequisites

- **Windows 10 and Google Chrome (desktop).** This is what was tested by hand, in installed Chrome. The manifest
  declares Chrome 125 as the minimum; that is a floor, not a tested range. macOS, Linux and other Chromium browsers are
  untested.
- **Node.js 22** (`node --version` prints `v22.…`) to run the MCP server. Node.js 24 passed the automated server tests
  only.
- **Claude Code**, the MCP client that was tried by hand. Claude Desktop and other clients can use the same server
  entry (see [docs/INSTALL.md](docs/INSTALL.md)) but were not validated.

### 2. Get the distribution

Download `show-me-once-1.0.0.zip` from the repository's **v1.0.0** GitHub Release:
https://github.com/nTrifonoff/show-me-once/releases/tag/v1.0.0 (assets of a private repository are visible only to
accounts that have access to it). The expected SHA-256 is

```
2afa3f5630749ef23c91e7abe45d16135796df7b63076bce16478f32ed68abc0
```

Check it with `Get-FileHash .\show-me-once-1.0.0.zip -Algorithm SHA256` in PowerShell. Extract the ZIP to a folder you
will keep, for example `C:\Tools`. Chrome derives an unpacked extension's identity from its folder, so a moved or copied
folder becomes a new extension with an empty library and a new pairing.

### 3. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** and choose the `extension` folder inside `show-me-once-1.0.0` (the one that contains
   `manifest.json`).
3. Click the Show Me Once toolbar icon (pin it from the puzzle-piece menu) to open the side panel.

### 4. Connect Claude Code (needed only for agent calls)

1. In the side panel, under **Agent access (MCP)**, click **Show setup command**, then **Copy**.
2. Open PowerShell or Git Bash **in the extracted `show-me-once-1.0.0` folder** (the one that contains `mcp-server`) and
   run the copied command once. It has this form, with your own extension id and token filled in by the panel:

   ```
   claude mcp add show-me-once -e SHOW_ME_ONCE_EXTENSION_ID=<extension id> -e SHOW_ME_ONCE_TOKEN=<token> -- node "$PWD/mcp-server/index.mjs"
   ```

   In cmd.exe the last part is `"%CD%\mcp-server\index.mjs"`. The token is a secret: it stays in your shell history and
   in Claude Code's configuration. Do not share it or commit it.
3. Start Claude Code **in the same folder** by running `claude` there. The registration is project-local, so Claude Code
   offers the server only in sessions started in that folder. `/mcp` lists `show-me-once`, and the panel shows
   **Connected · N tools** within about 30 seconds. To use it from any folder, run the command with `--scope user`
   instead (still from that folder, because `$PWD` must point to it). Do not use `--scope project`: it writes the token
   to a `.mcp.json` file that is meant to be shared.
4. **Connecting is not permission to run.** **Allow agent runs** in the panel is off by default, and a tool call is
   refused with `agent_runs_off` until you turn it on. Turn it on when you want an agent to run a recording and off
   again afterwards.

Replacing a registration, moving the folder and troubleshooting are in [docs/INSTALL.md](docs/INSTALL.md).

### 5. Record a task

Open the page where the task starts and use fictional values: the extension is built to keep secrets out of what it
saves, but it cannot recognize everything (see [Privacy](#privacy-at-a-glance)). A page such as
`https://httpbin.org/forms/post` works well.

1. Open the side panel and click **Record this tab**, then do the task. Steps appear in the panel as they are captured.
2. Click **Stop**. The review lists the steps, the inputs and a warning for any step that cannot be replayed.
3. Name the recording, adjust input labels if you like, and click **Save** (or **Discard**).

Every ordinary text field you typed in is now an input; sensitive fields and unsupported controls are recorded as markers
(see [Supported interactions](#supported-interactions)). The typed text itself is not stored.

### 6. Run it with different inputs

1. Open the recording in the library. The run form shows one empty field per input, because the recorded text was not kept: enter the values for this run.
2. Click **Run**. A new tab opens at the start page and comes to the front, and Chrome shows a "started debugging this
   browser" banner while the run controls it. The panel shows "Step k of N" and what each step confirmed. Leave that
   window alone until the run ends.
3. Click **Stop** at any point to end the run before its next action. The run is saved under the recording and in
   **Recent runs**, with the step where it stopped and why if it did not complete.

### 7. Call it from Claude Code

With the server connected and **Allow agent runs** on, ask Claude Code to run a recording, for example, if you
recorded a Wikipedia search: _"Use the show-me-once tool for my Wikipedia Search recording to search for ‘Quokka’."_
Each tool is named after its recording, with one text
parameter per input. The run opens its own tab in the Chrome window you used last, and you can follow it in the side
panel and stop it there. The agent receives a structured result: `completed`, or `stopped` with the step, the reason and
whether any input was sent, plus the run id. It never receives input values, page text or screenshots. A recording saved
while a Claude Code session is open may only appear in the next session.

### 8. Export and view

Open a saved recording or a finished run and click **Export** to get one JSON file. Open the hosted viewer at
https://show-me-once-delta.vercel.app, choose **Open export file** and select it. The file is checked and shown in the
browser; nothing is uploaded, and no extension or login is needed.

## Sample exports

The viewer's start page offers these five files as downloads. They are also in
[apps/viewer/samples/](apps/viewer/samples/). All values were fictional and every screenshot was inspected by hand.

| File | Site | What it shows |
|---|---|---|
| `pizza-order-recording.json` | httpbin.org | The Pizza Order recording: 8 steps, 4 text inputs (name, telephone, e-mail, delivery instructions), a size radio button, two topping checkboxes and the submit button. |
| `pizza-order-run.json` | httpbin.org | The same recording replayed with different values: completed, 8 of 8 steps verified. |
| `todomvc-recording.json` | TodoMVC (React) | Adding two items, completing one and opening the Active filter: 6 steps, 2 inputs. |
| `todomvc-run-stopped.json` | TodoMVC (React) | A run that **stopped on purpose**. Both items were given the same text, so two checkboxes matched the recorded target. The run verified 4 steps, stopped at step 5 with `ambiguous_target` (2 matching elements, nothing clicked) and did not execute step 6. |
| `wikipedia-search-run.json` | Wikipedia | A completed run of 2 of 2 steps (type in the search box, press Enter), started by Claude Code calling the recording as an MCP tool. The run id `b79e3ea2-7198-41ec-b843-7ee5a974d5b1` is the one in that tool call's result. The file itself does not record who started a run. |

In a run, select a step to see its result and its screenshot with the element highlighted. **Run** shows what the run
saw, **As recorded** what the recording saw. Steps that did not run say so and show no run evidence.

## How it works

- **Where things run:** a content script records (only while recording); the service worker owns the single executor,
  the Chrome debugger session and storage; the side panel is the interface; the MCP server is a Node process that talks
  to the service worker over an authenticated loopback socket; the viewer is a static page.
- **Finding an element:** each step stores a fingerprint (role, accessible name, stable attributes, context). Replay
  requires exactly one match; two matches stop the run.
- **Real clicks:** replay sends trusted input through the Chrome DevTools Protocol rather than script clicks. This is
  not undetectable: Chrome shows a debugger banner, and a page may still tell the input from a person's.
- **Checking a step:** after one dispatch, the engine confirms the input reached the element and that the recorded
  effect happened. It never retries an action that was sent.
- **One engine:** the side panel and the MCP tools run recordings through the same code.

Details and the reasoning are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy at a glance

- **Definitions, not values.** A recording stores each text input as a parameter definition (name, label, hints), never
  the text that was typed. Run values are supplied when a run starts, used by the engine to act and verify, and cleared
  afterwards; they are not kept in run history or in exports. This is a deliberate, conservative choice of this
  project: it trades some historical debugging detail for a smaller privacy surface. The assignment requires that
  passwords and secrets are never recorded, saved, exported or shown; it does not require withholding ordinary text.
- **Sensitive fields** (passwords and similar) are recorded only as markers, and a run stops at one.
- **Screenshots are sanitized before they are stored**: editable fields, recognized secrets, IP addresses and values the
  user typed are covered, and a step gets no screenshot if safe redaction cannot be established.
- **Detection is pattern-based.** Names, addresses and other ordinary page text that match no pattern can remain
  visible. Masking the literal text a user typed is not anonymization: in the Wikipedia sample the search term is masked,
  but the autocomplete thumbnail and the article that follows still identify it. Inspect an export before sharing it.
- **The MCP bridge is local.** It listens on `127.0.0.1` only and needs the pairing token; **Allow agent runs** is an
  authorization switch that is checked on every tool call; it is not an interactive approval of each call. The channel is not encrypted and local software running as you is outside the threat
  model.

See [docs/SECURITY.md](docs/SECURITY.md).

## Supported interactions

| Interaction | Recorded as | A replayed step passes when |
|---|---|---|
| Click on a button, link or labelled or interactive element | Fixed click | The effect seen at recording happens: navigation, a state change such as `aria-expanded`, removal of the element, or a new list item. A click with no observable effect is refused. |
| Typing in text, search, e-mail, URL, telephone and number fields and text areas | An input | The field holds exactly the run value. |
| Native single `<select>` dropdown | Fixed choice | The chosen option is selected. |
| Checkbox and radio button, including by their labels | Fixed choice | The control is in the recorded state. If it already is, nothing is sent. |
| Enter in a single-line field | Fixed key press | The recorded effect happens, for example navigation or a new list item. |
| Navigation by link, form submit, route change or address | Evidence on the step, or a navigate step | The page reaches the recorded destination, compared with the run values substituted. |

**Not supported.** The recorder recognizes these and records an explicit marker; the review warns about it, and a run
stops at the marker before sending any input: password and other sensitive fields; date, time, range and colour
controls; file inputs; rich-text editors; iframes and shadow DOM; multi-select lists; double-click; keys such as Escape
and arrows in widgets; tabs or windows a page opens; back and forward; navigations to a URL that cannot be stored
safely; and a navigation to a page the recorder cannot run on. Other interactions (drag, hover, scrolling) are not
captured at all. Recording cannot start on pages where the extension cannot run (`chrome://`, the Web Store, the PDF
viewer); the panel refuses with a notice.

That a run stops at a marker is covered by automated tests. By hand, only the recording review was observed for an
unsupported control (the time field on the Pizza Order form); replaying that control was not tried.

## Known limitations

**Platforms and clients**

- Tested by hand on Windows 10 with installed Chrome. macOS and Linux are unverified. In particular, native `<select>`
  choices use keyboard input that is expected to behave differently on macOS. Brave failed in an early test
  (`target_not_found`, cause not found), so other Chromium browsers are not claimed.
- Node.js 22 is the supported runtime for the server; Node.js 24 only passed automated tests. Claude Code is the only
  client tried by hand.
- One MCP server can connect at a time (fixed port 47615).

**Running recordings**

- A run opens a new tab and needs it in front: the window must stay focused, and Chrome shows its debugging banner.
  Recording, panel runs and agent runs exclude one another.
- Top frame of one tab only. A saved recording cannot be edited or renamed: its name and input labels can be changed only in the review before
  saving, and steps cannot be changed or removed. Each wait is bounded (10 s per step); destinations with volatile
  URL parameters stop the step. Login steps must be recorded from after the login.
- Stopping prevents later actions. It cannot undo an action that was already delivered. Depending on when the stop
  arrives, that step's outcome may be unknown, and then it is reported as `in_flight_unknown`.
- Stopping instead of guessing is intended behaviour: an ambiguous target, an unexpected navigation or an unverifiable
  step ends the run with a reason.

**Privacy and records**

- A run record does not store who started it, so an exported run does not show whether an agent ran it.
- Screenshot masking is pattern-based and applies when a screenshot is taken; older screenshots are not re-redacted.
- A very large recording's export can omit later screenshots, which the viewer states per step.

**Distribution**

- The unpacked extension's identity follows its folder. The bundles are unminified so they can be read.
- The hosted viewer is a static Vercel site. The repository is private.

## Development

Building from source is only for working on the project. It needs Node.js 22, pnpm 12.29.0 and Chrome.

```
pnpm install
pnpm build            # dist/extension, dist/mcp-server, dist/viewer
pnpm package          # dist/package/show-me-once-<version>.zip
```

Load `dist/extension` in `chrome://extensions` (Developer mode, Load unpacked). In a source checkout, run the setup
command from `dist` instead of from the extracted folder.

Checks: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:e2e` (production and spike
builds, packaging and the browser suite). `pnpm fixture:serve` serves the test pages and the built viewer
(`http://127.0.0.1:4178/viewer/`). CI (`.github/workflows/ci.yml`) runs the gates on Windows with Node.js 22.

| Path | Contents |
|---|---|
| `apps/extension` | Side panel, service worker, recording, replay engine, CDP input |
| `apps/mcp-server` | The MCP server and bridge |
| `apps/viewer` | The static viewer and `samples/` |
| `packages/shared` | Recording, Run, Export and bridge schemas, sanitizers, wording |
| `docs` | Architecture, security, schemas, decisions, milestone records and evidence |

Versioning follows SemVer; recording, run and export formats and the bridge protocol are versioned separately (see the
[changelog](CHANGELOG.md)).
