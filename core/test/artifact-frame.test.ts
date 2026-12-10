import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { FRAME_HTML } from '../src/artifact-frame.ts';

/** Run the frame's bootstrap in a bare window-like context and return it with what it posted. */
function bootFrame() {
  const posted: unknown[] = [];
  const listeners: ((e: unknown) => void)[] = [];
  const parent = { postMessage: (m: unknown) => posted.push(m) };
  const ctx: Record<string, unknown> = {
    parent,
    RTCPeerConnection: function Real() {},
    RTCDataChannel: function Real() {},
    addEventListener: (t: string, f: (e: unknown) => void) => t === 'message' && listeners.push(f),
    removeEventListener: () => {},
    document: { open() {}, write() {}, close() {} },
    setTimeout,
    clearTimeout,
  };
  ctx.window = ctx;
  const script = /<script>([\s\S]*)<\/script>$/.exec(FRAME_HTML)![1];
  runInNewContext(script, ctx);
  const send = (data: unknown) => listeners.forEach((f) => f({ source: parent, data }));
  return { ctx, posted, send };
}

describe('artifact frame bootstrap', () => {
  it('turns off WebRTC, the one network path the frame policy cannot block', () => {
    const { ctx } = bootFrame();
    expect(() => new (ctx.RTCPeerConnection as new () => unknown)()).toThrow(/network/i);
    expect(() => new (ctx.RTCDataChannel as new () => unknown)()).toThrow(/network/i);
    expect(() => Object.defineProperty(ctx, 'RTCPeerConnection', { value: 1 })).toThrow();
  });

  it('saves localStorage in batches, not on every write', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, posted, send } = bootFrame();
      send({ type: 'render', html: '', live: false, data: {} });
      const ls = ctx.localStorage as Storage;
      for (let i = 0; i < 100; i++) ls.setItem('score', String(i));
      ls.setItem('name', 'x');
      expect(posted.filter((p) => (p as { type: string }).type === 'maiy-data')).toHaveLength(0);
      vi.advanceTimersByTime(400);
      const writes = posted.filter((p) => (p as { type: string }).type === 'maiy-data') as { op: string; key: string; value: string }[];
      expect(writes.map((w) => [w.op, w.key, w.value])).toEqual([
        ['set', 'ls:score', '99'],
        ['set', 'ls:name', 'x'],
      ]);
      expect(ls.getItem('score')).toBe('99');
    } finally {
      vi.useRealTimers();
    }
  });
});
