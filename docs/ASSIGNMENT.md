# AI Engineer Task: "Show Me Once" Chrome Extension

Build a Chrome extension that records a browser task once and runs it again later with different inputs, in the same way a person would do it. Every recording also becomes a tool that an AI agent (Claude, Cursor or any other MCP client) can call.

Use any AI tools you like. Because you can use AI, we expect a finished product: it looks good and polished, it works reliably, and the code is clean. **A solution that does not work is disqualified.**

We care about your judgment, not your keystrokes. We read all of the code, so a small codebase that works is better than a large one.

## The flow

1. **Record:** the user clicks Record and does a task once. Every value the user types into a text field becomes an input of the recording. Everything else (clicks, dropdown choices, checkboxes) is replayed as recorded.
2. **Save:** the recording is saved in the extension and can be exported as one file. You choose the format: the steps, what you need to find each element again later, and everything the web page in step 3 needs to show it.
3. **View:** a static web page opens an exported recording file and shows it as a clear visual timeline: each step with a screenshot of the page, the element highlighted, and the inputs. It works without the extension, a backend or a login.
4. **Run:** the user picks a recording, changes the inputs, and runs it in a tab. The extension shows each step as it happens and can be stopped at any point. The run is saved and can be exported in the same way. The web page shows it on the same timeline: which steps passed, and where and why it stopped.
5. **Call from an agent:** the extension exposes the saved recordings through a local MCP server. Each recording is one tool, and its inputs are the tool's parameters. When an agent calls the tool, the extension runs the recording in a tab, the same way as step 4, and returns the result to the agent. You decide what the result contains.

No backend or database is needed for this task. The extension and the MCP server run on the user's computer, and the web page is static.

## Requirements

- Runs are **robust**: a recording keeps working when the page redraws while it loads, when 2 elements have the same name, or when an element moves.
- Every step checks that it worked. When the extension cannot tell which element to use, or whether a step worked, the run stops and says why. It does not guess.
- Safety: passwords and secrets are never recorded, saved, exported, shown in a screenshot or returned to an agent.

## Stack

- **Manifest V3**, TypeScript
- **MCP** for the agent tools
- Web page: static, no backend, hosted anywhere (for example Vercel or GitHub Pages)

## Deliverables

- GitHub repo with the **full commit history** (do not squash it)
- **Effortless setup for us:** we load the unpacked extension (or a built zip) and add one MCP server entry to Claude Code or Claude Desktop
- Link to the hosted web page, plus exported sample files from real websites: recordings, and at least one run that stopped
- Short demo video (≤ 5 min) that shows it on real websites, including an agent that calls a recording
- Architecture note: what runs where (page / service worker / extension pages / MCP server / web page), how the agent reaches the extension, your recording format, and how you find an element again and know that a step worked
- **A short report written by you, not by AI:** what was hard and how you tackled it

## Priority

Record → Run → agent tools → export and web page. If time is short, cut from the end.

---

Good luck!

**P.S.** Websites can tell a real click from a click made by a script. Your clicks should be real. In your architecture note, explain what this hint means and how you solved it.