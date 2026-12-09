import { useEffect, useState } from 'react';
import { api, type Agent, type Schedule, type Task } from './api';
import { Markdown } from './Markdown';

const STATUS: Record<Task['status'], string> = { queued: 'Waiting', running: 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const hhmm = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
function whenLabel(t: number) {
  const d = new Date(t);
  const today = new Date();
  const tomorrow = new Date(Date.now() + 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === tomorrow.toDateString()) return 'Tomorrow';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** Plain words for the common cron shapes; anything else shows as is. */
export function describeCron(cron: string): string {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7](?:-[0-7])?|[0-7](?:,[0-7])+)$/.exec(cron.trim());
  if (!m) return `Repeats (${cron})`;
  const time = `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`;
  const dow = m[3];
  if (dow === '*') return `Every day at ${time}`;
  if (dow === '1-5') return `Weekdays at ${time}`;
  if (dow === '0,6' || dow === '6,0' || dow === '6-7') return `Weekends at ${time}`;
  if (/^[0-7]$/.test(dow)) return `Every ${DAYS[Number(dow) % 7]} at ${time}`;
  return `Repeats (${cron})`;
}

function duration(t: Task) {
  if (!t.startedAt) return '';
  const s = Math.round(((t.finishedAt ?? Date.now()) - t.startedAt) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function TasksPage({ agents, rev, onOpenChat }: { agents: Agent[]; rev: number; onOpenChat: (agentId: string) => void }) {
  const [data, setData] = useState<{ tasks: Task[]; schedules: Schedule[]; paused: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.tasks().then(setData).catch((e) => setError((e as Error).message));
  }, [rev]);

  const agent = (id: string) => agents.find((a) => a.id === id) ?? { icon: '·', name: 'A deleted agent', id };
  const act = (f: () => Promise<unknown>) => f().then(() => api.tasks().then(setData)).catch((e) => setError((e as Error).message));

  if (!data) return <div className="settings">{error && <div className="settings-inner"><div className="msg-error">{error}</div></div>}</div>;
  const { tasks, schedules, paused } = data;

  return (
    <div className="settings">
      <div className="settings-inner">
        <p className="memory-intro">
          Jobs your agents do by themselves, and what’s coming up. Ask any agent to “remind me…”, “every weekday at 8…” or “look into… and get back to me”.
        </p>
        {error && <div className="msg-error">{error}</div>}
        {paused && <div className="banner inline">Background work is paused for a while: your Claude plan’s usage limit was reached. Reminders still arrive.</div>}

        <section className="card">
          <h2>Coming up</h2>
          {schedules.length === 0 ? (
            <p className="muted">Nothing scheduled.</p>
          ) : (
            <ul className="sched">
              {schedules.map((s) => {
                const a = agent(s.agentId);
                return (
                  <li key={s.id} className="sched-item">
                    <span className="sched-time">
                      <strong>{s.nextRun ? hhmm(s.nextRun) : '—'}</strong>
                      <small>{s.nextRun ? whenLabel(s.nextRun) : ''}</small>
                    </span>
                    <span className="sched-body">
                      <span className="sched-text">{s.kind === 'reminder' ? '⏰ ' : ''}{s.text}</span>
                      <small className="muted">
                        {s.cron ? describeCron(s.cron) : 'Once'} · {s.kind === 'reminder' ? 'Reminder' : `Task for ${a.name}`}
                      </small>
                    </span>
                    <button className="btn" onClick={() => act(() => api.cancelSchedule(s.id))}>Cancel</button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="card">
          <h2>Tasks</h2>
          {tasks.length === 0 && <p className="muted">No tasks yet. Tick “Task” in the message box to hand a job to an agent.</p>}
          <ul className="task-list">
            {tasks.map((t) => {
              const a = agent(t.agentId);
              const isOpen = open === t.id;
              const live = t.status === 'running' || t.status === 'queued';
              return (
                <li key={t.id} className={`task ${t.status}`}>
                  <button className="task-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : t.id)}>
                    <span className="avatar small" aria-hidden>{a.icon}</span>
                    <span className="task-title">{t.title}</span>
                    <span className={`pill ${t.status}`}>{STATUS[t.status]}</span>
                    <span className="task-when">{duration(t) || new Date(t.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
                  </button>
                  {isOpen && (
                    <div className="task-body">
                      <p className="task-prompt">{t.prompt}</p>
                      {t.steps.some((s) => !(s.kind === 'text' && t.result && s.text === t.result.trim())) && (
                        <ol className="trail" aria-label="Steps">
                          {t.steps
                            .filter((s) => !(s.kind === 'text' && t.result && s.text === t.result.trim()))
                            .map((s, i, all) => (
                              <li key={i} className={`step-${s.kind} ${live && i === all.length - 1 ? 'now' : ''}`}>
                                {s.text}
                              </li>
                            ))}
                        </ol>
                      )}
                      {t.result && (
                        <div className="task-result">
                          <Markdown text={t.result} />
                        </div>
                      )}
                      {t.error && t.status === 'failed' && <div className="msg-error">{t.error}</div>}
                      <div className="row end">
                        {t.status === 'done' && <button className="btn" onClick={() => onOpenChat(a.id)}>Open {a.name}’s chat</button>}
                        {live && <button className="btn danger" onClick={() => act(() => api.stopTask(t.id))}>Stop</button>}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}
