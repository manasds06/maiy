import { useCallback, useEffect, useRef, useState } from 'react';
import { api, sendMessage, type Conversation, type Message, type Settings as AppSettings, type Status, type ToolUse } from './api';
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

export function App() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [view, setView] = useState<'chat' | 'settings'>('chat');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const warmedRef = useRef<string | null>(null);
  const stickRef = useRef(true);
  const activeIdRef = useRef<string | null>(null);
  const justCreatedRef = useRef<string | null>(null);

  useTheme(settings?.theme);

  const refreshConversations = useCallback(() => api.conversations().then(setConversations), []);
  const refreshStatus = useCallback((refresh = false) => api.status(refresh).then(setStatus).catch(() => setStatus(null)), []);
  const recheckStatus = useCallback(() => refreshStatus(true), [refreshStatus]);

  useEffect(() => {
    refreshConversations();
    refreshStatus();
    api.settings().then(setSettings);
  }, [refreshConversations, refreshStatus]);

  useEffect(() => {
    activeIdRef.current = activeId;
    // A chat that send() just created is already showing the message being sent: don't reset it.
    if (activeId && justCreatedRef.current === activeId) {
      justCreatedRef.current = null;
      return;
    }
    setStreamError(null);
    setDraft(null);
    warmedRef.current = null;
    if (!activeId) {
      setMessages([]);
      return;
    }
    api.messages(activeId).then(setMessages);
    inputRef.current?.focus();
  }, [activeId]);

  // Auto-scroll while streaming unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, draft]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  // Start a Claude process as soon as the user begins typing, so the reply starts fast.
  const warm = () => {
    if (activeId && warmedRef.current !== activeId) {
      warmedRef.current = activeId;
      api.warm(activeId).catch(() => {});
    }
  };

  const newChat = async (fromSend = false) => {
    const c = await api.createConversation();
    if (fromSend) justCreatedRef.current = c.id;
    setConversations((cs) => [c, ...cs]);
    setActiveId(c.id);
    setView('chat');
    return c;
  };

  const busy = draft !== null;

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    let convId = activeId;
    if (!convId) convId = (await newChat(true)).id;
    const isActive = () => activeIdRef.current === convId;
    setInput('');
    setStreamError(null);
    stickRef.current = true;
    const pending: Message = { id: `pending-${Date.now()}`, conversationId: convId, role: 'user', content: text, tools: [], error: null, createdAt: Date.now() };
    setMessages((m) => [...m, pending]);
    setDraft({ text: '', tools: [] });
    try {
      await sendMessage(convId, text, (e) => {
        if (e.event === 'start') setConversations((cs) => [e.data.conversation, ...cs.filter((c) => c.id !== e.data.conversation.id)]);
        // The user may have switched to another chat while this reply streams: only update the screen for this one.
        if (!isActive()) return;
        if (e.event === 'start') {
          setMessages((m) => m.map((x) => (x.id === pending.id ? e.data.userMessage : x)));
        } else if (e.event === 'text') {
          setDraft((d) => d && { ...d, text: d.text + e.data.delta });
        } else if (e.event === 'tool') {
          const t = e.data.tool;
          setDraft((d) => {
            if (!d) return d;
            const existing = d.tools.find((x) => x.id === t.id);
            const tools = existing
              ? d.tools.map((x) => (x.id === t.id ? { ...x, ...t, detail: t.detail ?? x.detail, done: x.done || e.data.status === 'end' } : x))
              : [...d.tools, { ...t, done: e.data.status === 'end' }];
            return { ...d, tools };
          });
        } else if (e.event === 'error') {
          if (e.data.code !== 'interrupted') setStreamError(e.data.message);
          if (e.data.code === 'not_signed_in') refreshStatus();
        } else if (e.event === 'done') {
          if (e.data.message) setMessages((m) => [...m, e.data.message!]);
          if (e.data.timing) console.info('[personal-agent] timing', e.data.timing);
        }
      });
    } catch (err) {
      if (isActive()) setStreamError((err as Error).message);
    } finally {
      if (isActive()) setDraft(null);
      refreshConversations();
    }
  };

  const stop = () => activeId && api.stop(activeId);

  const remove = async (id: string) => {
    if (!confirm('Delete this conversation? This can’t be undone.')) return;
    await api.deleteConversation(id);
    setConversations((cs) => cs.filter((c) => c.id !== id));
    if (activeId === id) setActiveId(null);
  };

  const rename = async (id: string, title: string) => {
    setRenaming(null);
    const c = await api.renameConversation(id, title);
    setConversations((cs) => cs.map((x) => (x.id === id ? c : x)));
  };

  const active = conversations.find((c) => c.id === activeId);
  const signedOut = status?.auth.signedIn === false;

  return (
    <div className={`app ${sidebarOpen ? '' : 'collapsed'}`}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <button className="new-chat" onClick={() => newChat()}>
            <span aria-hidden>＋</span> New chat
          </button>
        </div>
        <nav className="conv-list" aria-label="Conversations">
          {conversations.length === 0 && <p className="empty-note">No conversations yet.</p>}
          {conversations.map((c) => (
            <div key={c.id} className={`conv ${c.id === activeId && view === 'chat' ? 'active' : ''}`}>
              {renaming === c.id ? (
                <input
                  className="rename"
                  autoFocus
                  defaultValue={c.title}
                  onBlur={(e) => rename(c.id, e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') setRenaming(null);
                  }}
                />
              ) : (
                <button className="conv-title" onClick={() => (setActiveId(c.id), setView('chat'))} onDoubleClick={() => setRenaming(c.id)} title={c.title}>
                  {c.title}
                </button>
              )}
              <div className="conv-actions">
                <button title="Rename" aria-label="Rename" onClick={() => setRenaming(c.id)}>✎</button>
                <button title="Delete" aria-label="Delete" onClick={() => remove(c.id)}>✕</button>
              </div>
            </div>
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
          <h1>{view === 'settings' ? 'Settings' : active?.title ?? 'Personal Agent'}</h1>
        </header>

        {signedOut && (
          <div className="banner">
            Claude isn’t signed in on this Mac. Open Terminal and run <code>claude auth login</code>, then{' '}
            <button className="link" onClick={recheckStatus}>check again</button>.
          </div>
        )}

        {view === 'settings' ? (
          <SettingsPage status={status} onStatus={recheckStatus} settings={settings} onSettings={setSettings} />
        ) : (
          <>
            <div className="messages" ref={scrollRef} onScroll={onScroll}>
              <div className="messages-inner">
                {messages.length === 0 && !draft && (
                  <div className="hello">
                    <div className="hello-mark">✦</div>
                    <h2>What can I help with?</h2>
                    <p>Ask anything. I can search the web and read pages when I need to.</p>
                  </div>
                )}
                {messages.map((m) => (
                  <MessageView key={m.id} m={m} />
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
                placeholder="Message Personal Agent…"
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
