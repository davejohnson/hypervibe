import fs from 'node:fs';
import http from 'http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createPluginConnectContext, getPluginConnectHandler } from '../../plugin/index.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';

function request(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; policy: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ hostname: '127.0.0.1', port: target.port, path: target.pathname, method: options.method ?? 'GET',
      headers: { host: target.host, ...(options.headers ?? {}) } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, policy: String(res.headers['content-security-policy'] ?? '') }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('local Cloudflare connect page (via @hypervibe/plugin-cloudflare)', () => {
  let dir: string;
  let cloudflarePlugin: CloudflarePluginModule;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-local-cf-connect-'));
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(dir, 'state.db')).migrate();
    cloudflarePlugin = await registerCloudflarePluginForTest();
  });

  afterEach(() => {
    unregisterCloudflarePluginForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    SqliteAdapter.resetInstance();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves a deep link, rejects cross-site and rebinding requests, and accepts a pasted token directly', async () => {
    const received: string[] = [];
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockImplementation(async function (this: { credentials?: { apiToken?: string } }) {
      const token = this.credentials?.apiToken ?? '';
      received.push(token);
      return token === 'good-token' ? { success: true } : { success: false, error: 'Invalid token' };
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue({
      id: 'a'.repeat(32),
      name: 'example.com',
      status: 'active',
      paused: false,
      type: 'full',
      name_servers: ['ns1.cloudflare.com'],
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'listRecords').mockResolvedValue([]);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'observeMaintenanceEdge').mockResolvedValue({
      state: 'inactive',
      hostname: 'app.example.com',
      markerVerified: false,
    });

    const ctx = createCommandContext();
    const entry = getPluginConnectHandler('cloudflare')!;
    expect(entry?.provider.connect).toBeTypeOf('function');

    let opened = '';
    const pending = entry.provider.connect!(
      createPluginConnectContext(ctx, entry.pluginName, entry.allowedProviders),
      {
        scope: 'app.example.com',
        waitMs: 10_000,
        openBrowser: (url) => { opened = url; },
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const url = new URL(opened);
    const nonce = url.pathname.split('/').pop()!;

    const pageResponse = await request(opened);
    expect(pageResponse.status).toBe(200);
    expect(pageResponse.body).toContain('dash.cloudflare.com/profile/api-tokens');
    expect(pageResponse.body).toContain('name=Hypervibe+DNS+and+domains%3A+app.example.com');
    expect(pageResponse.body).toContain('example.com');
    expect(pageResponse.body).toContain('Account Resources');
    expect(pageResponse.body).toContain('Zone Resources');
    expect(pageResponse.body).toContain('Specific zone');
    expect(pageResponse.body).toContain('Single Redirect');
    // The tab icon is inlined, so the page's policy has to allow it.
    expect(pageResponse.body).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,');
    expect(pageResponse.policy).toContain('img-src data:');

    expect((await request(opened, { headers: { host: `evil.test:${url.port}` } })).status).toBe(421);
    expect((await request(`${url.origin}/connect/wrong`)).status).toBe(404);
    const form = (token: string) => new URLSearchParams({ nonce, token }).toString();
    const post = (token: string, origin?: string, site?: string) => request(opened, { method: 'POST', body: form(token),
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(origin ? { origin } : {}), ...(site ? { 'sec-fetch-site': site } : {}) } });
    expect((await post('good-token')).status).toBe(403);
    expect((await post('good-token', 'null', 'cross-site')).status).toBe(403);
    // Browsers send "Origin: null" for the page's own post under some referrer policies.
    const rejected = await post('bad-token', 'null', 'same-origin');
    expect(rejected.status).toBe(400);
    expect(rejected.body).toContain('did not accept');
    const accepted = await post('good-token', url.origin);
    expect(accepted.body).toContain('Cloudflare is connected');

    await expect(pending).resolves.toMatchObject({ status: 'connected', scope: 'example.com' });
    expect(received).toContain('bad-token');
    expect(received).toContain('good-token');
  });
});
