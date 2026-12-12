import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { mountLocalTaskRoute, resetLocalTaskHostForTests, startLocalWebServer } from '../local-web-server.js';

function rawRequest(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('shared local web server and task host', () => {
  afterEach(() => resetLocalTaskHostForTests());

  it('multiplexes 127.0.0.1 interactive routes on one loopback server and rejects localhost or foreign hosts', async () => {
    const first = await mountLocalTaskRoute({
      matches: (url) => url.pathname === '/connect/one',
      handle: (ctx) => {
        if (ctx.method === 'POST' && !ctx.isSameOriginPost()) { ctx.sendStatus(403); return; }
        ctx.sendJson({ route: 'one' });
      },
    });
    const second = await mountLocalTaskRoute({
      matches: (url) => url.pathname === '/view/two',
      handle: (ctx) => { ctx.sendJson({ route: 'two' }); },
    });
    try {
      expect(second.port).toBe(first.port);
      expect((await rawRequest(first.port, '/connect/one', { host: `127.0.0.1:${first.port}` })).status).toBe(200);
      expect((await rawRequest(first.port, '/view/two', { host: `127.0.0.1:${first.port}` })).status).toBe(200);
      expect((await rawRequest(first.port, '/connect/one', { host: `localhost:${first.port}` })).status).toBe(421);
      expect((await rawRequest(first.port, '/connect/one', { host: `127.0.0.1:${first.port}`, origin: `http://localhost:${first.port}` }, 'POST')).status).toBe(403);
      expect((await rawRequest(first.port, '/connect/one', { host: `evil.test:${first.port}` })).status).toBe(421);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('allows localhost only when explicitly opted in for OAuth callbacks', async () => {
    const server = await startLocalWebServer({
      port: 0,
      allowLocalhost: true,
      handle: (ctx) => { ctx.sendJson({ ok: true }); },
    });
    try {
      expect((await rawRequest(server.port, '/', { host: `localhost:${server.port}` })).status).toBe(200);
      expect((await rawRequest(server.port, '/', { host: `127.0.0.1:${server.port}` })).status).toBe(200);
      expect((await rawRequest(server.port, '/', { host: `evil.test:${server.port}` })).status).toBe(421);
    } finally {
      await server.close();
    }
  });
});
