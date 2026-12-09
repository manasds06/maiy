# Phase 3a design: tasks, schedules, notifications, briefs, nudges, journal

Status: approved by Manas 2026-12-09 ("yes looks good" to the defaults below). Phase 3b (live artifacts) follows.

## Why

maiy should do things without being asked: run a job to the end while the window is closed, remind Manas, and tell him about his day and deadlines. **Done when** a morning brief and a deadline nudge arrive as Mac notifications without opening maiy.

## Decisions (defaults Manas accepted)

- **Runs in the background at login.** A macOS LaunchAgent (`~/Library/LaunchAgents/com.maiy.core.plist`) starts the core at login and restarts it if it crashes. `npm run background:install` / `background:uninstall`. Logs go to `~/Library/Logs/maiy.log`. Running it in Terminal still works for development.
- **Lean usage** (Manas's plan is assumed Pro until he says otherwise): briefs, nudges and the journal use Haiku; tasks have a step limit (25 turns); background jobs pause for an hour after a usage-limit error.
- **Brief times:** morning 8:00, evening 21:00, both changeable or off in Settings.

## Goals

1. **Workspace abilities** an agent can be given:
   - *Files*: read, write and edit files, all inside `~/PersonalAgent/workspace`. Paths outside are refused.
   - *Commands*: run shell commands in Claude Code's sandbox. They can write only inside the workspace, can't read the rest of the home folder, and have no network access.
   General gets both. Other agents get them only if ticked.
2. **Tasks ("do this for me").** The agent starts a background task with a `start_task` tool, or you tick "Run as a task" in the composer. A task:
   - runs separately from the chat and keeps running if the window closes;
   - has a status (queued, running, done, failed or stopped) and a step-by-step log (tool calls and text);
   - stops at 25 steps;
   - when finished, posts its result into the agent's chat and sends a notification.
3. **Reminders and scheduled tasks** come from plain language: "remind me at 5 pm to call mum", "every weekday at 8 AM summarize the news".
   - The agent turns the request into a one-time time or a 5-field cron, using tools: `create_reminder`, `schedule_task`, `list_schedules`, `cancel_schedule`.
   - Schedules are stored in SQLite and survive restarts.
   - A missed run (the Mac was asleep or off) runs once when it wakes, as long as it is less than 12 hours late. Older misses are skipped.
   - A schedule can be assigned to any agent.
4. **Notifications.** macOS notifications through `osascript`, for: a reminder, a finished task, a brief, a nudge. The page also shows them live.
5. **Briefs.**
   - **Morning:** your day and upcoming deadlines from memory, today's reminders and schedules, what's on your mind, and one suggestion.
   - **Evening:** what you did today (from the journal), what's left, and tomorrow.
   Each is a short Haiku answer. It's posted to General's chat as a brief, and its first line goes in the notification.
6. **Nudges.** Twice a day (12:30 and 17:30), Haiku reads memory (deadlines) and recent chats ("I'll email my prof today"). It returns at most 2 nudges, each sent as a notification and posted to General's chat. The same nudge isn't repeated within 2 days.
7. **Daily journal.**
   - At the end of each day (and on wake for missed days), Haiku writes a short entry from that day's messages and tasks across agents. Incognito is never included.
   - Agents get `read_journal(date)` and `search_journal(text)`, so "what did I do last Tuesday?" works.
   - A Journal section in the Memory page lists entries.
8. **Tasks page** in the sidebar: running and recent tasks with their logs and a Stop button, plus schedules with Cancel.

## Non-goals (3a)

Live artifacts (3b), self-updating, Calendar or Gmail, watchers, keep-awake, a usage meter in Settings, exporting data.

## Anti-goals

- Commands or file tools reaching outside the workspace.
- Background jobs eating the plan so Manas can't chat. They are light, they pause on limits, and nothing runs in a loop.
- Silent failures. A failed task or brief shows as failed with its reason.
- Slower chat: the first word still arrives in under 1.5 s, and the idle core still uses under 150 MB.

## Approaches considered

- **Scheduling:** an in-core scheduler that checks every 30 s against SQLite (**picked**: it survives restarts, catches up on wake and adds no dependency). The alternatives were one launchd job per schedule (clunky, and needs the plist rewritten for every reminder) and `node-cron` (no catch-up, and a new dependency).
- **Turning plain language into schedules:** the agent writes the cron through a tool (**picked**: Claude is good at cron, and the core checks it). A home-made natural-language parser would be brittle.
- **Confining files and commands:** file tools go through a permission check (`canUseTool`) that only allows paths inside the workspace, and Bash runs only inside Claude Code's sandbox with `allowUnsandboxedCommands: false` (**picked**). Allowing everything and trusting the prompt was rejected as unsafe.
- **Brief delivery:** a notification plus a message in General's chat (**picked**). A separate inbox page would be more UI for the same thing.

## Left to the builder

Prompt wording, journal entry length, notification text, Tasks page layout within the maiy look.
