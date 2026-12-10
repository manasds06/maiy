/**
 * The page inside an artifact's sandboxed iframe. It has no content of its own: the maiy page sends
 * the artifact's HTML with postMessage and this bootstrap writes it into the document, putting itself
 * back in first so the `maiy` data helpers keep working. Each frame draws once; for the next version
 * the page loads a fresh frame (a window's global scope outlives document.open).
 *
 * The frame is sandboxed (scripts only, no same-origin), so it has an opaque origin and can't reach
 * maiy's API or storage; its CSP also blocks all network. Data calls go to the parent page, which
 * decides which artifact they belong to.
 */
function boot() {
  // WebRTC can reach the network whatever the frame's policy says, so take it away before any
  // artifact code runs. The window survives document.open, so this holds for every render.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription', 'RTCRtpSender', 'RTCRtpReceiver']) {
    try {
      Object.defineProperty(window, name, {
        value: function () {
          throw new Error('Network access is off in artifacts.');
        },
        configurable: false,
        writable: false,
      });
    } catch {
      /* already locked by an earlier render */
    }
  }
  const P = window.parent;
  const self = `<script>(${boot.toString()})()<\/script>`;
  // Kept on the window, which survives document.open, so a re-render never doubles up.
  const w = window as unknown as {
    __maiy?: {
      n: number;
      waiting: Record<number, [(v: unknown) => void, (e: Error) => void]>;
      onMessage?: (e: MessageEvent) => void;
      /** localStorage contents for this render (kept in maiy as "ls:" keys), and whether it's a draft. */
      store?: Record<string, string>;
      live?: boolean;
      /** localStorage writes waiting to be saved (null = remove), sent together every 300 ms. */
      pending?: Record<string, string | null>;
      timer?: ReturnType<typeof setTimeout>;
      /** Set once this window has drawn an artifact. */
      done?: boolean;
    };
    maiy?: unknown;
  };
  const first = !w.__maiy;
  const st = (w.__maiy ??= { n: 0, waiting: {} });
  if (st.onMessage) removeEventListener('message', st.onMessage);
  st.onMessage = (e: MessageEvent) => {
    if (e.source !== P) return;
    const d = (e.data ?? {}) as { type?: string; html?: string; rid?: number; ok?: boolean; value?: unknown; error?: string; live?: boolean; data?: Record<string, unknown> };
    if (d.type === 'render' && typeof d.html === 'string') {
      // document.open keeps the window and its global scope, so a second render would hit
      // "already declared" on the artifact's top-level let/const. The page loads a fresh frame instead.
      if (st.done) return;
      st.done = true;
      if (st.timer !== undefined) {
        clearTimeout(st.timer);
        flush();
      }
      st.live = Boolean(d.live);
      st.store = {};
      for (const [k, v] of Object.entries(d.data ?? {})) if (k.startsWith('ls:') && typeof v === 'string') st.store[k.slice(3)] = v;
      document.open();
      document.write(self + d.html);
      document.close();
      P.postMessage({ type: 'maiy-rendered' }, '*');
    } else if (d.type === 'data-result' && typeof d.rid === 'number' && st.waiting[d.rid]) {
      const [ok, fail] = st.waiting[d.rid];
      delete st.waiting[d.rid];
      if (d.ok) ok(d.value);
      else fail(new Error(d.error || 'maiy data error'));
    }
  };
  addEventListener('message', st.onMessage);
  const call = (op: string, key?: string, value?: unknown) =>
    new Promise((ok, fail) => {
      const rid = ++st.n;
      st.waiting[rid] = [ok, fail];
      P.postMessage({ type: 'maiy-data', rid, op, key, value }, '*');
    });
  w.maiy = Object.freeze({
    get: (key: string) => call('get', key),
    set: (key: string, value: unknown) => call('set', key, value),
    remove: (key: string) => call('remove', key),
    all: () => call('all'),
  });
  // localStorage is blocked in a sandbox, so give the artifact one that is kept in its maiy data.
  // A draft that is still being written keeps changes in memory only.
  const mem = (st.store ??= {});
  const flush = () => {
    const p = st.pending ?? {};
    st.pending = {};
    st.timer = undefined;
    for (const [k, v] of Object.entries(p)) (v === null ? call('remove', `ls:${k}`) : call('set', `ls:${k}`, v)).catch(() => {});
  };
  const keep = (op: string, k: string, v?: string) => {
    if (st.live) return;
    (st.pending ??= {})[k] = op === 'remove' ? null : (v ?? '');
    st.timer ??= setTimeout(flush, 300);
  };
  const storage = {
    getItem: (k: string) => (Object.prototype.hasOwnProperty.call(mem, String(k)) ? mem[String(k)] : null),
    setItem: (k: string, v: unknown) => {
      mem[String(k)] = String(v);
      keep('set', String(k), String(v));
    },
    removeItem: (k: string) => {
      delete mem[String(k)];
      keep('remove', String(k));
    },
    clear: () => {
      for (const k of Object.keys(mem)) storage.removeItem(k);
    },
    key: (i: number) => Object.keys(mem)[i] ?? null,
    get length() {
      return Object.keys(mem).length;
    },
  };
  try {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  } catch {
    /* keep going without it */
  }
  if (first) {
    addEventListener('pagehide', flush);
    P.postMessage({ type: 'maiy-ready' }, '*');
  }
}

export const FRAME_HTML = `<!doctype html><meta charset="utf-8"><script>(${boot.toString()})()</script>`;

/** The frame's policy. `pageOrigin` is maiy's own page: a sandboxed frame's own origin is opaque, so 'self' can't name it. */
export const frameCsp = (pageOrigin: string) => [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  `frame-ancestors ${pageOrigin}`,
  'sandbox allow-scripts allow-forms',
].join('; ');
