import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { AgentBridge, TurnEvent, TurnRequest, TurnResult } from '../src/agent.ts';
import { Store } from '../src/db.ts';
import { createApp } from '../src/server.ts';

class FakeBridge implements AgentBridge {
  calls: TurnRequest[] = [];
  warmed: string[] = [];
  next: (req: TurnRequest, emit: (e: TurnEvent) => void) => Promise<TurnResult> = async (req, emit) => {
    emit({ type: 'tool', status: 'start', tool: { id: 't1', name: 'WebSearch', detail: 'weather' } });
    emit({ type: 'tool', status: 'end', tool: { id: 't1', name: 'WebSearch' } });
    emit({ type: 'text', delta: 'Hello ' });
    emit({ type: 'text', delta: 'there' });
    return { sessionId: req.sessionId ?? 'sess-new', text: 'Hello there', tools: [{ id: 't1', name: 'WebSearch', detail: 'weather' }] };
  };
  runTurn(req: TurnRequest, onEvent: (e: TurnEvent) => void) {
    this.calls.push(req);
    return this.next(req, onEvent);
  }
  warm(req: Omit<TurnRequest, 'prompt'>) {
    this.warmed.push(req.conversationId);
  }
  spares = 0;
  warmSpare() {
    this.spares++;
  }
  async interrupt() {
    return true;
  }
  forgotten: string[] = [];
  forget(id: string) {
    this.forgotten.push(id);
  }
  live = new Set<string>();
  hasLive(id: string) {
    return this.live.has(id);
  }
  async status() {
    return { signedIn: true, method: 'claude.ai' };
  }
  stats() {
    return { liveSessions: 0, spare: 'none' as const };
  }
  async shutdown() {}
}

let server: Server;
let base: string;
let store: Store;
let bridge: FakeBridge;

beforeAll(async () => {
  store = new Store(':memory:');
  bridge = new FakeBridge();
  server = createApp({ store, bridge });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  store.close();
});
beforeEach(() => {
  bridge.calls = [];
  bridge.warmed = [];
  bridge.spares = 0;
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? (r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : undefined };
};

function parseSse(text: string) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((chunk) => {
      const event = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = /^data: (.*)$/m.exec(chunk)?.[1];
      return { event, data: data ? JSON.parse(data) : undefined };
    });
}

const G = '/api/agents/general';

describe('API', () => {
  beforeEach(() => store.clearThread('general'));

  it('reports status, meta and metrics', async () => {
    expect((await call('GET', '/api/status')).body).toMatchObject({ auth: { signedIn: true }, liveSessions: 0 });
    expect((await call('GET', '/api/meta')).body.models[0].id).toBe('claude-opus-5-5');
    expect((await call('GET', '/api/metrics')).body.rssMb).toBeGreaterThan(0);
  });

  it('lists agents with a preview of their latest message', async () => {
    await call('POST', `${G}/messages`, { text: 'hello' });
    const [general] = (await call('GET', '/api/agents')).body;
    expect(general).toMatchObject({ id: 'general', name: 'General', lastMessage: { role: 'assistant', content: 'Hello there' } });
  });

  it('has no separate chats any more', async () => {
    expect((await call('POST', '/api/conversations', {})).status).toBe(404);
    expect((await call('GET', '/api/conversations')).status).toBe(404);
  });

  it('streams a reply into the agent thread and keeps one Claude session across messages', async () => {
    const r = await call('POST', `${G}/messages`, { text: 'What is the weather in Kathmandu today?' });
    expect(r.status).toBe(200);
    const events = parseSse(r.body);
    expect(events.map((e) => e.event)).toEqual(['start', 'tool', 'tool', 'text', 'text', 'done']);
    expect(events.filter((e) => e.event === 'text').map((e) => e.data.delta).join('')).toBe('Hello there');

    const page = (await call('GET', `${G}/messages`)).body;
    expect(page.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(page.messages[1].tools[0].name).toBe('WebSearch');
    expect(page.hasMore).toBe(false);

    await call('POST', `${G}/messages`, { text: 'And tomorrow?' });
    expect(bridge.calls.at(-1)!.sessionId).toBe('sess-new');
    expect(bridge.calls.at(-1)!.agent.model).toBe('claude-opus-5-5');
  });

  it('loads older messages page by page', async () => {
    const t = store.threadFor('general');
    for (let i = 1; i <= 5; i++) store.addMessage({ conversationId: t.id, role: 'user', content: `m${i}` });
    const last = (await call('GET', `${G}/messages?limit=2`)).body;
    expect(last.messages.map((m: { content: string }) => m.content)).toEqual(['m4', 'm5']);
    expect(last.hasMore).toBe(true);
    const older = (await call('GET', `${G}/messages?limit=2&before=${last.messages[0].id}`)).body;
    expect(older.messages.map((m: { content: string }) => m.content)).toEqual(['m2', 'm3']);
  });

  it('starts a new Claude session with recent messages when the old one is gone', async () => {
    const t = store.threadFor('general');
    store.addMessage({ conversationId: t.id, role: 'user', content: 'My dog is called Biscuit.' });
    store.addMessage({ conversationId: t.id, role: 'assistant', content: 'Nice name!' });
    store.setSessionId(t.id, 'sess-lost');
    const prev = bridge.next;
    bridge.next = async (req) =>
      req.sessionId
        ? { sessionId: req.sessionId, text: '', tools: [], error: { code: 'session_missing', message: 'gone' } }
        : { sessionId: 'sess-fresh', text: 'Biscuit!', tools: [] };
    try {
      const events = parseSse((await call('POST', `${G}/messages`, { text: "What's my dog called?" })).body);
      expect(events.find((e) => e.event === 'error')).toBeUndefined();
      const retry = bridge.calls.at(-1)!;
      expect(retry.sessionId).toBeNull();
      expect(retry.prompt).toContain('My dog is called Biscuit.');
      expect(retry.prompt).toContain("What's my dog called?");
      expect(store.threadFor('general').sdkSessionId).toBe('sess-fresh');
      const msgs = (await call('GET', `${G}/messages`)).body.messages;
      expect(msgs.at(-1).content).toBe('Biscuit!');
      expect(msgs.filter((m: { content: string }) => m.content === "What's my dog called?")).toHaveLength(1);
    } finally {
      bridge.next = prev;
    }
  });

  it('sends a clear error event and saves it when Claude is not signed in', async () => {
    const prev = bridge.next;
    bridge.next = async () => ({ sessionId: null, text: '', tools: [], error: { code: 'not_signed_in', message: 'Please sign in' } });
    try {
      const events = parseSse((await call('POST', `${G}/messages`, { text: 'hi' })).body);
      expect(events.find((e) => e.event === 'error')!.data).toEqual({ code: 'not_signed_in', message: 'Please sign in' });
      expect((await call('GET', `${G}/messages`)).body.messages[1].error).toBe('Please sign in');
    } finally {
      bridge.next = prev;
    }
  });

  it('rejects a second message while one is running', async () => {
    const prev = bridge.next;
    let release!: () => void;
    bridge.next = () => new Promise((r) => (release = () => r({ sessionId: 's', text: 'ok', tools: [] })));
    try {
      const first = call('POST', `${G}/messages`, { text: 'one' });
      await new Promise((r) => setTimeout(r, 50));
      expect((await call('POST', `${G}/messages`, { text: 'two' })).status).toBe(409);
      release();
      expect((await first).status).toBe(200);
    } finally {
      bridge.next = prev;
    }
  });

  it('does not leave the agent stuck as busy when saving the message fails', async () => {
    const orig = store.addMessage.bind(store);
    store.addMessage = () => {
      throw new Error('disk full');
    };
    try {
      expect((await call('POST', `${G}/messages`, { text: 'one' })).status).toBe(500);
    } finally {
      store.addMessage = orig;
    }
    expect((await call('POST', `${G}/messages`, { text: 'two' })).status).toBe(200);
  });

  it('clears an agent history and forgets its Claude session', async () => {
    await call('POST', `${G}/messages`, { text: 'hello' });
    expect((await call('DELETE', `${G}/messages`)).status).toBe(204);
    expect((await call('GET', `${G}/messages`)).body.messages).toEqual([]);
    expect(store.threadFor('general').sdkSessionId).toBeNull();
    expect(bridge.forgotten).toContain(store.threadFor('general').id);
  });

  it('accepts a fractional page size', async () => {
    expect((await call('GET', `${G}/messages?limit=1.5`)).status).toBe(200);
  });

  it('gets Claude ready again after deleting history or turning warm-up back on', async () => {
    await call('DELETE', `${G}/messages`);
    expect(bridge.spares).toBe(1);
    await call('PATCH', '/api/settings', { keepWarm: false });
    bridge.spares = 0;
    await call('PATCH', '/api/settings', { keepWarm: true });
    expect(bridge.spares).toBe(1);
  });

  it('validates input', async () => {
    expect((await call('POST', `${G}/messages`, { text: '   ' })).status).toBe(400);
    expect((await call('POST', `${G}/messages`, { text: 5 })).status).toBe(400);
    expect((await call('POST', '/api/agents/nope/messages', { text: 'hi' })).status).toBe(404);
    expect((await call('PATCH', '/api/settings', { idleMinutes: 0 })).status).toBe(400);
    expect((await call('PATCH', G, { effort: 'turbo' })).status).toBe(400);
    expect((await call('GET', '/api/nope')).status).toBe(404);
  });

  it('gets and updates settings and the General agent', async () => {
    expect((await call('PATCH', '/api/settings', { theme: 'dark', idleMinutes: 15 })).body).toMatchObject({ theme: 'dark', idleMinutes: 15 });
    expect((await call('GET', '/api/settings')).body.theme).toBe('dark');
    const a = (await call('PATCH', G, { effort: 'medium', instructions: 'Be brief.' })).body;
    expect(a).toMatchObject({ effort: 'medium', instructions: 'Be brief.' });
    await call('PATCH', G, { effort: 'low' });
  });

  it('warms the agent on request: resumes its session, or parks a spare if it has none', async () => {
    expect((await call('POST', `${G}/warm`, {})).status).toBe(200);
    expect(bridge.spares).toBe(1);
    expect(bridge.warmed).toEqual([]);
    store.setSessionId(store.threadFor('general').id, 'sess-1');
    await call('POST', `${G}/warm`, {});
    expect(bridge.warmed).toContain(store.threadFor('general').id);
  });

  it('blocks other websites from calling the API', async () => {
    expect((await call('GET', '/api/agents', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('POST', `${G}/messages`, { text: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('GET', '/api/agents', undefined, { origin: 'http://localhost:5173' })).status).toBe(200);
  });
});
