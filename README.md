# maiy

Personal AI agent with long-term memory, built with the Claude Agent SDK. A private, fast Claude assistant that runs on your Mac. Phase 1 is a chat app: streaming replies, web search and web page reading, and conversations that keep their context. Memory, background tasks, more agents and a menu bar/notch app come in later phases.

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

- **Data** lives in `~/Library/Application Support/PersonalAgent/personal-agent.db` (agents, conversations, messages, settings).
- **Claude's working folder** is `~/PersonalAgent/workspace`. Phase 1 has no file or shell tools, only `WebSearch` and `WebFetch`.
- **Agents**: one built-in agent, *General* (Opus 5.5, low effort). You can change its model, effort and instructions in Settings.

## Speed

- **New chats** claim a pre-started ("warm") Claude process, so the first word arrives in well under a second. You can turn this off in Settings to save about 250 MB of memory.
- **Follow-ups** reuse the conversation's running Claude process, which stays open for a few minutes after each reply (configurable).
- **Reopening an older chat** starts its process as soon as you click into the message box.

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
