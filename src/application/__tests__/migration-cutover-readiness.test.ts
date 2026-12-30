import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { createCommandContext } from '../context.js';
import * as commands from '../commands.js';
import * as engine from '../infrastructure-engine.js';
import * as launch from '../launch.js';
import { migrateEnvironment } from '../migrate.js';
import * as domainTarget from '../../domain/services/domain-target.service.js';
import * as transfer from '../migration-transfer-gcp.js';
import * as bucketEvidence from '../cloud-bucket-backups.js';
import { selectMigrationBuckets } from '../migration-storage.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';

let directory: string;
beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-cutover-readiness-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  await registerCloudflarePluginForTest();
  await registerSendGridPluginForTest();
});
afterEach(() => {
  unregisterCloudflarePluginForTest();
  unregisterSendGridPluginForTest();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

const domain = 'app.example.com';
const desiredRoute = { domainTarget: { environment: 'gcp', service: 'web' },
  maintenance: { enabled: true, mode: 'application', page: 'off' } };
const web = { web: { workloadKind: 'web', public: true } };
const promotion = { strategy: 'branch', trigger: 'ci', promoteFrom: 'staging', autoDeploy: false };
const protectedSource = { backups: { mode: 'daily' }, deploy: promotion };

function fixture(sourceSettings = {}, targetSettings = {}) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'cutover-readiness', defaultPlatform: 'railway' });
  ctx.repos.environments.create({ projectId: project.id, name: 'production' });
  const target = ctx.repos.environments.create({ projectId: project.id, name: 'gcp', platformBindings: { engine: {
    kind: 'opentofu', importedSecrets: [], migration: { from: 'production', copiedAt: '2026-11-01T00:00:00.000Z', storage: [],
      ...('database' in sourceSettings ? { database: { tables: 1, rows: '1', match: true, differences: [], restoreWarnings: 0 } } : {}) },
  } } });
  const store = new SpecStore();
  store.replace(project, { version: 1, project: project.name, gitRemoteUrl: 'https://github.com/example/fixture.git', environments: {
    staging: { hosting: { provider: 'railway' }, services: web, deploy: { strategy: 'branch', trigger: 'ci' } },
    production: { hosting: { provider: 'railway' }, services: web, domain, ...sourceSettings },
    gcp: { hosting: { provider: 'cloudrun' }, services: web, ...targetSettings },
  } });
  vi.spyOn(launch, 'launchEnvironment').mockImplementation(async (_ctx, params) => params.stopAfter
    ? { status: 'ready', stage: params.stopAfter } as never : { status: 'live', urls: {} } as never);
  vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({ environment: target, gcpProjectId: 'fixture' } as never);
  const plan = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ actions: [], blocked: [] } as never);
  const actions = (...actions: Partial<PlanAction>[]) => plan.mockResolvedValue({ actions, blocked: [] } as never);
  const apply = vi.fn();
  vi.spyOn(commands, 'createCommandRegistry').mockReturnValue({ get: (name: string) => ({
    execute: name === 'hv_apply' ? apply : vi.fn(async () => ({ ok: true, data: { planId: 'fixture', actions: [] } })),
  }) } as never);
  return { ctx, project, target, plan, apply, actions, spec: () => store.get(project)!.spec, migrate: (options = {}) =>
    migrateEnvironment(ctx, { project, from: 'production', to: 'gcp', ...options }) };
}

const domainProof: Partial<PlanAction> = { id: 'domain:' + domain, type: 'noop', verified: true,
  resource: { kind: 'domain', name: domain, provider: 'railway' } };
const routeProof: Partial<PlanAction> = { id: 'maintenance:production:traffic', type: 'noop', verified: true,
  resource: { kind: 'maintenance', name: domain, provider: 'cloudflare' },
  metadata: { hostname: domain, targetEnvironment: 'gcp', targetService: 'web', operation: 'maintenanceEdgeRoute' } };

const mailbox = 'mail.app.example.com';
const testMailbox = 'signup-tests.app.example.com';
const inbound = { hostname: mailbox, service: 'web', path: '/receive' };
const railway = 'https://source-web.up.railway.app';
const nativeGoogle = 'https://target-web-uc.a.run.app';

function inboundFixture(settings: { declared?: boolean; forwarded?: boolean; data?: boolean; separateService?: boolean } = {}) {
  const receiver = { ...inbound, service: settings.separateService ? 'parser' : 'web' };
  const workloads = settings.separateService ? { services: { ...web, parser: { workloadKind: 'web', public: true } } } : {};
  const f = fixture({ ...workloads, ...(settings.data && { database: { provider: 'railway' } }),
    domainProxy: true, dns: { provider: 'cloudflare', zone: { id: 'z', name: domain, accountId: 'account' } }, email: { enabled: true,
    ...(settings.declared !== false && { inbound: receiver }) }, ...(settings.forwarded && desiredRoute) },
  { ...workloads, ...(settings.separateService && { domainService: 'web', domain: 'target.example.com' }), ...(settings.data && { database: { provider: 'cloudsql' } }) });
  const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
  f.ctx.repos.environments.updatePlatformBindings(source.id, { services: { web: { serviceId: 'src', url: railway } },
    email: { inbound: { ...receiver, url: railway + inbound.path } } });
  const connection = f.ctx.repos.connections.create({ provider: 'sendgrid',
    credentialsEncrypted: f.ctx.secretStore.encryptObject({ apiKey: 'synthetic-key' }) });
  f.ctx.repos.connections.updateStatus(connection.id, 'verified');
  const sender = { url: railway + inbound.path, hostname: mailbox, status: 200 };
  // Synthetic transport reconstructed from SendGrid's exact-hostname GET contract.
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.method + ' ' + request.url);
    if (request.method !== 'GET' || request.url !== 'https://api.sendgrid.com/v3/user/webhooks/parse/settings/' + mailbox)
      throw new Error('Unexpected provider request');
    return Response.json({ hostname: sender.hostname, url: sender.url, spam_check: true, send_raw: false }, { status: sender.status });
  });
  vi.spyOn(domainTarget, 'observeEngineDomainOrigin').mockImplementation(async (_project, _env, _spec, _host, service) => ({
    state: 'ready', target: { origin: service === 'parser' ? 'https://parser-uc.a.run.app' : nativeGoogle, targetFingerprint: 'synthetic-target' } }));
  f.actions(domainProof, ...(settings.forwarded ? [routeProof] : []));
  return { ...f, sender, requests };
}

it.each([{ declared: true, confirmCutover: false }, { declared: true, confirmCutover: true }, { declared: false, confirmCutover: true }])(
  'protects mail to the original hostname before pause (declared $declared, confirm $confirmCutover)', async ({ declared, confirmCutover }) => {
    const f = inboundFixture({ declared });
    const before = f.spec();
    const result = await f.migrate({ cutover: true, confirmCutover });
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
    expect(result).toMatchObject({ message: expect.stringMatching(/Railway/) });
    expect(f.spec()).toEqual(before);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.requests).toEqual(['GET https://api.sendgrid.com/v3/user/webhooks/parse/settings/' + mailbox]);
  });

it('rechecks the actual sender on confirmation after a valid preview and recognizes a repaired route', async () => {
  const f = inboundFixture();
  const before = f.spec();
  for (const origin of ['https://' + domain, nativeGoogle]) {
    f.sender.url = origin + inbound.path;
    const reviewed = await f.migrate({ cutover: true });
    expect(reviewed).toMatchObject({ status: 'needs_cutover_approval', steps: expect.arrayContaining([expect.stringContaining(mailbox)]) });
    f.sender.url = railway + inbound.path;
    expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
    expect(f.spec()).toEqual(before);
    expect(f.apply).not.toHaveBeenCalled();
  }
});

it.each([{ status: 403 }, { status: 404 }, { hostname: testMailbox }, { url: nativeGoogle + '/different?private=private-test' }])(
  'keeps the source on an unreadable or different inbound route %#', async change => {
    const f = inboundFixture();
    Object.assign(f.sender, change);
    const result = await f.migrate({ cutover: true });
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
    expect(JSON.stringify(result)).not.toMatch(/private-test|synthetic-key/);
  });

it('preserves an already forwarding web route and reports the unresolved mail handoff on resume', async () => {
  const f = inboundFixture({ forwarded: true });
  const before = f.spec();
  const result = await f.migrate({ cutover: true, confirmCutover: true });
  expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
  expect(result).toMatchObject({ message: expect.stringMatching(/already forwards/) });
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
});

it('reports the mail left on the source after a hostname handoff has started', async () => {
  const f = inboundFixture();
  f.ctx.repos.environments.updatePlatformBindings(f.target.id, { domainHandoffIncoming: { hostname: domain } });
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
  expect(f.apply).not.toHaveBeenCalled();
});

it('prevents restoring over mail already accepted on Google', async () => {
  const f = inboundFixture({ data: true });
  f.sender.url = nativeGoogle + inbound.path;
  const before = f.spec();
  expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({
    status: 'blocked', message: expect.stringMatching(/writes|messages.*copy|copy.*messages/) });
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
  f.sender.url = 'https://' + domain + inbound.path;
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval' });
});

it('distinguishes the mail receiver from the public website', async () => {
  const f = inboundFixture({ separateService: true });
  for (const origin of ['https://' + domain, nativeGoogle]) {
    f.sender.url = origin + inbound.path;
    expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'blocked', message: expect.stringContaining(mailbox) });
  }
  f.sender.url = 'https://parser-uc.a.run.app' + inbound.path;
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval' });
});

it('keeps outbound-only email outside the inbound handoff', async () => {
  const f = fixture({ email: { enabled: true } });
  f.actions(domainProof);
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected sender request'));
  const result = await f.migrate({ cutover: true });
  expect(result).toMatchObject({ status: 'needs_cutover_approval' });
  expect(JSON.stringify(result)).not.toMatch(/SendGrid|mailbox/);
  expect(fetch).not.toHaveBeenCalled();
});

const dailyDatabase = { backups: { mode: 'daily' }, database: { provider: 'railway' } };
it('offers cutover from daily Railway backups without requiring Cloud SQL backups', async () => {
  const f = fixture(dailyDatabase, { database: { provider: 'cloudsql' } });
  f.actions(domainProof);
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
  expect(f.apply).not.toHaveBeenCalled();
});

it('keeps retained resources outside the current application copy', async () => {
  const f = fixture(dailyDatabase, { database: { provider: 'cloudsql' } });
  const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
  f.ctx.repos.environments.updatePlatformBindings(source.id, {
    previousDatabase: { provider: 'railway', externalId: 'old-id', engine: 'postgres', name: 'previous', providerScope: { projectId: 'railway-project' } },
    storage: { previousFiles: { provider: 'railway', externalId: 'documents-id', instanceScope: { projectId: 'railway-project' } } },
  });
  f.actions(domainProof);
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
  expect(f.apply).not.toHaveBeenCalled();
});

it.each([
  { daily: true, declared: true }, { daily: false, declared: true }, { daily: false, declared: false },
])('keeps the source serving with a web volume (daily $daily, declared $declared)', async ({ daily, declared }) => {
  const f = fixture({ ...(daily && { backups: { mode: 'daily' } }),
    services: { web: { ...web.web, ...(declared && { volume: { mountPath: '/uploads' } }) } } });
  if (!declared) {
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
    f.ctx.repos.environments.updatePlatformBindings(source.id, { serviceVolumes: { web: {
      provider: 'railway', state: 'bound', externalId: 'uploads-id',
      target: { projectId: 'project', environmentId: 'production', serviceId: 'web-id', mountPath: '/uploads' },
    } } });
  }
  f.actions(domainProof);
  const before = f.spec();
  const copy = vi.spyOn(transfer, 'runTransferJob').mockRejectedValue(new Error('Unexpected transfer'));
  const result = await f.migrate({ cutover: true, confirmCutover: true });
  expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/volume.*web|web.*volume/i) });
  expect(f.spec()).toEqual(before);
  expect(copy).not.toHaveBeenCalled();
  expect(f.apply).not.toHaveBeenCalled();
});

it('keeps the web app serving when a removed worker still has a bound volume', async () => {
  const f = fixture();
  const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
  f.ctx.repos.environments.updatePlatformBindings(source.id, { serviceVolumes: { worker: {
    provider: 'railway', state: 'bound', externalId: 'queue-data',
    target: { projectId: 'project', environmentId: 'production', serviceId: 'worker-id', mountPath: '/queue' },
  } } });
  f.actions(domainProof);
  const before = f.spec();
  for (const confirmCutover of [false, true]) {
    expect(await f.migrate({ cutover: true, confirmCutover })).toMatchObject({ status: 'blocked',
      message: expect.stringMatching(/volume.*worker|worker.*volume/i) });
  }
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
});

it.each([false, true])('offers cutover with verified file copies and no scheduled archive, with bucket backups enabled: %s', async automatedBackups => {
  const storage = (provider: string, region: string) => ({ documents: { provider, region, type: 'bucket', injectInto: [] } });
  const sourceStorage = storage('railway', 'sjc');
  const targetStorage = { documents: { ...storage('gcs', 'us-central1').documents, ...(automatedBackups && { automatedBackups: true }) } };
  const f = fixture({ ...dailyDatabase, storage: sourceStorage }, { database: { provider: 'cloudsql' }, storage: targetStorage });
  const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
  const boundSource = f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: {
    documents: { provider: 'railway', externalId: 'documents-id', instanceScope: { projectId: 'railway-project' } },
  } })!;
  const spec = f.spec().environments;
  const { buckets } = selectMigrationBuckets(spec.production!, spec.gcp!, boundSource, 'fixture', 'gcp');
  const binding = f.target.platformBindings.engine as engine.EngineBinding;
  f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { ...binding, storage: ['documents'],
    migration: { ...binding.migration, storage: [{ name: 'documents', files: 1, bytes: 10, match: true, downloadVerifiedFor: buckets![0]!.identity }] } } });
  const read = vi.spyOn(bucketEvidence, 'readCloudBucketBackup').mockResolvedValue(undefined);
  f.actions(domainProof);
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
  expect(read).not.toHaveBeenCalled();
  expect(f.apply).not.toHaveBeenCalled();
});

it('offers a cutover review when only the source requires staging promotion', async () => {
  const f = fixture(protectedSource);
  f.actions(domainProof);
  const before = f.spec();
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
});

it('recognizes verified existing target traffic with a source staging policy', async () => {
  const f = fixture({ ...protectedSource, ...desiredRoute });
  f.actions(routeProof);
  const before = f.spec();
  const result = await f.migrate({ cutover: true, confirmCutover: true });
  expect(result).toMatchObject({ status: 'cut_over', message: expect.stringMatching(/already.*gcp/i) });
  expect(result).toMatchObject({ message: expect.stringMatching(/target writes|writes accepted/i) });
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
});

it('uses the verified domain from the full source plan and rejects unverified attachment', async () => {
  const f = fixture();
  f.actions({ ...domainProof, verified: false });
  const before = f.spec();
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'blocked', message: expect.stringContaining(domain) });
  expect(f.spec()).toEqual(before);
  f.actions(domainProof);
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
});

it('reviews the public app URL on a target that has only a provider-issued address', async () => {
  const native = 'https://web-123-uc.a.run.app';
  const f = fixture({ envVars: { APP_URL: 'https://' + domain, API_URL: 'https://api.example.com' } }, {
    envVars: { APP_URL: native + '/', API_URL: native, PATH_URL: native + '/hooks' },
  });
  f.actions(domainProof);
  vi.spyOn(domainTarget, 'observeDomainTarget').mockResolvedValue({ state: 'ready', target: {
    origin: native, targetFingerprint: 'target-identity',
  } });
  const result = await f.migrate({ cutover: true });
  expect(result).toMatchObject({ status: 'needs_cutover_approval', steps: expect.arrayContaining([
    'Set APP_URL on gcp to https://' + domain + ', so links and logins use ' + domain + '.',
  ]) });
  expect(f.spec().environments.gcp!.envVars!.APP_URL).toBe(native + '/');
  expect(f.apply).not.toHaveBeenCalled();
});

it('keeps production serving if the target address for its public app URL cannot be verified', async () => {
  const f = fixture({ envVars: { APP_URL: 'https://' + domain } }, { envVars: { APP_URL: 'https://web-123-uc.a.run.app' } });
  f.actions(domainProof);
  vi.spyOn(domainTarget, 'observeDomainTarget').mockResolvedValue({ state: 'unknown', reason: 'The target request timed out.' });
  expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({
    status: 'blocked', message: expect.stringMatching(/target.*address/i),
  });
  expect(f.spec().environments.production!.maintenance?.enabled).not.toBe(true);
  expect(f.apply).not.toHaveBeenCalled();
});

it('allows a target rehearsal and cutover preview with a source staging policy', async () => {
  const f = fixture(protectedSource);
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Rehearsal', '--allow-empty');
  const revision = git('rev-parse', 'HEAD');
  const input = { sourceDirectory: directory };
  const review = await f.migrate(input);
  expect(review).toMatchObject({ status: 'needs_release_approval', message: expect.stringContaining(revision) });
  if (review.status !== 'needs_release_approval') throw new Error('Expected a rehearsal release review');
  const releases = () => vi.mocked(launch.launchEnvironment).mock.calls.filter(([, params]) => !params.stopAfter);
  expect(releases()).toHaveLength(0);
  expect(await f.migrate({ ...input, confirmRelease: review.confirmRelease })).toMatchObject({ status: 'migrated', target: 'gcp' });
  expect(releases().map(([, params]) => params.releaseCommit)).toEqual([revision]);
  expect(PlanService.prototype.plan).not.toHaveBeenCalled();
  f.actions(domainProof);
  expect(await f.migrate({ ...input, cutover: true })).toMatchObject({ status: 'needs_cutover_approval', domain });
  expect(f.apply).not.toHaveBeenCalled();
  expect(f.spec().environments.production!.maintenance?.enabled).not.toBe(true);
});

it('rejects an unsupported promotion requirement explicitly configured on the target', async () => {
  const f = fixture({}, { deploy: promotion });
  f.actions(domainProof);
  const result = await f.migrate({ cutover: true });
  expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/engine.*promotion.*staging/i) });
  expect(f.apply).not.toHaveBeenCalled();
});

it.each([{ domain: undefined }, { domain: 'https://app.example.com/other' }, { domainProxy: false }])(
  'requires an existing usable cutover hostname before taking the source offline %#', async settings => {
    const f = fixture(settings);
    f.actions(domainProof);
    const before = f.spec();
    expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({ status: 'blocked', message: expect.stringMatching(/domain|hostname/i) });
    expect(f.spec()).toEqual(before);
    expect(f.apply).not.toHaveBeenCalled();
  });

it('never resumes a pending traffic move using a pre-pause copy', async () => {
  const f = fixture(desiredRoute);
  f.actions(domainProof, { ...routeProof, type: 'update' });
  const before = f.spec();
  expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({
    status: 'blocked', message: expect.stringMatching(/final copy.*pause|paused.*final copy/i),
  });
  expect(f.spec()).toEqual(before);
  expect(f.apply).not.toHaveBeenCalled();
});

it.each(['retained', 'requested', 'in progress'] as const)('protects a live target after its source route has been retired (%s)', async stage => {
  const edgeDomain = { hostname: domain, fromEnvironment: 'production', service: 'web' };
  const f = fixture({}, stage === 'requested' ? { edgeDomain } : {});
  if (stage === 'retained') f.ctx.repos.environments.updatePlatformBindings(f.target.id, { edgeDomain });
  if (stage === 'in progress') f.ctx.repos.environments.updatePlatformBindings(f.target.id, { domainHandoffIncoming: edgeDomain });
  for (const input of [{}, { refreshData: true, copyData: true }, { cutover: true, confirmCutover: true }]) {
    expect(await f.migrate(input)).toMatchObject({ status: 'blocked', message: expect.stringMatching(/hostname|traffic/i) });
  }
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
  expect(f.apply).not.toHaveBeenCalled();
});

it('records a final-copy receipt through the normal stateless cutover and preserves a healthy resume', async () => {
  const native = 'https://web-123-uc.a.run.app';
  const f = fixture({ ...protectedSource, envVars: { APP_URL: 'https://' + domain } }, { envVars: { APP_URL: native, API_URL: native + '/api' } });
  vi.spyOn(domainTarget, 'observeDomainTarget').mockResolvedValue({ state: 'ready', target: { origin: native, targetFingerprint: 'serving' } });
  const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'production')!;
  const pausedAt = '2026-11-01T00:01:00.000Z';
  const binding = { state: 'active', mode: 'application', updatedAt: pausedAt,
    edge: { hostname: domain, accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'maintenance-page', contentHash: 'page-hash' },
    workloads: { web: { serviceId: 'web-id', workloadKind: 'web' } } };
  const pausedActions = [
    { id: 'maintenance:production:edge', type: 'noop', verified: true, resource: { kind: 'maintenance', name: domain },
      metadata: { operation: 'maintenanceEdgeEnable', hostname: domain } },
    { id: 'maintenance:production:workload:web', type: 'noop', verified: true, resource: { kind: 'maintenance', name: 'web' },
      metadata: { operation: 'maintenanceWorkloadSuspend', serviceId: 'web-id', workloadKind: 'web' } },
  ];
  let forwarded = false;
  let canReadWorkload = true;
  f.plan.mockImplementation(async () => {
    const sourceSpec = f.spec().environments.production!;
    return { actions: !sourceSpec.maintenance ? [domainProof] :
      [...pausedActions.map(action => canReadWorkload || action.metadata.operation !== 'maintenanceWorkloadSuspend' ? action
        : { ...action, type: 'update', verified: false, blockedReason: 'maintenance_workload_observation_failed' }),
        ...(sourceSpec.domainTarget ? [{ ...routeProof, type: forwarded ? 'noop' : 'update' }] : [])], blocked: [] } as never;
  });
  const observedSource = vi.fn(async () => {
    if (f.spec().environments.production!.domainTarget) forwarded = true;
    f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: binding });
    return { ok: true, data: { planId: 'verified-pause', actions: [] } };
  });
  vi.mocked(commands.createCommandRegistry).mockReturnValue({ get: () => ({ execute: observedSource }) } as never);
  expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({ status: 'cut_over' });
  expect(f.spec().environments.gcp!.envVars).toMatchObject({ APP_URL: 'https://' + domain, API_URL: native + '/api' });
  expect(f.spec().environments.production!.deploy?.promoteFrom).toBe('staging');
  expect(f.spec().environments.gcp!.deploy?.promoteFrom).toBeUndefined();
  const migration = (f.ctx.repos.environments.findById(f.target.id)!.platformBindings.engine as engine.EngineBinding).migration!;
  expect(migration.finalCopy).toMatchObject({ sourceEnvironmentId: source.id, targetEnvironmentId: f.target.id,
    domain, targetService: 'web', copyAttemptId: migration.copyAttempt!.id, copiedAt: migration.copiedAt });
  forwarded = false;
  expect(await f.migrate({ cutover: true, confirmCutover: true })).toMatchObject({ status: 'cut_over' });
  forwarded = false;
  canReadWorkload = false;
  observedSource.mockClear();
  const blocked = await f.migrate({ cutover: true, confirmCutover: true });
  expect(blocked).toMatchObject({ status: 'blocked', message: expect.stringMatching(/could not verify.*production.*paused/i) });
  expect(blocked).toMatchObject({ message: expect.stringContaining('hv_migrate') });
  expect(observedSource).not.toHaveBeenCalled();
  f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: { ...binding, updatedAt: '2026-11-02T00:00:00.000Z' } });
  for (const readable of [false, true]) {
    canReadWorkload = readable;
    expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'blocked', message: expect.stringMatching(/verified final copy made during the current source pause/) });
  }
});

it.each(['missing', 'incomplete'] as const)('protects a live target when historical copy evidence is %s', async history => {
  const f = fixture({ ...protectedSource, ...desiredRoute });
  const migration = history === 'missing' ? { from: 'production' } : {
    from: 'production', copyAttempt: { id: 'prior', startedAt: '2026-11-01T00:00:00Z', status: 'incomplete' },
  };
  f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { kind: 'opentofu', importedSecrets: [], migration } });
  f.actions(routeProof);
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'cut_over', message: expect.stringMatching(/already.*gcp/i) });
  for (const options of [{}, { refreshData: true }, { refreshData: true, copyData: true }]) {
    const result = await f.migrate(options);
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/target writes|writes accepted/i) });
    expect(result).not.toMatchObject({ message: expect.stringMatching(/refreshData=true/i) });
  }
  f.actions({ ...routeProof, verified: false });
  expect(await f.migrate({ cutover: true })).toMatchObject({ status: 'blocked', message: expect.stringMatching(/route|traffic/i) });
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
  expect(f.apply).not.toHaveBeenCalled();
});

it('verifies Google Cloud credentials before pausing the source environment during cutover (#1223)', async () => {
  const f = fixture(protectedSource);
  f.actions(domainProof);
  vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({
    environment: f.target,
    gcpProjectId: 'fixture',
    adapter: {
      engineAccessToken: async () => {
        throw new Error('Your Google Cloud login session expired or requires reauthentication. Run `gcloud auth application-default login` in your terminal, then retry.');
      },
    },
  } as never);

  const result = await f.migrate({ cutover: true, confirmCutover: true });
  expect(result).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/before pausing production.*gcloud auth application-default login/i),
  });
  expect(f.spec().environments.production?.maintenance).toBeUndefined();
  expect(f.apply).not.toHaveBeenCalled();
});
