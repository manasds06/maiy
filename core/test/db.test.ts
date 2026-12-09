import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, GENERAL_AGENT_ID, Store } from '../src/db.ts';

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

describe('Store', () => {
  it('seeds the General agent with phase 1 defaults', () => {
    const agents = store.listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      id: GENERAL_AGENT_ID,
      name: 'General',
      model: 'claude-opus-5-5',
      effort: 'low',
      allowedTools: ['WebSearch', 'WebFetch'],
    });
  });

  it('does not duplicate or overwrite the seed when reopened', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-db-'));
    try {
      const path = join(dir, 'x.db');
      const a = new Store(path);
      a.updateAgent(GENERAL_AGENT_ID, { instructions: 'custom' });
      a.close();
      const b = new Store(path);
      expect(b.listAgents()).toHaveLength(1);
      expect(b.getAgent(GENERAL_AGENT_ID)?.instructions).toBe('custom');
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates, lists, renames and deletes conversations', () => {
    const c1 = store.createConversation();
    expect(c1.title).toBe('New chat');
    expect(c1.agentId).toBe(GENERAL_AGENT_ID);
    const c2 = store.createConversation({ title: 'Trip ideas' });
    expect(store.listConversations().map((c) => c.id)).toContain(c2.id);
    expect(store.renameConversation(c1.id, '  Renamed  ')?.title).toBe('Renamed');
    expect(store.renameConversation('missing', 'x')).toBeUndefined();
    expect(store.deleteConversation(c2.id)).toBe(true);
    expect(store.getConversation(c2.id)).toBeUndefined();
    expect(store.deleteConversation(c2.id)).toBe(false);
  });

  it('rejects conversations for unknown agents', () => {
    expect(() => store.createConversation({ agentId: 'nope' })).toThrow(/Unknown agent/);
  });

  it('stores messages in order with tools and errors, and cascades on delete', () => {
    const c = store.createConversation();
    store.addMessage({ conversationId: c.id, role: 'user', content: 'hi' });
    store.addMessage({ conversationId: c.id, role: 'assistant', content: 'hello', tools: [{ id: 't1', name: 'WebSearch', detail: 'q' }] });
    store.addMessage({ conversationId: c.id, role: 'assistant', content: '', error: 'boom' });
    const msgs = store.listMessages(c.id);
    expect(msgs.map((m) => m.content)).toEqual(['hi', 'hello', '']);
    expect(msgs[1].tools).toEqual([{ id: 't1', name: 'WebSearch', detail: 'q' }]);
    expect(msgs[2].error).toBe('boom');
    store.deleteConversation(c.id);
    expect(store.listMessages(c.id)).toEqual([]);
  });

  it('keeps the SDK session id per conversation', () => {
    const c = store.createConversation();
    expect(c.sdkSessionId).toBeNull();
    store.setSessionId(c.id, 'sess-1');
    expect(store.getConversation(c.id)?.sdkSessionId).toBe('sess-1');
  });

  it('merges settings with defaults and ignores unknown keys', () => {
    expect(store.getSettings()).toEqual(DEFAULT_SETTINGS);
    const s = store.updateSettings({ idleMinutes: 10, bogus: 1 } as never);
    expect(s).toEqual({ ...DEFAULT_SETTINGS, idleMinutes: 10 });
    expect('bogus' in store.getSettings()).toBe(false);
  });

  it('updates agent fields', () => {
    const a = store.updateAgent(GENERAL_AGENT_ID, { model: 'claude-sonnet-5-5', effort: 'high' });
    expect(a).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
    expect(store.updateAgent('missing', { name: 'x' })).toBeUndefined();
  });
});
