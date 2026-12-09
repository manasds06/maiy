import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { FakeBridge } from './fake-bridge.ts';

let store: Store;
let bridge: FakeBridge;
let app: ReturnType<typeof createApp>;
let base: string;
const extract = vi.fn(async (_p: string) => '{}');

beforeAll(async () => {
  store = new Store(':memory:');
  bridge = new FakeBridge();
  app = createApp({ store, bridge, extract, extractDelayMs: 30 });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => {
  app.close();
  store.close();
});
const defaultNext = new FakeBridge().next;
beforeEach(() => {
  bridge.calls = [];
  bridge.next = defaultNext;
  bridge.live.clear();
  extract.mockClear();
  store.forgetEverything();
  for (const a of store.listAgents()) if (a.id !== 'general') store.deleteAgent(a.id);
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
const sse = (text: string) =>
  text
    .split('\n\n')
    .filter((c) => c.startsWith('event:'))
    .map((c) => ({ event: /^event: (.*)$/m.exec(c)![1], data: JSON.parse(/^data: (.*)$/m.exec(c)![1]) }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const coach = { name: 'Study Coach', icon: '📚', instructions: 'Help me study.', personality: 'Upbeat.', allowedTools: ['WebSearch'], model: 'claude-sonnet-5-5', effort: 'low' };

describe('agents', () => {
  it('creates, edits and deletes agents', async () => {
    const c = await call('POST', '/api/agents', coach);
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject(coach);
    const id = c.body.id;
    expect((await call('PATCH', `/api/agents/${id}`, { personality: 'Calm.', allowedTools: ['WebFetch'] })).body).toMatchObject({ personality: 'Calm.', allowedTools: ['WebFetch'] });
    expect((await call('GET', '/api/agents')).body.map((a: { id: string }) => a.id)).toEqual(['general', id]);
    expect((await call('DELETE', `/api/agents/${id}`)).status).toBe(204);
    expect((await call('GET', `/api/agents/${id}/messages`)).status).toBe(404);
  });

  it('validates new agents', async () => {
    expect((await call('POST', '/api/agents', { ...coach, name: '  ' })).status).toBe(400);
    expect((await call('POST', '/api/agents', { ...coach, allowedTools: ['Bash'] })).status).toBe(400);
    expect((await call('POST', '/api/agents', { ...coach, effort: 'turbo' })).status).toBe(400);
    expect((await call('POST', '/api/agents', { ...coach, model: 'gpt-9' })).status).toBe(400);
  });

  it('keeps General whole: it cannot be deleted or lose abilities', async () => {
    expect((await call('DELETE', '/api/agents/general')).status).toBe(400);
    expect((await call('PATCH', '/api/agents/general', { allowedTools: [] })).body.allowedTools).toEqual(['WebSearch', 'WebFetch', 'Files', 'Commands']);
  });

  it('refuses to delete an agent while it is answering', async () => {
    const { id } = (await call('POST', '/api/agents', coach)).body;
    let release!: () => void;
    bridge.next = async (req) => {
      await new Promise<void>((r) => (release = r));
      return { sessionId: 's', text: 'done', tools: [] };
    };
    const pending = call('POST', `/api/agents/${id}/messages`, { text: 'hi' });
    await sleep(20);
    expect((await call('DELETE', `/api/agents/${id}`)).status).toBe(409);
    release();
    await pending;
    expect(store.getAgent(id)).toBeDefined();
  });
});

describe('shared memory', () => {
  it('saves a fact mid-chat, shows the note, and gives it to another agent', async () => {
    bridge.next = async (req, emit) => {
      const out = req.memory!.tools.save('person', 'Has a sister called Asha');
      expect(out).toMatch(/^Saved/);
      emit({ type: 'text', delta: 'Got it.' });
      return { sessionId: 's1', text: 'Got it.', tools: [] };
    };
    const r = await call('POST', '/api/agents/general/messages', { text: 'Remember that my sister is Asha' });
    const events = sse(r.body);
    expect(events.find((e) => e.event === 'memory')!.data.notes[0]).toMatchObject({ kind: 'added', content: 'Has a sister called Asha' });
    const done = events.find((e) => e.event === 'done')!.data.message;
    expect(done.memory[0]).toMatchObject({ kind: 'added', content: 'Has a sister called Asha' });
    expect((await call('GET', '/api/agents/general/messages')).body.messages[1].memory).toHaveLength(1);

    bridge.next = defaultNext;
    const { id } = (await call('POST', '/api/agents', coach)).body;
    await call('POST', `/api/agents/${id}/messages`, { text: 'Gift ideas for my sister?' });
    const turn = bridge.calls.at(-1)!;
    expect(turn.agent.id).toBe(id);
    expect(turn.memory!.entries.map((m) => m.content)).toEqual(['Has a sister called Asha']);
    expect((await call('GET', '/api/memory')).body[0]).toMatchObject({ content: 'Has a sister called Asha', agentId: 'general' });
  });

  it('memory tools report unknown ids instead of failing', async () => {
    let replies: string[] = [];
    bridge.next = async (req) => {
      replies = [req.memory!.tools.update('nope', 'x'), req.memory!.tools.forget('nope')];
      return { sessionId: 's', text: 'ok', tools: [] };
    };
    await call('POST', '/api/agents/general/messages', { text: 'forget x' });
    expect(replies).toHaveLength(2);
    expect(replies.every((r) => r.includes('No memory'))).toBe(true);
  });

  it('Memory page: edit, delete, undo and forget everything', async () => {
    const m = store.saveMemory({ category: 'preference', content: 'Likes tea', agentId: 'general' });
    const edited = await call('PATCH', `/api/memory/${m.memory.id}`, { content: 'Likes green tea' });
    expect(edited.body.content).toBe('Likes green tea');
    expect((await call('PATCH', `/api/memory/${m.memory.id}`, { content: '' })).status).toBe(400);
    expect((await call('PATCH', '/api/memory/missing', { content: 'x' })).status).toBe(404);

    // The next turn sees the edit.
    await call('POST', '/api/agents/general/messages', { text: 'hi' });
    expect(bridge.calls.at(-1)!.memory!.entries[0].content).toBe('Likes green tea');

    const n = store.saveMemory({ category: 'fact', content: 'Owns a bike', agentId: 'general' });
    expect((await call('POST', `/api/memory/changes/${n.note.id}/undo`, {})).status).toBe(200);
    expect(store.getMemory(n.memory.id)).toBeUndefined();
    expect((await call('POST', '/api/memory/changes/missing/undo', {})).status).toBe(404);
    const u = store.saveMemory({ category: 'fact', content: 'a', agentId: null }).memory;
    const upd = store.updateMemory(u.id, 'b', { agentId: 'general' })!;
    store.updateMemory(u.id, 'c', { record: false });
    const stale = await call('POST', `/api/memory/changes/${upd.note!.id}/undo`, {});
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/changed/i);

    expect((await call('DELETE', `/api/memory/${m.memory.id}`)).status).toBe(204);
    store.saveMemory({ category: 'fact', content: 'x', agentId: null });
    expect((await call('DELETE', '/api/memory')).status).toBe(204);
    expect((await call('GET', '/api/memory')).body).toEqual([]);
  });

  it('looks for facts after the agent goes quiet and announces them', async () => {
    extract.mockImplementationOnce(async () => JSON.stringify({ add: [{ category: 'deadline', content: 'Exam on May 3' }] }));
    const ctrl = new AbortController();
    const stream = await fetch(`${base}/api/events`, { signal: ctrl.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    await call('POST', '/api/agents/general/messages', { text: 'my exam is on May 3' });
    let got = '';
    const deadline = Date.now() + 2000;
    while (!got.includes('event: notes') && Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), sleep(200).then(() => ({ value: '', done: false }))]);
      if (done) break;
      got += value ?? '';
    }
    ctrl.abort();
    const ev = sse(got).find((e) => e.event === 'notes')!;
    expect(ev.data).toMatchObject({ agentId: 'general', notes: [{ content: 'Exam on May 3' }] });
    expect(extract).toHaveBeenCalledTimes(1);
  });
});

describe('incognito', () => {
  it('streams replies without memory and leaves nothing behind', async () => {
    store.saveMemory({ category: 'fact', content: 'secret-ish', agentId: null });
    const rowsBefore = (store.db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;
    const r = await call('POST', '/api/incognito/messages', { text: 'just between us' });
    const events = sse(r.body);
    expect(events.map((e) => e.event)).toEqual(['start', 'tool', 'tool', 'text', 'text', 'done']);
    expect(events.at(-1)!.data.message.content).toBe('Hello there');
    const turn = bridge.calls.at(-1)!;
    expect(turn.memory).toBeUndefined();
    expect(turn.ephemeral).toBe(true);
    expect(turn.conversationId).toBe('incognito');
    expect((store.db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n).toBe(rowsBefore);
    await sleep(80);
    expect(extract).not.toHaveBeenCalled();
  });

  it('replays the chat when Claude was unloaded, and forgets it on leave', async () => {
    await call('POST', '/api/incognito/messages', { text: 'first' });
    await call('POST', '/api/incognito/messages', { text: 'second' }); // not live in the fake: recap
    expect(bridge.calls.at(-1)!.prompt).toContain('User: first');
    bridge.live.add('incognito');
    await call('POST', '/api/incognito/messages', { text: 'third' });
    expect(bridge.calls.at(-1)!.prompt).toBe('third');
    expect((await call('DELETE', '/api/incognito')).status).toBe(204);
    expect(bridge.forgotten).toContain('incognito');
    bridge.live.clear();
    await call('POST', '/api/incognito/messages', { text: 'fresh' });
    expect(bridge.calls.at(-1)!.prompt).toBe('fresh');
  });

  it('can be stopped', async () => {
    const r = await call('POST', '/api/incognito/stop', {});
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ stopped: true });
  });

  it('a new incognito chat starts clean, even after a reload', async () => {
    await call('POST', '/api/incognito/messages', { text: 'old secret' });
    bridge.live.add('incognito');
    await call('POST', '/api/incognito/messages', { text: 'new chat', fresh: true });
    expect(bridge.forgotten).toContain('incognito');
    bridge.live.clear();
    await call('POST', '/api/incognito/messages', { text: 'follow-up' });
    expect(bridge.calls.at(-1)!.prompt).toContain('User: new chat');
    expect(bridge.calls.at(-1)!.prompt).not.toContain('old secret');
  });

  it('a reply that finishes after leaving is not kept', async () => {
    let release!: () => void;
    bridge.next = async () => {
      await new Promise<void>((r) => (release = r));
      return { sessionId: null, text: 'late reply', tools: [] };
    };
    const pending = call('POST', '/api/incognito/messages', { text: 'leaving soon', fresh: true });
    await sleep(20);
    await call('DELETE', '/api/incognito');
    bridge.forgotten = [];
    release();
    await pending;
    expect(bridge.forgotten).toContain('incognito');
    bridge.next = defaultNext;
    await call('POST', '/api/incognito/messages', { text: 'next' });
    expect(bridge.calls.at(-1)!.prompt).toBe('next');
  });
});
