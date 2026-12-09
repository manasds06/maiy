import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GENERAL_AGENT_ID, Store } from '../src/db.ts';
import { TaskStore } from '../src/db-tasks.ts';

let store: Store;
let t: TaskStore;
beforeEach(() => {
  store = new Store(':memory:');
  t = new TaskStore(store);
});
afterEach(() => store.close());

describe('tasks', () => {
  it('creates, logs steps, finishes and lists newest first', () => {
    const a = t.createTask({ agentId: GENERAL_AGENT_ID, title: 'Flights', prompt: 'Find flights', source: 'chat' });
    expect(a).toMatchObject({ status: 'queued', steps: [], result: null, scheduleId: null });
    t.updateTask(a.id, { status: 'running', startedAt: 5 });
    t.appendTaskStep(a.id, { kind: 'tool', text: 'WebSearch: flights' });
    t.appendTaskStep(a.id, { kind: 'text', text: 'Found 3' });
    t.updateTask(a.id, { status: 'done', result: 'Cheapest is $90', finishedAt: 9 });
    const b = t.createTask({ agentId: GENERAL_AGENT_ID, title: 'Second', prompt: 'x', source: 'user' });
    const got = t.getTask(a.id)!;
    expect(got.steps.map((s) => s.text)).toEqual(['WebSearch: flights', 'Found 3']);
    expect(got).toMatchObject({ status: 'done', result: 'Cheapest is $90', startedAt: 5, finishedAt: 9 });
    expect(t.listTasks(10).map((x) => x.id)).toEqual([b.id, a.id]);
  });

  it('marks tasks left running by a restart as failed', () => {
    const a = t.createTask({ agentId: GENERAL_AGENT_ID, title: 'x', prompt: 'x', source: 'chat' });
    t.updateTask(a.id, { status: 'running' });
    const q = t.createTask({ agentId: GENERAL_AGENT_ID, title: 'y', prompt: 'y', source: 'chat' });
    expect(t.failRunningTasks('maiy restarted')).toBe(2);
    expect(t.getTask(a.id)).toMatchObject({ status: 'failed', error: 'maiy restarted' });
    expect(t.getTask(q.id)!.status).toBe('failed');
  });
});

describe('schedules', () => {
  it('finds due schedules and moves them on', () => {
    const r = t.createSchedule({ agentId: GENERAL_AGENT_ID, kind: 'reminder', text: 'Call mum', cron: null, at: 1000, nextRun: 1000 });
    const c = t.createSchedule({ agentId: GENERAL_AGENT_ID, kind: 'task', text: 'News', cron: '0 8 * * 1-5', at: null, nextRun: 5000 });
    expect(t.dueSchedules(1500).map((s) => s.id)).toEqual([r.id]);
    t.markScheduleRun(r.id, 1500, null);
    expect(t.getSchedule(r.id)).toMatchObject({ lastRun: 1500, nextRun: null, enabled: false });
    expect(t.dueSchedules(6000).map((s) => s.id)).toEqual([c.id]);
    t.markScheduleRun(c.id, 6000, 9000);
    expect(t.getSchedule(c.id)).toMatchObject({ nextRun: 9000, enabled: true });
    expect(t.listSchedules().map((s) => s.id)).toEqual([c.id]); // finished one-time reminders drop off
    expect(t.deleteSchedule(c.id)).toBe(true);
    expect(t.deleteSchedule(c.id)).toBe(false);
  });
});

describe('journal and nudges', () => {
  it('stores, lists and searches journal days', () => {
    t.setJournal('2026-12-08', 'Studied chapter 4 of biology.');
    t.setJournal('2026-12-09', 'Planned a hike.');
    t.setJournal('2026-12-09', 'Planned a hike with Tara.');
    expect(t.getJournal('2026-12-09')).toBe('Planned a hike with Tara.');
    expect(t.listJournal(10).map((j) => j.day)).toEqual(['2026-12-09', '2026-12-08']);
    expect(t.searchJournal('BIOLOGY').map((j) => j.day)).toEqual(['2026-12-08']);
  });

  it('remembers nudges for a while', () => {
    expect(t.nudgeSeen('essay', 1000, 100)).toBe(false);
    t.recordNudge('essay', 1000);
    expect(t.nudgeSeen('essay', 1050, 100)).toBe(true);
    expect(t.nudgeSeen('essay', 1200, 100)).toBe(false);
  });

  it('remembers when jobs last ran', () => {
    expect(t.jobLastRun('brief:morning')).toBeNull();
    t.setJobLastRun('brief:morning', 42);
    expect(t.jobLastRun('brief:morning')).toBe(42);
  });

  it('lists messages across agents in a time range', () => {
    const conv = store.threadFor(GENERAL_AGENT_ID);
    const m = store.addMessage({ conversationId: conv.id, role: 'user', content: 'hello' });
    const rows = t.messagesBetween(m.createdAt - 1, m.createdAt + 1);
    expect(rows).toEqual([{ agent: 'General', role: 'user', content: 'hello', createdAt: m.createdAt }]);
    expect(t.messagesBetween(0, m.createdAt - 1)).toEqual([]);
  });
});

describe('settings', () => {
  it('has brief times and nudges on by default', () => {
    expect(store.getSettings()).toMatchObject({ briefs: { morning: '08:00', evening: '21:00' }, nudges: true });
    expect(store.updateSettings({ briefs: { morning: '07:30', evening: null } }).briefs).toEqual({ morning: '07:30', evening: null });
  });
});
