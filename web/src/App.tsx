import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AgentEditor } from './AgentEditor';
import { api, INCOGNITO, sendMessage, type Agent, type MemoryNote, type Message, type Settings as AppSettings, type Status, type ToolUse } from './api';
import { Markdown } from './Markdown';
import { MemoryPage } from './MemoryPage';
import { SettingsPage } from './Settings';
import { TasksPage } from './TasksPage';

interface Draft {
  text: string;
  tools: (ToolUse & { done: boolean })[];
  memory: MemoryNote[];
}

type View = 'chat' | 'settings' | 'memory' | 'tasks' | 'edit-agent' | 'new-agent';

const INCOGNITO_AGENT = { id: INCOGNITO, name: 'Incognito', icon: '🕶️' };

const TOOL_LABEL: Record<string, [running: string, done: string, icon: string]> = {
  WebSearch: ['Searching the web', 'Searched', '⌕'],
  WebFetch: ['Reading a page', 'Read', '↗'],
  Read: ['Reading a file', 'Read file', '▤'],
  Write: ['Writing a file', 'Wrote file', '✎'],
  Edit: ['Editing a file', 'Edited file', '✎'],
  Glob: ['Looking for files', 'Looked for files', '▤'],
  Grep: ['Searching files', 'Searched files', '▤'],
  Bash: ['Running a command', 'Ran', '›'],
  mcp__tasks__create_reminder: ['Setting a reminder', 'Set a reminder', '⏰'],
  mcp__tasks__schedule_task: ['Scheduling', 'Scheduled a task', '◷'],
  mcp__tasks__list_schedules: ['Checking schedules', 'Checked schedules', '◷'],
  mcp__tasks__cancel_schedule: ['Cancelling', 'Cancelled a schedule', '◷'],
  mcp__tasks__start_task: ['Starting a task', 'Started a task', '◷'],
  mcp__tasks__read_journal: ['Reading the journal', 'Read the journal', '❏'],
  mcp__tasks__search_journal: ['Searching the journal', 'Searched the journal', '❏'],
};

function useTheme(theme: AppSettings['theme'] | undefined) {
  useEffect(() => {
    const root = document.documentElement;
    if (!theme || theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
  }, [theme]);
}

const dayKey = (t: number) => new Date(t).toDateString();
function dayLabel(t: number) {
  const d = new Date(t);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}
function shortTime(t: number) {
  const d = new Date(t);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function App() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // In-progress replies per agent, so switching away and back still shows the one streaming.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [streamError, setStreamError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [view, setView] = useState<View>('chat');
  const [memoryRev, setMemoryRev] = useState(0);
  const [tasksRev, setTasksRev] = useState(0);
  const [activeTasks, setActiveTasks] = useState(0);
  const [toast, setToast] = useState<{ title: string; body: string } | null>(null);
  const [asTask, setAsTask] = useState(false);
  const toastTimer = useRef<number | undefined>(undefined);
  const showToast = (title: string, body = '') => {
    setToast({ title, body });
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 6000);
  };
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const warmedRef = useRef<string | null>(null);
  const stickRef = useRef(true);
  const agentIdRef = useRef<string | null>(null);
  const keepScrollRef = useRef<number | null>(null);
  const loadingOlderRef = useRef(false);
  const draft = agentId ? drafts[agentId] ?? null : null;
  const setDraftFor = (id: string, update: (d: Draft | undefined) => Draft | undefined) =>
    setDrafts((all) => {
      const next = update(all[id]);
      const { [id]: _, ...rest } = all;
      return next ? { ...rest, [id]: next } : rest;
    });
  /** Add messages to the open thread, skipping any already shown. */
  const appendMessages = (add: Message[]) => setMessages((m) => [...m, ...add.filter((a) => !m.some((x) => x.id === a.id))]);

  useTheme(settings?.theme);

  const refreshAgents = useCallback(() => api.agents().then(setAgents), []);
  const refreshStatus = useCallback((refresh = false) => api.status(refresh).then(setStatus).catch(() => setStatus(null)), []);
  const recheckStatus = useCallback(() => refreshStatus(true), [refreshStatus]);

  useEffect(() => {
    api.agents().then((as) => {
      setAgents(as);
      setAgentId((id) => id ?? as[0]?.id ?? null);
    });
    refreshStatus();
    api.settings().then(setSettings);
  }, [refreshStatus]);

  // Memory news from the core: notes that arrive after a reply, and changes for the Memory page.
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('notes', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data) as { agentId: string; messageId: string | null; notes: MemoryNote[] };
      if (d.agentId !== agentIdRef.current || !d.messageId) return;
      setMessages((m) => m.map((x) => (x.id === d.messageId ? { ...x, memory: [...(x.memory ?? []), ...d.notes.filter((n) => !x.memory?.some((y) => y.id === n.id))] } : x)));
    });
    es.addEventListener('memory', () => setMemoryRev((r) => r + 1));
    // Background work: tasks changing, schedules, notices, and messages posted into a chat.
    es.addEventListener('task', () => setTasksRev((r) => r + 1));
    es.addEventListener('schedules', () => setTasksRev((r) => r + 1));
    es.addEventListener('notice', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data) as { title: string; body: string };
      showToast(d.title, d.body);
    });
    es.addEventListener('messages', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data) as { agentId: string };
      api.agents().then(setAgents);
      if (d.agentId !== agentIdRef.current) return;
      api.messages(d.agentId).then((p) => {
        if (agentIdRef.current === d.agentId) appendMessages(p.messages);
      });
    });
    return () => es.close();
  }, []);

  // How many tasks are working, for the sidebar.
  useEffect(() => {
    api.tasks().then((d) => setActiveTasks(d.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length)).catch(() => {});
  }, [tasksRev]);

  // Open an agent's thread at its latest messages. Leaving incognito throws that chat away.
  const prevAgentRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevAgentRef.current === INCOGNITO && agentId !== INCOGNITO) api.leaveIncognito().catch(() => {});
    prevAgentRef.current = agentId;
    agentIdRef.current = agentId;
    setStreamError(null);
    warmedRef.current = null;
    stickRef.current = true;
    setMessages([]);
    setHasMore(false);
    if (!agentId || agentId === INCOGNITO) return;
    api.messages(agentId).then((p) => {
      if (agentIdRef.current !== agentId) return;
      setMessages(p.messages);
      setHasMore(p.hasMore);
    });
    inputRef.current?.focus();
  }, [agentId]);

  // Stay pinned to the bottom while streaming, unless the user scrolled up.
  // When older messages are added on top, keep the view where it was.
  const prevViewRef = useRef(view);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    // Coming back from Settings shows the latest messages again.
    if (prevViewRef.current !== view) {
      prevViewRef.current = view;
      if (view === 'chat') stickRef.current = true;
    }
    if (!el) return;
    if (keepScrollRef.current !== null) {
      el.scrollTop = el.scrollHeight - keepScrollRef.current;
      keepScrollRef.current = null;
    } else if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, draft, view]);

  const loadOlder = async () => {
    const el = scrollRef.current;
    if (!agentId || !hasMore || loadingOlderRef.current || !messages.length || !el) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const p = await api.messages(agentId, messages[0].id);
      if (agentIdRef.current !== agentId) return;
      keepScrollRef.current = el.scrollHeight - el.scrollTop;
      setMessages((m) => [...p.messages, ...m]);
      setHasMore(p.hasMore);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 200) loadOlder();
  };

  // Get Claude ready as soon as the user starts typing, so the reply starts fast.
  const warm = () => {
    if (agentId && agentId !== INCOGNITO && warmedRef.current !== agentId) {
      warmedRef.current = agentId;
      api.warm(agentId).catch(() => {});
    }
  };

  const busy = draft !== null;

  const send = async () => {
    const text = input.trim();
    if (!text || busy || !agentId) return;
    const target = agentId;
    const isActive = () => agentIdRef.current === target;
    setInput('');
    if (inputRef.current) inputRef.current.style.height = 'auto';
    if (asTask && target !== INCOGNITO) {
      try {
        const t = await api.startTask(target, text);
        setAsTask(false);
        showToast('Task started', `${t.title}. It reports back here when done.`);
      } catch (err) {
        setInput(text);
        setStreamError((err as Error).message);
      }
      return;
    }
    setStreamError(null);
    stickRef.current = true;
    // The first message of an incognito chat on this page starts a new one on the server.
    const fresh = target === INCOGNITO && !messages.some((m) => !m.id.startsWith('pending-'));
    const pending: Message = { id: `pending-${Date.now()}`, conversationId: '', role: 'user', content: text, tools: [], error: null, createdAt: Date.now() };
    setMessages((m) => [...m, pending]);
    setDraftFor(target, () => ({ text: '', tools: [], memory: [] }));
    try {
      await sendMessage(target, text, (e) => {
        if (e.event === 'text') {
          setDraftFor(target, (d) => d && { ...d, text: d.text + e.data.delta });
        } else if (e.event === 'memory') {
          setDraftFor(target, (d) => d && { ...d, memory: [...d.memory, ...e.data.notes] });
        } else if (e.event === 'tool') {
          const t = e.data.tool;
          setDraftFor(target, (d) => {
            if (!d) return d;
            const existing = d.tools.find((x) => x.id === t.id);
            const tools = existing
              ? d.tools.map((x) => (x.id === t.id ? { ...x, ...t, detail: t.detail ?? x.detail, done: x.done || e.data.status === 'end' } : x))
              : [...d.tools, { ...t, done: e.data.status === 'end' }];
            return { ...d, tools };
          });
        }
        // The user may have switched agents while this reply streams: only change the open thread if it's this one.
        if (!isActive()) return;
        if (e.event === 'start') {
          setMessages((m) => (m.some((x) => x.id === e.data.userMessage.id) ? m.filter((x) => x.id !== pending.id) : m.map((x) => (x.id === pending.id ? e.data.userMessage : x))));
        } else if (e.event === 'error') {
          if (e.data.code !== 'interrupted') setStreamError(e.data.message);
          if (e.data.code === 'not_signed_in') refreshStatus();
        } else if (e.event === 'done') {
          if (e.data.message) appendMessages([e.data.message]);
          if (e.data.timing) console.info('[maiy] timing', e.data.timing);
        }
      }, { fresh });
    } catch (err) {
      if (isActive()) setStreamError((err as Error).message);
    } finally {
      setDraftFor(target, () => undefined);
      refreshAgents();
    }
  };

  const stop = () => agentId && api.stop(agentId);

  const onCleared = (id: string) => {
    if (id === agentIdRef.current) {
      setMessages([]);
      setHasMore(false);
    }
    refreshAgents();
  };

  const undo = async (note: MemoryNote) => {
    try {
      await api.undoNote(note.id);
      setMessages((m) => m.map((x) => (x.memory?.some((n) => n.id === note.id) ? { ...x, memory: x.memory.map((n) => (n.id === note.id ? { ...n, undone: true } : n)) } : x)));
    } catch (e) {
      setStreamError((e as Error).message);
    }
  };

  const openChat = (id: string) => {
    setAgentId(id);
    setView('chat');
  };

  const incognito = agentId === INCOGNITO;
  const realAgent = agents.find((a) => a.id === agentId);
  const agent = incognito ? INCOGNITO_AGENT : realAgent;
  const signedOut = status?.auth.signedIn === false;

  return (
    <div className={`app ${sidebarOpen ? '' : 'collapsed'}`}>
      <aside className="sidebar">
        <div className="brand">maiy</div>
        <nav className="roster" aria-label="Agents">
          {agents.map((a) => (
            <button
              key={a.id}
              className={`agent-row ${a.id === agentId && (view === 'chat' || view === 'edit-agent') ? 'active' : ''}`}
              onClick={() => openChat(a.id)}
            >
              <span className="avatar" aria-hidden>{a.icon}</span>
              <span className="agent-text">
                <span className="agent-line">
                  <span className="agent-name">{a.name}</span>
                  {a.lastMessage && <span className="agent-time">{shortTime(a.lastMessage.createdAt)}</span>}
                </span>
                <span className="agent-preview">
                  {a.lastMessage ? `${a.lastMessage.role === 'user' ? 'You: ' : ''}${a.lastMessage.content.replace(/[#*_`>\n]+/g, ' ').trim()}` : 'Say hello'}
                </span>
              </span>
            </button>
          ))}
          <button className={`new-agent ${view === 'new-agent' ? 'active' : ''}`} onClick={() => setView('new-agent')}>
            <span className="avatar outline" aria-hidden>+</span>
            New agent
          </button>
        </nav>
        <div className="sidebar-bottom">
          <button className={`settings-link ${incognito && view === 'chat' ? 'active' : ''}`} onClick={() => openChat(INCOGNITO)}>
            <span className="side-icon" aria-hidden>🕶️</span>
            Incognito
          </button>
          <button className={`settings-link ${view === 'tasks' ? 'active' : ''}`} onClick={() => setView('tasks')}>
            <span className="side-icon" aria-hidden>◷</span>
            Tasks
            {activeTasks > 0 && <span className="count" aria-label={`${activeTasks} working`}>{activeTasks}</span>}
          </button>
          <button className={`settings-link ${view === 'memory' ? 'active' : ''}`} onClick={() => setView('memory')}>
            <span className="side-icon" aria-hidden>◆</span>
            Memory
          </button>
          <button className={`settings-link ${view === 'settings' ? 'active' : ''}`} onClick={() => setView('settings')}>
            <span className={`dot ${status?.auth.signedIn ? 'ok' : status?.auth.signedIn === false ? 'bad' : ''}`} />
            Settings
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <button className="icon-btn" aria-label="Toggle sidebar" onClick={() => setSidebarOpen((o) => !o)}>☰</button>
          {view === 'settings' ? (
            <h1>Settings</h1>
          ) : view === 'memory' ? (
            <h1>Memory</h1>
          ) : view === 'tasks' ? (
            <h1>Tasks</h1>
          ) : view === 'new-agent' ? (
            <h1>New agent</h1>
          ) : (
            agent && (
              <div className="topbar-agent">
                <span className={`avatar small ${incognito ? 'outline' : ''}`} aria-hidden>{agent.icon}</span>
                <h1>{view === 'edit-agent' ? `Edit ${agent.name}` : agent.name}</h1>
                {view === 'chat' && realAgent && (
                  <button className="btn ghost" onClick={() => setView('edit-agent')}>Edit</button>
                )}
              </div>
            )
          )}
        </header>

        {signedOut && (
          <div className="banner">
            Claude isn’t signed in on this Mac. Open Terminal and run <code>claude auth login</code>, then{' '}
            <button className="link" onClick={recheckStatus}>check again</button>.
          </div>
        )}

        {view === 'settings' ? (
          <SettingsPage status={status} onStatus={recheckStatus} settings={settings} onSettings={setSettings} />
        ) : view === 'memory' ? (
          <MemoryPage agents={agents} rev={memoryRev} />
        ) : view === 'tasks' ? (
          <TasksPage agents={agents} rev={tasksRev} onOpenChat={openChat} />
        ) : view === 'new-agent' || (view === 'edit-agent' && realAgent) ? (
          <AgentEditor
            key={view === 'new-agent' ? 'new' : realAgent!.id}
            agent={view === 'new-agent' ? null : realAgent!}
            onSaved={(a) => {
              refreshAgents();
              openChat(a.id);
            }}
            onDeleted={() => {
              refreshAgents();
              openChat('general');
            }}
            onCleared={(id) => {
              onCleared(id);
              setView('chat');
            }}
            onCancel={() => setView('chat')}
          />
        ) : (
          <>
            {incognito && <div className="incognito-banner">Incognito. This chat isn’t saved and doesn’t use memory. It disappears when you leave.</div>}
            <div className={`messages ${incognito ? 'incognito' : ''}`} ref={scrollRef} onScroll={onScroll}>
              <div className="messages-inner">
                {hasMore && <div className="older">{loadingOlder ? 'Loading earlier messages…' : ''}</div>}
                {messages.length === 0 && !draft && agent && (
                  <div className="hello">
                    <span className={`avatar large ${incognito ? 'outline' : ''}`} aria-hidden>{agent.icon}</span>
                    <h2>{agent.name}</h2>
                    <p>
                      {incognito
                        ? 'Ask anything. Nothing here is remembered or kept.'
                        : `This is your ongoing chat with ${agent.name}. It keeps going, so pick up wherever you left off.`}
                    </p>
                  </div>
                )}
                {messages.map((m, i) => (
                  <div key={m.id}>
                    {(i === 0 || dayKey(m.createdAt) !== dayKey(messages[i - 1].createdAt)) && <div className="day">{dayLabel(m.createdAt)}</div>}
                    <MessageView m={m} onUndo={undo} />
                  </div>
                ))}
                {draft && (
                  <div className="msg assistant">
                    <ToolChips tools={draft.tools} />
                    {draft.text ? <Markdown text={draft.text} /> : draft.tools.every((t) => t.done || t.name.startsWith('mcp__memory__')) && <div className="thinking"><span /><span /><span /></div>}
                    <MemoryNotes notes={draft.memory} />
                  </div>
                )}
                {streamError && <div className="msg-error">{streamError}</div>}
              </div>
            </div>

            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <textarea
                ref={inputRef}
                value={input}
                rows={1}
                placeholder={asTask && !incognito ? `Describe a job for ${agent?.name ?? 'the agent'} to do by itself` : agent ? `Message ${agent.name}` : 'Message'}
                onFocus={warm}
                onChange={(e) => {
                  setInput(e.target.value);
                  warm();
                  e.target.style.height = 'auto';
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 240)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              {!incognito && (
                <button
                  type="button"
                  className={`task-toggle ${asTask ? 'on' : ''}`}
                  aria-pressed={asTask}
                  title="Run as a background task: the agent works on it by itself and reports back"
                  onClick={() => {
                    setAsTask((v) => !v);
                    inputRef.current?.focus();
                  }}
                >
                  ◷ Task
                </button>
              )}
              {busy ? (
                <button type="button" className="send stop" onClick={stop} aria-label="Stop">■</button>
              ) : (
                <button type="submit" className="send" disabled={!input.trim()} aria-label="Send">↑</button>
              )}
            </form>
          </>
        )}
      </main>
      {toast && (
        <div className="notice" role="status">
          <strong>{toast.title}</strong>
          {toast.body && <span>{toast.body}</span>}
        </div>
      )}
    </div>
  );
}

function ToolChips({ tools: all }: { tools: (ToolUse & { done?: boolean })[] }) {
  // Memory changes show as notes under the reply instead.
  const tools = all.filter((t) => !t.name.startsWith('mcp__memory__'));
  if (!tools.length) return null;
  return (
    <div className="tools">
      {tools.map((t) => (
        <div key={t.id} className={`tool ${t.done === false ? 'running' : ''}`} title={t.detail}>
          <span className="tool-icon">{TOOL_LABEL[t.name]?.[2] ?? '·'}</span>
          {TOOL_LABEL[t.name]?.[t.done === false ? 0 : 1] ?? t.name}
          {t.detail && <span className="tool-detail">{t.detail}</span>}
        </div>
      ))}
    </div>
  );
}

const NOTE_LABEL: Record<MemoryNote['kind'], string> = { added: 'Saved to memory', updated: 'Updated memory', forgotten: 'Forgot' };

function MemoryNotes({ notes, onUndo }: { notes?: MemoryNote[]; onUndo?: (n: MemoryNote) => void }) {
  if (!notes?.length) return null;
  return (
    <ul className="notes">
      {notes.map((n) => (
        <li key={n.id} className={`note ${n.undone ? 'undone' : ''}`}>
          <span className="note-mark" aria-hidden>◆</span>
          <span className="note-text">
            {NOTE_LABEL[n.kind]}: {n.content}
          </span>
          {n.undone ? <span className="note-state">Undone</span> : onUndo && <button className="link" onClick={() => onUndo(n)}>Undo</button>}
        </li>
      ))}
    </ul>
  );
}

function MessageView({ m, onUndo }: { m: Message; onUndo: (n: MemoryNote) => void }) {
  if (m.role === 'user') {
    return (
      <div className="msg user">
        <div className="bubble">{m.content}</div>
      </div>
    );
  }
  return (
    <div className="msg assistant">
      <ToolChips tools={m.tools} />
      {m.content && <Markdown text={m.content} />}
      {m.error && <div className="msg-error">{m.error}</div>}
      <MemoryNotes notes={m.memory} onUndo={onUndo} />
    </div>
  );
}
