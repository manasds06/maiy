import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_MODEL, PHASE1_TOOLS, type Effort } from './config.ts';

export interface Agent {
  id: string;
  name: string;
  icon: string;
  instructions: string;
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
}

export interface AppSettings {
  /** Keep one Claude process parked so a new chat starts instantly (~250 MB while parked). */
  keepWarm: boolean;
  /** Minutes an idle conversation keeps its Claude process alive for fast follow-ups. */
  idleMinutes: number;
  theme: 'system' | 'light' | 'dark';
}

export const DEFAULT_SETTINGS: AppSettings = { keepWarm: true, idleMinutes: 5, theme: 'system' };

export const GENERAL_AGENT_ID = 'general';
const GENERAL_INSTRUCTIONS =
  'You are General, an all-round helper. Answer questions, explain things, draft text and research topics on the web when needed.';

type Row = Record<string, unknown>;

const toAgent = (r: Row): Agent => ({
  id: r.id as string,
  name: r.name as string,
  icon: r.icon as string,
  instructions: r.instructions as string,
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
  error: (r.error as string | null) ?? null,
  createdAt: Number(r.created_at),
});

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
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO agents (id, name, icon, instructions, allowed_tools, model, effort, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(GENERAL_AGENT_ID, 'General', '✦', GENERAL_INSTRUCTIONS, JSON.stringify(PHASE1_TOOLS), DEFAULT_MODEL, 'low', now, now);
  }

  // Agents
  listAgents(): Agent[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY created_at').all().map(toAgent);
  }

  getAgent(id: string): Agent | undefined {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return r ? toAgent(r) : undefined;
  }

  updateAgent(id: string, patch: Partial<Pick<Agent, 'name' | 'icon' | 'instructions' | 'model' | 'effort' | 'allowedTools'>>) {
    const a = this.getAgent(id);
    if (!a) return undefined;
    const next = { ...a, ...patch, updatedAt: Date.now() };
    this.db
      .prepare('UPDATE agents SET name=?, icon=?, instructions=?, allowed_tools=?, model=?, effort=?, updated_at=? WHERE id=?')
      .run(next.name, next.icon, next.instructions, JSON.stringify(next.allowedTools), next.model, next.effort, next.updatedAt, id);
    return this.getAgent(id);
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
    return { messages: rows.slice(0, limit).reverse().map(toMessage), hasMore };
  }

  addMessage(m: Omit<Message, 'id' | 'createdAt' | 'tools' | 'error'> & Partial<Pick<Message, 'tools' | 'error'>>): Message {
    const msg: Message = { id: randomUUID(), createdAt: Date.now(), tools: [], error: null, ...m };
    this.db
      .prepare('INSERT INTO messages (id, conversation_id, role, content, tools, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(msg.id, msg.conversationId, msg.role, msg.content, JSON.stringify(msg.tools), msg.error, msg.createdAt);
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
