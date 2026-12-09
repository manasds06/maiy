# Phase 3b design: live artifacts

Status: approved by Manas 2026-12-09. He chose "Yes, include it now" for artifacts keeping their own data. Self-updating maiy's own code stays in a later phase.

## Why

Manas wants agents to build small things he uses, not only text: a study tracker he ticks every day, a chart, flashcards, a budget calculator, a mini-game. They should appear beside the chat while the agent writes them, stay in a library, and change when he asks ("add a dark mode to my tracker").

## Goals

1. **Building and editing.** Any agent (not incognito, not background tasks) gets artifact tools:
   - `create_artifact(title, html)`
   - `update_artifact(id, html)` rewrites the whole artifact.
   - `edit_artifact(id, old_text, new_text)` makes a small change.
   - `read_artifact(id)`
   - `list_artifacts`
   An artifact is one self-contained HTML document with inline CSS and JS.
2. **Live.** While the agent writes `create_artifact` or `update_artifact`, the panel next to the chat redraws from the partial HTML several times a second.
3. **Sandboxed.** An artifact runs in an iframe with `sandbox="allow-scripts allow-modals"`, so it has an opaque origin.
   - The iframe is served by a separate route with its own strict CSP:
     - no network (`connect-src 'none'`), no external scripts, images or fonts (only `data:`/`blob:`)
     - no forms, no navigation of the top page, no frames
   - It can't reach maiy's API (wrong origin, blocked by the server's Origin check and by CSP), your files or other apps.
4. **Own data.** Inside the artifact, `await maiy.get(key)`, `await maiy.set(key, value)`, `await maiy.remove(key)` and `await maiy.all()` save JSON values in that artifact's private store in maiy's database.
   - The page relays these through `postMessage`. Which artifact is talking comes from the page, never from the message.
   - Limits: keys up to 200 characters, a value up to 100 KB, 1 MB per artifact.
   - A draft that is still being written has no store yet.
5. **Library.** An Artifacts page in the sidebar lists everything with its agent and when it last changed. Open shows it full size; Delete removes it and its data. Every rewrite or edit keeps the previous version, up to 20, with **Undo last change**.
6. **Context.** When an artifact is open in the panel and you send a message, the agent is told which one ("The user has the artifact “X” (id …) open"), so "make it dark" just works. The reply shows a card: "▣ Study tracker · Open".

## Non-goals

- Self-updating maiy's own code.
- Pinning artifacts to a notch or command palette.
- Network access for artifacts.
- Sharing artifacts.
- External libraries from CDNs. Agents are told to write plain HTML/CSS/JS, SVG or canvas.

## Anti-goals

- An artifact that can read maiy's data, the network or the disk.
- Slower chat: the first word stays under 1.5 s and the idle core under 150 MB. Streaming redraws are throttled.

## Approaches considered

- **Rendering:**
  - **Picked:** a sandboxed iframe on a dedicated route with its own CSP header. The parent sends HTML by `postMessage` to a tiny bootstrap that rewrites the document, and the bootstrap re-installs itself in each render. One code path serves live drafts and saved artifacts with no flashing reloads.
  - Rejected: `srcdoc`, which inherits maiy's own CSP and would block the artifact's inline scripts. Relaxing maiy's CSP would weaken the main app.
  - Rejected: a reload per update, which flickers.
- **Live updates:**
  - **Picked:** parse the tool input as it streams (`input_json_delta`) and pull out the partial `html` string.
  - Rejected: an artifact file the agent writes with the Write tool. It is slower, needs the Files ability, and is harder to stream.
- **Edits:** both a full rewrite (streams live) and a find-and-replace edit (cheap for small changes), like code editors.

## Left to the builder

Panel layout within the maiy look, throttle timing, prompt wording.
