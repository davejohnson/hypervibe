import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../../../test/cloudflare-plugin-fixture.js';
import '../../../../application/providers.js';
import { createCommandRegistry } from '../../../../application/commands.js';
import { createCommandContext } from '../../../../application/context.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import * as configuration from '../../../providers/cloudflare/tofu/turnstile-widget.js';
import { ensureEngineBinary } from '../install.js';
import * as runner from '../runner.js';
import { stubFastTestEncryption } from './live-engine.fixture.js';

afterEach(() => {
  unregisterCloudflarePluginForTest();
});

it('uses the pinned Cloudflare provider to create, adopt and edit Turnstile widgets through reviewed plans', async () => {
  await registerCloudflarePluginForTest();
  const dir = mkdtempSync(path.join(tmpdir(), 'hv-widget-contract-'));
  const account = 'a'.repeat(32), token = 'fixture-cloudflare-token';
  const adoptedId = '0x4AAAAAAAadopted';
  const secretOf = (id: string) => 'fixture-private-secret-' + id;
  const stamp = '2026-01-02T15:01:02.000000Z';
  const adopted = { sitekey: adoptedId, name: 'Existing website', domains: ['old.example.org'], mode: 'invisible',
    bot_fight_mode: true, clearance_level: 'no_clearance', ephemeral_id: false, offlabel: false, region: 'world', created_on: stamp, modified_on: stamp };
  // Another team's widget with an IP hostname must not stop this app's reviews.
  const unrelated = { ...adopted, sitekey: '0x4AAAAAAAunrelated', name: 'Internal tool', domains: ['127.0.0.1'] };
  const widgets = new Map<string, Record<string, unknown>>([[adoptedId, adopted], [unrelated.sitekey, unrelated]]);
  const writes: string[] = [];
  // refuse: Cloudflare rejects the request. lose-first: it makes the widget but the first answer is lost.
  // lose-then-reject: the first answer is lost and the repeated request is turned down, so no site key is ever returned.
  let creates: 'refuse' | 'lose-first' | 'lose-then-reject' | 'rejecting' | 'answer' = 'refuse';
  let createRequests = 0, made = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const reply = (result: unknown, code = 200, extra: Record<string, unknown> = {}) => res.writeHead(code, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ success: code < 400, errors: code < 400 ? [] : [{ code: 10000, message: 'Authentication error' }], messages: [], result, ...extra }));
    const resource = /^\/client\/v4\/accounts\/([^/]+)\/challenges\/widgets(?:\/([^/]+))?$/.exec(url.pathname);
    if (!resource || resource[1] !== account || req.headers.authorization !== 'Bearer ' + token) return reply(null, 403);
    const id = resource[2];
    // Cloudflare's list leaves the secret out; a single widget carries it.
    if (req.method === 'GET' && !id) return reply([...widgets.values()], 200, { result_info: { page: 1, per_page: 100, count: widgets.size, total_count: widgets.size } });
    if (req.method === 'GET' && id && widgets.has(id)) return reply({ ...widgets.get(id), secret: secretOf(id) });
    const creating = req.method === 'POST' && !id;
    if (creating) createRequests++;
    if (creating && creates === 'refuse') return reply(null, 403);
    if (creating && creates === 'rejecting') return reply(null, 400);
    if (!creating && !(req.method === 'PUT' && id && widgets.has(id))) return reply(null, 404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const changedId = creating ? '0x4AAAAAAAmade' + ++made : id!;
    const defaults = { bot_fight_mode: false, clearance_level: 'no_clearance', ephemeral_id: false, offlabel: false, region: 'world', created_on: stamp };
    const saved = { ...defaults, ...widgets.get(changedId), ...JSON.parse(body), sitekey: changedId, modified_on: new Date().toISOString() };
    widgets.set(changedId, saved);
    writes.push(req.method!);
    if (creating && (creates === 'lose-then-reject' || creates === 'lose-first')) {
      creates = creates === 'lose-first' ? 'answer' : 'rejecting';
      return res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"success":false,"errors":[],"messages":[],"result":null}');
    }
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
    stubFastTestEncryption();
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
    for (const scope of ['blue.example.org', 'green.example.org', 'daily.example.org']) {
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
    const delegated = { ownership: 'delegated', environments: ['blue', 'green', 'daily'], principal: 'cloudflare' };
    const environment = (domain: string, existingWidget?: string) => ({
      hosting: { provider: 'aws' }, services: { web: {} }, turnstile: {
        cloudflareAccountId: account, allowedDomains: [domain], siteKeySlot: 'SITE_KEY', secretKeySlot: 'SERVER_KEY', existingWidget,
      },
    });
    await call('hv_spec', { spec: { gitRemoteUrl: app.gitRemoteUrl, secrets: { SITE_KEY: delegated, SERVER_KEY: delegated },
      environments: { blue: environment('blue.example.org'), green: environment('green.example.org'), daily: environment('daily.example.org', adoptedId) } } });
    const plan = (env: string) => call('hv_plan', { env, scope: 'turnstile' });
    const approve = async (env: string) => {
      const reviewed = await plan(env);
      expect(reviewed.confirmActions).toHaveLength(1);
      const receipt = await call('hv_apply', { planId: reviewed.planId, confirmActions: reviewed.confirmActions });
      expect(receipt.applied, JSON.stringify(receipt.receipts)).toBe(true);
    };

    const named = (env: string) => [...widgets.values()].filter(widget => new RegExp(`^Hypervibe ${env} [a-f0-9]{24}$`).test(String(widget.name)));
    const review = await plan('blue');
    const unapproved = await call('hv_apply', { planId: review.planId, confirmActions: [] });
    expect(unapproved.receipts?.[0]?.status).toBe('skipped_requires_confirm');
    expect(createRequests).toBe(0);
    const denied = await plan('blue');
    const refused = await commands.execute('hv_apply', { project: app.name, planId: denied.planId, confirmActions: denied.confirmActions });
    expect(refused.ok && (refused.data as { applied?: boolean }).applied).toBeFalsy();
    expect(createRequests).toBe(1);
    expect(named('blue')).toEqual([]);

    // Cloudflare refused the request itself, so no widget exists and the same create can be reviewed again.
    // This time its first answer is lost. The pinned provider sends the create again, which leaves two widgets.
    creates = 'lose-first';
    const repeated = await plan('blue');
    const created = await call('hv_apply', { planId: repeated.planId, confirmActions: repeated.confirmActions });
    expect(created.applied, JSON.stringify(created.receipts)).toBe(true);
    expect(createRequests).toBe(3);
    expect(named('blue')).toHaveLength(2);
    expect(created.receipts?.[0]?.message).toContain('Cloudflare also lists 1 other widget named "' + String(named('blue')[0]!.name) + '"');
    expect(named('blue')[1]).toMatchObject({ sitekey: '0x4AAAAAAAmade2', domains: ['blue.example.org'], mode: 'managed' });
    expect((await plan('blue')).confirmActions).toEqual([]);

    // No answer carries a site key, so Hypervibe cannot know whether a widget exists. It never creates again: it asks for the widget by site key.
    creates = 'lose-then-reject';
    const lost = await plan('green');
    const unknown = await commands.execute('hv_apply', { project: app.name, planId: lost.planId, confirmActions: lost.confirmActions });
    expect(unknown.ok && (unknown.data as { applied?: boolean }).applied).toBeFalsy();
    expect(JSON.stringify(unknown)).not.toContain('fixture-private-secret');
    const strays = named('green');
    expect(strays).toHaveLength(1);
    creates = 'answer';
    const attempts = createRequests;
    const recover = await commands.execute('hv_plan', { project: app.name, env: 'green', scope: 'turnstile' });
    expect(recover.error?.message).toContain('set existingWidget to its site key');
    expect(recover.error?.message).toContain(String(strays[0]!.name));
    await call('hv_spec', { spec: { environments: { green: { turnstile: { existingWidget: strays[0]!.sitekey } } } } });
    await approve('green');
    expect((await plan('green')).confirmActions).toEqual([]);
    expect(createRequests).toBe(attempts);

    // Adoption imports in place; a second reviewed step then applies this environment's settings.
    const before = writes.length;
    await approve('daily');
    expect(writes).toHaveLength(before);
    expect(widgets.get(adoptedId)).toMatchObject({ name: 'Existing website', mode: 'invisible' });
    await approve('daily');
    expect(widgets.get(adoptedId)).toMatchObject({ name: expect.stringMatching(/^Hypervibe daily [a-f0-9]{24}$/), domains: ['daily.example.org'],
      mode: 'managed', bot_fight_mode: true, region: 'world' });
    expect((await plan('daily')).confirmActions).toEqual([]);
    expect(writes.slice(before)).toEqual(['PUT']);
    expect(widgets.get(unrelated.sitekey)).toEqual(unrelated);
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
