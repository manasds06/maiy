import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './db.ts';

export const MAX_HTML = 500_000;
const MAX_VERSIONS = 20;
const MAX_KEY = 200;
const MAX_VALUE = 100_000;
const MAX_DATA = 1_000_000;

export interface ArtifactInfo {
  id: string;
  agentId: string | null;
  title: string;
  /** How many older versions can be restored with Undo. */
  versions: number;
  createdAt: number;
  updatedAt: number;
}
export interface Artifact extends ArtifactInfo {
  html: string;
}

/** Tables for phase 3b (user_version 4). Safe to run more than once. */
export function migrateArtifacts(db: DatabaseSync) {
  const cols = (db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('artifacts')) db.exec("ALTER TABLE messages ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'");
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS artifact_versions (
      artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS artifact_versions_artifact ON artifact_versions(artifact_id);
    CREATE TABLE IF NOT EXISTS artifact_data (
      artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (artifact_id, key)
    );
    PRAGMA user_version = 4;
  `);
}

type Row = Record<string, unknown>;
const toInfo = (r: Row): ArtifactInfo => ({
  id: r.id as string,
  agentId: (r.agent_id as string | null) ?? null,
  title: r.title as string,
  versions: Number(r.versions ?? 0),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const checkHtml = (html: string) => {
  if (html.length > MAX_HTML) throw new Error('That artifact is too large (500 KB at most).');
};

/** Artifacts, their older versions, and each artifact's private data. */
export class ArtifactStore {
  private readonly db: DatabaseSync;
  constructor(store: Store) {
    this.db = store.db;
  }

  createArtifact(a: { agentId: string | null; title: string; html: string }): Artifact {
    checkHtml(a.html);
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO artifacts (id, agent_id, title, html, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, a.agentId, a.title.slice(0, 120), a.html, now, now);
    return this.getArtifact(id)!;
  }

  getArtifact(id: string): Artifact | undefined {
    const r = this.db
      .prepare('SELECT a.*, (SELECT count(*) FROM artifact_versions v WHERE v.artifact_id = a.id) AS versions FROM artifacts a WHERE a.id = ?')
      .get(id) as Row | undefined;
    return r ? { ...toInfo(r), html: r.html as string } : undefined;
  }

  listArtifacts(): ArtifactInfo[] {
    return (
      this.db
        .prepare('SELECT a.id, a.agent_id, a.title, a.created_at, a.updated_at, (SELECT count(*) FROM artifact_versions v WHERE v.artifact_id = a.id) AS versions FROM artifacts a ORDER BY a.updated_at DESC')
        .all() as Row[]
    ).map(toInfo);
  }

  /** Replace the html (and maybe the title), keeping the old one as a version. */
  updateArtifact(id: string, html: string, title?: string): Artifact | undefined {
    checkHtml(html);
    const cur = this.getArtifact(id);
    if (!cur) return undefined;
    this.db.prepare('INSERT INTO artifact_versions (artifact_id, title, html, created_at) VALUES (?, ?, ?, ?)').run(id, cur.title, cur.html, Date.now());
    this.db
      .prepare(
        `DELETE FROM artifact_versions WHERE artifact_id = ? AND rowid NOT IN
         (SELECT rowid FROM artifact_versions WHERE artifact_id = ? ORDER BY rowid DESC LIMIT ${MAX_VERSIONS})`,
      )
      .run(id, id);
    this.db.prepare('UPDATE artifacts SET html = ?, title = ?, updated_at = ? WHERE id = ?').run(html, (title ?? cur.title).slice(0, 120), Date.now(), id);
    return this.getArtifact(id);
  }

  /** Replace one exact piece of text. Refuses text that is missing or appears more than once. */
  editArtifact(id: string, oldText: string, newText: string): 'ok' | 'missing' | 'ambiguous' | 'not_found' {
    const cur = this.getArtifact(id);
    if (!cur) return 'not_found';
    const at = oldText ? cur.html.indexOf(oldText) : -1;
    if (at < 0) return 'missing';
    if (cur.html.indexOf(oldText, at + 1) >= 0) return 'ambiguous';
    this.updateArtifact(id, cur.html.slice(0, at) + newText + cur.html.slice(at + oldText.length));
    return 'ok';
  }

  /** Undo the last change. False if there is nothing to undo. */
  revertArtifact(id: string): boolean {
    const v = this.db.prepare('SELECT rowid, title, html FROM artifact_versions WHERE artifact_id = ? ORDER BY rowid DESC LIMIT 1').get(id) as
      | { rowid: number; title: string; html: string }
      | undefined;
    if (!v) return false;
    this.db.prepare('UPDATE artifacts SET html = ?, title = ?, updated_at = ? WHERE id = ?').run(v.html, v.title, Date.now(), id);
    this.db.prepare('DELETE FROM artifact_versions WHERE rowid = ?').run(v.rowid);
    return true;
  }

  deleteArtifact(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM artifacts WHERE id = ?').run(id).changes) > 0;
  }

  // Private data, per artifact
  getData(id: string, key: string): unknown {
    const r = this.db.prepare('SELECT value FROM artifact_data WHERE artifact_id = ? AND key = ?').get(id, key) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : null;
  }

  allData(id: string): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value FROM artifact_data WHERE artifact_id = ? ORDER BY key').all(id) as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  }

  setData(id: string, key: string, value: unknown) {
    if (!this.db.prepare('SELECT 1 FROM artifacts WHERE id = ?').get(id)) throw new Error('Artifact not found');
    if (typeof key !== 'string' || !key || key.length > MAX_KEY) throw new Error(`A key must be 1 to ${MAX_KEY} characters.`);
    const json = JSON.stringify(value ?? null);
    if (json.length > MAX_VALUE) throw new Error('A value can be 100 KB at most.');
    const used = this.db.prepare('SELECT COALESCE(sum(length(value)), 0) AS n FROM artifact_data WHERE artifact_id = ? AND key != ?').get(id, key) as { n: number };
    if (Number(used.n) + json.length > MAX_DATA) throw new Error('This artifact’s data is full (1 MB at most).');
    this.db
      .prepare('INSERT INTO artifact_data (artifact_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(artifact_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(id, key, json, Date.now());
  }

  removeData(id: string, key: string) {
    this.db.prepare('DELETE FROM artifact_data WHERE artifact_id = ? AND key = ?').run(id, key);
  }
}
