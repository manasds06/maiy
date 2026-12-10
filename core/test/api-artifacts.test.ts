import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { FakeBridge } from './fake-bridge.ts';

let store: Store;
let bridge: FakeBridge;
let app: ReturnType<typeof createApp>;
let base: string;

beforeAll(async () => {
  store = new Store(':memory:');
  bridge = new FakeBridge();
  app = createApp({ store, bridge });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => {
  app.close();
  store.close();
});
beforeEach(() => {
  bridge.calls = [];
  store.clearThread('general');
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? (r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) : undefined };
};
const sse = (text: string) => [...text.matchAll(/event: (\S+)\ndata: (.*)/g)].map((m) => [m[1], JSON.parse(m[2])] as [string, Record<string, unknown>]);

/** Have the fake agent make an artifact during its turn, then answer. */
const building = (html = '<h1>Tracker</h1>') => {
  bridge.next = async (req, emit) => {
    emit({ type: 'artifact', toolId: 'tu1', name: 'create', title: 'Tracker', html: html.slice(0, 5) });
    const r = await req.artifacts!.create('Tracker', html);
    return { sessionId: 's', text: `Made it. ${r}`, tools: [] };
  };
};

describe('artifacts API', () => {
  it('an agent creates an artifact during a chat turn: streamed, saved, carded', async () => {
    building();
    const r = await call('POST', '/api/agents/general/messages', { text: 'make me a tracker' });
    const events = sse(r.body as string);
    expect(events.find(([e]) => e === 'artifact')![1]).toMatchObject({ html: '<h1>T' });
    const saved = events.find(([e]) => e === 'artifact-saved')![1].artifact as { id: string; title: string; html: string };
    expect(saved).toMatchObject({ title: 'Tracker', html: '<h1>Tracker</h1>' });
    const done = events.find(([e]) => e === 'done')![1].message as { artifacts: unknown[]; content: string };
    expect(done.artifacts).toEqual([{ id: saved.id, title: 'Tracker' }]);
    expect(done.content).toContain(saved.id);
    const list = await call('GET', '/api/artifacts');
    expect(list.body).toEqual([expect.objectContaining({ id: saved.id, title: 'Tracker', agentId: 'general' })]);
    expect((await call('GET', `/api/artifacts/${saved.id}`)).body).toMatchObject({ html: '<h1>Tracker</h1>' });
    // The card survives a reload of the chat.
    const msgs = await call('GET', '/api/agents/general/messages');
    expect(msgs.body.messages.at(-1).artifacts).toEqual([{ id: saved.id, title: 'Tracker' }]);
  });

  it('update, edit, read and list work through the tools; bad ids and edits are explained', async () => {
    building('<p>a</p><p>a</p><b>z</b>');
    await call('POST', '/api/agents/general/messages', { text: 'make' });
    const id = (await call('GET', '/api/artifacts')).body[0].id;
    const t = bridge.calls.at(-1)!.artifacts!;
    expect(await t.edit(id, 'nope', 'x')).toMatch(/couldn’t find/i);
    expect(await t.edit(id, '<p>a</p>', 'x')).toMatch(/more than once/i);
    expect(await t.edit(id, '<b>z</b>', '<b>y</b>')).toMatch(/Changed/);
    expect(await t.read(id)).toBe('<p>a</p><p>a</p><b>y</b>');
    expect(await t.update(id, '<p>new</p>', 'Renamed')).toMatch(/Updated/);
    expect(await t.update('missing', '<p>x</p>')).toMatch(/No artifact/);
    expect(await t.list()).toContain(`${id}: Renamed`);
  });

  it('tells the agent which artifact is open', async () => {
    building();
    await call('POST', '/api/agents/general/messages', { text: 'make' });
    const id = (await call('GET', '/api/artifacts')).body[0].id;
    bridge.next = async () => ({ sessionId: 's', text: 'ok', tools: [] });
    await call('POST', '/api/agents/general/messages', { text: 'make it dark', openArtifactId: id });
    expect(bridge.calls.at(-1)!.prompt).toMatch(new RegExp(`^\\(The user has the artifact “[^”]+” \\(id ${id}\\) open next to the chat\\.\\)\n\nmake it dark$`));
    await call('POST', '/api/agents/general/messages', { text: 'hi', openArtifactId: 'gone' });
    expect(bridge.calls.at(-1)!.prompt).toBe('hi');
  });

  it('undo restores the last version; delete removes it', async () => {
    building('<p>1</p>');
    await call('POST', '/api/agents/general/messages', { text: 'make' });
    const id = (await call('GET', '/api/artifacts')).body.find((a: { title: string }) => a.title === 'Tracker').id;
    await bridge.calls.at(-1)!.artifacts!.update(id, '<p>2</p>');
    const r = await call('POST', `/api/artifacts/${id}/revert`, {});
    expect(r.body).toMatchObject({ html: '<p>1</p>' });
    expect((await call('POST', `/api/artifacts/${id}/revert`, {})).status).toBe(409);
    expect((await call('DELETE', `/api/artifacts/${id}`)).status).toBe(204);
    expect((await call('GET', `/api/artifacts/${id}`)).status).toBe(404);
  });

  it('keeps each artifact’s private data', async () => {
    building();
    await call('POST', '/api/agents/general/messages', { text: 'make' });
    const id = (await call('GET', '/api/artifacts')).body[0].id;
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'set', key: 'ticks', value: [1, 2] })).body).toEqual({ value: null });
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'get', key: 'ticks' })).body).toEqual({ value: [1, 2] });
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'all' })).body).toEqual({ value: { ticks: [1, 2] } });
    await call('POST', `/api/artifacts/${id}/data`, { op: 'remove', key: 'ticks' });
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'all' })).body).toEqual({ value: {} });
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'set', key: '', value: 1 })).status).toBe(400);
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'drop' })).status).toBe(400);
    expect((await call('POST', `/api/artifacts/nope/data`, { op: 'all' })).status).toBe(404);
  });

  it('refuses data calls from an artifact (its origin is null) or another site', async () => {
    building();
    await call('POST', '/api/agents/general/messages', { text: 'make' });
    const id = (await call('GET', '/api/artifacts')).body[0].id;
    expect((await call('POST', `/api/artifacts/${id}/data`, { op: 'all' }, { origin: 'null' })).status).toBe(403);
    expect((await call('GET', '/api/artifacts', undefined, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('serves the sandboxed frame with its own strict policy, and nothing else from that path', async () => {
    const r = await call('GET', '/artifact-frame');
    expect(r.status).toBe(200);
    const csp = r.headers.get('content-security-policy')!;
    expect(csp).toMatch(/connect-src 'none'/);
    expect(csp).toMatch(/sandbox allow-scripts allow-forms(;|$)/); // no modals: alert loops or fake password prompts
    expect(r.headers.get('x-dns-prefetch-control')).toBe('off');
    expect(csp).toMatch(/form-action 'none'/); // forms work in the page but can't send anything
    // A sandboxed frame has an opaque origin, so 'self' would never match maiy's page: name it.
    expect(csp).toContain(`frame-ancestors ${base}`);
    expect(csp).not.toMatch(/frame-ancestors 'self'/);
    expect(csp).not.toMatch(/allow-same-origin/);
    expect(r.body).toContain('maiy');
    const other = await call('GET', '/artifact-frame?html=%3Cscript%3Ealert(1)%3C/script%3E');
    expect(other.body).not.toContain('alert(1)');
  });
});
