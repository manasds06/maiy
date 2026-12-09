# maiy

Personal AI agent with long-term memory, built with the Claude Agent SDK. A private, fast Claude assistant that runs on your Mac. Each agent has one ongoing chat, like texting a person: open it and pick up where you left off. Replies stream in, agents can search the web and read pages, and all your agents share one memory of you. Background tasks and a menu bar/notch app come in later phases.

Everything runs on your own machine. The server listens on `127.0.0.1` only, so nothing on your network can reach it. Claude is used through the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) and your own **Claude Pro/Max subscription**. No API key is used.

## Prerequisites

- macOS
- Node.js 22.13 or newer (`node -v`); Node 24 recommended
- Claude Code installed and signed in with your Claude subscription (see "Sign-in" below)

## Install

```bash
git clone https://github.com/manasds06/maiy.git
cd maiy
npm install
```

## Run

```bash
npm start
```

This builds the web UI and starts the app. Open **http://127.0.0.1:4317** in your browser.

To work on the app itself, run `npm run dev` instead and open http://127.0.0.1:5173. It reloads the UI as you edit and restarts the server on changes.

## Sign-in

The app uses the same sign-in as Claude Code on this Mac:

1. Open Terminal and run `claude auth login`.
2. Sign in with your Claude Pro or Max account in the browser.
3. In the app, go to **Settings** and click **Check again**. The dot turns green.

If `ANTHROPIC_API_KEY` is set in your shell, the app removes it before talking to Claude, so it always uses your subscription. When the sign-in expires or you hit your plan's usage limit, the chat shows a clear message saying what to do.

## What's inside

```
core/   TypeScript server (Node, no build step): HTTP + streaming API, SQLite, Claude Agent SDK bridge
web/    React + Vite chat UI
docs/   Product notes and performance measurements
mac/    Placeholder for the future Swift menu bar/notch app
```

- **Data** lives in `~/Library/Application Support/PersonalAgent/personal-agent.db` (agents, each agent's chat, memory, settings).
- **Claude's working folder** is `~/PersonalAgent/workspace`. Agents have no file or shell tools yet, only `WebSearch` and `WebFetch`.
- **Agents**: *General* (Opus 5.5, low effort) can do everything and can't be deleted. Make more with **New agent**: a name, an icon, a job, a personality, which abilities it gets, and its model and effort. Each agent has one ongoing chat. Long chats keep going: Claude Code summarizes older parts automatically, and if Claude ever loses a chat's session, maiy starts a new one with the recent messages.
- **Memory**: all agents share one memory of you (preferences, people, projects, deadlines, other facts). An agent saves a fact when you say “remember…”, or when it notices something lasting; about 90 seconds after you stop chatting, a small model (Haiku) also looks over the new messages for facts. Each save shows as a note under the reply with **Undo**. Every agent starts with what maiy knows, and changes made mid-chat ride along with your next message. The **Memory** page lists everything, with edit, delete and **Forget everything**.
- **Incognito**: a temporary chat that doesn't see or change memory, isn't saved by maiy or by Claude, and disappears when you leave it.

## Speed

- **When maiy opens** it gets Claude ready for General, so the first reply starts in well under a second. You can turn this off in Settings.
- **Follow-ups** reuse the running Claude process, which stays loaded for a few minutes after each reply (configurable), then frees its memory.
- **Clicking into the message box** gets Claude ready again if it was unloaded.

See [docs/performance.md](docs/performance.md) for measured numbers.

## Tests

```bash
npm test            # unit tests: database, API and agent bridge (Claude mocked)
npm run test:smoke  # one tiny real message through your subscription
npm run typecheck
```

## Configuration

Environment variables (all optional):

| Variable | Default |
| --- | --- |
| `PA_PORT` | `4317` |
| `PA_DATA_DIR` | `~/Library/Application Support/PersonalAgent` |
| `PA_WORKSPACE_DIR` | `~/PersonalAgent/workspace` |

Personal use only.
