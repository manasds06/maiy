# Tasks and Proactive (Phase 3a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Background tasks, reminders and schedules, Mac notifications, morning/evening briefs, nudges and a daily journal, with maiy running at login.

**Architecture:** An in-core `Jobs` loop ticks every 30 s over SQLite schedules and built-in jobs (briefs, nudges, journal). Tasks run as one-shot SDK queries through the bridge with a 25-turn limit and are logged step by step. Agents get file/command abilities (workspace-confined) and an in-process `tasks` MCP server. A notifier calls `osascript`.

**Tech Stack:** as phase 2 (Node 24, node:sqlite, Agent SDK, React 19).

**Spec:** `docs/superpowers/specs/2026-12-09-tasks-and-proactive-design.md`

## Global Constraints

- Workspace: `config.workspaceDir` (`~/PersonalAgent/workspace`). File tools outside it are denied; Bash only sandboxed (`sandbox.enabled`, `failIfUnavailable`, `allowUnsandboxedCommands: false`, no network, `denyRead: [home]`, `allowRead/allowWrite: [workspace]`).
- Task step limit 25 (`maxTurns`). Background model `claude-haiku-5-5`. Background jobs pause 60 min after a `usage_limit` error.
- Catch-up window 12 h. Briefs default 8:00 and 21:00; nudges 12:30 and 17:30; journal at 23:55 and on start for missed days (max 7 back).
- Nudge dedupe 2 days. Incognito never journaled.
- No personal data in tests. No co-author trailers.

## Review Focus

1. Cron edge cases: `*/15`, ranges, lists, weekday 7 = Sunday, month-end, DST-safe (computed in local time by stepping minutes).
2. A schedule whose agent was deleted runs as General (not crash).
3. Core restarted while a task was running: on start, running tasks are marked failed ("maiy restarted").
4. Paths with `..` or symlink-ish tricks (`/workspace/../x`) are denied.
5. Notification text with quotes or newlines can't break the `osascript` command (passed as argv, not interpolated).

---

### Task 1: Cron (`core/src/cron.ts`, test `core/test/cron.test.ts`)
- `parseCron(expr: string): Cron | null` (5 fields; `*`, `a-b`, `a,b`, `*/n`, `a-b/n`; dow 0–7).
- `nextRun(cron: Cron, after: Date): Date` — first minute strictly after `after`, local time, searched minute-by-minute over at most 366 days (day/hour skipping allowed).
- Tests: weekday 8 AM, every 15 min, Sunday as 7, Feb 29 / 31st, invalid strings → null.

### Task 2: Database v3 (`core/src/db.ts`, test `core/test/db-tasks.test.ts`)
- Tables: `tasks(id, agent_id, title, prompt, status, result, error, steps JSON, source, schedule_id, created_at, started_at, finished_at)`, `schedules(id, agent_id, kind 'reminder'|'task', text, cron, at, next_run, last_run, enabled, created_at)`, `journal(day TEXT PRIMARY KEY, content, created_at)`, `nudges(key, created_at)`, `jobs_state(name PRIMARY KEY, last_run)`.
- Settings add `briefs: { morning: '08:00'|null, evening: '21:00'|null }`, `nudges: boolean` (default true).
- Methods: `createTask`, `updateTask`, `getTask`, `listTasks(limit)`, `appendTaskStep`, `failRunningTasks(reason)`; `createSchedule`, `listSchedules`, `getSchedule`, `deleteSchedule`, `dueSchedules(now)`, `markScheduleRun(id, ranAt, nextRun|null)`; `setJournal(day, content)`, `getJournal(day)`, `searchJournal(text)`, `listJournal(limit)`; `nudgeSeen(key, withinMs)`, `recordNudge(key)`; `jobLastRun(name)`, `setJobLastRun(name, t)`; `messagesBetween(from, to)` across agents (not incognito; incognito never stored anyway).

### Task 3: Abilities and task tools in the bridge (`core/src/agent.ts`, `core/src/abilities.ts`)
- Ability ids: `WebSearch`, `WebFetch`, `Files` (→ Read, Write, Edit, Glob, Grep), `Commands` (→ Bash). `PHASE_TOOLS` in config lists them; General gets all.
- `insideWorkspace(path, workspace): boolean` (resolve, reject `..` escapes).
- `canUseTool` allows file tools only for paths inside the workspace; Bash allowed only with sandbox on.
- `TurnRequest.taskTools?: TaskTools` → in-process server `tasks` with `create_reminder`, `schedule_task`, `list_schedules`, `cancel_schedule`, `start_task`, `read_journal`, `search_journal`.
- `AgentBridge.runTask(req: TaskRequest, onStep): Promise<TaskResult>` — one-shot `query` with `maxTurns: 25`, `persistSession: false`, memory block (read-only, no memory tools), abilities; also used for briefs/nudges/journal with `model: haiku`, no tools.
- Tests with mocked SDK.

### Task 4: Jobs, tasks runner, notifier (`core/src/jobs.ts`, `core/src/notify.ts`)
- `notify(title, body)` → `execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body])`; injectable.
- `class Jobs { start(); stop(); tick(now); runTask(taskId); startTask(agentId, prompt, source) }` handles due schedules (reminder → notify + chat message; task → run), briefs, nudges, journal, catch-up, usage pause, stuck-task cleanup on start.
- Tests with fake bridge/notifier and fake clock.

### Task 5: Server routes and events (`core/src/server.ts`)
- `GET /api/tasks`, `GET /api/tasks/:id`, `POST /api/agents/:id/tasks {prompt}`, `POST /api/tasks/:id/stop`; `GET /api/schedules`, `DELETE /api/schedules/:id`; `GET /api/journal`; settings accept `briefs`, `nudges`. Events: `task` (updated task), `notice` (notification), `messages` ({agentId}) when the core posts into a chat.
- Chat turns pass `taskTools`.

### Task 6: Web (Tasks page, composer “Run as a task”, abilities, Settings briefs, Journal list, live notices)

### Task 7: Background login item and end-to-end
- `scripts/background.mjs install|uninstall|status`, npm scripts, README.
- Real check: schedule a brief and a nudge a minute ahead with the real subscription and see notifications; code review; push.
