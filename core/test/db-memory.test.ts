import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GENERAL_AGENT_ID, Store } from '../src/db.ts';

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

const newAgent = (over = {}) =>
  store.createAgent({ name: 'Study Coach', icon: '📚', instructions: 'Help with studying.', personality: 'Encouraging.', allowedTools: ['WebSearch'], model: 'claude-sonnet-5-5', effort: 'low', ...over });

describe('agents', () => {
  it('creates and deletes agents but never General', () => {
    const a = newAgent();
    expect(a).toMatchObject({ name: 'Study Coach', icon: '📚', personality: 'Encouraging.', allowedTools: ['WebSearch'] });
    expect(store.listAgents().map((x) => x.id)).toEqual([GENERAL_AGENT_ID, a.id]);
    const t = store.threadFor(a.id);
    store.addMessage({ conversationId: t.id, role: 'user', content: 'hi' });
    expect(store.deleteAgent(a.id)).toBe(true);
    expect(store.getAgent(a.id)).toBeUndefined();
    expect(store.getConversation(t.id)).toBeUndefined();
    expect(store.deleteAgent(GENERAL_AGENT_ID)).toBe(false);
    expect(store.getAgent(GENERAL_AGENT_ID)).toBeDefined();
  });

  it('updates personality', () => {
    expect(store.updateAgent(GENERAL_AGENT_ID, { personality: 'Dry humour.' })?.personality).toBe('Dry humour.');
  });
});

describe('memory', () => {
  it('saves, updates and forgets memories with notes', () => {
    const { memory, note } = store.saveMemory({ category: 'person', content: 'Sister is called Asha', agentId: GENERAL_AGENT_ID });
    expect(memory).toMatchObject({ category: 'person', content: 'Sister is called Asha', agentId: GENERAL_AGENT_ID });
    expect(note).toMatchObject({ kind: 'added', memoryId: memory.id, content: 'Sister is called Asha', undone: false });
    const later = store.saveMemory({ category: 'fact', content: 'Lives near a lake', agentId: null });
    expect(store.listMemories().map((m) => m.id)).toEqual([later.memory.id, memory.id]); // newest first

    const up = store.updateMemory(memory.id, 'Older sister is called Asha', { agentId: GENERAL_AGENT_ID });
    expect(up?.memory.content).toBe('Older sister is called Asha');
    expect(up?.note).toMatchObject({ kind: 'updated', content: 'Older sister is called Asha' });

    const gone = store.forgetMemory(memory.id, { agentId: GENERAL_AGENT_ID });
    expect(gone).toMatchObject({ kind: 'forgotten', content: 'Older sister is called Asha' });
    expect(store.getMemory(memory.id)).toBeUndefined();
    expect(store.updateMemory('missing', 'x')).toBeUndefined();
    expect(store.forgetMemory('missing')).toBeUndefined();
  });

  it('undo restores the previous state', () => {
    const added = store.saveMemory({ category: 'preference', content: 'Likes oat milk', agentId: null });
    expect(store.undoChange(added.note.id)).toBe(true);
    expect(store.getMemory(added.memory.id)).toBeUndefined();

    const m = store.saveMemory({ category: 'project', content: 'Building a robot', agentId: null }).memory;
    const up = store.updateMemory(m.id, 'Building a small robot')!;
    expect(store.undoChange(up.note!.id)).toBe(true);
    expect(store.getMemory(m.id)?.content).toBe('Building a robot');

    const f = store.forgetMemory(m.id)!;
    expect(store.undoChange(f.id)).toBe(true);
    expect(store.getMemory(m.id)).toMatchObject({ content: 'Building a robot', category: 'project' });

    // Undo of an added memory that was already deleted another way: no error.
    const a2 = store.saveMemory({ category: 'fact', content: 'x', agentId: null });
    store.forgetMemory(a2.memory.id, { record: false });
    expect(store.undoChange(a2.note.id)).toBe(true);
    expect(store.undoChange('missing')).toBe(false);
  });

  it('undo does not overwrite a later edit made on the Memory page', () => {
    const m = store.saveMemory({ category: 'deadline', content: 'Essay due Fri', agentId: null }).memory;
    const up = store.updateMemory(m.id, 'Essay due Mon', { agentId: GENERAL_AGENT_ID })!;
    store.updateMemory(m.id, 'Essay due Tue', { record: false });
    expect(store.undoChange(up.note!.id)).toBe('changed');
    expect(store.getMemory(m.id)?.content).toBe('Essay due Tue');
    expect(store.getNote(up.note!.id)?.undone).toBe(false);
  });

  it('attaches notes to a reply and shows them in pageMessages', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    const reply = store.addMessage({ conversationId: t.id, role: 'assistant', content: 'Noted!' });
    const { note } = store.saveMemory({ category: 'deadline', content: 'Essay due Friday', agentId: GENERAL_AGENT_ID });
    store.attachChanges([note.id], reply.id);
    store.undoChange(note.id);
    const [msg] = store.pageMessages(t.id).messages;
    expect(msg.memory).toEqual([expect.objectContaining({ id: note.id, kind: 'added', content: 'Essay due Friday', undone: true })]);
  });

  it('deleteMemory removes its notes and forgetEverything clears all', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    const reply = store.addMessage({ conversationId: t.id, role: 'assistant', content: 'ok' });
    const a = store.saveMemory({ category: 'fact', content: 'a', agentId: null });
    const b = store.saveMemory({ category: 'fact', content: 'b', agentId: null });
    store.attachChanges([a.note.id, b.note.id], reply.id);
    store.deleteMemory(a.memory.id);
    expect(store.pageMessages(t.id).messages[0].memory.map((n) => n.content)).toEqual(['b']);
    store.forgetEverything();
    expect(store.listMemories()).toEqual([]);
    expect(store.pageMessages(t.id).messages[0].memory).toEqual([]);
  });

  it('tracks which messages were already checked for facts', () => {
    const t = store.threadFor(GENERAL_AGENT_ID);
    store.addMessage({ conversationId: t.id, role: 'user', content: 'one' });
    const first = store.messagesSince(t.id, store.memoryCheckpoint(t.id), 50);
    expect(first.messages.map((m) => m.content)).toEqual(['one']);
    store.setMemoryCheckpoint(t.id, first.lastRowid);
    store.addMessage({ conversationId: t.id, role: 'user', content: 'two' });
    expect(store.messagesSince(t.id, store.memoryCheckpoint(t.id), 50).messages.map((m) => m.content)).toEqual(['two']);
  });

  it('upgrades a version 1 database and keeps its chats', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-v2-'));
    try {
      const path = join(dir, 'x.db');
      const s1 = new Store(path);
      s1.addMessage({ conversationId: s1.threadFor(GENERAL_AGENT_ID).id, role: 'user', content: 'kept' });
      s1.db.exec('PRAGMA user_version = 1');
      s1.close();
      const s2 = new Store(path);
      expect(s2.pageMessages(s2.threadFor(GENERAL_AGENT_ID).id).messages.map((m) => m.content)).toEqual(['kept']);
      expect(s2.getAgent(GENERAL_AGENT_ID)?.personality).toBe('');
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
