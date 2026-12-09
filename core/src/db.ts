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

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  private migrate() {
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
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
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

  // Conversations
  listConversations(): Conversation[] {
    return this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all().map(toConversation);
  }

  getConversation(id: string): Conversation | undefined {
    const r = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    return r ? toConversation(r) : undefined;
  }

  createConversation(input: { title?: string; agentId?: string } = {}): Conversation {
    const now = Date.now();
    const id = randomUUID();
    const agentId = input.agentId ?? GENERAL_AGENT_ID;
    if (!this.getAgent(agentId)) throw new Error(`Unknown agent: ${agentId}`);
    this.db
      .prepare('INSERT INTO conversations (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, agentId, input.title?.trim() || 'New chat', now, now);
    return this.getConversation(id)!;
  }

  renameConversation(id: string, title: string) {
    const r = this.db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(title.trim() || 'Untitled', Date.now(), id);
    return r.changes > 0 ? this.getConversation(id) : undefined;
  }

  setSessionId(id: string, sessionId: string | null) {
    this.db.prepare('UPDATE conversations SET sdk_session_id = ? WHERE id = ?').run(sessionId, id);
  }

  touchConversation(id: string) {
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  deleteConversation(id: string): boolean {
    return this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
  }

  // Messages
  listMessages(conversationId: string): Message[] {
    return this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid')
      .all(conversationId)
      .map(toMessage);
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
