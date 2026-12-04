import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import '../../../../application/providers.js';
import { createCommandRegistry } from '../../../../application/commands.js';
import { createCommandContext } from '../../../../application/context.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import * as configuration from '../../../providers/cloudflare/tofu/turnstile-widget.js';
import { ensureEngineBinary } from '../install.js';
import * as runner from '../runner.js';

it('uses the pinned Cloudflare provider to create, adopt and edit Turnstile widgets through reviewed plans', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hv-widget-contract-'));
  const account = 'a'.repeat(32), token = 'fixture-cloudflare-token';
  const adoptedId = '0x4AAAAAAAadopted', newId = '0x4AAAAAAAgenerated';
  const secretOf = (id: string) => 'fixture-private-secret-' + id;
  const stamp = '2026-01-02T15:01:02.000000Z';
  const adopted = { sitekey: adoptedId, name: 'Existing website', domains: ['old.example.org'], mode: 'invisible',
    bot_fight_mode: true, clearance_level: 'no_clearance', ephemeral_id: false, offlabel: false, region: 'world', created_on: stamp, modified_on: stamp };
  const widgets = new Map<string, Record<string, unknown>>([[adoptedId, adopted]]);
  const writes: string[] = [];
  let mayCreate = false, loseAnswer = false;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const reply = (result: unknown, code = 200, extra: Record<string, unknown> = {}) => res.writeHead(code, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ success: code < 400, errors: code < 400 ? [] : [{ code: 10000, message: 'Authentication error' }], messages: [], result, ...extra }));
    const resource = /^\/client\/v4\/accounts\/([^/]+)\/challenges\/widgets(?:\/([^/]+))?$/.exec(url.pathname);
    if (!resource || resource[1] !== account || req.headers.authorization !== 'Bearer ' + token) return reply(null, 403);
    const id = resource[2];
    // Cloudflare's list leaves the secret out; a single widget carries it.
    if (req.method === 'GET' && !id) return reply([...widgets.values()], 200, { result_info: { page: 1, per_page: 100, count: widgets.size, total_count: widgets.size, total_pages: 1 } });
    if (req.method === 'GET' && id && widgets.has(id)) return reply({ ...widgets.get(id), secret: secretOf(id) });
    const creating = req.method === 'POST' && !id && !widgets.has(newId);
    if (creating && !mayCreate) return reply(null, 403);
    if (!creating && !(req.method === 'PUT' && id && widgets.has(id))) return reply(null, 404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const changedId = creating ? newId : id!;
    const defaults = { bot_fight_mode: false, clearance_level: 'no_clearance', ephemeral_id: false, offlabel: false, region: 'world', created_on: stamp };
    const saved = { ...defaults, ...widgets.get(changedId), ...JSON.parse(body), sitekey: changedId, modified_on: new Date().toISOString() };
    widgets.set(changedId, saved);
    writes.push(req.method!);
    // The widget now exists, but the caller never learns its site key.
    if (creating && loseAnswer) return res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"success":false,"errors":[],"messages":[],"result":null}');
    return reply({ ...saved, secret: secretOf(changedId) });
  });

  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const binary = await ensureEngineBinary();
    if (!binary.ok) throw new Error(binary.error);
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    vi.stubEnv('HYPERVIBE_TOFU_BINARY', binary.binary);
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.cloudflare.com' && (init?.method ?? 'GET') === 'GET') {
        return realFetch(endpoint + url.pathname + url.search, { ...init, redirect: 'follow' });
      }
      throw new Error('Unexpected request in local Cloudflare fixture');
    });
    const realConfiguration = configuration.turnstileConfiguration;
    vi.spyOn(configuration, 'turnstileConfiguration').mockImplementation(intent => {
      const config = realConfiguration(intent);
      const file = config.files['widget.tf.json'] as { provider: { cloudflare: Record<string, unknown>[] } };
      file.provider.cloudflare[0]!.base_url = endpoint + '/client/v4';
      return config;
    });
    // Local runs may use a provider mirror. The production runner isolates the child environment.
    const mirror = process.env.TF_CLI_CONFIG_FILE;
    const realRun = runner.runTofu;
    if (mirror) vi.spyOn(runner, 'runTofu').mockImplementation((cmd, opts) =>
      realRun(cmd, { ...opts, env: { ...opts.env, TF_CLI_CONFIG_FILE: mirror } }));

    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(dir, 'state.db')).migrate();
    const ctx = createCommandContext();
    const app = ctx.repos.projects.create({ name: 'website', gitRemoteUrl: 'https://github.com/example/website.git', defaultPlatform: 'aws' });
    for (const scope of ['blue.example.org', 'daily.example.org']) {
      const connection = ctx.repos.connections.create({ provider: 'cloudflare', scope, credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: token }) });
      ctx.repos.connections.updateStatus(connection.id, 'verified');
    }
    const commands = createCommandRegistry(ctx);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await commands.execute(name, { project: app.name, ...args });
      // A widget's secret is in the provider's answers and private state. It never reaches a command result.
      expect(JSON.stringify(result)).not.toContain('fixture-private-secret');
      expect(JSON.stringify(result)).not.toContain(token);
      expect(result.ok, JSON.stringify(result.error)).toBe(true);
      return result.data as { planId: string; confirmActions: string[]; applied?: boolean; receipts?: { status: string; message: string }[] };
    };
    const delegated = { ownership: 'delegated', environments: ['blue', 'daily'], principal: 'cloudflare' };
    const environment = (domain: string, existingWidget?: string) => ({
      hosting: { provider: 'aws' }, services: { web: {} }, turnstile: {
        cloudflareAccountId: account, allowedDomains: [domain], siteKeySlot: 'SITE_KEY', secretKeySlot: 'SERVER_KEY', existingWidget,
      },
    });
    await call('hv_spec', { spec: { gitRemoteUrl: app.gitRemoteUrl, secrets: { SITE_KEY: delegated, SERVER_KEY: delegated },
      environments: { blue: environment('blue.example.org'), daily: environment('daily.example.org', adoptedId) } } });
    const plan = (env: string) => call('hv_plan', { env, scope: 'turnstile' });
    const approve = async (env: string) => {
      const reviewed = await plan(env);
      expect(reviewed.confirmActions).toHaveLength(1);
      const receipt = await call('hv_apply', { planId: reviewed.planId, confirmActions: reviewed.confirmActions });
      expect(receipt.applied, JSON.stringify(receipt.receipts)).toBe(true);
    };

    const review = await plan('blue');
    const unapproved = await call('hv_apply', { planId: review.planId, confirmActions: [] });
    expect(unapproved.receipts?.[0]?.status).toBe('skipped_requires_confirm');
    expect(writes).toEqual([]);
    const denied = await plan('blue');
    const refused = await commands.execute('hv_apply', { project: app.name, planId: denied.planId, confirmActions: denied.confirmActions });
    expect(refused.ok && (refused.data as { applied?: boolean }).applied).toBeFalsy();
    expect(widgets.has(newId)).toBe(false);
    // Cloudflare refused the request itself, so no widget exists and the same create can be reviewed again.
    mayCreate = true; loseAnswer = true;
    const lost = await plan('blue');
    expect(lost.confirmActions).toHaveLength(1);
    const unknown = await commands.execute('hv_apply', { project: app.name, planId: lost.planId, confirmActions: lost.confirmActions });
    expect(unknown.ok && (unknown.data as { applied?: boolean }).applied).toBeFalsy();
    expect(JSON.stringify(unknown)).not.toContain('fixture-private-secret');
    expect(widgets.has(newId)).toBe(true);
    // The answer was lost, so the widget may exist. Hypervibe never creates a second one: it asks for the first by site key.
    loseAnswer = false;
    const recover = await commands.execute('hv_plan', { project: app.name, env: 'blue', scope: 'turnstile' });
    expect(recover.error?.message).toContain('set existingWidget to its site key');
    expect(recover.error?.message).toContain(String(widgets.get(newId)!.name));
    await call('hv_spec', { spec: { environments: { blue: { turnstile: { existingWidget: newId } } } } });
    await approve('blue');
    expect(widgets.get(newId)).toMatchObject({ name: expect.stringMatching(/^Hypervibe blue [a-f0-9]{24}$/), domains: ['blue.example.org'], mode: 'managed' });
    expect((await plan('blue')).confirmActions).toEqual([]);
    expect(writes).toEqual(['POST']);

    // Adoption imports in place; a second reviewed step then applies this environment's settings.
    await approve('daily');
    expect(writes).toEqual(['POST']);
    expect(widgets.get(adoptedId)).toMatchObject({ name: 'Existing website', mode: 'invisible' });
    await approve('daily');
    expect(widgets.get(adoptedId)).toMatchObject({ name: expect.stringMatching(/^Hypervibe daily [a-f0-9]{24}$/), domains: ['daily.example.org'],
      mode: 'managed', bot_fight_mode: true, region: 'world' });
    expect((await plan('daily')).confirmActions).toEqual([]);
    expect(writes).toEqual(['POST', 'PUT']);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    SqliteAdapter.resetInstance();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 300_000);
