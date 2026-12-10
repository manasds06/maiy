import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createSdkMcpServer,
  prewarm,
  tool,
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SpareProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { BASE_SYSTEM_PROMPT, TASK_MAX_STEPS, abilitiesPrompt, agentPrompt } from './config.ts';
import { abilityOptions } from './abilities.ts';
import { MEMORY_CATEGORIES, type Agent, type Memory, type MemoryCategory, type ToolUse } from './db.ts';
import { MEMORY_GUIDE, memoryDelta, renderMemoryBlock, snapshot } from './memory.ts';
import { partialField, partialString } from './partial-json.ts';

// ---------- Public interface (mocked in tests) ----------

export type TurnEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; status: 'start' | 'end'; tool: ToolUse }
  /** An artifact being written: the html so far (throttled), then once more with done when the input is complete. */
  | { type: 'artifact'; toolId: string; name: 'create' | 'update'; id?: string; title?: string; html: string; done?: boolean };

/** What the artifact tools do for one turn; each returns the text the agent sees. */
export interface ArtifactTools {
  create(title: string, html: string): Promise<string>;
  update(id: string, html: string, title?: string): Promise<string>;
  edit(id: string, oldText: string, newText: string): Promise<string>;
  read(id: string): Promise<string>;
  list(): Promise<string>;
}

/** What the memory tools do for one turn; each returns the text the agent sees. */
export interface MemoryTools {
  save(category: MemoryCategory, content: string): string;
  update(id: string, content: string): string;
  forget(id: string): string;
}

/** What the task and schedule tools do for one turn. `when` is a local ISO time (`at`) or a 5-field cron. */
export interface TaskTools {
  remind(text: string, when: { at?: string; cron?: string }): Promise<string>;
  schedule(prompt: string, when: { at?: string; cron?: string }, agentName?: string): Promise<string>;
  list(): Promise<string>;
  cancel(id: string): Promise<string>;
  start(title: string, prompt: string): Promise<string>;
  readJournal(day: string): Promise<string>;
  searchJournal(text: string): Promise<string>;
}

export interface TurnRequest {
  conversationId: string;
  sessionId: string | null;
  agent: Agent;
  prompt: string;
  keepWarm: boolean;
  idleMs: number;
  /** Shared memory for this agent. Absent for incognito: no memory in the prompt and no memory tools. */
  memory?: { entries: Memory[]; tools: MemoryTools };
  /** Don't let Claude keep this chat on disk (incognito). */
  ephemeral?: boolean;
  /** Reminders, schedules, background tasks and the journal. Only with memory (never incognito). */
  tasks?: TaskTools;
  /** Live artifacts. Only with memory (never incognito). */
  artifacts?: ArtifactTools;
}

/** A one-shot run: a background task, or (with `bare`) a quick job such as a brief. */
export interface TaskRequest {
  agent: Agent;
  prompt: string;
  /** Read-only memory for the prompt. */
  memory?: Memory[];
  /** No tools and a single turn, for briefs, nudges and the journal. */
  bare?: boolean;
  model?: string;
  /** Replaces the whole system prompt (bare jobs). */
  system?: string;
  abort?: AbortController;
}

export interface TaskStepEvent {
  kind: 'tool' | 'text';
  text: string;
}

export interface TaskRunResult {
  text: string;
  error?: { code: AgentErrorCode; message: string };
}

export type AgentErrorCode = 'not_signed_in' | 'usage_limit' | 'overloaded' | 'interrupted' | 'session_missing' | 'unknown';

export interface TurnResult {
  sessionId: string | null;
  text: string;
  tools: ToolUse[];
  error?: { code: AgentErrorCode; message: string };
  timing?: { firstTokenMs?: number; totalMs: number; warm: 'live' | 'spare' | 'cold' };
}

export interface AuthStatus {
  signedIn: boolean | null;
  method?: string;
  email?: string;
  subscription?: string;
  detail?: string;
}

export interface AgentBridge {
  runTurn(req: TurnRequest, onEvent: (e: TurnEvent) => void): Promise<TurnResult>;
  /** Run a task or a quick background job to the end, separate from any chat. */
  runTask(req: TaskRequest, onStep: (s: TaskStepEvent) => void): Promise<TaskRunResult>;
  /** Start (or keep) a process ready so the next message in this conversation starts fast. */
  warm(req: Omit<TurnRequest, 'prompt'>): void;
  /** Keep a parked spare process for brand-new conversations. */
  warmSpare(agent: Agent, enabled: boolean): void;
  interrupt(conversationId: string): Promise<boolean>;
  forget(conversationId: string): void;
  /** Whether a Claude process is loaded for this conversation. */
  hasLive(conversationId: string): boolean;
  /** Sign-in state. `refresh` re-asks Claude Code instead of using the cached or last-error value. */
  status(refresh?: boolean): Promise<AuthStatus>;
  stats(): { liveSessions: number; spare: 'none' | 'starting' | 'ready' };
  shutdown(): Promise<void>;
}

// ---------- Error mapping ----------

export const ERROR_MESSAGES: Record<AgentErrorCode, string> = {
  not_signed_in: 'Claude isn’t signed in on this Mac (or the sign-in expired). Open Terminal, run “claude auth login”, finish signing in with your Claude Pro/Max account, then try again.',
  usage_limit: 'You’ve reached your Claude plan’s usage limit for now. It resets automatically; try again later.',
  overloaded: 'Claude is busy right now. Wait a moment and try again.',
  interrupted: 'Stopped.',
  session_missing: 'Claude could not restore this conversation.',
  unknown: 'Something went wrong talking to Claude.',
};

export function classifyError(text: string | undefined, sdkCode?: string): AgentErrorCode {
  const t = (text ?? '').toLowerCase();
  if (
    sdkCode === 'authentication_failed' ||
    sdkCode === 'oauth_org_not_allowed' ||
    /failed to authenticate|authentication (failed|error)|not logged in|please run \/login|claude auth login|invalid api key|oauth token (has )?(expired|revoked|is invalid)|login (has )?expired|reached its time limit/.test(t)
  ) {
    return 'not_signed_in';
  }
  if (sdkCode === 'rate_limit' || sdkCode === 'billing_error' || /usage limit|rate limit|limit reached|hit your limit|out of (usage|credits)/.test(t)) {
    return 'usage_limit';
  }
  if (sdkCode === 'overloaded' || /overloaded|529/.test(t)) return 'overloaded';
  if (/no conversation found with session id/.test(t)) return 'session_missing';
  return 'unknown';
}

// ---------- SDK implementation ----------

/** A push-based async iterable feeding user messages to a long-lived Claude process. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private waiter?: (r: IteratorResult<SDKUserMessage>) => void;
  private closed = false;

  push(text: string) {
    const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ value: msg, done: false });
    } else this.queue.push(msg);
  }

  close() {
    this.closed = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const v = this.queue.shift();
        if (v) return Promise.resolve({ value: v, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

interface ToolCtx {
  tools?: MemoryTools;
  tasks?: TaskTools;
  artifacts?: ArtifactTools;
}

export const MEMORY_TOOL_NAMES = ['mcp__memory__save_memory', 'mcp__memory__update_memory', 'mcp__memory__forget_memory'];

/** In-process memory tools. `ctx.tools` is pointed at the current turn's handlers. */
function memoryServer(ctx: ToolCtx) {
  const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const use = (f: (t: MemoryTools) => string) => {
    if (!ctx.tools) return reply('Memory is not available right now.');
    try {
      return reply(f(ctx.tools));
    } catch (e) {
      return reply(`Couldn’t change memory: ${(e as Error).message}`);
    }
  };
  const content = z.string().min(1).max(300).describe('One short sentence about the user.');
  return createSdkMcpServer({
    name: 'memory',
    version: '1.0.0',
    tools: [
      tool('save_memory', 'Save one lasting fact about the user to the shared memory.', { category: z.enum(MEMORY_CATEGORIES), content }, async (a) =>
        use((t) => t.save(a.category, a.content)),
      ),
      tool('update_memory', 'Change a remembered fact (by its id) when it is no longer accurate.', { id: z.string(), content }, async (a) =>
        use((t) => t.update(a.id, a.content)),
      ),
      tool('forget_memory', 'Forget a remembered fact (by its id).', { id: z.string() }, async (a) => use((t) => t.forget(a.id))),
    ],
  });
}

export const TASK_TOOL_NAMES = [
  'mcp__tasks__create_reminder',
  'mcp__tasks__schedule_task',
  'mcp__tasks__list_schedules',
  'mcp__tasks__cancel_schedule',
  'mcp__tasks__start_task',
  'mcp__tasks__read_journal',
  'mcp__tasks__search_journal',
];

const TASKS_GUIDE = [
  'You can set reminders (create_reminder), run things on a schedule (schedule_task), and hand longer jobs to a background task (start_task) that keeps working after the chat and reports back with a notification.',
  'Times are local. Use `at` (like 2026-12-09T17:00) for one time, or a 5-field cron (like "0 8 * * 1-5" for weekdays at 8:00) for repeats.',
  'Each message starts with the current time in brackets; never mention it.',
  'The daily journal (read_journal, search_journal) records what the user worked on and asked about each day.',
].join(' ');

/** In-process task tools. `ctx.tasks` is pointed at the current turn's handlers. */
function tasksServer(ctx: ToolCtx) {
  const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const use = async (f: (t: TaskTools) => Promise<string>) => {
    if (!ctx.tasks) return reply('Tasks are not available right now.');
    try {
      return reply(await f(ctx.tasks));
    } catch (e) {
      return reply(`That didn’t work: ${(e as Error).message}`);
    }
  };
  const at = z.string().optional().describe('One time, local, like 2026-12-09T17:00');
  const cron = z.string().optional().describe('Repeating, 5-field cron in local time, like "0 8 * * 1-5"');
  return createSdkMcpServer({
    name: 'tasks',
    version: '1.0.0',
    tools: [
      tool('create_reminder', 'Remind the user with a Mac notification at a time, once (at) or repeating (cron).', { text: z.string().min(1).max(300), at, cron }, async (a) =>
        use((t) => t.remind(a.text, { at: a.at, cron: a.cron })),
      ),
      tool(
        'schedule_task',
        'Run a task on a schedule, once (at) or repeating (cron). The task runs by itself and its result is posted to the chat with a notification.',
        { prompt: z.string().min(1).max(4000).describe('What to do, written as an instruction'), at, cron, agent: z.string().optional().describe('Agent name; default is you') },
        async (a) => use((t) => t.schedule(a.prompt, { at: a.at, cron: a.cron }, a.agent)),
      ),
      tool('list_schedules', 'List reminders and scheduled tasks with their ids.', {}, async () => use((t) => t.list())),
      tool('cancel_schedule', 'Cancel a reminder or scheduled task by id.', { id: z.string() }, async (a) => use((t) => t.cancel(a.id))),
      tool(
        'start_task',
        'Start a background task now for a longer job (research, writing files). It works by itself and reports back with a notification.',
        { title: z.string().min(1).max(100), prompt: z.string().min(1).max(4000) },
        async (a) => use((t) => t.start(a.title, a.prompt)),
      ),
      tool('read_journal', 'Read the journal entry for a day (YYYY-MM-DD).', { date: z.string() }, async (a) => use((t) => t.readJournal(a.date))),
      tool('search_journal', 'Search the journal for a word or phrase.', { text: z.string().min(1) }, async (a) => use((t) => t.searchJournal(a.text))),
    ],
  });
}

export const ARTIFACT_TOOL_NAMES = [
  'mcp__artifacts__create_artifact',
  'mcp__artifacts__update_artifact',
  'mcp__artifacts__edit_artifact',
  'mcp__artifacts__read_artifact',
  'mcp__artifacts__list_artifacts',
];

const ARTIFACTS_GUIDE = [
  'When the user wants something they can use or look at, not just read (a tracker, chart, calculator, flashcards, a planner, a small game), build an artifact with create_artifact. It opens in a panel next to the chat and is saved in their library.',
  'An artifact is one complete HTML document with inline CSS and JavaScript. It runs in a sandbox with no network: external scripts, fonts, images and fetch are blocked, so draw with HTML, CSS, SVG or canvas. Make it look good and work on a narrow panel.',
  'To keep data between uses (ticks, scores, entries), use localStorage as usual: maiy saves it for that artifact. There is also `await maiy.get(key)`, `await maiy.set(key, value)` (any JSON value), `await maiy.remove(key)` and `await maiy.all()`. Cookies don’t work, and neither do alert, confirm or prompt: show messages in the page.',
  'To change an artifact, use edit_artifact for small changes (old_text must appear exactly once) or update_artifact to rewrite it. When the user’s message says an artifact is open, “it” means that one. Never paste the HTML into the chat; say in a sentence or two what you made.',
].join(' ');

/** In-process artifact tools. `ctx.artifacts` is pointed at the current turn's handlers. */
function artifactsServer(ctx: ToolCtx) {
  const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const use = async (f: (t: ArtifactTools) => Promise<string>) => {
    if (!ctx.artifacts) return reply('Artifacts are not available right now.');
    try {
      return reply(await f(ctx.artifacts));
    } catch (e) {
      return reply(`That didn’t work: ${(e as Error).message}`);
    }
  };
  const title = z.string().min(1).max(120).describe('Short name, like "Study tracker"');
  const html = z.string().min(1).describe('The whole HTML document');
  return createSdkMcpServer({
    name: 'artifacts',
    version: '1.0.0',
    tools: [
      tool('create_artifact', 'Create a new artifact and open it next to the chat.', { title, html }, async (a) => use((t) => t.create(a.title, a.html))),
      tool('update_artifact', 'Rewrite an artifact (by id) with a whole new HTML document.', { id: z.string(), html, title: title.optional() }, async (a) =>
        use((t) => t.update(a.id, a.html, a.title)),
      ),
      tool(
        'edit_artifact',
        'Change one exact piece of an artifact’s HTML. old_text must appear exactly once.',
        { id: z.string(), old_text: z.string().min(1), new_text: z.string() },
        async (a) => use((t) => t.edit(a.id, a.old_text, a.new_text)),
      ),
      tool('read_artifact', 'Read an artifact’s current HTML.', { id: z.string() }, async (a) => use((t) => t.read(a.id))),
      tool('list_artifacts', 'List the saved artifacts with their ids.', {}, async () => use((t) => t.list())),
    ],
  });
}

const STREAMED_ARTIFACT: Record<string, 'create' | 'update'> = {
  mcp__artifacts__create_artifact: 'create',
  mcp__artifacts__update_artifact: 'update',
};
const ARTIFACT_THROTTLE_MS = 120;

/** "Wednesday, December 9, 2026, 14:05" in local time. */
export function nowLine(d = new Date()): string {
  const date = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  return `(Now: ${date}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')})`;
}

/** Everything after the base prompt: who the agent is, what it can do, and what it remembers. */
function agentSystemPrompt(agent: Agent, workspace: string, memory?: Memory[]) {
  const parts = [agentPrompt(agent), abilitiesPrompt(agent.allowedTools, workspace)];
  if (memory) {
    parts.push(TASKS_GUIDE, ARTIFACTS_GUIDE, MEMORY_GUIDE);
    const block = renderMemoryBlock(memory);
    if (block) parts.push(block);
  }
  return parts.join('\n\n');
}

interface Live {
  key: string;
  ctx: ToolCtx;
  seen: Map<string, string>;
  q: Query;
  inbox: Inbox;
  it: AsyncIterator<SDKMessage>;
  sessionId: string | null;
  busy: boolean;
  timer?: NodeJS.Timeout;
  origin: 'spare' | 'cold';
  turns: number;
  prestarted?: boolean;
  interrupted?: boolean;
}

export function cleanEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  // Use the Claude Pro/Max subscription sign-in, never an API key.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_USE_BEDROCK;
  delete env.CLAUDE_CODE_USE_VERTEX;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'personal-agent/0.1.0';
  return env;
}

type StartReq = Omit<TurnRequest, 'prompt'>;
const sessionKey = (r: StartReq) =>
  JSON.stringify([r.agent.model, r.agent.effort, r.agent.name, r.agent.instructions, r.agent.personality, r.agent.allowedTools, Boolean(r.memory), Boolean(r.ephemeral)]);
const toolsKey = (a: Agent) => JSON.stringify(a.allowedTools);

function toolDetail(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const v = i.query ?? i.url ?? i.prompt;
  return typeof v === 'string' ? v.slice(0, 200) : undefined;
}

function fileDetail(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const v = i.file_path ?? i.command ?? i.pattern;
  return typeof v === 'string' ? v.slice(0, 200) : undefined;
}

export class SdkBridge implements AgentBridge {
  private live = new Map<string, Live>();
  private spare?: { proc?: SpareProcess; promise: Promise<SpareProcess | undefined>; toolsKey: string; ctx: ToolCtx };
  private spareFailedAt = 0;
  private authOverride?: AuthStatus;
  private statusCache?: { at: number; value: AuthStatus };
  private readonly workspace: string;

  private readonly readAuth: () => Promise<AuthStatus>;

  constructor(opts: { workspaceDir: string; readAuth?: () => Promise<AuthStatus> }) {
    this.workspace = opts.workspaceDir;
    this.readAuth = opts.readAuth ?? readCliAuthStatus;
    mkdirSync(this.workspace, { recursive: true });
  }

  /** Options fixed for a process's whole life. `ctx` set = memory tools on. */
  private hostOptions(agent: Agent, ctx?: ToolCtx, ephemeral = false): Options {
    const ab = abilityOptions(agent.allowedTools, this.workspace);
    return {
      ...ab,
      allowedTools: ctx ? [...ab.allowedTools!, ...MEMORY_TOOL_NAMES, ...TASK_TOOL_NAMES, ...ARTIFACT_TOOL_NAMES] : ab.allowedTools,
      permissionMode: 'dontAsk',
      settingSources: [],
      strictMcpConfig: true,
      includePartialMessages: true,
      env: cleanEnv(),
      ...(ctx ? { mcpServers: { memory: memoryServer(ctx), tasks: tasksServer(ctx), artifacts: artifactsServer(ctx) } } : {}),
      ...(ephemeral ? { persistSession: false } : {}),
    };
  }

  // ----- spare process for new conversations -----

  warmSpare(agent: Agent, enabled: boolean) {
    if (!enabled) {
      this.dropSpare();
      return;
    }
    if (this.spare && this.spare.toolsKey !== toolsKey(agent)) this.dropSpare();
    if (this.spare) return;
    if (Date.now() - this.spareFailedAt < 60_000) return; // back off after a failure
    const ctx: ToolCtx = {};
    const entry: NonNullable<SdkBridge['spare']> = { toolsKey: toolsKey(agent), promise: Promise.resolve(undefined), ctx };
    entry.promise = prewarm({ options: { ...this.hostOptions(agent, ctx), systemPrompt: BASE_SYSTEM_PROMPT } }).then(
      (proc) => {
        entry.proc = proc;
        proc.exited.then(() => {
          if (this.spare === entry) this.spare = undefined;
        });
        return proc;
      },
      () => {
        this.spareFailedAt = Date.now();
        if (this.spare === entry) this.spare = undefined;
        return undefined;
      },
    );
    this.spare = entry;
  }

  private dropSpare() {
    const s = this.spare;
    this.spare = undefined;
    s?.promise.then((p) => p?.close());
  }

  private async takeSpare(agent: Agent): Promise<{ proc: SpareProcess; ctx: ToolCtx } | undefined> {
    const s = this.spare;
    if (!s || s.toolsKey !== toolsKey(agent)) return undefined;
    this.spare = undefined;
    // Only wait for a spare that is nearly ready; otherwise a cold start is as fast.
    const proc = await Promise.race([s.promise, new Promise<undefined>((r) => setTimeout(r, 1500, undefined))]);
    if (!proc) s.promise.then((p) => p?.close());
    return proc ? { proc, ctx: s.ctx } : undefined;
  }

  // ----- live sessions -----

  private startCold(req: StartReq): Live {
    const inbox = new Inbox();
    const { agent } = req;
    const ctx: ToolCtx = {};
    const q = query({
      prompt: inbox,
      options: {
        ...this.hostOptions(agent, req.memory ? ctx : undefined, req.ephemeral),
        cwd: this.workspace,
        model: agent.model,
        effort: agent.effort,
        systemPrompt: `${BASE_SYSTEM_PROMPT}\n\n${agentSystemPrompt(agent, this.workspace, req.memory?.entries)}`,
        ...(req.sessionId ? { resume: req.sessionId } : {}),
      },
    });
    return {
      key: sessionKey(req),
      ctx,
      seen: snapshot(req.memory?.entries ?? []),
      q,
      inbox,
      it: q[Symbol.asyncIterator](),
      sessionId: req.sessionId,
      busy: false,
      origin: 'cold',
      turns: 0,
    };
  }

  private async startFromSpare(req: StartReq): Promise<Live | undefined> {
    if (req.sessionId || !req.memory || req.ephemeral) return undefined; // a claim can't resume; spares carry memory tools
    const taken = await this.takeSpare(req.agent);
    if (!taken) return undefined;
    const { proc, ctx } = taken;
    const inbox = new Inbox();
    try {
      const q = proc.claim({
        prompt: inbox,
        options: {
          cwd: this.workspace,
          model: req.agent.model,
          settings: { effortLevel: req.agent.effort, ...abilityOptions(req.agent.allowedTools, this.workspace).settings } as never,
          appendSystemPrompt: agentSystemPrompt(req.agent, this.workspace, req.memory.entries),
        },
      });
      // Any refusal, including option_not_applied (the model or effort was not taken), means this
      // process would not run as the agent asks: drop it and start normally instead.
      const claimed = await proc.claimed.catch((e: Error) => e);
      if (claimed instanceof Error) {
        q.close();
        proc.close();
        return undefined;
      }
      return {
        key: sessionKey(req),
        ctx,
        seen: snapshot(req.memory.entries),
        q,
        inbox,
        it: q[Symbol.asyncIterator](),
        sessionId: claimed.sessionId ?? null,
        busy: false,
        origin: 'spare',
        turns: 0,
      };
    } catch {
      proc.close();
      return undefined;
    }
  }

  private close(conversationId: string) {
    const l = this.live.get(conversationId);
    if (!l) return;
    this.live.delete(conversationId);
    clearTimeout(l.timer);
    l.inbox.close();
    l.q.close();
  }

  private armIdle(conversationId: string, l: Live, idleMs: number) {
    clearTimeout(l.timer);
    if (l.busy) return; // re-armed when the turn ends
    l.timer = setTimeout(() => this.close(conversationId), idleMs);
    l.timer.unref();
  }

  private async getLive(req: StartReq): Promise<Live> {
    const existing = this.live.get(req.conversationId);
    if (existing && existing.key === sessionKey(req)) return existing;
    if (existing) this.close(req.conversationId); // agent settings changed: restart and resume
    const l = (await this.startFromSpare(req)) ?? this.startCold(req);
    this.live.set(req.conversationId, l);
    return l;
  }

  warm(req: StartReq) {
    if (!req.sessionId) return; // new conversations use the spare instead
    const existing = this.live.get(req.conversationId);
    if (existing) {
      this.armIdle(req.conversationId, existing, req.idleMs);
      return;
    }
    const l = this.startCold(req);
    l.prestarted = true;
    this.live.set(req.conversationId, l);
    this.armIdle(req.conversationId, l, req.idleMs);
  }

  async runTurn(req: TurnRequest, onEvent: (e: TurnEvent) => void): Promise<TurnResult> {
    const t0 = Date.now();
    let l: Live;
    try {
      l = await this.getLive(req);
    } catch (e) {
      const code = classifyError((e as Error).message);
      return { sessionId: req.sessionId, text: '', tools: [], error: { code, message: ERROR_MESSAGES[code] } };
    }
    const warmKind: 'live' | 'spare' | 'cold' = l.turns > 0 || l.prestarted ? 'live' : l.origin;
    l.busy = true;
    clearTimeout(l.timer);
    let prompt = req.prompt;
    l.ctx.tools = req.memory?.tools;
    l.ctx.tasks = req.tasks;
    l.ctx.artifacts = req.artifacts;
    if (req.memory) {
      const note = memoryDelta(l.seen, req.memory.entries);
      l.seen = snapshot(req.memory.entries);
      if (note) prompt = `${note}\n\n${prompt}`;
    }
    if (req.tasks) prompt = `${nowLine()}\n\n${prompt}`;
    l.inbox.push(prompt);

    let text = '';
    let firstTokenMs: number | undefined;
    let sdkError: string | undefined;
    let errorText: string | undefined;
    let sessionId = l.sessionId;
    const tools = new Map<string, ToolUse>();
    // Artifact tool inputs as they stream, by content block index.
    const drafts = new Map<number, { toolId: string; name: 'create' | 'update'; json: string; sentAt: number }>();
    const emitDraft = (d: { toolId: string; name: 'create' | 'update'; json: string; sentAt: number }, done: boolean) => {
      const html = partialString(d.json, 'html');
      if (html === undefined) return;
      d.sentAt = Date.now();
      // Only a finished id or title: a half-written id would point at the wrong artifact.
      const idF = partialField(d.json, 'id');
      const titleF = partialField(d.json, 'title');
      const id = idF?.done ? idF.value : undefined;
      const title = titleF?.done ? titleF.value : undefined;
      onEvent({ type: 'artifact', toolId: d.toolId, name: d.name, html, ...(id ? { id } : {}), ...(title ? { title } : {}), ...(done ? { done } : {}) });
    };
    const emitText = (delta: string) => {
      if (!delta) return;
      if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0;
      text += delta;
      onEvent({ type: 'text', delta });
    };

    try {
      for (;;) {
        const { value: m, done } = await l.it.next();
        if (done) {
          errorText ??= 'The Claude process ended unexpectedly.';
          sdkError ??= 'unknown';
          break;
        }
        if ('session_id' in m && typeof m.session_id === 'string' && m.session_id) sessionId = m.session_id;
        if (m.type === 'stream_event') {
          if (m.parent_tool_use_id !== null) continue;
          const ev = m.event;
          if (ev.type === 'content_block_start') {
            const b = ev.content_block as { type: string; id?: string; name?: string };
            if (b.type === 'text' && text && !text.endsWith('\n\n')) emitText('\n\n');
            if ((b.type === 'tool_use' || b.type === 'server_tool_use') && b.id && b.name) {
              const t = { id: b.id, name: b.name };
              tools.set(b.id, t);
              onEvent({ type: 'tool', status: 'start', tool: t });
              const kind = STREAMED_ARTIFACT[b.name];
              if (kind) drafts.set(ev.index, { toolId: b.id, name: kind, json: '', sentAt: 0 });
            }
          } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
            emitText(ev.delta.text);
          } else if (ev.type === 'content_block_delta' && ev.delta.type === 'input_json_delta') {
            const d = drafts.get(ev.index);
            if (d) {
              d.json += ev.delta.partial_json;
              if (Date.now() - d.sentAt >= ARTIFACT_THROTTLE_MS) emitDraft(d, false);
            }
          } else if (ev.type === 'content_block_stop') {
            const d = drafts.get(ev.index);
            if (d) {
              emitDraft(d, true);
              drafts.delete(ev.index);
            }
          }
        } else if (m.type === 'assistant') {
          if (m.error) {
            sdkError = m.error;
            const c = m.message.content.find((b) => b.type === 'text') as { text?: string } | undefined;
            errorText = c?.text;
          }
          if (m.parent_tool_use_id !== null) continue;
          for (const b of m.message.content as { type: string; id?: string; name?: string; input?: unknown }[]) {
            if ((b.type === 'tool_use' || b.type === 'server_tool_use') && b.id && b.name) {
              const t = { id: b.id, name: b.name, detail: toolDetail(b.input) };
              tools.set(b.id, t);
              onEvent({ type: 'tool', status: 'start', tool: t });
            }
          }
        } else if (m.type === 'user') {
          const content = m.message.content;
          if (Array.isArray(content)) {
            for (const b of content as { type: string; tool_use_id?: string }[]) {
              const t = b.type === 'tool_result' && b.tool_use_id ? tools.get(b.tool_use_id) : undefined;
              if (t) onEvent({ type: 'tool', status: 'end', tool: t });
            }
          }
        } else if (m.type === 'result') {
          if (m.is_error) {
            errorText ??= m.subtype === 'success' ? m.result : (m as { errors?: string[] }).errors?.join('; ');
            sdkError ??= 'unknown';
          } else if (!text && m.subtype === 'success' && m.result) {
            emitText(m.result);
          }
          break;
        }
      }
    } catch (e) {
      errorText ??= (e as Error).message;
      sdkError ??= 'unknown';
    }

    l.busy = false;
    l.turns++;
    l.sessionId = sessionId;
    const result: TurnResult = { sessionId, text, tools: [...tools.values()], timing: { firstTokenMs, totalMs: Date.now() - t0, warm: warmKind } };

    if (sdkError || (errorText && !text)) {
      this.close(req.conversationId);
      const code = l.interrupted ? 'interrupted' : classifyError(errorText, sdkError);
      if (code === 'not_signed_in') this.authOverride = { signedIn: false, detail: errorText };
      result.error = { code, message: code === 'unknown' && errorText ? `${ERROR_MESSAGES.unknown} ${errorText}` : ERROR_MESSAGES[code] };
    } else {
      this.authOverride = undefined;
      this.armIdle(req.conversationId, l, req.idleMs);
    }
    l.interrupted = false;
    return result;
  }

  async runTask(req: TaskRequest, onStep: (s: TaskStepEvent) => void): Promise<TaskRunResult> {
    const { agent } = req;
    const options: Options = req.bare
      ? {
          tools: [],
          allowedTools: [],
          permissionMode: 'dontAsk',
          settingSources: [],
          strictMcpConfig: true,
          env: cleanEnv(),
          maxTurns: 1,
          systemPrompt: req.system ?? BASE_SYSTEM_PROMPT,
        }
      : {
          ...this.hostOptions(agent),
          includePartialMessages: false,
          maxTurns: TASK_MAX_STEPS,
          systemPrompt: [
            BASE_SYSTEM_PROMPT,
            agentSystemPrompt(agent, this.workspace),
            req.memory ? renderMemoryBlock(req.memory) : '',
            `You are working on a task by yourself in the background; the user is not watching and can’t answer questions. Do the whole job, then reply with the result for the user, short and clear. You have at most ${TASK_MAX_STEPS} steps.`,
            nowLine(),
          ]
            .filter(Boolean)
            .join('\n\n'),
        };
    let text = '';
    let errorText: string | undefined;
    let sdkError: string | undefined;
    let maxed = false;
    try {
      const q = query({
        prompt: req.prompt,
        options: { ...options, cwd: this.workspace, model: req.model ?? agent.model, effort: req.bare ? 'low' : agent.effort, persistSession: false, ...(req.abort ? { abortController: req.abort } : {}) },
      });
      for await (const m of q) {
        if (m.type === 'assistant') {
          if (m.error) sdkError = m.error;
          if (m.parent_tool_use_id !== null) continue;
          for (const b of m.message.content as { type: string; text?: string; name?: string; input?: unknown }[]) {
            if (b.type === 'text' && b.text?.trim()) onStep({ kind: 'text', text: b.text.trim() });
            if ((b.type === 'tool_use' || b.type === 'server_tool_use') && b.name) {
              const d = toolDetail(b.input) ?? fileDetail(b.input);
              onStep({ kind: 'tool', text: d ? `${b.name}: ${d}` : b.name });
            }
          }
        } else if (m.type === 'result') {
          if (m.subtype === 'error_max_turns') maxed = true;
          else if (m.is_error) errorText = m.subtype === 'success' ? m.result : (m as { errors?: string[] }).errors?.join('; ');
          else if (m.subtype === 'success') text = m.result;
          break;
        }
      }
    } catch (e) {
      errorText = (e as Error).message;
    }
    if (req.abort?.signal.aborted) return { text, error: { code: 'interrupted', message: ERROR_MESSAGES.interrupted } };
    if (maxed) return { text, error: { code: 'unknown', message: `Stopped after ${TASK_MAX_STEPS} steps without finishing.` } };
    if (errorText !== undefined || sdkError) {
      const code = classifyError(errorText, sdkError);
      if (code === 'not_signed_in') this.authOverride = { signedIn: false, detail: errorText };
      return { text, error: { code, message: code === 'unknown' && errorText ? `${ERROR_MESSAGES.unknown} ${errorText}` : ERROR_MESSAGES[code] } };
    }
    return { text };
  }

  async interrupt(conversationId: string) {
    const l = this.live.get(conversationId);
    if (!l?.busy) return false;
    l.interrupted = true;
    await l.q.interrupt().catch(() => undefined);
    return true;
  }

  forget(conversationId: string) {
    this.close(conversationId);
  }

  hasLive(conversationId: string) {
    return this.live.has(conversationId);
  }

  async status(refresh = false): Promise<AuthStatus> {
    if (refresh) {
      this.authOverride = undefined;
      this.statusCache = undefined;
    }
    if (this.authOverride) return this.authOverride;
    if (this.statusCache && Date.now() - this.statusCache.at < 30_000) return this.statusCache.value;
    const value = await this.readAuth();
    this.statusCache = { at: Date.now(), value };
    return value;
  }

  stats() {
    return {
      liveSessions: this.live.size,
      spare: (this.spare ? (this.spare.proc ? 'ready' : 'starting') : 'none') as 'none' | 'starting' | 'ready',
    };
  }

  async shutdown() {
    for (const id of [...this.live.keys()]) this.close(id);
    this.dropSpare();
  }
}

/** Ask Claude Code itself whether it is signed in (`claude auth status`). */
function readCliAuthStatus(): Promise<AuthStatus> {
  const home = homedir();
  const PATH = [process.env.PATH, join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status'], { env: { ...cleanEnv(), PATH }, timeout: 10_000 }, (err, stdout) => {
      try {
        const j = JSON.parse(stdout);
        resolve({
          signedIn: Boolean(j.loggedIn),
          method: j.authMethod,
          email: j.email,
          subscription: j.subscriptionType,
          detail: j.loggedIn ? undefined : 'Run “claude auth login” in Terminal to sign in with your Claude Pro/Max account.',
        });
      } catch {
        resolve({ signedIn: null, detail: err ? 'Couldn’t run “claude auth status”. Is Claude Code installed?' : 'Unknown sign-in state.' });
      }
    });
  });
}
