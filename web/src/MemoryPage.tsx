import { useEffect, useState } from 'react';
import { api, type Agent, type JournalEntry, type Memory, type MemoryCategory } from './api';
import { Markdown } from './Markdown';

const GROUPS: { id: MemoryCategory; label: string }[] = [
  { id: 'preference', label: 'Preferences' },
  { id: 'person', label: 'People' },
  { id: 'project', label: 'Projects' },
  { id: 'deadline', label: 'Deadlines' },
  { id: 'fact', label: 'Other facts' },
];

export function MemoryPage({ agents, rev }: { agents: Agent[]; rev: number }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => api.memories().then(setItems).catch((e) => setError((e as Error).message));
  useEffect(() => {
    load();
  }, [rev]);
  const [journal, setJournal] = useState<JournalEntry[]>([]);
  useEffect(() => {
    api.journal().then(setJournal).catch(() => {});
  }, []);

  const who = (id: string | null) => {
    if (!id) return { icon: '✎', name: 'You' };
    const a = agents.find((x) => x.id === id);
    return a ? { icon: a.icon, name: a.name } : { icon: '·', name: 'A deleted agent' };
  };

  const saveEdit = async () => {
    if (!editing) return;
    try {
      await api.editMemory(editing.id, editing.text);
      setEditing(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (m: Memory) => {
    await api.deleteMemory(m.id);
    load();
  };

  const forgetAll = async () => {
    if (!confirm('Forget everything maiy remembers about you? Every agent loses it. This can’t be undone.')) return;
    await api.forgetEverything();
    load();
  };

  return (
    <div className="settings">
      <div className="settings-inner">
        <p className="memory-intro">
          What your agents remember about you. They all share it, pick up new facts as you chat, and use them in every reply.
        </p>
        {error && <div className="msg-error">{error}</div>}
        {items && items.length === 0 && (
          <div className="hello">
            <h2>Nothing yet</h2>
            <p>Tell any agent about yourself, or say “remember that…”. It shows up here.</p>
          </div>
        )}
        {items &&
          GROUPS.map((g) => {
            const list = items.filter((m) => m.category === g.id);
            if (!list.length) return null;
            return (
              <section key={g.id} className="card memory-group">
                <h2>{g.label}</h2>
                <ul>
                  {list.map((m) => {
                    const by = who(m.agentId);
                    const isEditing = editing?.id === m.id;
                    return (
                      <li key={m.id} className="memory-item">
                        {isEditing ? (
                          <form
                            className="memory-edit"
                            onSubmit={(e) => {
                              e.preventDefault();
                              saveEdit();
                            }}
                          >
                            <input autoFocus onFocus={(e) => e.target.select()} aria-label="Memory text" value={editing.text} maxLength={300} onChange={(e) => setEditing({ id: m.id, text: e.target.value })} onKeyDown={(e) => e.key === 'Escape' && setEditing(null)} />
                            <button type="submit" className="btn primary" disabled={!editing.text.trim()}>Save</button>
                            <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
                          </form>
                        ) : (
                          <>
                            <button className="memory-text" aria-label={`Edit: ${m.content}`} onClick={() => setEditing({ id: m.id, text: m.content })}>{m.content}</button>
                            <span className="memory-meta">
                              <span aria-hidden>{by.icon}</span> {by.name} · {new Date(m.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                            </span>
                            <button className="icon-btn subtle" aria-label={`Delete “${m.content}”`} onClick={() => remove(m)}>✕</button>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        {journal.length > 0 && (
          <section className="card journal">
            <h2>Journal</h2>
            <small className="muted">Written each night from your chats and tasks. Ask any agent “what did I do last Tuesday?”</small>
            {journal.map((j) => (
              <details key={j.day}>
                <summary>{new Date(`${j.day}T12:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</summary>
                <Markdown text={j.content} />
              </details>
            ))}
          </section>
        )}
        {items && items.length > 0 && (
          <section className="card">
            <div className="danger-zone">
              <div>
                <strong>Forget everything</strong>
                <small className="muted">Deletes every memory for all agents.</small>
              </div>
              <button className="btn danger" onClick={forgetAll}>Forget everything</button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
