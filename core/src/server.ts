import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentBridge, TurnEvent } from './agent.ts';
import { EFFORTS, MODELS } from './config.ts';
import type { AppSettings, Store } from './db.ts';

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

export function createApp({ store, bridge, webDist }: AppDeps): Server {
  const running = new Set<string>();

  const agentFor = (agentId: string) => {
    const a = store.getAgent(agentId);
    if (!a) throw new HttpError(500, 'Conversation agent is missing');
    return a;
  };
  const idleMs = (s: AppSettings) => Math.max(1, s.idleMinutes) * 60_000;

  async function sendMessage(req: IncomingMessage, res: ServerResponse, conversationId: string) {
    const conv = store.getConversation(conversationId);
    if (!conv) throw new HttpError(404, 'Conversation not found');
    const body = await readBody(req);
    const text = str(body.text, 'text').trim();
    if (!text) throw new HttpError(400, 'text is empty');
    if (running.has(conv.id)) throw new HttpError(409, 'Claude is still answering in this conversation');
    running.add(conv.id);
    try {
      await streamTurn(res, conv.id, text);
    } finally {
      running.delete(conv.id);
      // Park a fresh spare for the next new chat.
      const a = store.getAgent(conv.agentId);
      if (a) bridge.warmSpare(a, store.getSettings().keepWarm);
    }
  }

  async function streamTurn(res: ServerResponse, conversationId: string, text: string) {
    const conv = store.getConversation(conversationId);
    if (!conv) throw new HttpError(404, 'Conversation not found');
    const settings = store.getSettings();
    const agent = agentFor(conv.agentId);
    const isFirst = store.listMessages(conv.id).length === 0;
    const userMsg = store.addMessage({ conversationId: conv.id, role: 'user', content: text });
    if (isFirst && conv.title === 'New chat') store.renameConversation(conv.id, text.replace(/\s+/g, ' ').slice(0, 60));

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
    send('start', { userMessage: userMsg, conversation: store.getConversation(conv.id) });

    try {
      const result = await bridge.runTurn(
        { conversationId: conv.id, sessionId: conv.sdkSessionId, agent, prompt: text, keepWarm: settings.keepWarm, idleMs: idleMs(settings) },
        (e: TurnEvent) => send(e.type, e),
      );
      if (result.sessionId && result.sessionId !== conv.sdkSessionId) store.setSessionId(conv.id, result.sessionId);
      const assistant =
        result.text || result.error
          ? store.addMessage({
              conversationId: conv.id,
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
        const general = store.listAgents()[0];
        if (general) bridge.warmSpare(general, s.keepWarm);
        return json(res, 200, s);
      }
    }

    if (resource === 'agents') {
      if (!id && method === 'GET') return json(res, 200, store.listAgents());
      if (id && method === 'PATCH') {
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
        const a = store.updateAgent(id, patch);
        if (!a) throw new HttpError(404, 'Agent not found');
        return json(res, 200, a);
      }
    }

    if (resource === 'conversations') {
      if (!id) {
        if (method === 'GET') return json(res, 200, store.listConversations());
        if (method === 'POST') {
          const b = await readBody(req);
          const conv = store.createConversation({
            title: b.title === undefined ? undefined : str(b.title, 'title', 200),
            agentId: b.agentId === undefined ? undefined : str(b.agentId, 'agentId', 100),
          });
          bridge.warmSpare(agentFor(conv.agentId), store.getSettings().keepWarm);
          return json(res, 201, conv);
        }
      } else {
        const conv = store.getConversation(id);
        if (!conv) throw new HttpError(404, 'Conversation not found');
        if (!sub) {
          if (method === 'GET') return json(res, 200, conv);
          if (method === 'PATCH') {
            const b = await readBody(req);
            return json(res, 200, store.renameConversation(id, str(b.title, 'title', 200)));
          }
          if (method === 'DELETE') {
            bridge.forget(id);
            store.deleteConversation(id);
            res.writeHead(204).end();
            return;
          }
        }
        if (sub === 'messages') {
          if (method === 'GET') return json(res, 200, store.listMessages(id));
          if (method === 'POST') return sendMessage(req, res, id);
        }
        if (sub === 'stop' && method === 'POST') return json(res, 200, { stopped: await bridge.interrupt(id) });
        if (sub === 'warm' && method === 'POST') {
          const s = store.getSettings();
          bridge.warm({ conversationId: id, sessionId: conv.sdkSessionId, agent: agentFor(conv.agentId), keepWarm: s.keepWarm, idleMs: idleMs(s) });
          if (!conv.sdkSessionId) bridge.warmSpare(agentFor(conv.agentId), s.keepWarm);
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

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) json(res, status, { error: (e as Error).message });
      else res.end();
    });
  });
}
