// Real end-to-end check against Claude with your subscription sign-in.
// Uses a tiny prompt. Run with: npm run test:smoke
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SdkBridge } from '../src/agent.ts';
import { Store } from '../src/db.ts';
import { sdkExtractor } from '../src/extract.ts';
import { buildExtractionPrompt, parseExtraction } from '../src/memory.ts';

describe.runIf(process.env.SMOKE === '1')('smoke: real Claude via subscription', () => {
  it('answers a short message and remembers it on the follow-up', async () => {
    const agent = new Store(':memory:').listAgents()[0];
    const bridge = new SdkBridge({ workspaceDir: mkdtempSync(join(tmpdir(), 'pa-smoke-')) });
    const base = { conversationId: 'smoke', agent, keepWarm: false, idleMs: 60_000 };
    try {
      let chunks = 0;
      const r1 = await bridge.runTurn({ ...base, sessionId: null, prompt: 'Remember the word "pineapple". Reply with just: OK' }, (e) => {
        if (e.type === 'text') chunks++;
      });
      expect(r1.error, r1.error?.message).toBeUndefined();
      expect(r1.text.length).toBeGreaterThan(0);
      expect(chunks).toBeGreaterThan(0);
      expect(r1.sessionId).toBeTruthy();
      console.log('[smoke] turn 1', r1.timing, JSON.stringify(r1.text));

      const r2 = await bridge.runTurn({ ...base, sessionId: r1.sessionId, prompt: 'What word did I ask you to remember? One word.' }, () => {});
      expect(r2.error, r2.error?.message).toBeUndefined();
      expect(r2.text.toLowerCase()).toContain('pineapple');
      console.log('[smoke] turn 2', r2.timing, JSON.stringify(r2.text));
    } finally {
      await bridge.shutdown();
    }
  }, 120_000);

  it('finds a lasting fact in a chat with the small model', async () => {
    const t0 = Date.now();
    const answer = await sdkExtractor(
      buildExtractionPrompt(
        [
          { role: 'user', content: 'My cousin Tara is visiting from Pokhara next week, and I want to plan a hike.' },
          { role: 'assistant', content: 'Fun! How long a hike are you thinking?' },
        ],
        [],
      ),
    );
    const ops = parseExtraction(answer, new Set());
    console.log('[smoke] extraction', Date.now() - t0, 'ms', JSON.stringify(ops));
    expect(ops.add.some((a) => /tara/i.test(a.content))).toBe(true);
  }, 120_000);
});
