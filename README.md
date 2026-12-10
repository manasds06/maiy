# maiy

Personal AI agent with long-term memory, built with the Claude Agent SDK. A private, fast Claude assistant that runs on your Mac. Each agent has one ongoing chat, like texting a person: open it and pick up where you left off. Replies stream in, agents can search the web, work with files in their own folder, and all your agents share one memory of you. Agents also work without being asked: reminders, scheduled jobs, background tasks, morning and evening briefs, deadline nudges and a daily journal, all with Mac notifications. A menu bar/notch app comes in a later phase.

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

### Run in the background (recommended)

```bash
npm run background:install
```

maiy then runs quietly in the background and starts when you log in, so reminders and briefs arrive even with no window open. It restarts itself if it crashes. Logs go to `~/Library/Logs/maiy.log`. Stop any `npm start` first. `npm run background:status` checks it; `npm run background:uninstall` removes it. After pulling new code, run `background:install` again to restart it.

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
- **Abilities**: searching the web, reading pages, **files** (read and write) and **commands**. Files and commands only reach `~/PersonalAgent/workspace`: file tools are checked before every use, and commands run in Claude Code's sandbox, which can't read the rest of your home folder or reach the internet. General has every ability; new agents start with the web ones.
- **Agents**: *General* (Opus 5.5, low effort) can do everything and can't be deleted. Make more with **New agent**: a name, an icon, a job, a personality, which abilities it gets, and its model and effort. Each agent has one ongoing chat. Long chats keep going: Claude Code summarizes older parts automatically, and if Claude ever loses a chat's session, maiy starts a new one with the recent messages.
- **Memory**: all agents share one memory of you (preferences, people, projects, deadlines, other facts). An agent saves a fact when you say “remember…”, or when it notices something lasting; about 90 seconds after you stop chatting, a small model (Haiku) also looks over the new messages for facts. Each save shows as a note under the reply with **Undo**. Every agent starts with what maiy knows, and changes made mid-chat ride along with your next message. The **Memory** page lists everything, with edit, delete and **Forget everything**.
- **Tasks**: tick **Task** in the message box (or ask an agent to “look into… and get back to me”) and the agent works on it by itself, even with the window closed, for up to 25 steps. The **Tasks** page shows each task's steps and result, with **Stop**. When it finishes, the result is posted in that agent's chat and you get a notification. Tasks run one at a time.
- **Reminders and schedules**: “remind me at 5 to call mum”, “every weekday at 8, summarize the news”. Agents turn these into one-time times or cron schedules, which survive restarts. A run missed while the Mac slept happens on wake if it's less than 12 hours late. The **Tasks** page lists what's coming up, with **Cancel**.
- **Briefs, nudges and journal**: a morning brief (8:00) and an evening brief (21:00), nudges at 12:30 and 17:30 about deadlines and things you said you'd do, and a journal entry each night that agents can search (“what did I do last Tuesday?”). They use Haiku to stay light on your plan, and are set in **Settings**. Background work pauses for an hour if your plan's usage limit is reached. Notifications come from macOS (allow them for Script Editor in System Settings → Notifications if none appear).
- **Artifacts**: ask any agent for something you can use, like “a study tracker for my exams” or “flashcards for Spanish verbs”. It fills in live in a panel beside the chat and is saved on the **Artifacts** page. Change one by asking while it's open (“add a dark mode”); **Undo last change** goes back a version. Artifacts run in a locked-down frame with no network and no access to maiy, your files or other artifacts. Each one keeps its own data (its localStorage is saved by maiy), so a tracker remembers your ticks.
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
