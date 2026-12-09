import { useEffect, useState } from 'react';
import { api, type Agent, type Meta, type Settings, type Status } from './api';

interface Props {
  status: Status | null;
  onStatus: () => void;
  settings: Settings | null;
  onSettings: (s: Settings) => void;
}

export function SettingsPage({ status, onStatus, settings, onSettings }: Props) {
  const [agent, setAgent] = useState<Agent | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [instructions, setInstructions] = useState('');
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    api.agents().then((as) => {
      setAgent(as[0] ?? null);
      setInstructions(as[0]?.instructions ?? '');
    });
    api.meta().then(setMeta);
    onStatus();
  }, [onStatus]);

  const flash = (s: string) => {
    setSaved(s);
    setTimeout(() => setSaved(null), 1500);
  };

  const patchAgent = async (patch: Partial<Agent>) => {
    if (!agent) return;
    const a = await api.updateAgent(agent.id, patch);
    setAgent(a);
    flash('Saved');
  };

  const patchSettings = async (patch: Partial<Settings>) => {
    onSettings(await api.updateSettings(patch));
    flash('Saved');
  };

  const auth = status?.auth;

  return (
    <div className="settings">
      <div className="settings-inner">
        <section className="card">
          <h2>Claude sign-in</h2>
          <div className="row">
            <span className={`dot ${auth?.signedIn ? 'ok' : auth?.signedIn === false ? 'bad' : ''}`} />
            <div className="grow">
              {auth?.signedIn ? (
                <>
                  <strong>Signed in</strong>
                  <div className="muted">
                    {[auth.email, auth.subscription && `Claude ${auth.subscription}`, auth.method].filter(Boolean).join(' · ') || 'Using your Claude subscription'}
                  </div>
                </>
              ) : auth?.signedIn === false ? (
                <>
                  <strong>Not signed in</strong>
                  <div className="muted">
                    Open Terminal and run <code>claude auth login</code>, then sign in with your Claude Pro or Max account. Personal Agent never uses an API key.
                  </div>
                </>
              ) : (
                <>
                  <strong>Checking…</strong>
                  <div className="muted">{auth?.detail}</div>
                </>
              )}
            </div>
            <button className="btn" onClick={onStatus}>Check again</button>
          </div>
        </section>

        {agent && (
          <section className="card">
            <h2>
              {agent.icon} {agent.name} agent
            </h2>
            <label className="field">
              <span>Model</span>
              <select value={agent.model} onChange={(e) => patchAgent({ model: e.target.value })}>
                {meta?.models.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
                {meta && !meta.models.some((m) => m.id === agent.model) && <option value={agent.model}>{agent.model}</option>}
              </select>
            </label>
            <label className="field">
              <span>Effort</span>
              <div className="segmented">
                {meta?.efforts.map((e) => (
                  <button key={e} type="button" className={agent.effort === e ? 'on' : ''} onClick={() => patchAgent({ effort: e })}>
                    {e}
                  </button>
                ))}
              </div>
              <small className="muted">Low is fastest for quick chats. Higher effort thinks longer.</small>
            </label>
            <label className="field">
              <span>Instructions</span>
              <textarea value={instructions} rows={6} onChange={(e) => setInstructions(e.target.value)} />
            </label>
            <div className="row end">
              <button className="btn primary" disabled={instructions === agent.instructions} onClick={() => patchAgent({ instructions })}>
                Save instructions
              </button>
            </div>
            <small className="muted">Tools: {agent.allowedTools.join(', ')}</small>
          </section>
        )}

        {settings && (
          <section className="card">
            <h2>App</h2>
            <label className="field">
              <span>Appearance</span>
              <div className="segmented">
                {(['system', 'light', 'dark'] as const).map((t) => (
                  <button key={t} type="button" className={settings.theme === t ? 'on' : ''} onClick={() => patchSettings({ theme: t })}>
                    {t}
                  </button>
                ))}
              </div>
            </label>
            <label className="check">
              <input type="checkbox" checked={settings.keepWarm} onChange={(e) => patchSettings({ keepWarm: e.target.checked })} />
              <span>
                Keep Claude warm for new chats
                <small className="muted">Faster first reply in a new chat. Uses about 250 MB of memory while waiting.</small>
              </span>
            </label>
            <label className="field">
              <span>Keep a chat’s Claude process open after a reply</span>
              <div className="row">
                <input type="number" min={1} max={120} value={settings.idleMinutes} onChange={(e) => patchSettings({ idleMinutes: Number(e.target.value) || 1 })} />
                <span className="muted">minutes</span>
              </div>
            </label>
          </section>
        )}
        {saved && <div className="toast">{saved}</div>}
      </div>
    </div>
  );
}
