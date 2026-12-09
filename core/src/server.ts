import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentBridge, TurnEvent } from './agent.ts';
import { EFFORTS, MODELS } from './config.ts';
import type { Agent, AppSettings, Store } from './db.ts';

export interface AppDeps {
  store: Store;
  bridge: AgentBridge;
  /** Directory of the built web UI; omitted in tests. */
  webDist?: URL;
}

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

export function createApp({ store, bridge, webDist }: AppDeps): Server & { warmAgent: (a: Agent) => void } {
  const running = new Set<string>();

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
    if (thread.sdkSessionId) bridge.warm({ conversationId: thread.id, sessionId: thread.sdkSessionId, agent, keepWarm: s.keepWarm, idleMs: idleMs(s) });
    else bridge.warmSpare(agent, s.keepWarm);
  };

  /** Used when Claude has lost an agent's session: replay the recent part of the thread as context. */
  function recapPrompt(conversationId: string, text: string, excludeId: string) {
    const recent = store.pageMessages(conversationId, { limit: 21 }).messages.filter((m) => m.id !== excludeId && m.content);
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
    running.add(agent.id);
    try {
      await streamTurn(res, agent, text);
    } finally {
      running.delete(agent.id);
    }
  }

  async function streamTurn(res: ServerResponse, agent: Agent, text: string) {
    const thread = store.threadFor(agent.id);
    const settings = store.getSettings();
    const userMsg = store.addMessage({ conversationId: thread.id, role: 'user', content: text });

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('start', { userMessage: userMsg });

    try {
      const turn = { conversationId: thread.id, agent, keepWarm: settings.keepWarm, idleMs: idleMs(settings) };
      const onEvent = (e: TurnEvent) => send(e.type, e);
      let result = await bridge.runTurn({ ...turn, sessionId: thread.sdkSessionId, prompt: text }, onEvent);
      if (result.error?.code === 'session_missing') {
        store.setSessionId(thread.id, null);
        result = await bridge.runTurn({ ...turn, sessionId: null, prompt: recapPrompt(thread.id, text, userMsg.id) }, onEvent);
      }
      if (result.sessionId && result.sessionId !== store.getConversation(thread.id)?.sdkSessionId) store.setSessionId(thread.id, result.sessionId);
      const assistant =
        result.text || result.error
          ? store.addMessage({
              conversationId: thread.id,
              role: 'assistant',
              content: result.text,
              tools: result.tools,
              error: result.error && result.error.code !== 'interrupted' ? result.error.message : null,
            })
          : null;
      if (result.error) send('error', result.error);
      send('done', { message: assistant, timing: result.timing });
    } catch (e) {
      send('error', { code: 'unknown', message: (e as Error).message });
    } finally {
      res.end();
    }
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
        const s = store.updateSettings(patch);
        if (!s.keepWarm) for (const a of store.listAgents()) bridge.warmSpare(a, false);
        else if (patch.keepWarm) for (const a of store.listAgents()) warmAgent(a);
        return json(res, 200, s);
      }
    }

    if (resource === 'agents') {
      if (!id) {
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
          const patch: Parameters<Store['updateAgent']>[1] = {};
          if (b.name !== undefined) patch.name = str(b.name, 'name', 100).trim() || 'Agent';
          if (b.icon !== undefined) patch.icon = str(b.icon, 'icon', 8);
          if (b.instructions !== undefined) patch.instructions = str(b.instructions, 'instructions', 20_000);
          if (b.model !== undefined) patch.model = str(b.model, 'model', 100);
          if (b.effort !== undefined) {
            if (!EFFORTS.includes(b.effort as never)) throw new HttpError(400, 'Invalid effort');
            patch.effort = b.effort as (typeof EFFORTS)[number];
          }
          return json(res, 200, store.updateAgent(id, patch));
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
  return Object.assign(server, { warmAgent });
}
