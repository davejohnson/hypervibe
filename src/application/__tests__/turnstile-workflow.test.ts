import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import '../providers.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as tofu from '../engine-shared.js';
import * as secrets from '../engine-secrets.js';
import { hashEnvValue } from '../../domain/ports/observe.port.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { turnstileWidgetName } from '../../domain/spec/turnstile.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import { registerImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { reviewTurnstilePlan, turnstileConfiguration, type TurnstileWidgetIntent } from '../../adapters/providers/cloudflare/tofu/turnstile-widget.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

const project = 'website', account = 'c'.repeat(32), token = 'fixture-cloudflare-token';
const siteKey = '0x4AAAAAAAexample', secret = 'example_private_widget_secret';
const selected = { cloudflareAccountId: account, allowedDomains: ['staging.example.org'], siteKeySlot: 'WIDGET_ID', secretKeySlot: 'SERVER_KEY' };
const fields = { WIDGET_ID: { ownership: 'delegated', principal: 'cloudflare', environments: ['staging'] },
  SERVER_KEY: { ownership: 'delegated', principal: 'cloudflare', environments: ['staging'] } };
const environment = { hosting: { provider: 'aws' }, services: { web: {} }, turnstile: selected };
const widgets = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/challenges/widgets';
const dirs: string[] = [];
let cloudflarePlugin: CloudflarePluginModule;
beforeEach(async () => {
  cloudflarePlugin = await registerCloudflarePluginForTest();
});
afterEach(() => {
  unregisterCloudflarePluginForTest();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function start(prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix)); dirs.push(dir);
  vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
  SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(dir, 'state.db')).migrate();
  const ctx = createCommandContext(), commands = createCommandRegistry(ctx);
  ctx.repos.projects.create({ name: project, gitRemoteUrl: 'https://github.com/example/website.git', defaultPlatform: 'aws' });
  const connect = (scope: string, credentials: Record<string, unknown> = { apiToken: token }, status: 'verified' | 'failed' = 'verified') => {
    const connection = ctx.repos.connections.create({ provider: 'cloudflare', scope, credentialsEncrypted: ctx.secretStore.encryptObject(credentials) });
    ctx.repos.connections.updateStatus(connection.id, status);
  };
  return { ctx, commands, connect };
}
const owner = canonicalJsonSha256(['example/website', 'staging']).slice(0, 48);
const owned = { sitekey: siteKey, name: turnstileWidgetName('staging', owner), domains: selected.allowedDomains, mode: 'managed',
  bot_fight_mode: false, region: 'world', created_on: '2026-01-02T15:01:02Z', modified_on: '2026-01-02T15:01:02Z' };
const listed = (rows: unknown[]) => Response.json({ success: true, result: rows, result_info: { page: 1, total_pages: 1 } });

it.each(['aws', 'cloudrun', 'azure'])('previews retrieval without reading the secret, then privately installs after separate approval on %s', async provider => {
  const { ctx, commands, connect } = start('hv-widget-workflow-');
  const hosted = { ...environment, hosting: { provider } };
  const call = async (name: string, args: Record<string, unknown>) => {
    const out = await commands.execute(name, { project, ...args });
    for (const value of [secret, siteKey, token]) expect(JSON.stringify(out)).not.toContain(value);
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    return out.data as { applied?: boolean; planId: string; confirmActions: string[];
      receipts?: { status: string; data?: { destinationPlanId: string; confirmActions: string[]; changedSlots: string[]; htmlPath?: string } }[] };
  };
  await call('hv_spec', { spec: { gitRemoteUrl: 'https://github.com/example/website.git', environments: { staging: hosted }, secrets: fields } });
  let privateReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (new Headers(init?.headers).get('authorization') !== 'Bearer ' + token) return Response.json({ success: false }, { status: 403 });
    if (url === widgets + '?page=1&per_page=100') return listed([owned]);
    if (url === widgets + '/' + siteKey) { privateReads++; return Response.json({ success: true, result: { ...owned, secret } }); }
    throw new Error('Unexpected fixture request.');
  }));
  vi.spyOn(tofu, 'openTofuEngine').mockResolvedValue({ inspectState: async () => ({ ok: true, present: true, value: siteKey }) } as never);
  const values = new Map<string, string>();
  vi.spyOn(secrets, 'engineSecretStore').mockResolvedValue({ name: provider + ' secret store', observe: async () => 'absent',
    nativeSecretId: key => provider + '/web/staging/' + key,
    inspectValueHash: async key => values.has(key) ? hashEnvValue(values.get(key)!) : null,
    write: async (key, value) => { values.set(key, value); return undefined; } });

  const unconnected = await commands.execute('hv_plan', { project, env: 'staging', scope: 'turnstile-install' });
  expect(unconnected.error?.message).toContain('hv_connections provider="cloudflare" action="connect" scope="staging.example.org"');
  connect('staging.example.org');

  const prepare = await call('hv_plan', { env: 'staging', scope: 'turnstile-install' });
  expect(privateReads).toBe(0);
  const denied = await call('hv_apply', { planId: prepare.planId, confirmActions: [] });
  expect(denied.receipts?.[0]?.status).toBe('skipped_requires_confirm');
  expect(privateReads).toBe(0);
  const prepared = await call('hv_apply', { planId: prepare.planId, confirmActions: prepare.confirmActions });
  expect(prepared.applied, JSON.stringify(prepared)).toBe(true);
  expect(privateReads).toBe(1);
  const destination = prepared.receipts![0]!.data!;
  expect(new Set(destination.changedSlots)).toEqual(new Set(['WIDGET_ID', 'SERVER_KEY']));
  expect(values.size).toBe(0);
  const saved = ctx.repos.runs.findById(destination.destinationPlanId)!;
  const report = readFileSync(destination.htmlPath!, 'utf8');
  for (const value of [siteKey, secret]) {
    expect(JSON.stringify(saved.plan)).not.toContain(value);
    expect(report).not.toContain(value);
  }
  const installed = await call('hv_apply', { planId: destination.destinationPlanId, confirmActions: destination.confirmActions });
  expect(installed.applied, JSON.stringify(installed)).toBe(true);
  expect(values).toEqual(new Map([['WIDGET_ID', siteKey], ['SERVER_KEY', secret]]));
  // The app resolves missing keys through this flow, never by asking the owner to paste them.
  const collected = await secrets.collectOutsideKeys({} as never, { project: { name: project, id: 'local' } as never,
    spec: projectSpecSchema.parse({ version: 1, project, secrets: fields, environments: { staging: hosted } }), environmentName: 'staging',
    keys: ['SERVER_KEY'], openBrowser: () => { throw new Error('No page should open.'); }, store: { name: 'Fixture', observe: async () => 'absent', write: async () => undefined } });
  expect(collected).toMatchObject({ status: 'needs_secrets', message: expect.stringContaining('scope="turnstile-install"') });
});

it('uses only a verified connection for the widget’s own hostname and account, and refuses a widget another environment owns', async () => {
  const { commands, connect } = start('hv-widget-access-');
  const spec = (turnstile: Record<string, unknown>) => commands.execute('hv_spec', { project, spec: { gitRemoteUrl: 'https://github.com/example/website.git',
    environments: { staging: { ...environment, turnstile } }, secrets: fields } });
  expect((await spec(selected)).ok).toBe(true);
  const requests = vi.fn(async () => listed([{ ...owned, name: turnstileWidgetName('staging', 'f'.repeat(48)) }]));
  vi.stubGlobal('fetch', requests);
  vi.spyOn(tofu, 'openTofuEngine').mockResolvedValue({ inspectState: async () => ({ ok: true, present: false }) } as never);
  const preview = async () => (await commands.execute('hv_plan', { project, env: 'staging', scope: 'turnstile' })).error?.message ?? 'planned';

  connect('other.example.org');
  connect('example.org');
  expect(await preview()).toContain('Connect Cloudflare for one of the widget’s hostnames');
  expect(requests).not.toHaveBeenCalled();
  connect('staging.example.org', { apiToken: token, accountId: 'd'.repeat(32) });
  expect(await preview()).toContain('different account');
  expect(requests).not.toHaveBeenCalled();
});

it('refuses a failed connection and a widget named for another environment', async () => {
  const failed = start('hv-widget-failed-');
  await failed.commands.execute('hv_spec', { project, spec: { gitRemoteUrl: 'https://github.com/example/website.git', environments: { staging: environment }, secrets: fields } });
  failed.connect('staging.example.org', { apiToken: token }, 'failed');
  expect((await failed.commands.execute('hv_plan', { project, env: 'staging', scope: 'turnstile' })).error?.message).toContain('Verify the saved Cloudflare connection');
  SqliteAdapter.resetInstance();

  const { commands, connect } = start('hv-widget-foreign-');
  await commands.execute('hv_spec', { project, spec: { gitRemoteUrl: 'https://github.com/example/website.git',
    environments: { staging: { ...environment, turnstile: { ...selected, existingWidget: siteKey } } }, secrets: fields } });
  connect('staging.example.org');
  vi.stubGlobal('fetch', vi.fn(async () => listed([{ ...owned, name: turnstileWidgetName('production', 'f'.repeat(48)) }])));
  vi.spyOn(tofu, 'openTofuEngine').mockResolvedValue({ inspectState: async () => ({ ok: true, present: false }) } as never);
  expect((await commands.execute('hv_plan', { project, env: 'staging', scope: 'turnstile' })).error?.message).toContain('belongs to another app environment');
});

it('validates the account, hostnames, mode and distinct delegated runtime slots', () => {
  const spec = { version: 1, project, secrets: fields, environments: { staging: environment } };
  const parsed = projectSpecSchema.parse(spec);
  expect(parsed.environments.staging!.turnstile!.mode).toBe('managed');
  for (const invalid of [{ allowedDomains: [] }, { allowedDomains: ['https://example.org'] }, { allowedDomains: ['*.example.org'] },
    { siteKeySlot: 'SERVER_KEY' }, { siteKeySlot: 'OTHER_KEY' }, { cloudflareAccountId: 'not-an-account' }, { mode: 'score' }, { existingWidget: 'has spaces' }]) {
    expect(projectSpecSchema.safeParse({ ...spec, environments: { staging: { ...environment, turnstile: { ...selected, ...invalid } } } }).success).toBe(false);
  }
  // One widget serves one environment, and it cannot share runtime slots with a Google key.
  expect(projectSpecSchema.safeParse({ ...spec, secrets: { WIDGET_ID: { ...fields.WIDGET_ID, environments: ['staging', 'production'] },
    SERVER_KEY: { ...fields.SERVER_KEY, environments: ['staging', 'production'] } },
    environments: { staging: { ...environment, turnstile: { ...selected, existingWidget: siteKey } },
      production: { ...environment, turnstile: { ...selected, existingWidget: siteKey } } } }).success).toBe(false);
  expect(projectSpecSchema.safeParse({ ...spec, environments: { staging: { ...environment,
    recaptcha: { googleProjectId: 'fixture-project', allowedDomains: ['staging.example.org'], siteKeySlot: 'WIDGET_ID', legacySecretSlot: 'SERVER_KEY' } } } }).success).toBe(false);
});

it('refuses malformed answers, a missing widget and errors that echo a secret', async () => {
  const client = (body: unknown, status = 200) => new cloudflarePlugin.CloudflareTurnstile(account, 'fixture', vi.fn(async () => Response.json(body, { status })));
  await expect(client({ success: true, result: [owned], result_info: { page: 2 } }).list()).rejects.toThrow(/could not verify/);
  await expect(client({ success: true, result: [owned, owned], result_info: { page: 1 } }).list()).rejects.toThrow(/could not verify/);
  // A widget with a hostname Hypervibe cannot manage is listed as such; one without a usable site key is refused.
  expect(await client({ success: true, result: [{ ...owned, domains: ['https://bad'] }], result_info: { page: 1 } }).list())
    .toMatchObject([{ siteKey, unsupported: true, kept: {} }]);
  await expect(client({ success: true, result: [{ ...owned, sitekey: 'has spaces' }], result_info: { page: 1 } }).list()).rejects.toThrow(/could not verify/);
  await expect(client({ success: true, result: [], result_info: { page: 1 } }).read(siteKey)).rejects.toThrow(/could not verify/);
  await expect(client({ success: true, result: { ...owned, sitekey: 'other', secret } }).pair(siteKey)).rejects.toThrow(/^((?!example_private_widget_secret).)*$/);
  await expect(client({ success: false, errors: [{ message: secret }] }, 403).pair(siteKey)).rejects.toThrow(/^((?!example_private_widget_secret).)*$/);
  expect(() => new cloudflarePlugin.CloudflareTurnstile('not-an-account', 'fixture')).toThrow(/could not verify/);
  // The secret and timestamps stay out of the fingerprint used to detect a changed widget.
  const first = await client({ success: true, result: [owned], result_info: { page: 1 } }).read(siteKey);
  const later = await client({ success: true, result: [{ ...owned, modified_on: '2026-02-02T00:00:00Z', secret }], result_info: { page: 1 } }).read(siteKey);
  expect(later).toEqual(first);
  expect(JSON.stringify(later)).not.toContain(secret);
});

it('reads every page of widgets, refuses a count that disagrees and tolerates unrelated widgets it cannot manage', async () => {
  const row = (n: number) => ({ ...owned, sitekey: '0x4AAAAAAA' + n, name: 'Widget ' + n });
  const paged = (pages: unknown[][], info: (n: number) => Record<string, unknown>) => {
    const request = vi.fn(async (url: string) => {
      const number = Number(new URL(url).searchParams.get('page'));
      return Response.json({ success: true, result: pages[number - 1] ?? [], result_info: { page: number, ...info(number) } });
    });
    return { request, client: new cloudflarePlugin.CloudflareTurnstile(account, 'fixture', request as never) };
  };
  const full = Array.from({ length: 100 }, (_, n) => row(n));
  // Cloudflare's result_info carries no page count, so a full page always means another request.
  const two = paged([full, [row(100), row(101)]], () => ({ per_page: 100, total_count: 102 }));
  expect(await two.client.list()).toHaveLength(102);
  expect(two.request).toHaveBeenCalledTimes(2);
  const exact = paged([full], () => ({ per_page: 100, total_count: 100 }));
  expect(await exact.client.list()).toHaveLength(100);
  expect(exact.request).toHaveBeenCalledTimes(2);
  const smaller = paged([full.slice(0, 25), [row(100)]], () => ({ per_page: 25, total_count: 26 }));
  expect(await smaller.client.list()).toHaveLength(26);
  await expect(paged([[row(1)]], () => ({ per_page: 100, total_count: 7 })).client.list()).rejects.toThrow(/could not verify/);

  const { commands, connect } = start('hv-widget-unrelated-');
  const declare = (turnstile: Record<string, unknown>) => commands.execute('hv_spec', { project, spec: { gitRemoteUrl: 'https://github.com/example/website.git',
    environments: { staging: { ...environment, turnstile } }, secrets: fields } });
  await declare({ ...selected, existingWidget: '0x4AAAAAAAinternal' });
  connect('staging.example.org');
  const internal = { ...owned, sitekey: '0x4AAAAAAAinternal', name: 'Internal tool', domains: ['127.0.0.1'] };
  vi.stubGlobal('fetch', vi.fn(async () => listed([owned, internal])));
  const plan = vi.fn(async () => ({ ok: true, blockers: [], unmanagedDeletes: [], actions: [{ type: 'noop' }],
    segment: { id: 'fixture', engine: 'opentofu', engineVersion: '1.13.9', planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), providerVersions: {} } }));
  let managed: string | undefined;
  vi.spyOn(tofu, 'openTofuEngine').mockImplementation(async () => ({ plan,
    inspectState: async () => managed ? { ok: true, present: true, value: managed } : { ok: true, present: false } }) as never);
  const preview = () => commands.execute('hv_plan', { project, env: 'staging', scope: 'turnstile' });
  // Selecting the widget Hypervibe cannot manage is refused with the reason, not a token error.
  expect((await preview()).error?.message).toContain('hostname or mode Hypervibe cannot manage');
  // Listed beside it, the environment's own widget still reviews.
  await declare({ ...selected, existingWidget: null });
  managed = siteKey;
  expect((await preview()).ok).toBe(true);
  // An unrelated widget still blocks a create that would reuse its hostname.
  managed = undefined;
  vi.stubGlobal('fetch', vi.fn(async () => listed([{ ...internal, domains: ['127.0.0.1', 'staging.example.org'] }])));
  expect((await preview()).error?.message).toContain('Select the intended widget by its site key');
  expect(plan).toHaveBeenCalledTimes(1);
});

it('approves a create or an adoption only in its exact reviewed form', () => {
  const base = { account, owner, name: turnstileWidgetName('staging', owner), domains: ['staging.example.org'], mode: 'managed' as const };
  const change = (change: Record<string, unknown>) => ({ resource_changes: [{ address: 'cloudflare_turnstile_widget.website', mode: 'managed',
    type: 'cloudflare_turnstile_widget', provider_name: 'registry.opentofu.org/cloudflare/cloudflare', change }] });
  const wanted = { account_id: account, name: base.name, domains: base.domains, mode: 'managed', region: 'world' };
  const creating: TurnstileWidgetIntent = { ...base, stage: 'create' };
  expect(reviewTurnstilePlan(change({ before: null, after: wanted, actions: ['create'] }), creating)).toBe(true);
  expect(reviewTurnstilePlan(change({ before: { id: siteKey }, after: wanted, actions: ['create'] }), creating)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: null, after: wanted, actions: ['update'] }), creating)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: null, after: { ...wanted, name: 'Other' }, actions: ['create'] }), creating)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: null, after: { ...wanted, mode: 'invisible' }, actions: ['create'] }), creating)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: null, after: wanted, actions: ['create'], importing: { id: account + '/' + siteKey } }), creating)).toBe(false);

  const before = { siteKey, name: 'Existing website', domains: ['old.example.org'], mode: 'invisible' as const, kept: {}, preservedFingerprint: 'f'.repeat(64) };
  const adopting: TurnstileWidgetIntent = { ...base, stage: 'adopt', before };
  const live = { account_id: account, id: siteKey, sitekey: siteKey, name: before.name, domains: before.domains, mode: before.mode };
  const importing = { id: account + '/' + siteKey };
  expect(reviewTurnstilePlan(change({ before: live, after: live, actions: ['no-op'], importing }), adopting)).toBe(true);
  expect(reviewTurnstilePlan(change({ before: live, after: live, actions: ['update'], importing }), adopting)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: live, after: live, actions: ['no-op'] }), adopting)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: live, after: live, actions: ['no-op'], importing: { id: account + '/other' } }), adopting)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: live, after: live, actions: ['no-op'], importing: { id: 'e'.repeat(32) + '/' + siteKey } }), adopting)).toBe(false);
  expect(reviewTurnstilePlan(change({ before: { ...live, id: 'other' }, after: { ...live, id: 'other' }, actions: ['no-op'], importing }), adopting)).toBe(false);
});

it('approves only the reviewed widget change and keeps settings the environment does not choose', () => {
  const before = { siteKey, name: 'Existing website', domains: ['old.example.org'], mode: 'invisible' as const, kept: { bot_fight_mode: true, clearance_level: 'no_clearance', region: 'world' as const },
    preservedFingerprint: 'f'.repeat(64) };
  const intent: TurnstileWidgetIntent = { account, owner, name: turnstileWidgetName('staging', owner), domains: ['staging.example.org'], mode: 'managed', stage: 'manage', before };
  const file = turnstileConfiguration(intent).files['widget.tf.json'] as { resource: Record<string, { website: Record<string, unknown> }> };
  expect(file.resource.cloudflare_turnstile_widget!.website).toMatchObject({ bot_fight_mode: true, clearance_level: 'no_clearance', region: 'world', lifecycle: { prevent_destroy: true } });
  expect(file.resource.cloudflare_turnstile_widget!.website).not.toHaveProperty('offlabel');
  const live = { account_id: account, id: siteKey, sitekey: siteKey, name: before.name, domains: before.domains, mode: before.mode,
    bot_fight_mode: true, clearance_level: 'no_clearance', region: 'world', offlabel: false, ephemeral_id: false };
  const planned = { account_id: account, id: siteKey, sitekey: siteKey, name: intent.name, domains: intent.domains, mode: 'managed',
    bot_fight_mode: true, clearance_level: 'no_clearance', region: 'world' };
  const unknown = { created_on: true, modified_on: true, secret: true, offlabel: true, ephemeral_id: true, domains: [false] };
  const shown = (after: Record<string, unknown>, after_unknown: Record<string, unknown> = unknown, actions = ['update'], extra: Record<string, unknown> = {}) => ({
    resource_changes: [{ address: 'cloudflare_turnstile_widget.website', mode: 'managed', type: 'cloudflare_turnstile_widget',
      provider_name: 'registry.opentofu.org/cloudflare/cloudflare', change: { before: live, after, after_unknown, actions, ...extra } }] });
  expect(reviewTurnstilePlan(shown(planned), intent)).toBe(true);
  expect(reviewTurnstilePlan(shown({ ...planned, bot_fight_mode: false }), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown({ ...planned, region: 'china' }), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown({ ...planned, domains: ['staging.example.org', 'extra.example.org'] }), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown({ ...planned, id: 'other', sitekey: 'other' }), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown({ ...planned, account_id: 'e'.repeat(32) }), intent)).toBe(false);
  const { bot_fight_mode: _dropped, ...withoutKept } = planned;
  expect(reviewTurnstilePlan(shown(withoutKept, { ...unknown, bot_fight_mode: true }), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown(planned, unknown, ['delete', 'create']), intent)).toBe(false);
  expect(reviewTurnstilePlan(shown(planned, unknown, ['update'], { importing: { id: account + '/' + siteKey } }), intent)).toBe(false);
  expect(reviewTurnstilePlan({ resource_changes: [...shown(planned).resource_changes, ...shown(planned).resource_changes] }, intent)).toBe(false);
  // An enterprise setting that is on must be planned as on, never left for Cloudflare to decide.
  const branded = { ...intent, before: { ...before, kept: { ...before.kept, offlabel: true } } };
  expect(reviewTurnstilePlan(shown(planned), branded)).toBe(false);
});

it('does not set up a widget on a non-engine host, where its keys could not be installed', async () => {
  const unregisterFixture = registerImperativeFixtureProvider();
  try {
    const { commands, connect } = start('hv-widget-non-engine-');
    const declared = await commands.execute('hv_spec', { project, spec: { gitRemoteUrl: 'https://github.com/example/website.git',
      environments: { staging: { ...environment, hosting: { provider: 'fixture-hosting' } } }, secrets: fields } });
    expect(declared.ok, JSON.stringify(declared.error)).toBe(true);
    connect('staging.example.org');
    const requests = vi.fn();
    vi.stubGlobal('fetch', requests);
    for (const scope of ['turnstile', 'turnstile-install']) {
      const answer = await commands.execute('hv_plan', { project, env: 'staging', scope });
      expect(answer.error?.message).toContain('available for Google Cloud, AWS and Azure environments');
    }
    expect(requests).not.toHaveBeenCalled();
    const { previewRecaptchaDelivery } = await import('../recaptcha-delivery.js');
    const spec = projectSpecSchema.parse({ version: 1, project, secrets: fields, environments: { staging: { ...environment, hosting: { provider: 'fixture-hosting' } } } });
    expect(await previewRecaptchaDelivery({} as never, { project: { name: project, id: 'local' } as never, spec, environmentName: 'staging', specRevision: 1 },
      { siteKeySlot: 'WIDGET_ID', legacySecretSlot: 'SERVER_KEY' }, { siteKey, legacySecret: secret }, 'turnstile'))
      .toMatchObject({ kind: 'blocked', message: expect.stringContaining('Google Cloud, AWS or Azure') });
  } finally {
    unregisterFixture();
  }
});

it('lets only a scoped Turnstile plan carry a widget action', () => {
  const widgetPlan = { kind: 'hv_plan', scope: 'secrets', environmentName: 'staging', specRevision: 1, observedFingerprint: 'b'.repeat(64),
    actions: [{ id: 'turnstile:create:' + 'c'.repeat(64), type: 'update', verified: true, requiresConfirm: true,
      resource: { kind: 'secret', name: 'WIDGET_ID', provider: 'railway' }, reason: 'Update the delegated secret.', metadata: { operation: 'delegatedSecretSync' } }],
    turnstileEncrypted: 'encrypted' };
  expect(planRunDocumentSchema.safeParse(widgetPlan).error?.issues.some(issue => issue.message.includes('Only a scoped Turnstile plan'))).toBe(true);
});
