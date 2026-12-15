import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import * as gitRemote from '../../lib/git-remote.js';
import * as databaseHost from '../gcp-database-host.js';
import * as googleDomains from '../infrastructure-engine-domain.js';
import * as dns from '../dns-engine.js';
import { sharedDatabase } from '../shared-database/index.js';
import * as hostLogins from '../gcp-database-host-logins.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { checkedProductionSource } from '../production-checkout.js';

let directory: string;
const project = 'checkout-app';
const workflow = 'hypervibe-release-production.yml';
const getGit = (cwd: string) => (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Checkout test', '-c', 'user.email=checkout@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-workflow-checkout-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(directory, 'data'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

// The host's default branch holds the setup; the separate release branch selects the production commit.
function fixture({ handoff = false, host = false, liveName = 'production' } = {}) {
  const remote = path.join(directory, 'upstream.git');
  const checkout = path.join(directory, 'app');
  getGit(directory)('init', '--bare', '-q', '-b', 'trunk', remote);
  getGit(directory)('init', '-q', '-b', 'trunk', checkout);
  const git = getGit(checkout);
  git('remote', 'add', 'origin', remote);
  const specFile = path.join(checkout, '.hypervibe', 'spec.json');
  mkdirSync(path.dirname(specFile));
  const staging = { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } };
  writeFileSync(specFile, JSON.stringify({ version: 1, project, environments: { staging } }));
  git('add', '.');
  git('commit', '-qm', 'Start with staging only');
  const stagingOnly = git('rev-parse', 'HEAD');
  const spec = { version: 1, project, github: { repository: 'acme/app', canonicalEnvironment: liveName }, environments: {
    [liveName]: { hosting: { provider: host ? 'cloudrun' : 'railway' }, ...(host && { database: { provider: 'cloudsql', appAccess: 'database-only' } }), services: { web: {} }, deploy: { strategy: 'branch', branch: 'release' } },
    staging: { ...staging, ...(host && { database: { provider: 'cloudsql', hostEnvironment: liveName },
      domain: 'staging.example.com', dns: { provider: 'cloudflare', zone: { name: 'example.com', id: 'zone', accountId: 'account' } } }), ...(handoff && { edgeDomain: { hostname: 'example.com', service: 'web', fromEnvironment: liveName } }) },
  } };
  writeFileSync(specFile, JSON.stringify(spec));
  git('commit', '-qam', 'Add production');
  git('push', '-q', 'origin', 'trunk');
  const setupRevision = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'release');
  git('commit', '--allow-empty', '-qm', 'Publish release');
  git('push', '-q', 'origin', 'release');
  const released = git('rev-parse', 'HEAD');
  const ctx = createCommandContext();
  const app = ctx.repos.projects.create({ name: project, gitRemoteUrl: remote });
  const commands = createCommandRegistry(ctx);
  const execute = (command: string, args: Record<string, unknown>, workspace = checkout) =>
    runWithWorkspaceDirectories([workspace], () => commands.execute(command, args));
  return { app, ctx, spec, git, checkout, stagingOnly, setupRevision, released, execute };
}

function hostedDatabaseFixture() {
  const f = fixture({ host: true });
  const { app, ctx, spec } = f;
  new ProjectSpecRepository().insert(app.id, 1, spec);
  const owner = ctx.repos.environments.create({ projectId: app.id, name: 'production' });
  const staging = ctx.repos.environments.create({ projectId: app.id, name: 'staging' });
  // The Git origin is local. Supply only the Google connection and the provider observations.
  vi.spyOn(gitRemote, 'parseGitHubRepoFromRemote').mockReturnValue('acme/app');
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Unexpected provider request'); }));
  const runtimeServiceAccountEmail = 'runtime@child-project.iam.gserviceaccount.com';
  const connection = ctx.repos.connections.create({ provider: 'cloudrun', scope: 'acme/app', credentialsEncrypted: ctx.secretStore.encryptObject({
    projectId: 'child-project', runtimeServiceAccountEmail, credentials: JSON.stringify({ type: 'service_account', project_id: 'child-project',
      client_email: 'deployer@child-project.iam.gserviceaccount.com', private_key: 'synthetic-key' }),
  }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('synthetic-token');
  const identity = { id: owner.id, name: owner.name, gcpProjectId: 'host-project', instanceName: 'postgres', region: 'us-central1', createdAt: '2026-01-01T00:00:00Z' };
  const receipt = { identity, consumerProjectId: 'child-project', runtimeServiceAccountEmail, clientAccounts: [runtimeServiceAccountEmail], onDemand: false };
  vi.spyOn(databaseHost, 'resolveDatabaseHost').mockResolvedValue({ receipt, cloud: child => child } as databaseHost.ResolvedHost);
  vi.spyOn(databaseHost, 'freshHostConsumer').mockResolvedValue(true);
  return { ...f, owner, staging };
}

function hostedLoginFixture() {
  const f = hostedDatabaseFixture();
  vi.spyOn(databaseHost, 'hostPrerequisite').mockResolvedValue({ id: 'database-host:logins', type: 'update', verified: true, requiresConfirm: true,
    resource: { kind: 'environment', provider: 'gcp', name: f.owner.name }, reason: 'Create the tenant logins.', metadata: { operation: 'gcpDatabaseHostLogins' } });
  const exportBindings = (id: string, bindings: Record<string, unknown>) => runWithWorkspaceDirectories([f.checkout],
    async () => f.ctx.repos.environments.updatePlatformBindings(id, bindings));
  return { ...f, exportBindings };
}

function github(ctx: ReturnType<typeof createCommandContext>) {
  const connection = ctx.repos.connections.create({ provider: 'github',
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'fixture-token' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  const lookup = vi.spyOn(GitHubAdapter.prototype, 'getWorkflow').mockResolvedValue({
    id: 13, path: '.github/workflows/' + workflow, state: 'active',
  });
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'trunk' });
  const dispatch = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
  return { lookup, dispatch };
}

describe('published source for production workflows and shared plans', () => {
  it('resolves the numeric workflow on an old checkout that predates the production environment', async () => {
    const { ctx, git, stagingOnly, execute } = fixture();
    const { lookup, dispatch } = github(ctx);
    git('checkout', '-q', '--detach', stagingOnly);
    for (const definition of [workflow, '13']) {
      const result = await execute('hv_ci_trigger', { project, repo: 'acme/app', definition });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
    }
    expect(lookup).toHaveBeenCalledWith('acme', 'app', '13');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('checks the published release branch for a legacy environment absent from the stale checkout', async () => {
    const { git, stagingOnly, execute } = fixture({ liveName: 'blue' });
    git('checkout', '-q', '--detach', stagingOnly);
    const result = await execute('hv_deploy', { project, env: 'blue' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
  });

  it('checks both explicit commit fields and dispatches the numeric workflow on the configured release branch', async () => {
    const { ctx, released, setupRevision, execute } = fixture();
    const { dispatch } = github(ctx);
    const args = { project, repo: 'acme/app', definition: '13' };
    for (const fields of [{ inputs: { commit_sha: setupRevision } }, { definition: workflow, sha: setupRevision }]) {
      const result = await execute('hv_ci_trigger', { ...args, ...fields });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('published commit') } });
    }
    expect(dispatch).not.toHaveBeenCalled();
    const result = await execute('hv_ci_trigger', { ...args, inputs: { commit_sha: released } });
    expect(result).toMatchObject({ ok: true, data: { ref: 'release' } });
    expect(dispatch).toHaveBeenCalledWith('acme', 'app', '13', 'release', { commit_sha: released });
  });

  it('checks production when a staging hostname handoff reads the stored setup in a checkout missing its spec file', async () => {
    const { ctx, app, git, spec, execute } = fixture({ handoff: true });
    new ProjectSpecRepository().insert(app.id, 1, spec);
    git('rm', '-q', '.hypervibe/spec.json');
    git('commit', '-qm', 'Checkout without project setup');
    const result = await execute('hv_plan', { project, scope: 'domain-handoff', env: 'staging' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
    expect(ctx.repos.runs.findByProjectId(app.id)).toHaveLength(0);
  });

  it('continues a reviewed hostname handoff from the DNS receipt Hypervibe just wrote', async () => {
    const { ctx, app, git } = fixture({ handoff: true });
    const workspace = path.join(directory, 'app');
    const bindingFile = path.join(workspace, '.hypervibe', 'bindings.json');
    const dnsEngine = { version: 1, connectionScope: 'example.com', zone: { provider: 'cloudflare', zoneId: 'zone', zoneName: 'example.com' },
      ownedOwners: ['hosting-domain'], recordsEncrypted: 'before', ownersEncrypted: 'owners-before', configurationEncrypted: 'config-before' };
    const prior = { provider: 'railway', projectId: 'railway-project', environmentId: 'railway-prod', dnsEngine };
    const source = ctx.repos.environments.create({ name: 'production', projectId: app.id, platformBindings: prior });
    const target = ctx.repos.environments.create({ name: 'staging', projectId: app.id, platformBindings: { provider: 'cloudrun' } });
    const write = (platformBindings: Record<string, unknown>) => writeFileSync(bindingFile, JSON.stringify({ version: 1, project,
      environments: { production: { platformBindings }, staging: { platformBindings: target.platformBindings } },
    }, null, 2) + '\n');
    write(prior);
    git('add', '.hypervibe/bindings.json');
    git('commit', '-qm', 'Publish the original DNS binding');
    git('push', '-q', 'origin', 'release');
    const commit = git('rev-parse', 'HEAD');
    const receipt = { hostname: 'example.com', projectId: app.id, sourceEnvironment: source.name, sourceId: source.id,
      targetEnvironment: target.name, targetId: target.id, targetService: 'web', sourceProvider: 'railway', providerProjectId: 'railway-project',
      providerEnvironmentId: 'railway-prod', sourceService: 'web', sourceServiceId: 'railway-web', attachmentId: 'attachment',
      zone: { provider: 'cloudflare', zoneId: 'zone', zoneName: 'example.com', scope: { accountId: 'account' } }, dnsConnectionId: 'connection',
      recordId: 'record', recordAddress: 'cloudflare_dns_record.record', verification: [],
      edge: { hostname: 'example.com', accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'worker', contentHash: 'content',
        origin: 'https://app-123.run.app', targetFingerprint: '1'.repeat(64) } };
    const after = { ...prior, dnsEngine: { ...dnsEngine, recordsEncrypted: 'after', ownersEncrypted: 'owners-after', configurationEncrypted: 'config-after' } };
    ctx.repos.environments.replacePlatformBindingsIfUnchanged(source, { ...after, domainHandoffRoute: receipt });
    ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, { ...target.platformBindings, domainHandoffIncoming: receipt });
    write(after);
    const check = (command: string, arguments_: Record<string, unknown>) => runWithWorkspaceDirectories([workspace],
      () => checkedProductionSource(ctx, command, { project, ...arguments_ }));
    const handoff = { env: target.name, scope: 'domain-handoff' };

    const admitted = await check('hv_plan', handoff);
    expect(admitted).toMatchObject({ branch: 'release', environment: source.name, commit });
    const save = (plan: Record<string, unknown>) => ctx.repos.runs.create({ projectId: app.id, environmentId: target.id, type: 'plan', plan: {
      kind: 'hv_plan', environmentName: target.name, lockEnvironmentIds: [source.id], productionSource: admitted, ...plan,
    } }).id;
    expect(await check('hv_apply', { planId: save({ scope: 'domain-handoff', handoff: receipt }) })).toEqual(admitted);
    expect(await check('hv_apply', { planId: save({ scope: 'dns-engine', dns: { source: { kind: 'domain-handoff', review: receipt } } }) })).toEqual(admitted);
    const changedReview = save({ scope: 'domain-handoff', handoff: { ...receipt, recordId: 'different' } });
    await expect(check('hv_apply', { planId: changedReview })).rejects.toThrow(/Publish the changed project setup/);
    await expect(check('hv_plan', { env: source.name, scope: 'full' })).rejects.toThrow(/Publish the changed project setup/);
    write({ ...after, dnsEngine: { ...after.dnsEngine, recordsEncrypted: 'edited' } });
    await expect(check('hv_plan', handoff)).rejects.toThrow(/Publish the changed project setup/);

    const unrelatedChange = { ...after, dnsEngine: { ...after.dnsEngine, connectionScope: 'elsewhere.example.com' } };
    ctx.repos.environments.replacePlatformBindingsIfUnchanged(ctx.repos.environments.findById(source.id)!, { ...unrelatedChange, domainHandoffRoute: receipt });
    write(unrelatedChange);
    await expect(check('hv_plan', handoff)).rejects.toThrow(/Publish the changed project setup/);
  });

  it('saves the production host commit when previewing tenant logins for staging and rejects it after the branch advances', async () => {
    const { app, ctx, git, released, execute, owner } = hostedLoginFixture();
    const preview = await execute('hv_plan', { project, env: 'staging', scope: 'infrastructure' });
    expect(preview).toMatchObject({ ok: true, data: { environment: 'staging', confirmActions: ['database-host:logins'] } });
    const { planId } = preview.data as { planId: string };
    expect(ctx.repos.runs.findById(planId)?.plan).toMatchObject({ lockEnvironmentIds: [owner.id], productionSource: { environment: owner.name, branch: 'release', commit: released } });
    git('commit', '--allow-empty', '-qm', 'Advance production');
    git('push', '-q', 'origin', 'release');
    const changed = await execute('hv_apply', { project, planId, confirmActions: ['database-host:logins'] });
    expect(changed).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed since this plan was reviewed') } });
    expect(ctx.repos.runs.findByProjectId(app.id).map(run => run.type)).toEqual(['plan']);

    vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/unused' });
    const applyLogins = vi.spyOn(hostLogins, 'applyHostLogins').mockResolvedValue({ success: true, message: 'Created the reviewed tenant logins.' });
    const previewAgain = () => execute('hv_plan', { project, env: 'staging' });
    const unconfirmed = await previewAgain();
    await execute('hv_apply', { project, planId: (unconfirmed.data as { planId: string }).planId });
    expect(applyLogins).not.toHaveBeenCalled();
    const current = await previewAgain();
    const applied = await execute('hv_apply', { project, planId: (current.data as { planId: string }).planId, confirmActions: ['database-host:logins'] });
    expect(applied).toMatchObject({ ok: true, data: { applied: true, receipts: [{ actionId: 'database-host:logins', status: 'succeeded' }] } });
    expect(applyLogins).toHaveBeenCalledOnce();
    expect(applyLogins.mock.calls[0]?.[4]).toEqual(['database-host:logins']);
  });

  it('continues staging after a DNS export and rechecks the production host before applying', async () => {
    const { checkout, ctx, git, execute, owner, staging, exportBindings } = hostedLoginFixture();
    const exportDns = (state: string) => exportBindings(staging.id, { dnsEngine: {
      version: 1, connectionScope: 'example.com', ownedOwners: ['hosting-domain'],
      recordsEncrypted: state, ownersEncrypted: state, configurationEncrypted: state,
    } });
    await exportBindings(owner.id, { projectId: 'host-project' });
    await exportDns('before');
    git('add', '.hypervibe/bindings.json');
    git('commit', '-qm', 'Publish the original environment bindings');
    git('push', '-q', 'origin', 'release');
    const commit = git('rev-parse', 'HEAD');
    await exportDns('after');

    const plan = (env: string) => execute('hv_plan', { project, env, scope: 'infrastructure' });
    const preview = await plan(staging.name);
    expect(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true, data: { environment: staging.name } });
    const { planId } = preview.data as { planId: string };
    expect(ctx.repos.runs.findById(planId)?.plan).toMatchObject({ lockEnvironmentIds: [owner.id], productionSource: { environment: owner.name, branch: 'release', commit } });
    const apply = () => execute('hv_apply', { project, planId, confirmActions: ['database-host:logins'] });
    const blocked = { ok: false, error: { message: expect.stringContaining('Publish the changed project setup') } };
    expect(await plan(owner.name)).toMatchObject(blocked);
    await exportBindings(owner.id, { projectId: 'other-project' });
    expect(await plan(staging.name)).toMatchObject(blocked);
    expect(await apply()).toMatchObject(blocked);
    await exportBindings(owner.id, { projectId: 'host-project' });
    const file = path.join(checkout, '.hypervibe/bindings.json');
    const exported = readFileSync(file, 'utf8');
    writeFileSync(file, exported.replace('"after"', '"edited"'));
    expect(await apply()).toMatchObject(blocked);
    writeFileSync(file, exported);
    const shared = path.join(checkout, '.github/workflows/shared.yml');
    mkdirSync(path.dirname(shared), { recursive: true });
    writeFileSync(shared, 'name: shared\n');
    expect(await apply()).toMatchObject(blocked);
    rmSync(shared);

    vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/unused' });
    vi.spyOn(hostLogins, 'applyHostLogins').mockResolvedValue({ success: true, message: 'Created the reviewed tenant logins.' });
    const applied = await apply();
    expect(applied, JSON.stringify(applied.error)).toMatchObject({ ok: true, data: { applied: true } });
  });

  it('stops accepting a first staging export if the published setup makes staging live before apply', async () => {
    const { git, execute, owner, staging, spec, exportBindings } = hostedLoginFixture();
    await exportBindings(owner.id, { projectId: 'host-project' });
    git('add', '.hypervibe/bindings.json');
    git('commit', '-qm', 'Publish only the host binding');
    git('push', '-q', 'origin', 'release');
    await exportBindings(staging.id, { provider: 'cloudrun', projectId: 'child-project', environmentId: 'us-central1' });
    const preview = await execute('hv_plan', { project, env: staging.name, scope: 'infrastructure' });
    expect(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true });

    const teammate = path.join(directory, 'teammate');
    git('clone', '-q', git('remote', 'get-url', 'origin'), teammate);
    writeFileSync(path.join(teammate, '.hypervibe/spec.json'), JSON.stringify({ ...spec, environments: {
      ...spec.environments, staging: { ...spec.environments.staging, production: true, deploy: { strategy: 'branch', branch: 'release' } },
    } }));
    getGit(teammate)('commit', '-qam', 'Make staging live');
    getGit(teammate)('push', '-q', 'origin', 'trunk');
    const { planId } = preview.data as { planId: string };
    const result = await execute('hv_apply', { project, planId, confirmActions: ['database-host:logins'] });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('Publish the changed project setup') } });
  });

  it('can still preview staging-only DNS from a feature branch once its database host prerequisites are met', async () => {
    const { app, ctx, git, execute, staging } = hostedDatabaseFixture();
    git('switch', '-qc', 'feature');
    git('commit', '--allow-empty', '-qm', 'Staging work');
    vi.spyOn(databaseHost, 'hostPrerequisite').mockResolvedValue(undefined);
    vi.spyOn(sharedDatabase, 'plan').mockResolvedValue({ actions: [], warnings: [], credential: { ready: true }, reviewed: {} });
    vi.stubGlobal('fetch', (url: string) => {
      if (String(url).startsWith('https://secretmanager.googleapis.com/')) {
        const list = new URL(url).pathname.endsWith('/secrets');
        return Promise.resolve(list ? Response.json({ secrets: [] }) : Response.json({}, { status: 404 }));
      }
      throw Error('Unexpected provider request');
    });
    const domain = 'staging.example.com';
    vi.spyOn(googleDomains, 'planDomain').mockResolvedValue({ before: [], after: [], ownershipPresent: false });
    const segment = { id: 'opentofu:dns-plan', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: {} };
    vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ ready: false, descriptor: {
      version: 1, planId: 'dns-plan', segment, state: { provider: 'dns-cloudflare', projectId: app.id, environmentId: staging.id, partition: 'environment' },
      zone: { provider: 'cloudflare', zoneId: 'zone', zoneName: 'example.com', scope: { accountId: 'account' } }, owner: 'gcp-domain', domain,
      connectionId: 'cf', zoneFingerprint: 'zone-fingerprint', payloadEncrypted: 'fixture',
    }, actions: [{ id: 'dns:record', type: 'create', resource: { kind: 'domain', provider: 'dns-cloudflare', name: domain }, verified: true,
      reason: 'Create the staging verification record.', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: ['cloudflare_dns_record.proof'] } } }] });
    const result = await execute('hv_plan', { project, env: 'staging' });
    expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true, data: { environment: 'staging', actions: [{ id: 'dns:record' }] } });
    const plan = ctx.repos.runs.findById((result.data as { planId: string }).planId)?.plan;
    expect(plan).toMatchObject({ scope: 'dns-engine' });
    expect(plan).not.toHaveProperty('productionSource');
    expect(plan).not.toHaveProperty('lockEnvironmentIds');
  });

  it('checks the canonical production environment when a repository plan omits the environment', async () => {
    const { git, setupRevision, execute } = fixture();
    git('checkout', '-q', '--detach', setupRevision);
    const result = await execute('hv_plan', { project, scope: 'repository' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
  });

  it('requires a new review outside the checkout for a pre-upgrade staging plan that also locks production', async () => {
    const { app, ctx, execute } = fixture();
    const staging = ctx.repos.environments.create({ projectId: app.id, name: 'staging' });
    const production = ctx.repos.environments.create({ projectId: app.id, name: 'production' });
    const saved = ctx.repos.runs.create({ type: 'plan', projectId: app.id, environmentId: staging.id, plan: {
      kind: 'hv_plan', scope: 'domain-handoff', environmentName: staging.name, lockEnvironmentIds: [production.id],
      actions: [], warnings: [], unmanaged: [], specRevision: 1, observedFingerprint: null,
    } });
    const result = await execute('hv_apply', { planId: saved.id }, directory);
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('preview production') } });
    expect(ctx.repos.runs.findByProjectId(app.id).map(run => run.type)).toEqual(['plan']);
  });
});
