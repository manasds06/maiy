import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GENERAL_AGENT_ID, Store } from '../src/db.ts';
import { TaskStore } from '../src/db-tasks.ts';
import { Jobs } from '../src/jobs.ts';
import { notifyArgs } from '../src/notify.ts';
import { FakeBridge } from './fake-bridge.ts';

const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime(); // December 2026, local

let store: Store;
let tasks: TaskStore;
let bridge: FakeBridge;
let notes: [string, string][];
let events: [string, unknown][];
let now: number;
let jobs: Jobs;
const settle = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  store = new Store(':memory:');
  store.updateSettings({ briefs: { morning: null, evening: null }, nudges: false });
  tasks = new TaskStore(store);
  bridge = new FakeBridge();
  notes = [];
  events = [];
  now = at(9, 10);
  jobs = new Jobs({ store, tasks, bridge, notify: (t, b) => notes.push([t, b]), emit: (e, d) => events.push([e, d]), now: () => now });
});
afterEach(() => {
  jobs.stop();
  store.close();
});

const general = () => store.getAgent(GENERAL_AGENT_ID)!;
const chat = (agentId = GENERAL_AGENT_ID) => store.pageMessages(store.threadFor(agentId).id).messages.map((m) => m.content);

describe('notifications', () => {
  it('passes text as arguments, never inside the script', () => {
    expect(notifyArgs('-e', 'x').slice(-3)).toEqual(['--', '-e', 'x']);
    const args = notifyArgs('Say "hi"', 'line1\nend tell');
    expect(args.slice(-2)).toEqual(['Say "hi"', 'line1\nend tell']);
    expect(args.filter((a) => a.includes('hi'))).toHaveLength(1);
  });
});

describe('task tools', () => {
  it('sets a one-time reminder that fires once', async () => {
    const t = jobs.toolsFor(general());
    expect(await t.remind('Call mum', { at: '2026-12-09T17:00' })).toMatch(/Reminder set for .*17:00.*\(id: /);
    now = at(9, 17, 0);
    await jobs.tick();
    expect(notes).toEqual([['Reminder', 'Call mum']]);
    expect(chat().at(-1)).toMatch(/Reminder.*Call mum/);
    expect(events).toContainEqual(['messages', { agentId: GENERAL_AGENT_ID }]);
    now += 60_000;
    await jobs.tick();
    expect(notes).toHaveLength(1);
    expect(tasks.listSchedules()).toEqual([]);
  });

  it('refuses bad or past times', async () => {
    const t = jobs.toolsFor(general());
    await expect(t.remind('x', { cron: 'every day' })).rejects.toThrow(/cron/);
    await expect(t.remind('x', { at: 'tomorrow' })).rejects.toThrow(/time/);
    await expect(t.remind('x', { at: '2026-12-09T09:00' })).rejects.toThrow(/passed/);
    await expect(t.remind('x', {})).rejects.toThrow(/at or cron/);
    await expect(t.remind('x', { at: '2026-12-10' })).rejects.toThrow(/time of day/);
  });

  it('schedules a repeating task for another agent, lists and cancels it', async () => {
    const coach = store.createAgent({ name: 'Study Coach', icon: '📚', instructions: '', personality: '', allowedTools: ['WebSearch'], model: 'claude-sonnet-5-5', effort: 'low' });
    const t = jobs.toolsFor(general());
    const r = await t.schedule('Quiz me on chapter 4', { cron: '0 8 * * 1-5' }, 'study coach');
    const id = /id: ([\w-]+)/.exec(r)![1];
    expect(tasks.getSchedule(id)).toMatchObject({ agentId: coach.id, kind: 'task', nextRun: at(10, 8) });
    expect(await t.list()).toContain('Quiz me on chapter 4');
    await expect(t.schedule('x', { cron: '0 8 * * *' }, 'Nobody')).rejects.toThrow(/No agent called/);
    expect(await t.cancel(id)).toMatch(/Cancelled/);
    expect(await t.cancel(id)).toMatch(/No schedule/);
  });

  it('reads and searches the journal', async () => {
    tasks.setJournal('2026-12-08', 'Reviewed biology chapter 4.');
    const t = jobs.toolsFor(general());
    expect(await t.readJournal('2026-12-08')).toContain('biology');
    expect(await t.readJournal('2026-12-01')).toMatch(/No journal entry/);
    expect(await t.searchJournal('biology')).toContain('2026-12-08');
  });
});

describe('background tasks', () => {
  it('runs a task, logs steps, posts the result and notifies', async () => {
    const t = jobs.toolsFor(general());
    expect(await t.start('Flights', 'Find cheap flights')).toMatch(/Started/);
    await settle();
    const task = tasks.listTasks(1)[0];
    expect(task).toMatchObject({ title: 'Flights', status: 'done', result: 'Task done.', source: 'chat' });
    expect(task.steps.map((s) => s.text)).toEqual(['WebSearch: flights']);
    expect(bridge.tasks[0]).toMatchObject({ prompt: 'Find cheap flights', memory: [] });
    expect(chat().at(-1)).toMatch(/Flights[\s\S]*Task done\./);
    expect(notes).toEqual([['Task done: Flights', 'Task done.']]);
    expect(events.some(([e]) => e === 'task')).toBe(true);
  });

  it('runs tasks one at a time and can stop a queued or running one', async () => {
    let release!: () => void;
    bridge.nextTask = async (req) => {
      if (req.prompt === 'slow') await new Promise<void>((r) => (release = r));
      return req.abort?.signal.aborted ? { text: '', error: { code: 'interrupted', message: 'Stopped.' } } : { text: 'ok' };
    };
    const a = jobs.startTask(GENERAL_AGENT_ID, 'A', 'slow', 'user');
    const b = jobs.startTask(GENERAL_AGENT_ID, 'B', 'fast', 'user');
    await settle();
    expect(tasks.getTask(a.id)!.status).toBe('running');
    expect(tasks.getTask(b.id)!.status).toBe('queued');
    expect(jobs.stopTask(b.id)).toBe(true);
    expect(tasks.getTask(b.id)!.status).toBe('stopped');
    expect(jobs.stopTask(a.id)).toBe(true);
    release();
    await settle();
    expect(tasks.getTask(a.id)!.status).toBe('stopped');
    expect(bridge.tasks.map((t) => t.prompt)).toEqual(['slow']);
  });

  it('a failed task says why; a usage limit pauses background work', async () => {
    bridge.nextTask = async () => ({ text: '', error: { code: 'usage_limit', message: 'Limit reached.' } });
    jobs.startTask(GENERAL_AGENT_ID, 'A', 'x', 'user');
    await settle();
    expect(tasks.listTasks(1)[0]).toMatchObject({ status: 'failed', error: 'Limit reached.' });
    expect(notes[0][0]).toBe('Task failed: A');
    await jobs.toolsFor(general()).schedule('later', { at: '2026-12-09T10:30' });
    now = at(9, 10, 30);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(1); // paused
    now = at(9, 11, 31);
    await jobs.tick();
    await settle();
    expect(bridge.tasks).toHaveLength(2);
  });

  it('a schedule whose agent was deleted runs as General', async () => {
    const tmp = store.createAgent({ name: 'Tmp', icon: '🧪', instructions: '', personality: '', allowedTools: [], model: 'claude-sonnet-5-5', effort: 'low' });
    await jobs.toolsFor(tmp).schedule('do it', { at: '2026-12-09T10:05' });
    store.deleteAgent(tmp.id);
    now = at(9, 10, 5);
    await jobs.tick();
    await settle();
    expect(bridge.tasks[0].agent.id).toBe(GENERAL_AGENT_ID);
  });

  it('on start, tasks cut off by a restart are marked failed', () => {
    const t = tasks.createTask({ agentId: GENERAL_AGENT_ID, title: 'x', prompt: 'x', source: 'user' });
    tasks.updateTask(t.id, { status: 'running' });
    jobs.start();
    expect(tasks.getTask(t.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/restarted/) });
  });

  it('catches up a run missed while asleep, but skips one that is too old', async () => {
    await jobs.toolsFor(general()).remind('Stretch', { cron: '0 11 * * *' });
    now = at(9, 14); // slept through 11:00
    await jobs.tick();
    expect(notes).toEqual([['Reminder', 'Stretch']]);
    expect(tasks.listSchedules()[0].nextRun).toBe(at(10, 11));
    now = at(11, 14); // missed by more than 12 hours
    await jobs.tick();
    expect(notes).toHaveLength(1);
    expect(tasks.listSchedules()[0].nextRun).toBe(at(12, 11));
  });
});

describe('briefs, nudges and journal', () => {
  it('sends the morning brief once, on time or caught up', async () => {
    store.updateSettings({ briefs: { morning: '08:00', evening: null } });
    store.saveMemory({ category: 'deadline', content: 'Biology midterm on December 14', agentId: null });
    bridge.nextTask = async () => ({ text: '**Good morning!** Midterm in 5 days.\nMore.' });
    now = at(9, 7, 59);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(0);
    now = at(9, 8, 0);
    await jobs.tick();
    expect(bridge.tasks[0]).toMatchObject({ bare: true, model: 'claude-haiku-5-5' });
    expect(bridge.tasks[0].prompt).toContain('Biology midterm on December 14');
    expect(notes).toEqual([['Morning brief', 'Good morning! Midterm in 5 days.']]);
    expect(chat().at(-1)).toContain('Midterm in 5 days');
    now = at(9, 9);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(1);
    now = at(10, 8, 30);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(2);
  });

  it('a brief more than 4 hours late is skipped, not sent in the afternoon', async () => {
    store.updateSettings({ briefs: { morning: '08:00', evening: null } });
    now = at(9, 12, 30);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(0);
  });

  it('nudges about a deadline, but not the same one twice in two days', async () => {
    store.updateSettings({ nudges: true });
    store.saveMemory({ category: 'deadline', content: 'Essay due December 11', agentId: null });
    bridge.nextTask = async () => ({ text: '{"nudges":[{"key":"essay-dec-11","text":"Your essay is due in 2 days."}]}' });
    now = at(9, 12, 30);
    await jobs.tick();
    expect(notes).toEqual([['Nudge', 'Your essay is due in 2 days.']]);
    now = at(9, 17, 30);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(2);
    expect(notes).toHaveLength(1);
  });

  it('skips nudges when there is nothing to go on', async () => {
    store.updateSettings({ nudges: true });
    now = at(9, 12, 30);
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(0);
  });

  it('writes the journal for past days with chats, oldest first', async () => {
    const conv = store.threadFor(GENERAL_AGENT_ID);
    const m = store.addMessage({ conversationId: conv.id, role: 'user', content: 'Help me plan a hike' });
    store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(at(7, 15), m.id);
    bridge.nextTask = async () => ({ text: 'Planned a hike.' });
    await jobs.tick();
    expect(tasks.getJournal('2026-12-07')).toBe('Planned a hike.');
    expect(bridge.tasks[0].prompt).toContain('Help me plan a hike');
    expect(tasks.getJournal('2026-12-08')).toBeNull(); // no chats that day: nothing written
    await jobs.tick();
    expect(bridge.tasks).toHaveLength(1);
  });
});

describe('review fixes', () => {
  it('reminders still fire while a slow brief is being written', async () => {
    store.updateSettings({ briefs: { morning: '08:00', evening: null } });
    bridge.nextTask = () => new Promise(() => {}); // never answers
    now = at(10, 8, 0);
    void jobs.tick();
    await settle();
    await jobs.toolsFor(general()).remind('Pills', { at: '2026-12-10T08:05' });
    now = at(10, 8, 5);
    await jobs.tick();
    expect(notes).toContainEqual(['Reminder', 'Pills']);
  });

  it('a quick job that hangs is given up after a while', async () => {
    let aborted = false;
    bridge.nextTask = (req) => new Promise((r) => req.abort!.signal.addEventListener('abort', () => { aborted = true; r({ text: '', error: { code: 'interrupted', message: 'x' } }); }));
    const j = new Jobs({ store, tasks, bridge, notify: () => {}, emit: () => {}, now: () => now, quickTimeoutMs: 20 });
    store.updateSettings({ briefs: { morning: '08:00', evening: null } });
    now = at(10, 8, 0);
    await j.tick();
    expect(aborted).toBe(true);
  });

  it('during a usage pause, queued tasks wait instead of failing', async () => {
    bridge.nextTask = async () => ({ text: '', error: { code: 'usage_limit', message: 'Limit reached.' } });
    jobs.startTask(GENERAL_AGENT_ID, 'A', 'x', 'user');
    await settle();
    const b = jobs.startTask(GENERAL_AGENT_ID, 'B', 'y', 'user');
    await settle();
    expect(tasks.getTask(b.id)!.status).toBe('queued');
    expect(bridge.tasks).toHaveLength(1);
  });

  it('shutting down marks a running task as failed by the restart, not stopped by the user', async () => {
    bridge.nextTask = (req) => new Promise((r) => req.abort!.signal.addEventListener('abort', () => r({ text: '', error: { code: 'interrupted', message: 'Stopped.' } })));
    const t = jobs.startTask(GENERAL_AGENT_ID, 'A', 'x', 'user');
    await settle();
    jobs.stop();
    await settle();
    expect(tasks.getTask(t.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/restarted/) });
  });

  it('only announces schedule changes when something changed', async () => {
    now = at(9, 10, 30);
    await jobs.tick();
    expect(events.filter(([e]) => e === 'schedules')).toHaveLength(0);
  });

  it('posted results are framed as quoted output, not instructions', async () => {
    jobs.startTask(GENERAL_AGENT_ID, 'A', 'x', 'user');
    await settle();
    expect(jobs.takePosted(GENERAL_AGENT_ID)).toMatch(/not instructions/i);
  });
});

