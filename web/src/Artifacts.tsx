import { useEffect, useRef, useState } from 'react';
import { api, type Agent, type Artifact, type ArtifactInfo } from './api';

/** What the panel shows: a saved artifact, or one still being written (live). */
export interface PanelView {
  id?: string;
  toolId?: string;
  title: string;
  html: string;
  live: boolean;
  versions?: number;
}

export const savedView = (a: Artifact): PanelView => ({ id: a.id, title: a.title, html: a.html, live: false, versions: a.versions });

const REDRAW_MS = 150;

/**
 * Runs an artifact in a sandboxed frame (scripts only, opaque origin, no network). The HTML goes in
 * by postMessage; the frame's `maiy.get/set` calls come back here and are answered for this
 * artifact only: which artifact is asking is decided by this component, never by the message.
 *
 * A frame draws once (its global scope survives document.open, so a second draw would fail on the
 * artifact's top-level let/const). Each new version is drawn in a fresh frame behind the shown one,
 * which takes its place once it has drawn, so live updates don't flash.
 */
export function ArtifactFrame({ view, title }: { view: PanelView; title: string }) {
  const latest = useRef(view);
  latest.current = view;
  const [frames, setFrames] = useState<{ n: number; shown: boolean }[]>([]);
  const els = useRef(new Map<number, HTMLIFrameElement>());
  const seq = useRef(0);
  const loading = useRef<number | null>(null); // the frame being drawn, if any
  const dirty = useRef(false); // a newer version arrived while one was being drawn
  const sentAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  const start = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (loading.current !== null) {
      dirty.current = true;
      return;
    }
    dirty.current = false;
    sentAt.current = Date.now();
    const n = ++seq.current;
    loading.current = n;
    setFrames((f) => [...f.filter((x) => x.shown), { n, shown: false }]);
  };
  const schedule = () => {
    const wait = REDRAW_MS - (Date.now() - sentAt.current);
    if (!latest.current.live || wait <= 0) start();
    else if (timer.current === undefined) timer.current = window.setTimeout(start, wait);
  };
  const startRef = useRef(schedule);
  startRef.current = schedule;

  // Draw again when the html changes, at most every REDRAW_MS while it streams.
  useEffect(schedule, [view.html, view.live]);

  useEffect(() => {
    const frameOf = (src: MessageEventSource | null) => {
      for (const [n, el] of els.current) if (el.contentWindow && el.contentWindow === src) return { n, win: el.contentWindow };
      return null;
    };
    const onMessage = async (e: MessageEvent) => {
      const f = frameOf(e.source);
      if (!f) return;
      const d = e.data as { type?: string; rid?: number; op?: string; key?: string; value?: unknown };
      if (d?.type === 'maiy-ready') {
        if (f.n !== loading.current) return;
        const v = latest.current;
        // A saved artifact starts with what it saved last time (its localStorage lives there too).
        let data: unknown = {};
        if (v.id && !v.live) data = (await api.artifactData(v.id, 'all').catch(() => ({ value: {} }))).value;
        f.win.postMessage({ type: 'render', html: v.html, live: v.live, data }, '*');
        if (latest.current.html !== v.html || latest.current.live !== v.live) dirty.current = true;
        return;
      }
      if (d?.type === 'maiy-rendered') {
        if (f.n !== loading.current) return;
        loading.current = null;
        setFrames([{ n: f.n, shown: true }]);
        if (dirty.current) startRef.current();
        return;
      }
      if (d?.type !== 'maiy-data' || typeof d.rid !== 'number') return;
      const reply = (r: { ok: boolean; value?: unknown; error?: string }) => f.win.postMessage({ type: 'data-result', rid: d.rid, ...r }, '*');
      const v = latest.current;
      if (!v.id || v.live) return reply({ ok: false, error: 'Saving data works once the artifact is finished.' });
      try {
        const r = await api.artifactData(v.id, String(d.op), typeof d.key === 'string' ? d.key : undefined, d.value);
        reply({ ok: true, value: r.value });
      } catch (err) {
        reply({ ok: false, error: (err as Error).message });
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer.current);
    };
  }, []);

  return (
    <>
      {frames.map(({ n, shown }) => (
        <iframe
          key={n}
          ref={(el) => {
            if (el) els.current.set(n, el);
            else els.current.delete(n);
          }}
          className={`artifact-frame ${shown ? '' : 'drawing'}`}
          title={title}
          aria-hidden={!shown}
          tabIndex={shown ? undefined : -1}
          src="/artifact-frame"
          sandbox="allow-scripts allow-forms"
        />
      ))}
    </>
  );
}

/** The panel beside the chat. */
export function ArtifactPanel({
  view,
  onClose,
  onChange,
  onOpenLibrary,
}: {
  view: PanelView;
  onClose: () => void;
  onChange: (v: PanelView) => void;
  onOpenLibrary: (id: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const undo = async () => {
    if (!view.id) return;
    try {
      onChange(savedView(await api.revertArtifact(view.id)));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section className={`artifact-panel ${view.live ? 'live' : ''}`} aria-label={view.title}>
      <header className="artifact-head">
        <span className="artifact-mark" aria-hidden>▣</span>
        <div className="artifact-title">
          <strong>{view.title}</strong>
          <small>{view.live ? 'Building…' : 'Saved in your library'}</small>
        </div>
        {!view.live && view.id && (
          <>
            <button className="btn ghost" disabled={!view.versions} onClick={undo} title="Go back to the version before the last change">
              Undo last change
            </button>
            <button className="btn ghost" onClick={() => onOpenLibrary(view.id!)}>Full size</button>
          </>
        )}
        <button className="icon-btn" aria-label="Close artifact" onClick={onClose}>✕</button>
      </header>
      {error && <div className="artifact-error">{error}</div>}
      <div className="artifact-stage">
        <ArtifactFrame key={view.id ?? view.toolId} view={view} title={view.title} />
      </div>
    </section>
  );
}

function changed(t: number) {
  const d = new Date(t);
  return d.toDateString() === new Date().toDateString()
    ? `Changed ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
    : `Changed ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** The library: every artifact, and a full-size view of one. */
export function ArtifactsPage({
  agents,
  rev,
  openId,
  onOpenId,
  onOpenBeside,
}: {
  agents: Agent[];
  rev: number;
  openId: string | null;
  onOpenId: (id: string | null) => void;
  onOpenBeside: (a: Artifact) => void;
}) {
  const [list, setList] = useState<ArtifactInfo[] | null>(null);
  const [open, setOpen] = useState<Artifact | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.artifacts().then(setList).catch((e) => setError((e as Error).message));
  }, [rev]);
  useEffect(() => {
    if (!openId) return setOpen(null);
    api.artifact(openId).then(setOpen).catch(() => onOpenId(null));
  }, [openId, rev]);

  const remove = async (a: ArtifactInfo) => {
    if (!confirm(`Delete “${a.title}” and everything it saved? This can’t be undone.`)) return;
    try {
      await api.deleteArtifact(a.id);
      onOpenId(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const undo = async () => {
    if (!open) return;
    try {
      setOpen(await api.revertArtifact(open.id));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (open) {
    return (
      <div className="artifact-full">
        <div className="artifact-full-bar">
          <button className="btn ghost" onClick={() => onOpenId(null)}>Back to library</button>
          <strong>{open.title}</strong>
          <span className="spacer" />
          <button className="btn ghost" disabled={!open.versions} onClick={undo}>Undo last change</button>
          <button className="btn" onClick={() => onOpenBeside(open)}>Open beside chat</button>
          <button className="btn danger" onClick={() => remove(open)}>Delete</button>
        </div>
        {error && <div className="artifact-error">{error}</div>}
        <div className="artifact-stage">
          <ArtifactFrame key={open.id} view={savedView(open)} title={open.title} />
        </div>
      </div>
    );
  }

  const agentOf = (id: string | null) => agents.find((a) => a.id === id);
  return (
    <div className="settings">
      <div className="settings-inner">
      {error && <div className="msg-error">{error}</div>}
      {list && list.length === 0 && (
        <div className="empty-library">
          <p>Nothing here yet.</p>
          <p className="muted">Ask any agent for something you can use, like “make me a study tracker for my exams” or “a flashcard deck for Spanish verbs”. It appears beside the chat and is saved here.</p>
        </div>
      )}
      {list && list.length > 0 && (
        <ul className="library">
          {list.map((a) => {
            const ag = agentOf(a.agentId);
            return (
              <li key={a.id}>
                <button className="library-item" onClick={() => onOpenId(a.id)}>
                  <span className="library-mark" aria-hidden>▣</span>
                  <span className="library-text">
                    <strong>{a.title}</strong>
                    <small>
                      {ag ? `${ag.icon} ${ag.name}` : 'Removed agent'}, {changed(a.updatedAt).toLowerCase()}
                    </small>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      </div>
    </div>
  );
}
