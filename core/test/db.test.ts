import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
      allowedTools: ['WebSearch', 'WebFetch', 'Files', 'Commands'],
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

  it('gives each agent exactly one continuous thread', () => {
    const t1 = store.threadFor(GENERAL_AGENT_ID);
    const t2 = store.threadFor(GENERAL_AGENT_ID);
    expect(t2.id).toBe(t1.id);
    expect(t1.agentId).toBe(GENERAL_AGENT_ID);
    expect(() => store.threadFor('nope')).toThrow(/Unknown agent/);
  });

  it('stores messages in order with tools and errors', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    store.addMessage({ conversationId: t.id, role: 'user', content: 'hi' });
    store.addMessage({ conversationId: t.id, role: 'assistant', content: 'hello', tools: [{ id: 't1', name: 'WebSearch', detail: 'q' }] });
    store.addMessage({ conversationId: t.id, role: 'assistant', content: '', error: 'boom' });
    const { messages } = store.pageMessages(t.id);
    expect(messages.map((m) => m.content)).toEqual(['hi', 'hello', '']);
    expect(messages[1].tools).toEqual([{ id: 't1', name: 'WebSearch', detail: 'q' }]);
    expect(messages[2].error).toBe('boom');
  });

  it('pages through a long thread from newest to oldest', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    for (let i = 1; i <= 5; i++) store.addMessage({ conversationId: t.id, role: 'user', content: `m${i}` });
    const last = store.pageMessages(t.id, { limit: 2 });
    expect(last.messages.map((m) => m.content)).toEqual(['m4', 'm5']);
    expect(last.hasMore).toBe(true);
    const mid = store.pageMessages(t.id, { limit: 2, before: last.messages[0].id });
    expect(mid.messages.map((m) => m.content)).toEqual(['m2', 'm3']);
    const first = store.pageMessages(t.id, { limit: 2, before: mid.messages[0].id });
    expect(first.messages.map((m) => m.content)).toEqual(['m1']);
    expect(first.hasMore).toBe(false);
  });

  it('reads a page of a long thread through an index, without sorting the whole thread', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    const plan = store.db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM messages WHERE conversation_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?')
      .all(t.id, 10, 5)
      .map((r) => String((r as { detail: string }).detail))
      .join(' | ');
    expect(plan).toMatch(/USING (COVERING )?INDEX/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });

  it('clears an agent thread and its Claude session', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    store.addMessage({ conversationId: t.id, role: 'user', content: 'hi' });
    store.setSessionId(t.id, 'sess-1');
    store.clearThread(GENERAL_AGENT_ID);
    expect(store.pageMessages(t.id).messages).toEqual([]);
    expect(store.threadFor(GENERAL_AGENT_ID).sdkSessionId).toBeNull();
  });

  it('keeps the SDK session id per thread', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    expect(t.sdkSessionId).toBeNull();
    store.setSessionId(t.id, 'sess-1');
    expect(store.threadFor(GENERAL_AGENT_ID).sdkSessionId).toBe('sess-1');
  });

  it('migrates an old multi-chat database: backs it up, then clears the old test chats', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-mig-'));
    try {
      const path = join(dir, 'personal-agent.db');
      // Build a phase-1 style database: several chats for one agent, schema version 0.
      const old = new DatabaseSync(path);
      old.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '✦', instructions TEXT NOT NULL DEFAULT '', allowed_tools TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'low', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE conversations (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), title TEXT NOT NULL, sdk_session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, tools TEXT NOT NULL DEFAULT '[]', error TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO agents VALUES ('general','General','✦','custom instructions','[]','claude-opus-5-5','low',1,1);
        INSERT INTO conversations VALUES ('c1','general','A',NULL,1,1),('c2','general','B',NULL,2,2);
        INSERT INTO messages VALUES ('m1','c1','user','hello','[]',NULL,1),('m2','c2','user','world','[]',NULL,2);
        INSERT INTO settings VALUES ('theme','"dark"');`);
      old.close();

      const s = new Store(path);
      const t = s.threadFor(GENERAL_AGENT_ID);
      expect(s.pageMessages(t.id).messages).toEqual([]);
      expect(s.getAgent(GENERAL_AGENT_ID)?.instructions).toBe('custom instructions'); // agents kept
      expect(s.getSettings().theme).toBe('dark'); // settings kept
      s.close();

      const backups = readdirSync(dir).filter((f) => f.includes('.backup-'));
      expect(backups).toHaveLength(1);
      const b = new DatabaseSync(join(dir, backups[0]));
      expect((b.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n).toBe(2);
      b.close();

      // Opening again does not clear or back up anything new.
      const again = new Store(path);
      again.addMessage({ conversationId: again.threadFor(GENERAL_AGENT_ID).id, role: 'user', content: 'kept' });
      again.close();
      const third = new Store(path);
      expect(third.pageMessages(third.threadFor(GENERAL_AGENT_ID).id).messages.map((m) => m.content)).toEqual(['kept']);
      third.close();
      expect(readdirSync(dir).filter((f) => f.includes('.backup-'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

describe('upgrade to v3', () => {
  it('gives an existing General the workspace abilities', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-db-'));
    const path = join(dir, 'p.db');
    const s1 = new Store(path);
    s1.db.exec("UPDATE agents SET allowed_tools = '[\"WebSearch\",\"WebFetch\"]'; PRAGMA user_version = 2;");
    s1.close();
    const s2 = new Store(path);
    expect(s2.getAgent(GENERAL_AGENT_ID)!.allowedTools).toEqual(['WebSearch', 'WebFetch', 'Files', 'Commands']);
    s2.close();
  });
});
