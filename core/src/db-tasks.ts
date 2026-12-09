import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './db.ts';

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';
export interface TaskStep {
  at: number;
  kind: 'tool' | 'text';
  text: string;
}
export interface Task {
  id: string;
  agentId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  steps: TaskStep[];
  /** Who started it: an agent in chat, a schedule, or the user from the composer. */
  source: 'chat' | 'schedule' | 'user';
  scheduleId: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface Schedule {
  id: string;
  agentId: string;
  /** A reminder just notifies; a task runs the text as a task. */
  kind: 'reminder' | 'task';
  text: string;
  /** Repeating schedules have a cron; one-time ones have `at`. */
  cron: string | null;
  at: number | null;
  nextRun: number | null;
  lastRun: number | null;
  enabled: boolean;
  createdAt: number;
}

export interface JournalEntry {
  day: string;
  content: string;
}

/** Tables for phase 3 (user_version 3). Safe to run more than once. */
export function migrateTasks(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      steps TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL,
      schedule_id TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS tasks_created ON tasks(created_at DESC);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      cron TEXT,
      at INTEGER,
      next_run INTEGER,
      last_run INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS journal (day TEXT PRIMARY KEY, content TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS nudges (key TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs_state (name TEXT PRIMARY KEY, last_run INTEGER NOT NULL);
    PRAGMA user_version = 3;
  `);
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const toTask = (r: Row): Task => ({
  id: r.id as string,
  agentId: r.agent_id as string,
  title: r.title as string,
  prompt: r.prompt as string,
  status: r.status as TaskStatus,
  result: (r.result as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  steps: JSON.parse(r.steps as string),
  source: r.source as Task['source'],
  scheduleId: (r.schedule_id as string | null) ?? null,
  createdAt: Number(r.created_at),
  startedAt: num(r.started_at),
  finishedAt: num(r.finished_at),
});

const toSchedule = (r: Row): Schedule => ({
  id: r.id as string,
  agentId: r.agent_id as string,
  kind: r.kind as Schedule['kind'],
  text: r.text as string,
  cron: (r.cron as string | null) ?? null,
  at: num(r.at),
  nextRun: num(r.next_run),
  lastRun: num(r.last_run),
  enabled: Boolean(r.enabled),
  createdAt: Number(r.created_at),
});

const MAX_STEPS = 200;

/** Tasks, schedules, the journal and background-job bookkeeping, in the same database as Store. */
export class TaskStore {
  private readonly db: DatabaseSync;
  constructor(store: Store) {
    this.db = store.db;
  }

  // Tasks
  createTask(t: Pick<Task, 'agentId' | 'title' | 'prompt' | 'source'> & { scheduleId?: string | null }): Task {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO tasks (id, agent_id, title, prompt, status, source, schedule_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, t.agentId, t.title, t.prompt, 'queued', t.source, t.scheduleId ?? null, Date.now());
    return this.getTask(id)!;
  }

  getTask(id: string): Task | undefined {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? toTask(r) : undefined;
  }

  listTasks(limit: number): Task[] {
    return (this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as Row[]).map(toTask);
  }

  updateTask(id: string, patch: Partial<Pick<Task, 'status' | 'result' | 'error' | 'startedAt' | 'finishedAt'>>) {
    const cols: Record<string, string> = { status: 'status', result: 'result', error: 'error', startedAt: 'started_at', finishedAt: 'finished_at' };
    for (const [k, v] of Object.entries(patch)) {
      if (cols[k] && v !== undefined) this.db.prepare(`UPDATE tasks SET ${cols[k]} = ? WHERE id = ?`).run(v, id);
    }
  }

  appendTaskStep(id: string, step: Omit<TaskStep, 'at'>) {
    const t = this.getTask(id);
    if (!t) return;
    const steps = [...t.steps, { at: Date.now(), kind: step.kind, text: step.text.slice(0, 2000) }].slice(-MAX_STEPS);
    this.db.prepare('UPDATE tasks SET steps = ? WHERE id = ?').run(JSON.stringify(steps), id);
  }

  /** On start: anything still queued or running was cut off by a restart. */
  failRunningTasks(reason: string): number {
    const r = this.db
      .prepare("UPDATE tasks SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('queued', 'running')")
      .run(reason, Date.now());
    return Number(r.changes);
  }

  // Schedules
  createSchedule(s: Pick<Schedule, 'agentId' | 'kind' | 'text' | 'cron' | 'at' | 'nextRun'>): Schedule {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO schedules (id, agent_id, kind, text, cron, at, next_run, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, s.agentId, s.kind, s.text, s.cron, s.at, s.nextRun, Date.now());
    return this.getSchedule(id)!;
  }

  getSchedule(id: string): Schedule | undefined {
    const r = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined;
    return r ? toSchedule(r) : undefined;
  }

  /** Active schedules, soonest first. */
  listSchedules(): Schedule[] {
    return (this.db.prepare('SELECT * FROM schedules WHERE enabled = 1 ORDER BY next_run, created_at').all() as Row[]).map(toSchedule);
  }

  deleteSchedule(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes) > 0;
  }

  dueSchedules(now: number): Schedule[] {
    return (
      this.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ? ORDER BY next_run').all(now) as Row[]
    ).map(toSchedule);
  }

  /** Record a run. A null next run ends the schedule (one-time reminders). */
  markScheduleRun(id: string, ranAt: number, nextRun: number | null) {
    this.db.prepare('UPDATE schedules SET last_run = ?, next_run = ?, enabled = ? WHERE id = ?').run(ranAt, nextRun, nextRun === null ? 0 : 1, id);
  }

  // Journal
  setJournal(day: string, content: string) {
    this.db
      .prepare('INSERT INTO journal (day, content, created_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET content = excluded.content')
      .run(day, content, Date.now());
  }

  getJournal(day: string): string | null {
    const r = this.db.prepare('SELECT content FROM journal WHERE day = ?').get(day) as { content: string } | undefined;
    return r?.content ?? null;
  }

  listJournal(limit: number): JournalEntry[] {
    return this.db.prepare('SELECT day, content FROM journal ORDER BY day DESC LIMIT ?').all(limit) as unknown as JournalEntry[];
  }

  searchJournal(text: string): JournalEntry[] {
    const like = `%${text.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    return this.db.prepare("SELECT day, content FROM journal WHERE content LIKE ? ESCAPE '\\' ORDER BY day DESC LIMIT 20").all(like) as unknown as JournalEntry[];
  }

  // Nudges and job bookkeeping
  nudgeSeen(key: string, now: number, withinMs: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM nudges WHERE key = ? AND created_at > ?').get(key, now - withinMs));
  }

  recordNudge(key: string, now: number) {
    this.db.prepare('DELETE FROM nudges WHERE created_at < ?').run(now - 30 * 86_400_000);
    this.db.prepare('INSERT INTO nudges (key, created_at) VALUES (?, ?)').run(key, now);
  }

  jobLastRun(name: string): number | null {
    const r = this.db.prepare('SELECT last_run FROM jobs_state WHERE name = ?').get(name) as { last_run: number } | undefined;
    return r ? Number(r.last_run) : null;
  }

  setJobLastRun(name: string, t: number) {
    this.db.prepare('INSERT INTO jobs_state (name, last_run) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_run = excluded.last_run').run(name, t);
  }

  /** Chat messages from every agent in [from, to), oldest first. Incognito is never stored, so never here. */
  messagesBetween(from: number, to: number): { agent: string; role: 'user' | 'assistant'; content: string; createdAt: number }[] {
    return (
      this.db
        .prepare(
          `SELECT a.name AS agent, m.role, m.content, m.created_at FROM messages m
           JOIN conversations c ON c.id = m.conversation_id JOIN agents a ON a.id = c.agent_id
           WHERE m.created_at >= ? AND m.created_at < ? ORDER BY m.created_at, m.rowid`,
        )
        .all(from, to) as Row[]
    ).map((r) => ({ agent: r.agent as string, role: r.role as 'user' | 'assistant', content: r.content as string, createdAt: Number(r.created_at) }));
  }
}
