import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { request } from 'node:http';
import { Store } from '../src/db.ts';
import { createApp } from '../src/server.ts';

let server: Server;
let port: number;
let secretPath: string;

// Raw request so the path is sent exactly as written (fetch would normalise it).
function raw(path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    r.on('error', reject);
    r.end();
  });
}

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-static-'));
  const dist = join(root, 'web', 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><p>app</p>');
  writeFileSync(join(dist, 'assets', 'a.js'), 'console.log(1)');
  secretPath = join(root, 'secret.txt');
  writeFileSync(secretPath, 'TOP-SECRET');
  const bridge = { status: async () => ({ signedIn: true }), stats: () => ({ liveSessions: 0, spare: 'none' }), warmSpare() {} } as never;
  server = createApp({ store: new Store(':memory:'), bridge, webDist: pathToFileURL(dist + '/') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

describe('static files', () => {
  it('serves the app and its assets', async () => {
    expect((await raw('/')).body).toContain('app');
    expect((await raw('/assets/a.js')).body).toBe('console.log(1)');
  });

  it('does not read files outside web/dist through a file: URL', async () => {
    const r = await raw('/' + encodeURIComponent(pathToFileURL(secretPath).href));
    expect(r.body).not.toContain('TOP-SECRET');
  });

  it('does not read files outside web/dist through backslashes', async () => {
    const r = await raw('/..%5C..%5Csecret.txt');
    expect(r.body).not.toContain('TOP-SECRET');
  });

  it('rejects pages requested under another host name (DNS rebinding)', async () => {
    expect((await raw('/', { host: 'evil.example:4317' })).status).toBe(403);
  });

  it('sends a Content-Security-Policy that blocks remote images and connections', async () => {
    const csp = String((await raw('/')).headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("connect-src 'self'");
  });
});
