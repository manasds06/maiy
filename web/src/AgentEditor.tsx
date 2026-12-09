import { useEffect, useState } from 'react';
import { api, type Agent, type Meta } from './api';

const ABILITIES = [
  { id: 'WebSearch', label: 'Search the web' },
  { id: 'WebFetch', label: 'Read web pages' },
  { id: 'Files', label: 'Read and write files in the workspace folder' },
  { id: 'Commands', label: 'Run commands in the workspace folder (no internet)' },
];
const ICONS = ['✦', '📚', '🔎', '🗓️', '💡', '🧭', '✍️', '🎧', '🏃', '💼'];

interface Props {
  /** null = create a new agent. */
  agent: Agent | null;
  onSaved: (a: Agent) => void;
  onDeleted: (id: string) => void;
  onCleared: (id: string) => void;
  onCancel: () => void;
}

export function AgentEditor({ agent, onSaved, onDeleted, onCleared, onCancel }: Props) {
  const isGeneral = agent?.id === 'general';
  const [meta, setMeta] = useState<Meta | null>(null);
  const [form, setForm] = useState({
    name: agent?.name ?? '',
    icon: agent?.icon ?? '✦',
    instructions: agent?.instructions ?? '',
    personality: agent?.personality ?? '',
    allowedTools: agent?.allowedTools ?? ['WebSearch', 'WebFetch'],
    model: agent?.model ?? 'claude-opus-5-5',
    effort: agent?.effort ?? 'low',
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.meta().then(setMeta);
  }, []);

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(agent ? await api.updateAgent(agent.id, form) : await api.createAgent(form));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const clearHistory = async () => {
    if (!agent || !confirm(`Delete your whole chat history with ${agent.name}? This can’t be undone.`)) return;
    try {
      await api.clearHistory(agent.id);
      onCleared(agent.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async () => {
    if (!agent || !confirm(`Delete ${agent.name} and its chat? What it saved to memory stays. This can’t be undone.`)) return;
    try {
      await api.deleteAgent(agent.id);
      onDeleted(agent.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="settings">
      <form
        className="settings-inner"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <section className="card">
          <div className="name-row">
            <label className="field icon-field">
              <span>Icon</span>
              <input value={form.icon} maxLength={4} onChange={(e) => set('icon', e.target.value)} aria-label="Icon" />
            </label>
            <label className="field grow">
              <span>Name</span>
              <input value={form.name} autoFocus={!agent} placeholder="Study Coach" maxLength={100} onChange={(e) => set('name', e.target.value)} />
            </label>
          </div>
          <div className="icon-picks" role="group" aria-label="Pick an icon">
            {ICONS.map((i) => (
              <button key={i} type="button" className={form.icon === i ? 'on' : ''} onClick={() => set('icon', i)}>{i}</button>
            ))}
          </div>
          <label className="field">
            <span>Job</span>
            <textarea rows={4} value={form.instructions} placeholder="What is this agent for? For example: help me revise for exams with quizzes and short explanations." onChange={(e) => set('instructions', e.target.value)} />
          </label>
          <label className="field">
            <span>Personality</span>
            <textarea rows={2} value={form.personality} placeholder="How should it talk? For example: calm and encouraging, short answers." onChange={(e) => set('personality', e.target.value)} />
          </label>
        </section>

        <section className="card">
          <h2>Abilities</h2>
          {ABILITIES.map((a) => (
            <label key={a.id} className="check">
              <input
                type="checkbox"
                disabled={isGeneral}
                checked={form.allowedTools.includes(a.id)}
                onChange={(e) => set('allowedTools', e.target.checked ? [...form.allowedTools, a.id] : form.allowedTools.filter((t) => t !== a.id))}
              />
              <span>{a.label}</span>
            </label>
          ))}
          <small className="muted">
            {isGeneral ? 'General can always do everything. ' : ''}Every agent can use your shared memory, set reminders and start background tasks. Files and commands stay inside ~/PersonalAgent/workspace.
          </small>
          <label className="field">
            <span>Model</span>
            <select value={form.model} onChange={(e) => set('model', e.target.value)}>
              {meta?.models.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Effort</span>
            <div className="segmented">
              {meta?.efforts.map((e) => (
                <button key={e} type="button" className={form.effort === e ? 'on' : ''} onClick={() => set('effort', e)}>{e}</button>
              ))}
            </div>
            <small className="muted">Low is fastest for quick chats. Higher effort thinks longer.</small>
          </label>
        </section>

        {error && <div className="msg-error">{error}</div>}
        <div className="row end">
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={saving || !form.name.trim()}>{agent ? 'Save changes' : 'Create agent'}</button>
        </div>

        {agent && (
          <section className="card">
            <div className="danger-zone">
              <div>
                <strong>Delete chat history</strong>
                <small className="muted">Removes every message with {agent.name} and starts the chat over. Memory stays.</small>
              </div>
              <button type="button" className="btn danger" onClick={clearHistory}>Delete history</button>
            </div>
            {!isGeneral && (
              <div className="danger-zone">
                <div>
                  <strong>Delete agent</strong>
                  <small className="muted">Removes {agent.name} and its chat. What it saved to memory stays.</small>
                </div>
                <button type="button" className="btn danger" onClick={remove}>Delete agent</button>
              </div>
            )}
          </section>
        )}
      </form>
    </div>
  );
}
