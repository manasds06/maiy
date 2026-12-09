import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { FakeBridge } from './fake-bridge.ts';

let store: Store;
let bridge: FakeBridge;
let app: ReturnType<typeof createApp>;
let base: string;
const notes: [string, string][] = [];

beforeAll(async () => {
  store = new Store(':memory:');
  bridge = new FakeBridge();
  app = createApp({ store, bridge, notify: (t, b) => notes.push([t, b]) });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => {
  app.close();
  store.close();
});
beforeEach(() => {
  bridge.calls = [];
  bridge.tasks = [];
  notes.length = 0;
  store.clearThread('general');
});

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? (r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : undefined };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('tasks API', () => {
  it('chat turns get task tools; posted results reach Claude on the next message', async () => {
    await call('POST', '/api/agents/general/messages', { text: 'hi' });
    const tools = bridge.calls.at(-1)!.tasks!;
    expect(tools).toBeDefined();
    expect(await tools.start('Flights', 'Find flights')).toMatch(/Started/);
    await sleep(20);
    await call('POST', '/api/agents/general/messages', { text: 'thanks' });
    expect(bridge.calls.at(-1)!.prompt).toMatch(/background jobs[\s\S]*Task done: Flights[\s\S]*\n\nthanks$/);
    expect(notes).toContainEqual(['Task done: Flights', 'Task done.']);
  });

  it('does not run background jobs until asked to (after the port is ours)', () => {
    expect(app.jobs.started).toBe(false);
  });

  it('incognito gets no task tools', async () => {
    await call('POST', '/api/incognito/messages', { text: 'psst', fresh: true });
    expect(bridge.calls.at(-1)!.tasks).toBeUndefined();
  });

  it('starts, lists, shows and stops tasks', async () => {
    let release!: () => void;
    bridge.nextTask = async () => {
      await new Promise<void>((r) => (release = r));
      return { text: '', error: { code: 'interrupted', message: 'Stopped.' } };
    };
    const r = await call('POST', '/api/tasks', { agentId: 'general', prompt: 'Summarize the news', title: 'News' });
    expect(r.status).toBe(201);
    expect((await call('POST', '/api/tasks', { agentId: 'nobody', prompt: 'x' })).status).toBe(404);
    expect((await call('POST', '/api/tasks', { agentId: 'general', prompt: ' ' })).status).toBe(400);
    await sleep(10);
    const list = (await call('GET', '/api/tasks')).body;
    expect(list.tasks[0]).toMatchObject({ id: r.body.id, title: 'News', status: 'running' });
    expect((await call('GET', `/api/tasks/${r.body.id}`)).body.title).toBe('News');
    expect((await call('GET', '/api/tasks/missing')).status).toBe(404);
    expect((await call('POST', `/api/tasks/${r.body.id}/stop`)).body).toEqual({ stopped: true });
    release();
    await sleep(10);
    expect((await call('GET', `/api/tasks/${r.body.id}`)).body.status).toBe('stopped');
    bridge.nextTask = new FakeBridge().nextTask;
  });

  it('lists and cancels schedules', async () => {
    const tools = (await call('POST', '/api/agents/general/messages', { text: 'hi' }), bridge.calls.at(-1)!.tasks!);
    const id = /id: ([\w-]+)/.exec(await tools.remind('Stretch', { cron: '0 11 * * *' }))![1];
    expect((await call('GET', '/api/tasks')).body.schedules.map((s: { id: string }) => s.id)).toContain(id);
    expect((await call('DELETE', `/api/schedules/${id}`)).status).toBe(204);
    expect((await call('DELETE', `/api/schedules/${id}`)).status).toBe(404);
  });

  it('shows the journal', async () => {
    store.db.prepare("INSERT INTO journal (day, content, created_at) VALUES ('2026-12-08', 'Studied.', 1)").run();
    expect((await call('GET', '/api/journal')).body).toEqual([{ day: '2026-12-08', content: 'Studied.' }]);
  });

  it('validates brief and nudge settings', async () => {
    expect((await call('PATCH', '/api/settings', { briefs: { morning: '07:30', evening: null }, nudges: false })).body).toMatchObject({
      briefs: { morning: '07:30', evening: null },
      nudges: false,
    });
    expect((await call('PATCH', '/api/settings', { briefs: { morning: '25:00', evening: null } })).status).toBe(400);
    expect((await call('PATCH', '/api/settings', { briefs: 'soon' })).status).toBe(400);
    expect((await call('PATCH', '/api/settings', { nudges: 'false' })).status).toBe(400);
  });
});
