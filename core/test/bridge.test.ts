import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock the SDK: each query() replays a scripted list of messages per user turn.
const sdk = vi.hoisted(() => ({
  script: [] as unknown[][],
  lastOptions: undefined as Record<string, unknown> | undefined,
  closes: 0,
  queries: 0,
  spare: undefined as undefined | (() => unknown),
  prompts: [] as string[],
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: vi.fn((o: { name: string; tools: unknown[] }) => ({ type: 'sdk', name: o.name, tools: o.tools })),
  tool: vi.fn((name: string, _d: string, _s: unknown, handler: unknown) => ({ name, handler })),
  prewarm: vi.fn(() => (sdk.spare ? Promise.resolve(sdk.spare()) : Promise.reject(new Error('no spare in tests')))),
  query: vi.fn(({ prompt, options }: { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> }) => {
    sdk.lastOptions = options;
    sdk.queries++;
    const input = typeof prompt === 'string' ? [{ message: { content: prompt } }] : prompt;
    async function* run() {
      for await (const msg of input) {
        sdk.prompts.push((msg as { message: { content: string } }).message.content);
        const turn = sdk.script.shift() ?? [];
        for (const m of turn) {
          const d = (m as { __delay?: number }).__delay;
          if (d) await new Promise((r) => setTimeout(r, d));
          else if ((m as { __end?: boolean }).__end) return;
          else yield m;
        }
      }
    }
    const gen = run();
    return Object.assign(gen, { close: vi.fn(() => sdk.closes++), interrupt: vi.fn(async () => undefined) });
  }),
}));

const { SdkBridge, classifyError } = await import('../src/agent.ts');
const { Store } = await import('../src/db.ts');

const agent = new Store(':memory:').listAgents()[0];
const req = (over = {}) => ({ conversationId: 'c1', sessionId: null, agent, prompt: 'hi', keepWarm: false, idleMs: 60_000, ...over });
const delta = (text: string) => ({ type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

let bridge: InstanceType<typeof SdkBridge>;
const readAuth = vi.fn(async () => ({ signedIn: true }));
beforeEach(() => {
  sdk.script = [];
  sdk.closes = 0;
  sdk.queries = 0;
  sdk.spare = undefined;
  sdk.prompts = [];
  bridge = new SdkBridge({ workspaceDir: mkdtempSync(join(tmpdir(), 'pa-ws-')), readAuth });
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
    expect(o.tools).toEqual(['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']);
    expect((o.sandbox as { enabled: boolean }).enabled).toBe(true);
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

  it('treats a process that dies mid-answer as an error and drops it', async () => {
    sdk.script.push([delta('Half an ans'), { __end: true }]);
    const r = await bridge.runTurn(req(), () => {});
    expect(r.error?.code).toBe('unknown');
    expect(bridge.stats().liveSessions).toBe(0);
  });

  it('does not let a warm request close a process that is still answering', async () => {
    sdk.script.push([delta('a'), { type: 'result', subtype: 'success', is_error: false, result: 'a', session_id: 'S1' }]);
    await bridge.runTurn(req(), () => {});
    sdk.script.push([{ __delay: 80 }, delta('b'), { type: 'result', subtype: 'success', is_error: false, result: 'b', session_id: 'S1' }]);
    const turn = bridge.runTurn(req({ sessionId: 'S1', idleMs: 20 }), () => {});
    await new Promise((r) => setTimeout(r, 10)); // the turn is now running
    bridge.warm(req({ sessionId: 'S1', idleMs: 20 }));
    const r = await turn;
    expect(r.error).toBeUndefined();
    expect(r.text).toBe('b');
    expect(sdk.closes).toBe(0);
    await bridge.shutdown();
  });

  it('re-checks the sign-in when asked, after an auth failure', async () => {
    sdk.script.push([
      { type: 'assistant', parent_tool_use_id: null, session_id: 'S1', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate' }] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate', session_id: 'S1' },
    ]);
    await bridge.runTurn(req(), () => {});
    expect((await bridge.status()).signedIn).toBe(false);
    expect((await bridge.status(true)).signedIn).toBe(true);
  });

  it('reports a lost Claude session so the app can start a new one', async () => {
    sdk.script.push([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: abc'], session_id: 'abc' }]);
    const r = await bridge.runTurn(req({ sessionId: 'abc' }), () => {});
    expect(r.error?.code).toBe('session_missing');
  });

  it('does not mistake unrelated errors for sign-in problems', () => {
    expect(classifyError('Failed to fetch author page')).toBe('unknown');
    expect(classifyError('Request failed: authorization header missing on target site')).toBe('unknown');
    expect(classifyError('Not logged in · Please run /login')).toBe('not_signed_in');
    expect(classifyError('OAuth token has expired')).toBe('not_signed_in');
    expect(classifyError('Invalid API key')).toBe('not_signed_in');
  });

  it('falls back to a normal start when the warm spare cannot apply the model or effort', async () => {
    const close = vi.fn();
    sdk.spare = () => ({
      exited: new Promise(() => {}),
      claimed: Promise.reject(new Error('option_not_applied: model')),
      claim: vi.fn(() => Object.assign((async function* () {})(), { close: vi.fn(), interrupt: vi.fn() })),
      close,
    });
    bridge.warmSpare(agent, true);
    sdk.script.push([delta('hi'), { type: 'result', subtype: 'success', is_error: false, result: 'hi', session_id: 'S9' }]);
    const r = await bridge.runTurn(req({ conversationId: 'c-new', memory: { entries: [], tools: { save: () => '', update: () => '', forget: () => '' } } }), () => {});
    expect(r.text).toBe('hi');
    expect(r.timing?.warm).toBe('cold');
    expect(close).toHaveBeenCalled();
    await bridge.shutdown();
  });

  describe('memory', () => {
    const ok = (t: string) => [delta(t), { type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S1' }];
    const m = (id: string, content: string) => ({ id, content, category: 'fact' as const, agentId: null, createdAt: 1, updatedAt: 1 });
    const tools = () => ({ save: vi.fn(() => 'Saved.'), update: vi.fn(() => 'Updated.'), forget: vi.fn(() => 'Forgot.') });

    it('puts memories in the system prompt and offers memory tools', async () => {
      sdk.script.push(ok('hi'));
      await bridge.runTurn(req({ memory: { entries: [m('m1', 'Has a cat called Mochi')], tools: tools() } }), () => {});
      const o = sdk.lastOptions!;
      expect(String(o.systemPrompt)).toContain('Has a cat called Mochi (id: m1)');
      expect(String(o.systemPrompt)).toContain('save_memory');
      expect(o.allowedTools).toEqual(expect.arrayContaining(['WebSearch', 'mcp__memory__save_memory', 'mcp__memory__update_memory', 'mcp__memory__forget_memory']));
      expect((o.mcpServers as Record<string, unknown>).memory).toBeDefined();
      expect(o.persistSession).not.toBe(false);
      await bridge.shutdown();
    });

    it('memory tool calls reach the current turn’s handlers', async () => {
      sdk.script.push(ok('one'), ok('two'));
      const first = tools();
      await bridge.runTurn(req({ memory: { entries: [], tools: first } }), () => {});
      const server = (sdk.lastOptions!.mcpServers as Record<string, { tools: { name: string; handler: (a: unknown) => Promise<{ content: { text: string }[] }> }[] }>).memory;
      const second = tools();
      await bridge.runTurn(req({ sessionId: 'S1', memory: { entries: [], tools: second } }), () => {});
      const save = server.tools.find((t) => t.name === 'save_memory')!;
      const r = await save.handler({ category: 'person', content: 'Sister is Asha' });
      expect(second.save).toHaveBeenCalledWith('person', 'Sister is Asha');
      expect(first.save).not.toHaveBeenCalled();
      expect(r.content[0].text).toBe('Saved.');
      await server.tools.find((t) => t.name === 'forget_memory')!.handler({ id: 'm1' });
      expect(second.forget).toHaveBeenCalledWith('m1');
      await bridge.shutdown();
    });

    it('prefixes the next message with memory changes', async () => {
      sdk.script.push(ok('one'), ok('two'), ok('three'));
      await bridge.runTurn(req({ memory: { entries: [m('m1', 'Likes tea')], tools: tools() } }), () => {});
      await bridge.runTurn(req({ sessionId: 'S1', prompt: 'next', memory: { entries: [m('m2', 'Exam on May 3'), m('m1', 'Likes tea')], tools: tools() } }), () => {});
      await bridge.runTurn(req({ sessionId: 'S1', prompt: 'again', memory: { entries: [m('m2', 'Exam on May 3'), m('m1', 'Likes tea')], tools: tools() } }), () => {});
      expect(sdk.prompts[0]).toBe('hi');
      expect(sdk.prompts[1]).toMatch(/^\(Memory update[\s\S]*Exam on May 3 \(id: m2\)[\s\S]*\n\nnext$/);
      expect(sdk.prompts[1]).not.toContain('Likes tea');
      expect(sdk.prompts[2]).toBe('again');
      await bridge.shutdown();
    });

    it('incognito turns get no memory and are not saved by Claude', async () => {
      sdk.script.push(ok('hi'));
      await bridge.runTurn(req({ conversationId: 'incognito', ephemeral: true }), () => {});
      const o = sdk.lastOptions!;
      expect(o.persistSession).toBe(false);
      expect(o.mcpServers).toBeUndefined();
      expect(o.allowedTools).toEqual(['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']);
      expect(String(o.systemPrompt)).not.toContain('save_memory');
      expect(String(o.systemPrompt)).not.toContain('create_reminder');
      await bridge.shutdown();
    });

    it('hasLive reports a loaded process', async () => {
      sdk.script.push(ok('hi'));
      expect(bridge.hasLive('c1')).toBe(false);
      await bridge.runTurn(req(), () => {});
      expect(bridge.hasLive('c1')).toBe(true);
      bridge.forget('c1');
      expect(bridge.hasLive('c1')).toBe(false);
    });
  });

describe('tasks and abilities', () => {
  const ok = (t: string) => [delta(t), { type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S1' }];
  const memTools = () => ({ save: vi.fn(() => ''), update: vi.fn(() => ''), forget: vi.fn(() => '') });
  const taskTools = () => ({
    remind: vi.fn(async () => 'Reminder set.'),
    schedule: vi.fn(async () => 'Scheduled.'),
    list: vi.fn(async () => 'Nothing scheduled.'),
    cancel: vi.fn(async () => 'Cancelled.'),
    start: vi.fn(async () => 'Started.'),
    readJournal: vi.fn(async () => 'Studied.'),
    searchJournal: vi.fn(async () => 'No entries.'),
  });
  const webOnly = { ...agent, id: 'w', allowedTools: ['WebSearch'] };

  it('chat turns get task tools and the current time', async () => {
    sdk.script.push(ok('hi'));
    const t = taskTools();
    await bridge.runTurn(req({ memory: { entries: [], tools: memTools() }, tasks: t }), () => {});
    const o = sdk.lastOptions!;
    expect(o.allowedTools).toEqual(expect.arrayContaining(['mcp__tasks__create_reminder', 'mcp__tasks__schedule_task', 'mcp__tasks__start_task', 'mcp__tasks__search_journal']));
    expect(sdk.prompts[0]).toMatch(/^\(Now: .+\)\n\nhi$/);
    const server = (o.mcpServers as Record<string, { tools: { name: string; handler: (a: unknown) => Promise<{ content: { text: string }[] }> }[] }>).tasks;
    const r = await server.tools.find((x) => x.name === 'create_reminder')!.handler({ text: 'Call mum', at: '2026-12-09T17:00' });
    expect(t.remind).toHaveBeenCalledWith('Call mum', { at: '2026-12-09T17:00', cron: undefined });
    expect(r.content[0].text).toBe('Reminder set.');
    await server.tools.find((x) => x.name === 'start_task')!.handler({ title: 'Flights', prompt: 'Find flights' });
    expect(t.start).toHaveBeenCalledWith('Flights', 'Find flights');
    await bridge.shutdown();
  });

  it('agents without files or commands get no sandbox and are told so', async () => {
    sdk.script.push(ok('hi'));
    await bridge.runTurn(req({ agent: webOnly }), () => {});
    const o = sdk.lastOptions!;
    expect(o.tools).toEqual(['WebSearch']);
    expect(o.sandbox).toBeUndefined();
    expect(o.hooks).toBeUndefined();
    expect(String(o.systemPrompt)).toMatch(/can’t read or write files/);
    await bridge.shutdown();
  });

  it('runs a task to the end with a step log', async () => {
    sdk.script.push([
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Searching.' }, { type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'flights' } }] } },
      { type: 'result', subtype: 'success', is_error: false, result: 'Cheapest is $90' },
    ]);
    const steps: unknown[] = [];
    const r = await bridge.runTask({ agent, prompt: 'Find flights', memory: [] }, (s) => steps.push(s));
    expect(r).toEqual({ text: 'Cheapest is $90' });
    expect(steps).toEqual([{ kind: 'text', text: 'Searching.' }, { kind: 'tool', text: 'WebSearch: flights' }]);
    const o = sdk.lastOptions!;
    expect(o).toMatchObject({ maxTurns: 25, persistSession: false, model: agent.model });
    expect(o.mcpServers).toBeUndefined();
    expect(String(o.systemPrompt)).toContain('working on a task by yourself');
  });

  it('a task that hits the step limit or fails says why', async () => {
    sdk.script.push([{ type: 'result', subtype: 'error_max_turns', is_error: true, errors: [] }]);
    expect((await bridge.runTask({ agent, prompt: 'x' }, () => {})).error).toMatchObject({ message: expect.stringMatching(/25 steps/) });
    sdk.script.push([{ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your usage limit' }]);
    expect((await bridge.runTask({ agent, prompt: 'x' }, () => {})).error?.code).toBe('usage_limit');
  });

  it('quick background jobs use a small model with no tools', async () => {
    sdk.script.push(ok('Good morning'));
    const r = await bridge.runTask({ agent, prompt: 'brief', bare: true, model: 'claude-haiku-5-5', system: 'Write a brief.' }, () => {});
    expect(r.text).toBe('Good morning');
    const o = sdk.lastOptions!;
    expect(o).toMatchObject({ model: 'claude-haiku-5-5', tools: [], allowedTools: [], maxTurns: 1, systemPrompt: 'Write a brief.' });
    expect(o.sandbox).toBeUndefined();
  });
});

});

describe('artifacts', () => {
  const memTools = () => ({ save: vi.fn(() => ''), update: vi.fn(() => ''), forget: vi.fn(() => '') });
  const artTools = () => ({
    create: vi.fn(async () => 'Created “Tracker” (id a1).'),
    update: vi.fn(async () => 'Updated.'),
    edit: vi.fn(async () => 'Edited.'),
    read: vi.fn(async () => '<p>x</p>'),
    list: vi.fn(async () => 'a1: Tracker'),
  });
  const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, session_id: 'S1', event });
  const json = (index: number, partial_json: string) => ev({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } });

  it('chat turns get artifact tools that reach the turn’s handlers', async () => {
    sdk.script.push([delta('ok'), { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'S1' }]);
    const a = artTools();
    await bridge.runTurn(req({ memory: { entries: [], tools: memTools() }, artifacts: a }), () => {});
    const o = sdk.lastOptions!;
    expect(o.allowedTools).toEqual(expect.arrayContaining(['mcp__artifacts__create_artifact', 'mcp__artifacts__update_artifact', 'mcp__artifacts__edit_artifact', 'mcp__artifacts__read_artifact', 'mcp__artifacts__list_artifacts']));
    expect(String(o.systemPrompt)).toMatch(/localStorage as usual[\s\S]*maiy\.set/);
    const server = (o.mcpServers as Record<string, { tools: { name: string; handler: (a: unknown) => Promise<{ content: { text: string }[] }> }[] }>).artifacts;
    const r = await server.tools.find((x) => x.name === 'create_artifact')!.handler({ title: 'Tracker', html: '<p>x</p>' });
    expect(a.create).toHaveBeenCalledWith('Tracker', '<p>x</p>');
    expect(r.content[0].text).toMatch(/a1/);
    await server.tools.find((x) => x.name === 'edit_artifact')!.handler({ id: 'a1', old_text: 'x', new_text: 'y' });
    expect(a.edit).toHaveBeenCalledWith('a1', 'x', 'y');
    await bridge.shutdown();
  });

  it('streams the html of an artifact while it is being written', async () => {
    sdk.script.push([
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      delta('Building it.'),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'mcp__artifacts__create_artifact', input: {} } }),
      json(1, '{"title":"Trac'),
      json(1, 'ker","html":"<h1>Hel'),
      { __delay: 150 },
      json(1, 'lo</h1>"}'),
      ev({ type: 'content_block_stop', index: 1 }),
      { type: 'result', subtype: 'success', is_error: false, result: 'Building it.', session_id: 'S1' },
    ]);
    const events: { type: string; html?: string; title?: string; toolId?: string; name?: string }[] = [];
    await bridge.runTurn(req({ memory: { entries: [], tools: memTools() }, artifacts: artTools() }), (e) => events.push(e as never));
    const arts = events.filter((e) => e.type === 'artifact');
    expect(arts.length).toBeGreaterThanOrEqual(2);
    expect(arts[0]).toMatchObject({ toolId: 'tu1', name: 'create', title: 'Tracker', html: '<h1>Hel' });
    expect(arts.at(-1)).toMatchObject({ toolId: 'tu1', html: '<h1>Hello</h1>', done: true });
    await bridge.shutdown();
  });

  it('never shows a half-written id or title', async () => {
    sdk.script.push([
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu3', name: 'mcp__artifacts__update_artifact', input: {} } }),
      json(0, '{"html":"<p>a</p>","id":"abc'),
      ev({ type: 'content_block_stop', index: 0 }),
      { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'S1' },
    ]);
    const events: Record<string, unknown>[] = [];
    await bridge.runTurn(req({ memory: { entries: [], tools: memTools() }, artifacts: artTools() }), (e) => events.push(e as never));
    for (const e of events.filter((x) => x.type === 'artifact')) expect(e.id).toBeUndefined();
    await bridge.shutdown();
  });

  it('an update streams with the artifact’s id', async () => {
    sdk.script.push([
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu2', name: 'mcp__artifacts__update_artifact', input: {} } }),
      json(0, '{"id":"a1","html":"<p>new</p>"}'),
      ev({ type: 'content_block_stop', index: 0 }),
      { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'S1' },
    ]);
    const events: Record<string, unknown>[] = [];
    await bridge.runTurn(req({ memory: { entries: [], tools: memTools() }, artifacts: artTools() }), (e) => events.push(e as never));
    expect(events.filter((e) => e.type === 'artifact').at(-1)).toMatchObject({ name: 'update', id: 'a1', html: '<p>new</p>', done: true });
    await bridge.shutdown();
  });

  it('incognito and web-only background tasks get no artifact tools', async () => {
    sdk.script.push([{ type: 'result', subtype: 'success', is_error: false, result: 'x', session_id: 'S1' }]);
    await bridge.runTurn(req({ ephemeral: true }), () => {});
    expect(sdk.lastOptions!.allowedTools).not.toEqual(expect.arrayContaining(['mcp__artifacts__create_artifact']));
    await bridge.shutdown();
  });
});

