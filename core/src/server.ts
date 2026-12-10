import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentBridge, ArtifactTools, MemoryTools, TurnEvent, TurnRequest } from './agent.ts';
import { ArtifactStore } from './db-artifacts.ts';
import { FRAME_HTML, frameCsp } from './artifact-frame.ts';
import { ALL_ABILITIES, EFFORTS, MODELS, WEB_ABILITIES } from './config.ts';
import { GENERAL_AGENT_ID, MEMORY_CATEGORIES, type Agent, type AppSettings, type ArtifactCard, type MemoryNote, type Message, type Store } from './db.ts';
import { MemoryScheduler, type Extractor } from './memory.ts';
import { TaskStore } from './db-tasks.ts';
import { Jobs } from './jobs.ts';
import type { Notifier } from './notify.ts';

export interface AppDeps {
  store: Store;
  bridge: AgentBridge;
  /** Directory of the built web UI; omitted in tests. */
  webDist?: URL;
  /** Looks for lasting facts in chats; omitted = no automatic memory. */
  extract?: Extractor;
  /** Quiet time before looking for facts (default 90 s). */
  extractDelayMs?: number;
  /** Mac notifications; omitted = none. */
  notify?: Notifier;
}

const INCOGNITO = 'incognito';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

const LOCAL_HOSTS = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

const isLocalOrigin = (origin: string) => {
  try {
    return LOCAL_HOSTS.test(new URL(origin).host);
  } catch {
    return false;
  }
};

// Pages may only load scripts, styles, images and connections from this app itself.
const CSP = "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function json(res: ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
  res.end(s);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new HttpError(400, 'Body must be a JSON object');
}

const str = (v: unknown, field: string, max = 100_000) => {
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be a string`);
  if (v.length > max) throw new HttpError(400, `${field} is too long`);
  return v;
};

type SseSend = (event: string, data: unknown) => void;

function openSse(res: ServerResponse): SseSend {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  return (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

const memoryText = (v: unknown, field = 'content') => {
  const t = str(v, field, 2000).trim();
  if (!t) throw new HttpError(400, `${field} is empty`);
  if (t.length > 300) throw new HttpError(400, `${field} is too long (300 characters at most)`);
  return t;
};

export function createApp({ store, bridge, webDist, extract, extractDelayMs, notify }: AppDeps): Server & {
  warmAgent: (a: Agent) => void;
  scheduler?: MemoryScheduler;
  jobs: Jobs;
} {
  const running = new Set<string>();

  // Pages listening for memory news (notes that arrive after a reply, Memory page refreshes).
  const listeners = new Set<SseSend>();
  const broadcast: SseSend = (event, data) => {
    for (const send of listeners) send(event, data);
  };

  const scheduler = extract
    ? new MemoryScheduler({
        store,
        extract,
        delayMs: extractDelayMs,
        isBusy: (agentId) => running.has(agentId),
        onChanges: (agentId, messageId, notes) => {
          broadcast('notes', { agentId, messageId, notes });
          broadcast('memory', {});
        },
      })
    : undefined;

  const taskStore = new TaskStore(store);
  const artifactStore = new ArtifactStore(store);

  /** Artifact tools for one chat turn: saved artifacts go to the page now and onto the reply as cards. */
  function artifactTools(agent: Agent, cards: ArtifactCard[], send: SseSend): ArtifactTools {
    const saved = (a: { id: string; title: string }) => {
      const full = artifactStore.getArtifact(a.id)!;
      const i = cards.findIndex((c) => c.id === a.id);
      if (i >= 0) cards[i] = { id: a.id, title: full.title };
      else cards.push({ id: a.id, title: full.title });
      send('artifact-saved', { artifact: full });
      broadcast('artifacts', {});
      return full;
    };
    const missing = (id: string) => `No artifact has the id ${id}. Use list_artifacts to see them.`;
    return {
      async create(title, html) {
        const a = saved(artifactStore.createArtifact({ agentId: agent.id, title, html }));
        return `Created “${a.title}” (id ${a.id}). It’s open next to the chat.`;
      },
      async update(id, html, title) {
        const a = artifactStore.updateArtifact(id, html, title);
        if (!a) return missing(id);
        saved(a);
        return `Updated “${a.title}”. The user can undo this.`;
      },
      async edit(id, oldText, newText) {
        const r = artifactStore.editArtifact(id, oldText, newText);
        if (r === 'not_found') return missing(id);
        if (r === 'missing') return 'Couldn’t find that exact text in the artifact. Read it with read_artifact and try again.';
        if (r === 'ambiguous') return 'That text appears more than once. Include more of the surrounding text so it matches only one place.';
        const a = saved(artifactStore.getArtifact(id)!);
        return `Changed “${a.title}”. The user can undo this.`;
      },
      async read(id) {
        return artifactStore.getArtifact(id)?.html ?? missing(id);
      },
      async list() {
        const all = artifactStore.listArtifacts();
        if (!all.length) return 'No artifacts yet.';
        return all.map((a) => `${a.id}: ${a.title} (changed ${new Date(a.updatedAt).toLocaleString('en-US')})`).join('\n');
      },
    };
  }
  const jobs = new Jobs({ store, tasks: taskStore, bridge, notify: notify ?? (() => {}), emit: (e, d) => broadcast(e, d) });
  // Background jobs start only once this process owns the port (index.ts), so a second copy of
  // maiy that fails to start never touches the first one's tasks or sends duplicate reminders.

  /** Memory tools for one turn of one agent; changes are collected for the reply's notes. */
  const memoryTools = (agent: Agent, collected: MemoryNote[], send: SseSend): MemoryTools => {
    const noted = (note: MemoryNote | undefined) => {
      if (!note) return;
      collected.push(note);
      send('memory', { notes: [note] });
      broadcast('memory', {});
    };
    const clean = (c: string) => c.trim().slice(0, 300);
    return {
      save(category, content) {
        if (!MEMORY_CATEGORIES.includes(category) || !clean(content)) return 'Not saved: give a category and a short sentence.';
        const { memory, note } = store.saveMemory({ category, content: clean(content), agentId: agent.id });
        noted(note);
        return `Saved (id: ${memory.id}).`;
      },
      update(id, content) {
        if (!clean(content)) return 'Not updated: the new text is empty.';
        const r = store.updateMemory(id, clean(content), { agentId: agent.id });
        if (!r) return `No memory with id ${id}.`;
        noted(r.note);
        return 'Updated.';
      },
      forget(id) {
        const note = store.forgetMemory(id, { agentId: agent.id });
        if (!note) return `No memory with id ${id}.`;
        noted(note);
        return 'Forgotten.';
      },
    };
  };

  const noTools: MemoryTools = { save: () => '', update: () => '', forget: () => '' };

  // Incognito: one temporary chat kept only in memory.
  let incognito: Pick<Message, 'role' | 'content'>[] = [];
  // Bumped whenever the incognito chat is thrown away, so a reply still running from it isn't kept.
  let incognitoGen = 0;
  const dropIncognito = () => {
    incognitoGen++;
    bridge.forget(INCOGNITO);
    incognito = [];
  };

  const idleMs = (s: AppSettings) => Math.max(1, s.idleMinutes) * 60_000;

  const getAgentOr404 = (id: string) => {
    const a = store.getAgent(id);
    if (!a) throw new HttpError(404, 'Agent not found');
    return a;
  };

  /** Keep Claude ready for this agent: resume its session, or park a spare if it has none yet. */
  const warmAgent = (agent: Agent) => {
    const s = store.getSettings();
    const thread = store.threadFor(agent.id);
    const memory = { entries: store.listMemories(), tools: noTools };
    if (thread.sdkSessionId) bridge.warm({ conversationId: thread.id, sessionId: thread.sdkSessionId, agent, keepWarm: s.keepWarm, idleMs: idleMs(s), memory });
    else bridge.warmSpare(agent, s.keepWarm);
  };

  /** Used when Claude has lost an agent's session: replay the recent part of the thread as context. */
  function recapPrompt(recent: Pick<Message, 'role' | 'content'>[], text: string) {
    recent = recent.filter((m) => m.content);
    let recap = recent.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n\n');
    if (recap.length > 8000) recap = `…${recap.slice(-8000)}`;
    if (!recap) return text;
    return `(Our earlier conversation could not be restored. Here are the most recent messages for context.)\n\n${recap}\n\n(New message:)\n${text}`;
  }

  async function sendMessage(req: IncomingMessage, res: ServerResponse, agent: Agent) {
    const body = await readBody(req);
    const text = str(body.text, 'text').trim();
    if (!text) throw new HttpError(400, 'text is empty');
    if (running.has(agent.id)) throw new HttpError(409, `${agent.name} is still answering`);
    const open = typeof body.openArtifactId === 'string' ? artifactStore.getArtifact(body.openArtifactId) : undefined;
    running.add(agent.id);
    try {
      await streamTurn(res, agent, text, open && { id: open.id, title: open.title });
    } finally {
      running.delete(agent.id);
    }
  }

  async function streamTurn(res: ServerResponse, agent: Agent, text: string, open?: ArtifactCard) {
    const thread = store.threadFor(agent.id);
    const settings = store.getSettings();
    const userMsg = store.addMessage({ conversationId: thread.id, role: 'user', content: text });
    const send = openSse(res);
    send('start', { userMessage: userMsg });
    const notes: MemoryNote[] = [];
    const cards: ArtifactCard[] = [];

    try {
      const turn = {
        conversationId: thread.id,
        agent,
        keepWarm: settings.keepWarm,
        idleMs: idleMs(settings),
        memory: { entries: store.listMemories(), tools: memoryTools(agent, notes, send) },
        tasks: jobs.toolsFor(agent),
        artifacts: artifactTools(agent, cards, send),
      };
      const onEvent = (e: TurnEvent) => send(e.type, e);
      const posted = jobs.takePosted(agent.id);
      const openLine = open ? `(The user has the artifact “${open.title}” (id ${open.id}) open next to the chat.)` : '';
      const prompt = [posted, openLine, text].filter(Boolean).join('\n\n');
      let result = await bridge.runTurn({ ...turn, sessionId: thread.sdkSessionId, prompt }, onEvent);
      if (result.error?.code === 'session_missing') {
        store.setSessionId(thread.id, null);
        const recent = store.pageMessages(thread.id, { limit: 21 }).messages.filter((m) => m.id !== userMsg.id);
        turn.memory.entries = store.listMemories();
        result = await bridge.runTurn({ ...turn, sessionId: null, prompt: recapPrompt(recent, text) }, onEvent);
      }
      if (result.sessionId && result.sessionId !== store.getConversation(thread.id)?.sdkSessionId) store.setSessionId(thread.id, result.sessionId);
      const assistant =
        result.text || result.error || cards.length
          ? store.addMessage({
              conversationId: thread.id,
              role: 'assistant',
              content: result.text,
              tools: result.tools,
              artifacts: cards,
              error: result.error && result.error.code !== 'interrupted' ? result.error.message : null,
            })
          : null;
      if (assistant && notes.length) {
        store.attachChanges(notes.map((n) => n.id), assistant.id);
        assistant.memory = notes;
      }
      if (result.error) send('error', result.error);
      send('done', { message: assistant, timing: result.timing });
    } catch (e) {
      send('error', { code: 'unknown', message: (e as Error).message });
    } finally {
      res.end();
      scheduler?.touch(agent.id);
    }
  }

  /** A chat that never reads or writes memory and is never stored. */
  async function incognitoTurn(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const text = str(body.text, 'text').trim();
    if (!text) throw new HttpError(400, 'text is empty');
    if (running.has(INCOGNITO)) throw new HttpError(409, 'Still answering');
    // The page says when it starts a new incognito chat (also after a reload): forget any old one.
    if (body.fresh === true) dropIncognito();
    const gen = incognitoGen;
    running.add(INCOGNITO);
    const general = store.getAgent(GENERAL_AGENT_ID)!;
    const settings = store.getSettings();
    const now = Date.now();
    const fake = (role: Message['role'], content: string, extra: Partial<Message> = {}): Message => ({
      id: `incognito-${role}-${now}-${Math.random().toString(36).slice(2)}`,
      conversationId: INCOGNITO,
      role,
      content,
      tools: [],
      error: null,
      createdAt: Date.now(),
      memory: [],
      artifacts: [],
      ...extra,
    }) as Message;
    const send = openSse(res);
    send('start', { userMessage: fake('user', text) });
    try {
      // Claude keeps no copy, so if its process was unloaded, replay this chat.
      const prompt = bridge.hasLive(INCOGNITO) || !incognito.length ? text : recapPrompt(incognito.slice(-20), text);
      const turnReq: TurnRequest = {
        conversationId: INCOGNITO,
        sessionId: null,
        agent: general,
        prompt,
        keepWarm: false,
        idleMs: idleMs(settings),
        ephemeral: true,
      };
      const result = await bridge.runTurn(turnReq, (e) => send(e.type, e));
      if (gen === incognitoGen) {
        incognito.push({ role: 'user', content: text });
        if (result.text) incognito.push({ role: 'assistant', content: result.text });
      } else bridge.forget(INCOGNITO); // left while it was answering
      const reply =
        result.text || result.error
          ? fake('assistant', result.text, { tools: result.tools, error: result.error && result.error.code !== 'interrupted' ? result.error.message : null })
          : null;
      if (result.error) send('error', result.error);
      send('done', { message: reply, timing: result.timing });
    } catch (e) {
      send('error', { code: 'unknown', message: (e as Error).message });
    } finally {
      running.delete(INCOGNITO);
      res.end();
    }
  }

  function agentInput(b: Record<string, unknown>, isGeneral: boolean) {
    const patch: Parameters<Store['updateAgent']>[1] = {};
    if (b.name !== undefined) {
      patch.name = str(b.name, 'name', 100).trim();
      if (!patch.name) throw new HttpError(400, 'Give the agent a name');
    }
    if (b.icon !== undefined) patch.icon = str(b.icon, 'icon', 16).trim() || '✦';
    if (b.instructions !== undefined) patch.instructions = str(b.instructions, 'instructions', 20_000);
    if (b.personality !== undefined) patch.personality = str(b.personality, 'personality', 5_000);
    if (b.model !== undefined) {
      patch.model = str(b.model, 'model', 100);
      if (!MODELS.some((m) => m.id === patch.model)) throw new HttpError(400, 'Unknown model');
    }
    if (b.effort !== undefined) {
      if (!EFFORTS.includes(b.effort as never)) throw new HttpError(400, 'Invalid effort');
      patch.effort = b.effort as (typeof EFFORTS)[number];
    }
    if (b.allowedTools !== undefined) {
      if (!Array.isArray(b.allowedTools) || b.allowedTools.some((t) => !ALL_ABILITIES.includes(t as string))) {
        throw new HttpError(400, `allowedTools can only include ${ALL_ABILITIES.join(', ')}`);
      }
      // General can do everything; other agents keep the abilities they're given, in a stable order.
      patch.allowedTools = isGeneral ? [...ALL_ABILITIES] : ALL_ABILITIES.filter((t) => (b.allowedTools as string[]).includes(t));
    }
    return patch;
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const parts = path.split('/').filter(Boolean); // ['api', 'conversations', id, ...]

    // Block requests from other websites (CSRF / DNS rebinding): only same-machine pages may use the app.
    if (!LOCAL_HOSTS.test(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');
    const origin = req.headers.origin;
    if (origin && !isLocalOrigin(origin)) throw new HttpError(403, 'Forbidden origin');

    if (path === '/artifact-frame' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'content-security-policy': frameCsp(`http://${req.headers.host}`), // host was checked above
        'x-content-type-options': 'nosniff',
        'x-dns-prefetch-control': 'off',
      });
      res.end(FRAME_HTML);
      return;
    }
    if (parts[0] !== 'api') return serveStatic(res, path);
    if (method !== 'GET' && method !== 'DELETE' && !(req.headers['content-type'] ?? '').includes('application/json') && req.headers['content-length'] !== '0') {
      throw new HttpError(415, 'Use application/json');
    }

    const [, resource, id, sub] = parts;

    if (resource === 'status' && method === 'GET') {
      return json(res, 200, { auth: await bridge.status(url.searchParams.get('refresh') === '1'), ...bridge.stats() });
    }
    if (resource === 'metrics' && method === 'GET') {
      const m = process.memoryUsage();
      return json(res, 200, { rssMb: +(m.rss / 1048576).toFixed(1), heapMb: +(m.heapUsed / 1048576).toFixed(1), uptimeS: Math.round(process.uptime()), ...bridge.stats() });
    }
    if (resource === 'meta' && method === 'GET') return json(res, 200, { models: MODELS, efforts: EFFORTS });

    if (resource === 'settings') {
      if (method === 'GET') return json(res, 200, store.getSettings());
      if (method === 'PATCH') {
        const b = await readBody(req);
        const patch: Partial<AppSettings> = {};
        if (b.keepWarm !== undefined) patch.keepWarm = Boolean(b.keepWarm);
        if (b.idleMinutes !== undefined) {
          const n = Number(b.idleMinutes);
          if (!Number.isFinite(n) || n < 1 || n > 120) throw new HttpError(400, 'idleMinutes must be 1–120');
          patch.idleMinutes = Math.round(n);
        }
        if (b.theme !== undefined) {
          if (!['system', 'light', 'dark'].includes(b.theme as string)) throw new HttpError(400, 'Invalid theme');
          patch.theme = b.theme as AppSettings['theme'];
        }
        if (b.briefs !== undefined) {
          const v = b.briefs as Record<string, unknown> | null;
          const time = (t: unknown) => t === null || (typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
          if (!v || typeof v !== 'object' || !time(v.morning) || !time(v.evening)) {
            throw new HttpError(400, 'briefs must be { morning, evening }, each "HH:MM" or null');
          }
          patch.briefs = { morning: v.morning as string | null, evening: v.evening as string | null };
        }
        if (b.nudges !== undefined) {
          if (typeof b.nudges !== 'boolean') throw new HttpError(400, 'nudges must be true or false');
          patch.nudges = b.nudges;
        }
        const s = store.updateSettings(patch);
        if (!s.keepWarm) for (const a of store.listAgents()) bridge.warmSpare(a, false);
        else if (patch.keepWarm) for (const a of store.listAgents()) warmAgent(a);
        return json(res, 200, s);
      }
    }

    if (resource === 'events' && method === 'GET') {
      const send = openSse(res);
      listeners.add(send);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      ping.unref();
      req.on('close', () => {
        clearInterval(ping);
        listeners.delete(send);
      });
      send('hello', {});
      return;
    }

    if (resource === 'memory') {
      if (!id) {
        if (method === 'GET') return json(res, 200, store.listMemories());
        if (method === 'DELETE') {
          store.forgetEverything();
          broadcast('memory', {});
          res.writeHead(204).end();
          return;
        }
      } else if (id === 'changes' && sub && parts[4] === 'undo' && method === 'POST') {
        const undone = store.undoChange(sub);
        if (!undone) throw new HttpError(404, 'Not found');
        if (undone === 'changed') throw new HttpError(409, 'This memory was changed since. Edit it on the Memory page instead.');
        broadcast('memory', {});
        return json(res, 200, { note: store.getNote(sub) });
      } else {
        if (!store.getMemory(id)) throw new HttpError(404, 'Memory not found');
        if (method === 'PATCH') {
          const b = await readBody(req);
          const r = store.updateMemory(id, memoryText(b.content), { record: false });
          broadcast('memory', {});
          return json(res, 200, r!.memory);
        }
        if (method === 'DELETE') {
          store.deleteMemory(id);
          broadcast('memory', {});
          res.writeHead(204).end();
          return;
        }
      }
    }

    if (resource === 'artifacts') {
      if (!id && method === 'GET') return json(res, 200, artifactStore.listArtifacts());
      if (id) {
        const a = artifactStore.getArtifact(id);
        if (!a) throw new HttpError(404, 'Artifact not found');
        if (!sub && method === 'GET') return json(res, 200, a);
        if (!sub && method === 'DELETE') {
          artifactStore.deleteArtifact(id);
          broadcast('artifacts', { deleted: id });
          res.writeHead(204).end();
          return;
        }
        if (sub === 'revert' && method === 'POST') {
          if (!artifactStore.revertArtifact(id)) throw new HttpError(409, 'There is no earlier version to go back to.');
          broadcast('artifacts', {});
          return json(res, 200, artifactStore.getArtifact(id));
        }
        if (sub === 'data' && method === 'POST') {
          const b = await readBody(req);
          const key = b.key;
          const needKey = () => {
            if (typeof key !== 'string' || !key) throw new HttpError(400, 'key must be a non-empty string');
            return key;
          };
          try {
            if (b.op === 'get') return json(res, 200, { value: artifactStore.getData(id, needKey()) });
            if (b.op === 'all') return json(res, 200, { value: artifactStore.allData(id) });
            if (b.op === 'remove') {
              artifactStore.removeData(id, needKey());
              return json(res, 200, { value: null });
            }
            if (b.op === 'set') {
              artifactStore.setData(id, needKey(), b.value);
              return json(res, 200, { value: null });
            }
          } catch (e) {
            if (e instanceof HttpError) throw e;
            throw new HttpError(400, (e as Error).message);
          }
          throw new HttpError(400, 'op must be get, set, remove or all');
        }
      }
    }

    if (resource === 'tasks') {
      if (!id && method === 'GET') return json(res, 200, { tasks: taskStore.listTasks(50), schedules: taskStore.listSchedules(), paused: jobs.paused });
      if (!id && method === 'POST') {
        const b = await readBody(req);
        const agent = getAgentOr404(str(b.agentId, 'agentId', 100));
        const prompt = str(b.prompt, 'prompt', 20_000).trim();
        if (!prompt) throw new HttpError(400, 'prompt is empty');
        const title = (b.title === undefined ? prompt.split('\n')[0] : str(b.title, 'title', 200)).trim().slice(0, 80) || 'Task';
        return json(res, 201, jobs.startTask(agent.id, title, prompt, 'user'));
      }
      if (id) {
        const task = taskStore.getTask(id);
        if (!task) throw new HttpError(404, 'Task not found');
        if (!sub && method === 'GET') return json(res, 200, task);
        if (sub === 'stop' && method === 'POST') return json(res, 200, { stopped: jobs.stopTask(id) });
      }
    }

    if (resource === 'schedules' && id && method === 'DELETE') {
      if (!taskStore.deleteSchedule(id)) throw new HttpError(404, 'Schedule not found');
      broadcast('schedules', null);
      res.writeHead(204).end();
      return;
    }

    if (resource === 'journal' && !id && method === 'GET') return json(res, 200, taskStore.listJournal(60));

    if (resource === 'incognito') {
      if (id === 'messages' && method === 'POST') return incognitoTurn(req, res);
      if (id === 'stop' && method === 'POST') return json(res, 200, { stopped: await bridge.interrupt(INCOGNITO) });
      if (!id && method === 'DELETE') {
        dropIncognito();
        res.writeHead(204).end();
        return;
      }
    }

    if (resource === 'agents') {
      if (!id) {
        if (method === 'POST') {
          const b = await readBody(req);
          if (b.name === undefined) throw new HttpError(400, 'Give the agent a name');
          const input = agentInput(b, false);
          const agent = store.createAgent({
            name: input.name!,
            icon: input.icon ?? '✦',
            instructions: input.instructions ?? '',
            personality: input.personality ?? '',
            allowedTools: input.allowedTools ?? [...WEB_ABILITIES],
            model: input.model ?? store.getAgent(GENERAL_AGENT_ID)!.model,
            effort: input.effort ?? 'low',
          });
          return json(res, 201, agent);
        }
        if (method === 'GET') {
          return json(
            res,
            200,
            store.listAgents().map((a) => {
              const last = store.pageMessages(store.threadFor(a.id).id, { limit: 1 }).messages[0];
              return { ...a, lastMessage: last ? { role: last.role, content: last.content.slice(0, 200), createdAt: last.createdAt } : null };
            }),
          );
        }
      } else {
        const agent = getAgentOr404(id);
        if (!sub && method === 'PATCH') {
          const b = await readBody(req);
          return json(res, 200, store.updateAgent(id, agentInput(b, agent.id === GENERAL_AGENT_ID)));
        }
        if (!sub && method === 'DELETE') {
          if (agent.id === GENERAL_AGENT_ID) throw new HttpError(400, 'General can’t be deleted');
          if (running.has(agent.id)) throw new HttpError(409, `${agent.name} is still answering`);
          bridge.forget(store.threadFor(agent.id).id);
          scheduler?.cancel(agent.id);
          store.deleteAgent(agent.id);
          res.writeHead(204).end();
          return;
        }
        if (sub === 'messages') {
          const thread = store.threadFor(agent.id);
          if (method === 'GET') {
            const limit = Number(url.searchParams.get('limit') ?? 50);
            return json(res, 200, store.pageMessages(thread.id, { limit: Number.isFinite(limit) ? limit : 50, before: url.searchParams.get('before') ?? undefined }));
          }
          if (method === 'POST') return sendMessage(req, res, agent);
          if (method === 'DELETE') {
            if (running.has(agent.id)) throw new HttpError(409, `${agent.name} is still answering`);
            bridge.forget(thread.id);
            store.clearThread(agent.id);
            warmAgent(agent);
            res.writeHead(204).end();
            return;
          }
        }
        if (sub === 'stop' && method === 'POST') return json(res, 200, { stopped: await bridge.interrupt(store.threadFor(agent.id).id) });
        if (sub === 'warm' && method === 'POST') {
          warmAgent(agent);
          return json(res, 200, { ok: true });
        }
      }
    }

    throw new HttpError(404, 'Not found');
  }

  async function serveStatic(res: ServerResponse, path: string) {
    if (!webDist) throw new HttpError(404, 'Not found');
    const distDir = resolve(fileURLToPath(webDist));
    let rel: string;
    try {
      rel = decodeURIComponent(path).replace(/^\/+/, '');
    } catch {
      throw new HttpError(400, 'Bad path');
    }
    // Only plain relative paths inside web/dist: no URLs, drive-style colons, backslashes or NUL bytes.
    if (/[:\\\0]/.test(rel)) throw new HttpError(400, 'Bad path');
    const inDist = (p: string) => {
      const full = resolve(distDir, p);
      if (full !== distDir && !full.startsWith(distDir + sep)) throw new HttpError(400, 'Bad path');
      return full;
    };
    let file: Buffer;
    let ext = extname(rel);
    try {
      file = await readFile(inDist(rel || 'index.html'));
      if (!rel) ext = '.html';
    } catch (e) {
      if (e instanceof HttpError) throw e;
      try {
        file = await readFile(inDist('index.html')); // SPA fallback
        ext = '.html';
      } catch {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('The web UI is not built yet. Run “npm run build” (or use “npm start”, which builds it).');
        return;
      }
    }
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
    });
    res.end(file);
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) json(res, status, { error: (e as Error).message });
      else res.end();
    });
  });
  server.on('close', () => {
    scheduler?.stop();
    jobs.stop();
  });
  return Object.assign(server, { warmAgent, scheduler, jobs });
}
