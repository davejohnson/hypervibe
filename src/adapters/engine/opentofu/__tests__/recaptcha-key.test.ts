import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GoogleAuth } from 'google-auth-library';
import { expect, it, vi } from 'vitest';
import '../../../../application/providers.js';
import { createCommandRegistry } from '../../../../application/commands.js';
import { createCommandContext } from '../../../../application/context.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import * as configuration from '../../../providers/gcp/tofu/recaptcha-key.js';
import { ensureEngineBinary } from '../install.js';
import * as runner from '../runner.js';
import { stubFastTestEncryption } from './live-engine.fixture.js';

it('connects a non-Google app and uses the pinned provider to create, adopt and edit keys through reviewed plans', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hv-key-contract-'));
  const googleProject = 'fixture-google', number = '123456789012';
  const adoptedId = 'adopted_site_key', newId = 'generated_site_key';
  const keyName = (id: string) => `projects/${number}/keys/${id}`;
  const createTime = '2026-01-02T15:01:02Z';
  const adopted = { name: keyName(adoptedId), displayName: 'Existing website', createTime,
    labels: { existing: 'keep' }, webSettings: { integrationType: 'SCORE', allowAmpTraffic: true, allowedDomains: ['old.example.org'] } };
  const keys = new Map<string, Record<string, unknown>>([[adoptedId, adopted]]);
  const writes: string[] = [];
  let mayCreate = false;
  let deniedCreates = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const reply = (body: unknown, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const resource = /^\/v1\/projects\/([^/]+)\/keys(?:\/([^/]+))?$/.exec(url.pathname);
    if (!resource || ![googleProject, number].includes(resource[1]!)) return reply({ error: { code: 404 } }, 404);
    const id = resource[2];
    if (req.method === 'GET' && !id) return reply({ keys: [...keys.values()] });
    if (req.method === 'GET' && id && keys.has(id)) return reply(keys.get(id));
    const creating = req.method === 'POST' && !id && !keys.has(newId);
    if (creating && !mayCreate) {
      deniedCreates++;
      const permission = 'recaptchaenterprise.keys.create';
      return reply({ error: { code: 403, status: 'PERMISSION_DENIED',
        message: `Permission '${permission}' denied on resource 'projects/${googleProject}'.`,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain: 'googleapis.com', reason: 'IAM_PERMISSION_DENIED',
          metadata: { permission, resource: 'projects/' + googleProject } }] } }, 403);
    }
    if (!creating && !(req.method === 'PATCH' && id && keys.has(id))) return reply({ error: { code: 404 } }, 404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const changedId = creating ? newId : id!;
    const saved = { ...keys.get(changedId), ...JSON.parse(body), name: keyName(changedId), createTime };
    keys.set(changedId, saved);
    writes.push(req.method!);
    return reply(saved);
  });

  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const binary = await ensureEngineBinary();
    if (!binary.ok) throw new Error(binary.error);
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    vi.stubEnv('HYPERVIBE_TOFU_BINARY', binary.binary);
    vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockResolvedValue('synthetic-control-plane-token');
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname === '/v3/projects/' + googleProject) {
        return Promise.resolve(Response.json({ name: 'projects/' + number, projectId: googleProject, state: 'ACTIVE' }));
      }
      if (url.hostname === 'recaptchaenterprise.googleapis.com' && (init?.method ?? 'GET') === 'GET') {
        return realFetch(endpoint + url.pathname + url.search, init);
      }
      throw new Error('Unexpected request in local Google fixture');
    });
    const realConfiguration = configuration.recaptchaConfiguration;
    stubFastTestEncryption();
    vi.spyOn(configuration, 'recaptchaConfiguration').mockImplementation(intent => {
      const config = realConfiguration(intent);
      const file = config.files['key.tf.json'] as { provider: { google: Record<string, unknown>[] } };
      file.provider.google[0]!.recaptcha_enterprise_custom_endpoint = endpoint + '/v1/';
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
    const commands = createCommandRegistry(ctx);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await commands.execute(name, { project: app.name, ...args });
      expect(result.ok, JSON.stringify(result.error)).toBe(true);
      return result.data as { planId: string; confirmActions: string[]; applied?: boolean; receipts?: { status: string; message: string }[] };
    };
    const delegated = { ownership: 'delegated', environments: ['blue', 'daily'], principal: 'google' };
    const environment = (domain: string, existingKey?: string) => ({
      hosting: { provider: 'aws' }, services: { web: {} }, recaptcha: {
        googleProjectId: googleProject, allowedDomains: [domain], siteKeySlot: 'SITE_KEY', legacySecretSlot: 'SERVER_KEY', existingKey
      }
    });
    await call('hv_spec', { spec: { gitRemoteUrl: app.gitRemoteUrl, secrets: { SITE_KEY: delegated, SERVER_KEY: delegated },
      environments: { blue: environment('blue.example.org'), daily: environment('daily.example.org', keyName(adoptedId)) } } });
    await call('hv_connections', { environment: 'blue', provider: 'google-recaptcha', action: 'add' });
    const plan = (env: string) => call('hv_plan', { env, scope: 'recaptcha' });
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
    expect(deniedCreates).toBe(1);
    expect(keys.has(newId)).toBe(false);
    mayCreate = true;
    await approve('blue');
    expect(keys.get(newId)).toMatchObject({ webSettings: { integrationType: 'SCORE', allowedDomains: ['blue.example.org'] },
      labels: { 'hypervibe-recaptcha-owner': expect.any(String) } });
    expect((keys.get(newId)?.webSettings as Record<string, unknown>).allowAllDomains ?? false).toBe(false);
    expect((await plan('blue')).confirmActions).toEqual([]);
    expect(writes).toEqual(['POST']);

    await approve('daily');
    expect(writes).toEqual(['POST']);
    await approve('daily');
    expect(keys.get(adoptedId)).toMatchObject({ displayName: adopted.displayName, labels: { existing: 'keep', 'hypervibe-recaptcha-owner': expect.any(String) },
      webSettings: { integrationType: 'SCORE', allowAmpTraffic: true, allowedDomains: ['daily.example.org'] } });
    expect((await plan('daily')).confirmActions).toEqual([]);
    expect(writes).toEqual(['POST', 'PATCH']);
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
