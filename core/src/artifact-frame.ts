/**
 * The page inside an artifact's sandboxed iframe. It has no content of its own: the maiy page sends
 * the artifact's HTML with postMessage and this bootstrap writes it into the document, putting itself
 * back in first so the next update and the `maiy` data helpers keep working.
 *
 * The frame is sandboxed (scripts only, no same-origin), so it has an opaque origin and can't reach
 * maiy's API or storage; its CSP also blocks all network. Data calls go to the parent page, which
 * decides which artifact they belong to.
 */
function boot() {
  const P = window.parent;
  const self = `<script>(${boot.toString()})()<\/script>`;
  // Kept on the window, which survives document.open, so a re-render never doubles up.
  const w = window as unknown as {
    __maiy?: { n: number; waiting: Record<number, [(v: unknown) => void, (e: Error) => void]>; onMessage?: (e: MessageEvent) => void };
    maiy?: unknown;
  };
  const first = !w.__maiy;
  const st = (w.__maiy ??= { n: 0, waiting: {} });
  if (st.onMessage) removeEventListener('message', st.onMessage);
  st.onMessage = (e: MessageEvent) => {
    if (e.source !== P) return;
    const d = (e.data ?? {}) as { type?: string; html?: string; rid?: number; ok?: boolean; value?: unknown; error?: string };
    if (d.type === 'render' && typeof d.html === 'string') {
      document.open();
      document.write(self + d.html);
      document.close();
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
  if (first) P.postMessage({ type: 'maiy-ready' }, '*');
}

export const FRAME_HTML = `<!doctype html><meta charset="utf-8"><script>(${boot.toString()})()</script>`;

export const FRAME_CSP = [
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
  "frame-ancestors 'self'",
  'sandbox allow-scripts allow-modals',
].join('; ');
