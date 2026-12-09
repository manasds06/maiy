import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock the SDK: each query() replays a scripted list of messages per user turn.
const sdk = vi.hoisted(() => ({
  script: [] as unknown[][],
  lastOptions: undefined as Record<string, unknown> | undefined,
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  prewarm: vi.fn(() => Promise.reject(new Error('no spare in tests'))),
  query: vi.fn(({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    sdk.lastOptions = options;
    async function* run() {
      for await (const _msg of prompt) {
        const turn = sdk.script.shift() ?? [];
        for (const m of turn) yield m;
      }
    }
    const gen = run();
    return Object.assign(gen, { close: vi.fn(), interrupt: vi.fn(async () => undefined) });
  }),
}));

const { SdkBridge, classifyError } = await import('../src/agent.ts');
const { Store } = await import('../src/db.ts');

const agent = new Store(':memory:').listAgents()[0];
const req = (over = {}) => ({ conversationId: 'c1', sessionId: null, agent, prompt: 'hi', keepWarm: false, idleMs: 60_000, ...over });
const delta = (text: string) => ({ type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

let bridge: InstanceType<typeof SdkBridge>;
beforeEach(() => {
  sdk.script = [];
  bridge = new SdkBridge({ workspaceDir: mkdtempSync(join(tmpdir(), 'pa-ws-')) });
});

describe('SdkBridge with a mocked SDK', () => {
  it('passes subscription-safe options and streams text', async () => {
    sdk.script.push([
      { type: 'system', subtype: 'init', session_id: 'S1' },
      { type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      delta('Hel'),
      delta('lo'),
      { type: 'result', subtype: 'success', is_error: false, result: 'Hello', session_id: 'S1' },
    ]);
    const events: unknown[] = [];
    const r = await bridge.runTurn(req(), (e) => events.push(e));
    expect(r.text).toBe('Hello');
    expect(r.sessionId).toBe('S1');
    expect(r.error).toBeUndefined();
    expect(events).toEqual([{ type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo' }]);
    const o = sdk.lastOptions!;
    expect(o.tools).toEqual(['WebSearch', 'WebFetch']);
    expect(o.model).toBe('claude-opus-5-5');
    expect(o.effort).toBe('low');
    expect(o.includePartialMessages).toBe(true);
    expect((o.env as Record<string, unknown>).ANTHROPIC_API_KEY).toBeUndefined();
    expect(String(o.systemPrompt)).toContain(agent.instructions);
    await bridge.shutdown();
  });

  it('reuses the live process for follow-ups and resumes after a restart', async () => {
    sdk.script.push([delta('one'), { type: 'result', subtype: 'success', is_error: false, result: 'one', session_id: 'S1' }]);
    sdk.script.push([delta('two'), { type: 'result', subtype: 'success', is_error: false, result: 'two', session_id: 'S1' }]);
    const r1 = await bridge.runTurn(req(), () => {});
    const r2 = await bridge.runTurn(req({ sessionId: r1.sessionId }), () => {});
    expect(r2.text).toBe('two');
    expect(r2.timing?.warm).toBe('live');
    expect(bridge.stats().liveSessions).toBe(1);

    // Changing the agent's model restarts the process with resume.
    sdk.script.push([delta('three'), { type: 'result', subtype: 'success', is_error: false, result: 'three', session_id: 'S1' }]);
    await bridge.runTurn(req({ sessionId: 'S1', agent: { ...agent, model: 'claude-sonnet-5-5' } }), () => {});
    expect(sdk.lastOptions!.resume).toBe('S1');
    expect(sdk.lastOptions!.model).toBe('claude-sonnet-5-5');
    await bridge.shutdown();
  });

  it('reports tool use with details', async () => {
    sdk.script.push([
      { type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'WebSearch', input: {} } } },
      { type: 'assistant', parent_tool_use_id: null, session_id: 'S1', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'WebSearch', input: { query: 'kathmandu weather' } }] } },
      { type: 'user', parent_tool_use_id: null, session_id: 'S1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '...' }] } },
      { type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      delta('Sunny.'),
      { type: 'result', subtype: 'success', is_error: false, result: 'Sunny.', session_id: 'S1' },
    ]);
    const events: { type: string; status?: string; tool?: { detail?: string } }[] = [];
    const r = await bridge.runTurn(req(), (e) => events.push(e as never));
    expect(events.filter((e) => e.type === 'tool').map((e) => e.status)).toEqual(['start', 'start', 'end']);
    expect(r.tools).toEqual([{ id: 'tu1', name: 'WebSearch', detail: 'kathmandu weather' }]);
    expect(r.text).toBe('Sunny.');
    await bridge.shutdown();
  });

  it('turns an authentication failure into a clear sign-in error', async () => {
    sdk.script.push([
      { type: 'assistant', parent_tool_use_id: null, session_id: 'S1', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate' }] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate', session_id: 'S1' },
    ]);
    const r = await bridge.runTurn(req(), () => {});
    expect(r.error?.code).toBe('not_signed_in');
    expect(r.error?.message).toMatch(/claude auth login/);
    expect((await bridge.status()).signedIn).toBe(false);
    expect(bridge.stats().liveSessions).toBe(0);
  });

  it('classifies usage-limit and overload errors', () => {
    expect(classifyError("You've hit your usage limit · resets 5pm")).toBe('usage_limit');
    expect(classifyError('', 'rate_limit')).toBe('usage_limit');
    expect(classifyError('API Error: 529 overloaded')).toBe('overloaded');
    expect(classifyError('weird')).toBe('unknown');
  });
});
