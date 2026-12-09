import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { migrateTasks } from './db-tasks.ts';
import { migrateArtifacts } from './db-artifacts.ts';
import { ALL_ABILITIES, DEFAULT_MODEL, type Effort } from './config.ts';

export interface Agent {
  id: string;
  name: string;
  icon: string;
  instructions: string;
  /** How the agent talks (tone, style). */
  personality: string;
  allowedTools: string[];
  model: string;
  effort: Effort;
  createdAt: number;
  updatedAt: number;
}

export interface Conversation {
  id: string;
  agentId: string;
  title: string;
  sdkSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ToolUse {
  id: string;
  name: string;
  detail?: string;
}

export interface Message {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  tools: ToolUse[];
  error: string | null;
  createdAt: number;
  /** Memory changes this reply made (shown as notes with Undo). */
  memory: MemoryNote[];
  /** Artifacts this reply made or changed (shown as cards that open them). */
  artifacts: ArtifactCard[];
}

export interface ArtifactCard {
  id: string;
  title: string;
}

export const MEMORY_CATEGORIES = ['preference', 'person', 'project', 'deadline', 'fact'] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export interface Memory {
  id: string;
  category: MemoryCategory;
  content: string;
  /** The agent that saved it; null when saved from the Memory page. May name a deleted agent. */
  agentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryNote {
  id: string;
  memoryId: string;
  kind: 'added' | 'updated' | 'forgotten';
  content: string;
  undone: boolean;
}

interface ChangeOpts {
  agentId?: string | null;
  messageId?: string | null;
  /** Record a note that can be undone (default true). */
  record?: boolean;
}

export interface AppSettings {
  /** Keep one Claude process parked so a new chat starts instantly (~250 MB while parked). */
  keepWarm: boolean;
  /** Minutes an idle conversation keeps its Claude process alive for fast follow-ups. */
  idleMinutes: number;
  theme: 'system' | 'light' | 'dark';
  /** Local times ("HH:MM") for the morning and evening briefs, or null for off. */
  briefs: { morning: string | null; evening: string | null };
  /** Deadline and follow-up nudges. */
  nudges: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  keepWarm: true,
  idleMinutes: 5,
  theme: 'system',
  briefs: { morning: '08:00', evening: '21:00' },
  nudges: true,
};

export const GENERAL_AGENT_ID = 'general';
const GENERAL_INSTRUCTIONS =
  'You are General, an all-round helper. Answer questions, explain things, draft text and research topics on the web when needed.';

type Row = Record<string, unknown>;

const toAgent = (r: Row): Agent => ({
  id: r.id as string,
  name: r.name as string,
  icon: r.icon as string,
  instructions: r.instructions as string,
  personality: (r.personality as string) ?? '',
  allowedTools: JSON.parse(r.allowed_tools as string),
  model: r.model as string,
  effort: r.effort as Effort,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toConversation = (r: Row): Conversation => ({
  id: r.id as string,
  agentId: r.agent_id as string,
  title: r.title as string,
  sdkSessionId: (r.sdk_session_id as string | null) ?? null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toMessage = (r: Row): Message => ({
  id: r.id as string,
  conversationId: r.conversation_id as string,
  role: r.role as Message['role'],
  content: r.content as string,
  tools: JSON.parse((r.tools as string) || '[]'),
  artifacts: JSON.parse((r.artifacts as string) || '[]'),
  error: (r.error as string | null) ?? null,
  createdAt: Number(r.created_at),
  memory: [],
});

const toMemory = (r: Row): Memory => ({
  id: r.id as string,
  category: r.category as MemoryCategory,
  content: r.content as string,
  agentId: (r.agent_id as string | null) ?? null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toNote = (r: Row): MemoryNote => ({
  id: r.id as string,
  memoryId: r.memory_id as string,
  kind: r.kind as MemoryNote['kind'],
  content: r.content as string,
  undone: Boolean(r.undone),
});

/** Memories are single lines: no line breaks that could pose as extra entries in a prompt. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export class Store {
  readonly db: DatabaseSync;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  private version(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  /**
   * Version 1: one continuous thread per agent. Phase-1 databases could hold several chats per
   * agent (only test chats existed), so they are backed up next to the database and then cleared.
   */
  private migrateToV1() {
    const hasOldChats =
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations'").get() &&
      this.db.prepare('SELECT 1 FROM conversations LIMIT 1').get();
    if (hasOldChats) {
      if (this.path !== ':memory:') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = `${this.path}.backup-${stamp}`;
        this.db.prepare('VACUUM INTO ?').run(backup);
        console.log(`maiy: moved to one chat per agent. Your old chats were saved to ${backup}`);
      }
      this.db.exec('DELETE FROM messages; DELETE FROM conversations;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS conversations_one_per_agent ON conversations(agent_id); PRAGMA user_version = 1;');
  }

  /** Version 2: agent personality, shared memory, and a per-thread "checked for facts" mark. */
  private migrateToV2() {
    const cols = (t: string) => (this.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols('agents').includes('personality')) this.db.exec("ALTER TABLE agents ADD COLUMN personality TEXT NOT NULL DEFAULT ''");
    if (!cols('conversations').includes('memory_checked_rowid')) {
      this.db.exec('ALTER TABLE conversations ADD COLUMN memory_checked_rowid INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        agent_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_changes (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        previous TEXT,
        agent_id TEXT,
        message_id TEXT,
        undone INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_changes_message ON memory_changes(message_id);
      CREATE INDEX IF NOT EXISTS memory_changes_memory ON memory_changes(memory_id);
      -- Facts the user deleted recently, so the fact finder doesn't save them straight back. Kept 1 day.
      CREATE TABLE IF NOT EXISTS memory_deleted (content TEXT NOT NULL, created_at INTEGER NOT NULL);
      PRAGMA user_version = 2;
    `);
  }

  private migrate() {
    const startVersion = this.version();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '✦',
        instructions TEXT NOT NULL DEFAULT '',
        allowed_tools TEXT NOT NULL DEFAULT '[]',
        model TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT 'low',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        sdk_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(updated_at DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        tools TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages(conversation_id); -- ordered by rowid within a thread
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    if (startVersion < 1) this.migrateToV1();
    if (startVersion < 2) this.migrateToV2();
    if (startVersion < 3) {
      migrateTasks(this.db);
      // General gets the new abilities (files and commands in the workspace).
      this.db.prepare("UPDATE agents SET allowed_tools = ? WHERE id = 'general'").run(JSON.stringify(ALL_ABILITIES));
    }
    if (startVersion < 4) migrateArtifacts(this.db);
    this.db.exec('CREATE TABLE IF NOT EXISTS memory_deleted (content TEXT NOT NULL, created_at INTEGER NOT NULL)');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO agents (id, name, icon, instructions, allowed_tools, model, effort, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(GENERAL_AGENT_ID, 'General', '✦', GENERAL_INSTRUCTIONS, JSON.stringify(ALL_ABILITIES), DEFAULT_MODEL, 'low', now, now);
  }

  // Agents
  listAgents(): Agent[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY created_at').all().map(toAgent);
  }

  getAgent(id: string): Agent | undefined {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return r ? toAgent(r) : undefined;
  }

  updateAgent(id: string, patch: Partial<Pick<Agent, 'name' | 'icon' | 'instructions' | 'personality' | 'model' | 'effort' | 'allowedTools'>>) {
    const a = this.getAgent(id);
    if (!a) return undefined;
    const next = { ...a, ...patch, updatedAt: Date.now() };
    this.db
      .prepare('UPDATE agents SET name=?, icon=?, instructions=?, personality=?, allowed_tools=?, model=?, effort=?, updated_at=? WHERE id=?')
      .run(next.name, next.icon, next.instructions, next.personality, JSON.stringify(next.allowedTools), next.model, next.effort, next.updatedAt, id);
    return this.getAgent(id);
  }

  createAgent(a: Pick<Agent, 'name' | 'icon' | 'instructions' | 'personality' | 'allowedTools' | 'model' | 'effort'>): Agent {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agents (id, name, icon, instructions, personality, allowed_tools, model, effort, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, a.name, a.icon, a.instructions, a.personality, JSON.stringify(a.allowedTools), a.model, a.effort, now, now);
    return this.getAgent(id)!;
  }

  /** Deletes an agent and its chat. Memories it saved stay (memory is shared). General can't be deleted. */
  deleteAgent(id: string): boolean {
    if (id === GENERAL_AGENT_ID || !this.getAgent(id)) return false;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM conversations WHERE agent_id = ?').run(id); // messages cascade
      this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return true;
  }

  // Threads: each agent has exactly one continuous conversation.
  getConversation(id: string): Conversation | undefined {
    const r = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    return r ? toConversation(r) : undefined;
  }

  threadFor(agentId: string): Conversation {
    const r = this.db.prepare('SELECT * FROM conversations WHERE agent_id = ?').get(agentId);
    if (r) return toConversation(r);
    const agent = this.getAgent(agentId);
    if (!agent) throw new Error(`Unknown agent: ${agentId}`);
    const now = Date.now();
    this.db
      .prepare('INSERT INTO conversations (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), agentId, agent.name, now, now);
    return this.threadFor(agentId);
  }

  clearThread(agentId: string) {
    const t = this.threadFor(agentId);
    this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(t.id);
    this.setSessionId(t.id, null);
    // Message rowids can be reused after a delete, so start checking for facts from the beginning again.
    this.setMemoryCheckpoint(t.id, 0);
  }

  setSessionId(id: string, sessionId: string | null) {
    this.db.prepare('UPDATE conversations SET sdk_session_id = ? WHERE id = ?').run(sessionId, id);
  }

  touchConversation(id: string) {
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  // Messages
  /** The newest `limit` messages (oldest first), or the ones just before message `before`. */
  pageMessages(conversationId: string, opts: { before?: string; limit?: number } = {}): { messages: Message[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 50), 500));
    const cursor = opts.before
      ? (this.db.prepare('SELECT rowid AS r FROM messages WHERE id = ? AND conversation_id = ?').get(opts.before, conversationId) as { r: number } | undefined)?.r
      : undefined;
    if (opts.before && cursor === undefined) return { messages: [], hasMore: false };
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE conversation_id = ? ${cursor !== undefined ? 'AND rowid < ?' : ''} ORDER BY rowid DESC LIMIT ?`)
      .all(...([conversationId, ...(cursor !== undefined ? [cursor] : []), limit + 1] as [string, ...number[]]));
    const hasMore = rows.length > limit;
    return { messages: this.withNotes(rows.slice(0, limit).reverse().map(toMessage)), hasMore };
  }

  private withNotes(messages: Message[]): Message[] {
    const ids = messages.filter((m) => m.role === 'assistant').map((m) => m.id);
    if (!ids.length) return messages;
    const rows = this.db
      .prepare(`SELECT * FROM memory_changes WHERE message_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, rowid`)
      .all(...ids);
    const by = new Map<string, MemoryNote[]>();
    for (const r of rows) {
      const list = by.get(r.message_id as string) ?? [];
      list.push(toNote(r));
      by.set(r.message_id as string, list);
    }
    for (const m of messages) m.memory = by.get(m.id) ?? [];
    return messages;
  }

  /** Messages after `rowid` (oldest first, at most `limit`, the newest ones when there are more). */
  messagesSince(conversationId: string, rowid: number, limit: number): { messages: Message[]; lastRowid: number } {
    const rows = this.db
      .prepare('SELECT rowid AS _r, * FROM messages WHERE conversation_id = ? AND rowid > ? ORDER BY rowid DESC LIMIT ?')
      .all(conversationId, rowid, limit)
      .reverse();
    return { messages: this.withNotes(rows.map(toMessage)), lastRowid: rows.length ? Number(rows[rows.length - 1]._r) : rowid };
  }

  memoryCheckpoint(conversationId: string): number {
    const r = this.db.prepare('SELECT memory_checked_rowid AS r FROM conversations WHERE id = ?').get(conversationId) as { r: number } | undefined;
    return Number(r?.r ?? 0);
  }

  setMemoryCheckpoint(conversationId: string, rowid: number) {
    this.db.prepare('UPDATE conversations SET memory_checked_rowid = ? WHERE id = ?').run(rowid, conversationId);
  }

  // Memory (shared by all agents)
  listMemories(): Memory[] {
    return this.db.prepare('SELECT * FROM memories ORDER BY updated_at DESC, rowid DESC').all().map(toMemory);
  }

  getMemory(id: string): Memory | undefined {
    const r = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return r ? toMemory(r) : undefined;
  }

  private recordChange(
    m: Pick<Memory, 'id' | 'category'>,
    kind: MemoryNote['kind'],
    content: string,
    previous: string | null,
    opts: ChangeOpts,
  ): MemoryNote {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO memory_changes (id, memory_id, kind, category, content, previous, agent_id, message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.id, kind, m.category, content, previous, opts.agentId ?? null, opts.messageId ?? null, Date.now());
    return { id, memoryId: m.id, kind, content, undone: false };
  }

  saveMemory(input: { category: MemoryCategory; content: string; agentId: string | null; messageId?: string | null }): { memory: Memory; note: MemoryNote } {
    input = { ...input, content: oneLine(input.content) };
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare('INSERT INTO memories (id, category, content, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.category, input.content, input.agentId, now, now);
    const memory = this.getMemory(id)!;
    return { memory, note: this.recordChange(memory, 'added', input.content, null, input) };
  }

  updateMemory(id: string, content: string, opts: ChangeOpts = {}): { memory: Memory; note?: MemoryNote } | undefined {
    const before = this.getMemory(id);
    if (!before) return undefined;
    content = oneLine(content);
    this.db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run(content, Date.now(), id);
    const note = opts.record === false ? undefined : this.recordChange(before, 'updated', content, before.content, opts);
    return { memory: this.getMemory(id)!, note };
  }

  forgetMemory(id: string, opts: ChangeOpts = {}): MemoryNote | undefined {
    const before = this.getMemory(id);
    if (!before) return undefined;
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    if (opts.record === false) return { id: '', memoryId: id, kind: 'forgotten', content: before.content, undone: false };
    // Keep who saved it so Undo can put it back as it was.
    return this.recordChange(before, 'forgotten', before.content, JSON.stringify({ agentId: before.agentId, createdAt: before.createdAt }), opts);
  }

  /** Delete from the Memory page: the memory and every note about it. */
  deleteMemory(id: string) {
    const m = this.getMemory(id);
    const now = Date.now();
    this.db.prepare('DELETE FROM memory_deleted WHERE created_at < ?').run(now - 86_400_000);
    if (m) this.db.prepare('INSERT INTO memory_deleted (content, created_at) VALUES (?, ?)').run(m.content, now);
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM memory_changes WHERE memory_id = ?').run(id);
  }

  /** Facts the user deleted in the last day. */
  recentlyDeleted(): string[] {
    return (this.db.prepare('SELECT content FROM memory_deleted WHERE created_at >= ?').all(Date.now() - 86_400_000) as { content: string }[]).map((r) => r.content);
  }

  /** Forget everything, and don't read the chats so far for facts again. */
  forgetEverything() {
    this.db.exec(`DELETE FROM memories; DELETE FROM memory_changes; DELETE FROM memory_deleted;
      UPDATE conversations SET memory_checked_rowid = COALESCE((SELECT max(rowid) FROM messages WHERE conversation_id = conversations.id), 0);`);
  }

  hasMessage(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id));
  }

  /**
   * Put a memory back the way it was before this change. Returns false if the change doesn't exist,
   * and 'changed' (doing nothing) if an update was since edited again, so that edit isn't lost.
   */
  undoChange(changeId: string): boolean | 'changed' {
    const c = this.db.prepare('SELECT * FROM memory_changes WHERE id = ?').get(changeId) as Row | undefined;
    if (!c) return false;
    if (!c.undone) {
      const memoryId = c.memory_id as string;
      const now = Date.now();
      if (c.kind === 'added') {
        this.db.prepare('DELETE FROM memories WHERE id = ?').run(memoryId);
      } else if (c.kind === 'updated') {
        const exists = this.getMemory(memoryId);
        if (exists && exists.content !== c.content) return 'changed';
        if (exists) this.db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run(c.previous as string, now, memoryId);
        else
          this.db
            .prepare('INSERT INTO memories (id, category, content, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(memoryId, c.category as string, c.previous as string, (c.agent_id as string | null) ?? null, now, now);
      } else if (!this.getMemory(memoryId)) {
        let meta: { agentId?: string | null; createdAt?: number } = {};
        try {
          meta = JSON.parse((c.previous as string) ?? '{}');
        } catch {}
        this.db
          .prepare('INSERT INTO memories (id, category, content, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(memoryId, c.category as string, c.content as string, meta.agentId ?? null, meta.createdAt ?? now, now);
      }
      this.db.prepare('UPDATE memory_changes SET undone = 1 WHERE id = ?').run(changeId);
    }
    return true;
  }

  attachChanges(changeIds: string[], messageId: string) {
    const stmt = this.db.prepare('UPDATE memory_changes SET message_id = ? WHERE id = ?');
    for (const id of changeIds) if (id) stmt.run(messageId, id);
  }

  getNote(changeId: string): (MemoryNote & { messageId: string | null }) | undefined {
    const r = this.db.prepare('SELECT * FROM memory_changes WHERE id = ?').get(changeId);
    return r ? { ...toNote(r), messageId: (r.message_id as string | null) ?? null } : undefined;
  }

  addMessage(
    m: Omit<Message, 'id' | 'createdAt' | 'tools' | 'error' | 'memory' | 'artifacts'> & Partial<Pick<Message, 'tools' | 'error' | 'artifacts'>>,
  ): Message {
    const msg: Message = { id: randomUUID(), createdAt: Date.now(), tools: [], error: null, memory: [], artifacts: [], ...m };
    this.db
      .prepare('INSERT INTO messages (id, conversation_id, role, content, tools, error, created_at, artifacts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(msg.id, msg.conversationId, msg.role, msg.content, JSON.stringify(msg.tools), msg.error, msg.createdAt, JSON.stringify(msg.artifacts));
    this.touchConversation(msg.conversationId);
    return msg;
  }

  // Settings
  getSettings(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const stored = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    return { ...DEFAULT_SETTINGS, ...stored };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const stmt = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [k, v] of Object.entries(patch)) {
      if (k in DEFAULT_SETTINGS && v !== undefined) stmt.run(k, JSON.stringify(v));
    }
    return this.getSettings();
  }

  close() {
    this.db.close();
  }
}
