import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, sendMessage, type Agent, type Message, type Settings as AppSettings, type Status, type ToolUse } from './api';
import { Markdown } from './Markdown';
import { SettingsPage } from './Settings';

interface Draft {
  text: string;
  tools: (ToolUse & { done: boolean })[];
}

const TOOL_LABEL: Record<string, string> = { WebSearch: 'Searching the web', WebFetch: 'Reading a page' };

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
  const [view, setView] = useState<'chat' | 'settings'>('chat');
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

  // Open an agent's thread at its latest messages.
  useEffect(() => {
    agentIdRef.current = agentId;
    setStreamError(null);
    warmedRef.current = null;
    stickRef.current = true;
    setMessages([]);
    setHasMore(false);
    if (!agentId) return;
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
    if (agentId && warmedRef.current !== agentId) {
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
    setStreamError(null);
    stickRef.current = true;
    const pending: Message = { id: `pending-${Date.now()}`, conversationId: '', role: 'user', content: text, tools: [], error: null, createdAt: Date.now() };
    setMessages((m) => [...m, pending]);
    setDraftFor(target, () => ({ text: '', tools: [] }));
    try {
      await sendMessage(target, text, (e) => {
        if (e.event === 'text') {
          setDraftFor(target, (d) => d && { ...d, text: d.text + e.data.delta });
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
      });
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

  const agent = agents.find((a) => a.id === agentId);
  const signedOut = status?.auth.signedIn === false;

  return (
    <div className={`app ${sidebarOpen ? '' : 'collapsed'}`}>
      <aside className="sidebar">
        <div className="brand">maiy</div>
        <nav className="roster" aria-label="Agents">
          {agents.map((a) => (
            <button
              key={a.id}
              className={`agent-row ${a.id === agentId && view === 'chat' ? 'active' : ''}`}
              onClick={() => {
                setAgentId(a.id);
                setView('chat');
              }}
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
        </nav>
        <div className="sidebar-bottom">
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
          ) : (
            agent && (
              <div className="topbar-agent">
                <span className="avatar small" aria-hidden>{agent.icon}</span>
                <h1>{agent.name}</h1>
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
          <SettingsPage status={status} onStatus={recheckStatus} settings={settings} onSettings={setSettings} onCleared={onCleared} />
        ) : (
          <>
            <div className="messages" ref={scrollRef} onScroll={onScroll}>
              <div className="messages-inner">
                {hasMore && <div className="older">{loadingOlder ? 'Loading earlier messages…' : ''}</div>}
                {messages.length === 0 && !draft && agent && (
                  <div className="hello">
                    <span className="avatar large" aria-hidden>{agent.icon}</span>
                    <h2>{agent.name}</h2>
                    <p>This is your ongoing chat with {agent.name}. It keeps going, so pick up wherever you left off.</p>
                  </div>
                )}
                {messages.map((m, i) => (
                  <div key={m.id}>
                    {(i === 0 || dayKey(m.createdAt) !== dayKey(messages[i - 1].createdAt)) && <div className="day">{dayLabel(m.createdAt)}</div>}
                    <MessageView m={m} />
                  </div>
                ))}
                {draft && (
                  <div className="msg assistant">
                    <ToolChips tools={draft.tools} />
                    {draft.text ? <Markdown text={draft.text} /> : draft.tools.every((t) => t.done) && <div className="thinking"><span /><span /><span /></div>}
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
                placeholder={agent ? `Message ${agent.name}` : 'Message'}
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
              {busy ? (
                <button type="button" className="send stop" onClick={stop} aria-label="Stop">■</button>
              ) : (
                <button type="submit" className="send" disabled={!input.trim()} aria-label="Send">↑</button>
              )}
            </form>
          </>
        )}
      </main>
    </div>
  );
}

function ToolChips({ tools }: { tools: (ToolUse & { done?: boolean })[] }) {
  if (!tools.length) return null;
  return (
    <div className="tools">
      {tools.map((t) => (
        <div key={t.id} className={`tool ${t.done === false ? 'running' : ''}`} title={t.detail}>
          <span className="tool-icon">{t.name === 'WebFetch' ? '↗' : '⌕'}</span>
          {t.done === false ? TOOL_LABEL[t.name] ?? t.name : t.name === 'WebSearch' ? 'Searched' : t.name === 'WebFetch' ? 'Read' : t.name}
          {t.detail && <span className="tool-detail">{t.detail}</span>}
        </div>
      ))}
    </div>
  );
}

function MessageView({ m }: { m: Message }) {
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
    </div>
  );
}
