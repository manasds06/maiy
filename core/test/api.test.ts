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
  warmSpare() {}
  async interrupt() {
    return true;
  }
  forget() {}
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

describe('API', () => {
  it('reports status, meta and metrics', async () => {
    expect((await call('GET', '/api/status')).body).toMatchObject({ auth: { signedIn: true }, liveSessions: 0 });
    expect((await call('GET', '/api/meta')).body.models[0].id).toBe('claude-opus-5-5');
    expect((await call('GET', '/api/metrics')).body.rssMb).toBeGreaterThan(0);
  });

  it('runs the conversation lifecycle', async () => {
    const created = await call('POST', '/api/conversations', {});
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await call('GET', '/api/conversations')).body.some((c: { id: string }) => c.id === id)).toBe(true);
    expect((await call('PATCH', `/api/conversations/${id}`, { title: 'Renamed' })).body.title).toBe('Renamed');
    expect((await call('DELETE', `/api/conversations/${id}`)).status).toBe(204);
    expect((await call('GET', `/api/conversations/${id}/messages`)).status).toBe(404);
  });

  it('streams a reply, saves both messages, titles the chat and stores the session id', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    const r = await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'What is the weather in Kathmandu today?' });
    expect(r.status).toBe(200);
    const events = parseSse(r.body);
    expect(events.map((e) => e.event)).toEqual(['start', 'tool', 'tool', 'text', 'text', 'done']);
    expect(events.filter((e) => e.event === 'text').map((e) => e.data.delta).join('')).toBe('Hello there');
    expect(events.at(-1)!.data.message.content).toBe('Hello there');

    const msgs = (await call('GET', `/api/conversations/${conv.id}/messages`)).body;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].tools[0].name).toBe('WebSearch');
    const saved = (await call('GET', `/api/conversations/${conv.id}`)).body;
    expect(saved.title).toBe('What is the weather in Kathmandu today?');
    expect(saved.sdkSessionId).toBe('sess-new');

    // Follow-up passes the stored session id so Claude keeps context.
    await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'And tomorrow?' });
    expect(bridge.calls.at(-1)!.sessionId).toBe('sess-new');
    expect(bridge.calls.at(-1)!.agent.model).toBe('claude-opus-5-5');
  });

  it('sends a clear error event and saves it when Claude is not signed in', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    const prev = bridge.next;
    bridge.next = async (req) => ({ sessionId: null, text: '', tools: [], error: { code: 'not_signed_in', message: 'Please sign in' } });
    try {
      const events = parseSse((await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'hi' })).body);
      expect(events.find((e) => e.event === 'error')!.data).toEqual({ code: 'not_signed_in', message: 'Please sign in' });
      const msgs = (await call('GET', `/api/conversations/${conv.id}/messages`)).body;
      expect(msgs[1].error).toBe('Please sign in');
    } finally {
      bridge.next = prev;
    }
  });

  it('rejects a second message while one is running', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    const prev = bridge.next;
    let release!: () => void;
    bridge.next = () => new Promise((r) => (release = () => r({ sessionId: 's', text: 'ok', tools: [] })));
    try {
      const first = call('POST', `/api/conversations/${conv.id}/messages`, { text: 'one' });
      await new Promise((r) => setTimeout(r, 50));
      expect((await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'two' })).status).toBe(409);
      release();
      expect((await first).status).toBe(200);
    } finally {
      bridge.next = prev;
    }
  });

  it('does not leave a conversation stuck as busy when saving the message fails', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    const orig = store.addMessage.bind(store);
    store.addMessage = () => {
      throw new Error('disk full');
    };
    try {
      expect((await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'one' })).status).toBe(500);
    } finally {
      store.addMessage = orig;
    }
    expect((await call('POST', `/api/conversations/${conv.id}/messages`, { text: 'two' })).status).toBe(200);
  });

  it('validates input', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    expect((await call('POST', `/api/conversations/${conv.id}/messages`, { text: '   ' })).status).toBe(400);
    expect((await call('POST', `/api/conversations/${conv.id}/messages`, { text: 5 })).status).toBe(400);
    expect((await call('PATCH', '/api/settings', { idleMinutes: 0 })).status).toBe(400);
    expect((await call('PATCH', '/api/agents/general', { effort: 'turbo' })).status).toBe(400);
    expect((await call('GET', '/api/nope')).status).toBe(404);
  });

  it('gets and updates settings and the General agent', async () => {
    expect((await call('PATCH', '/api/settings', { theme: 'dark', idleMinutes: 15 })).body).toMatchObject({ theme: 'dark', idleMinutes: 15 });
    expect((await call('GET', '/api/settings')).body.theme).toBe('dark');
    const a = (await call('PATCH', '/api/agents/general', { effort: 'medium', instructions: 'Be brief.' })).body;
    expect(a).toMatchObject({ effort: 'medium', instructions: 'Be brief.' });
  });

  it('warms a conversation on request', async () => {
    const { body: conv } = await call('POST', '/api/conversations', {});
    expect((await call('POST', `/api/conversations/${conv.id}/warm`, {})).status).toBe(200);
    expect(bridge.warmed).toContain(conv.id);
  });

  it('blocks other websites from calling the API', async () => {
    expect((await call('GET', '/api/conversations', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('POST', '/api/conversations', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('GET', '/api/conversations', undefined, { origin: 'http://localhost:5173' })).status).toBe(200);
  });
});
