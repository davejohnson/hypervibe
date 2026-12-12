import { declareAppDatabases } from './app-database-default.fixture.js';
import { retainLocalEngineState, switchedProductionCheckout } from './production-archive.fixture.js';
import { applyInfrastructureEngine, releaseEngineServices } from '../infrastructure-engine.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { AzureTokens } from '../../adapters/providers/azure/azure-ops.client.js';
import * as engine from '../engine-shared.js';
import type { EngineConfiguration, EngineStateIdentity } from '../../domain/ports/infrastructure-engine.port.js';
import * as acr from '../../adapters/providers/azure/azure-release.client.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { CommandRegistry } from '../commands.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { createCommandContext } from '../context.js';
import * as azure from '../infrastructure-engine-azure.js';
import * as localRepository from '../local-repository.js';
import { prepareAzureRollback, releaseAzureEngineServices } from '../infrastructure-engine-azure-release.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-azure-release-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  execFileSync('git', ['init', '-q', directory]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const image = (letter: string) => 'registry.azurecr.io/app@sha256:' + letter.repeat(64);
const a = image('a'), b = image('b');
const host = 'example.azurecontainerapps.io';
const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const group = '/subscriptions/' + uuid + '/resourceGroups/hv-example/providers/Microsoft.App';

function commit(message: string) {
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

function fixture(withJob = false, environmentName = 'testing') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'azure-release', defaultPlatform: 'azure' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const connection = { subscriptionId: uuid, resourceGroup: 'hv-example' };
  const layout = azure.azureEngineLayout(project, environmentName, environment.id, connection, true);
  const appId = group + '/containerApps/' + azure.azureResourceName(layout.prefix, 'web', true);
  const workerId = group + '/containerApps/' + azure.azureResourceName(layout.prefix, 'worker', true);
  const jobId = group + '/jobs/' + azure.azureResourceName(layout.prefix, 'nightly', true);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { [environmentName]: {
    hosting: { provider: 'azure', engine: 'opentofu' }, services: { web: { healthCheckPath: '/health' }, ...(withJob ? { nightly: { workloadKind: 'cron', startCommand: 'node scheduled.js', cronSchedule: '0 1 * * *' } } : {}) },
  } } });
  writeFileSync(path.join(directory, 'Dockerfile'), 'FROM scratch\n');
  execFileSync('git', ['-C', directory, 'add', 'Dockerfile']);
  const original = commit('release A');
  ctx.repos.environments.updatePlatformBindings(environment.id, { azure: { kind: 'opentofu', image: a, imageCommit: original } });
  const binding = () => azure.azureBinding(ctx.repos.environments.findById(environment.id)!);
  const state = { createdAt: '2026-01-01T00:00:00Z', mode: 'healthy', patched: false, exists: true, patches: 0, missingStatus: 404, hosts: [] as string[] };
  let jobImage = a;
  let requestedImage: string | undefined;
  const currentImage = () => state.patched ? (requestedImage ?? b) : a;
  const tokens = new AzureTokens({ tenantId: 't', clientId: 'c', clientSecret: 's' }, async (input, init) => {
    const url = new URL(String(input));
    if (url.host === 'login.microsoftonline.com') return Response.json({ access_token: 'token', expires_in: 3600 });
    if (url.host === host) {
      if (state.mode === 'replacement during health') state.createdAt = '2026-02-01T00:00:00Z';
      state.hosts.push(url.href);
      return new Response('application response', { status: state.patched && state.mode === 'unhealthy' ? 500 : state.patched && state.mode === 'redirect' ? 302 : 200 });
    }
    if (url.host === 'management.azure.com' && url.pathname === jobId) {
      if (init?.method === 'PATCH') { jobImage = b; return Response.json({}, { status: 202 }); }
      return Response.json({ id: jobId, properties: { provisioningState: jobImage === b ? 'Failed' : 'Succeeded',
        template: { containers: [{ name: 'app', image: jobImage }] } } });
    }
    if (url.host === 'management.azure.com' && (url.pathname === workerId || url.pathname === workerId + '/revisions/worker-a')) {
      if (state.missingStatus !== 200) return Response.json({}, { status: state.missingStatus });
      const revision = url.pathname !== workerId;
      return Response.json({ id: url.pathname, properties: { provisioningState: revision ? 'Provisioned' : 'Succeeded', healthState: 'Healthy', active: true,
        latestRevisionName: 'worker-a', latestReadyRevisionName: 'worker-a', template: { containers: [{ name: 'app', image: a }] } } });
    }
    if (url.host !== 'management.azure.com' || !url.pathname.startsWith(appId)) throw new Error('Unexpected Azure destination');
    if (!state.exists) return Response.json({}, { status: 404 });
    if (init?.method === 'PATCH') {
      requestedImage = JSON.parse(String(init.body)).properties.template.containers[0].image;
      state.patches++; state.patched = true;
      if (state.mode === 'lost') throw new Error('Response lost after Azure accepted the update');
      return Response.json({}, { status: 202 });
    }
    if (state.patched && state.mode === 'lost') return Response.json({}, { status: 503 });
    const prior = state.patched && state.mode === 'prior';
    const invalid = (mode: string) => state.patched && state.mode === mode;
    const routed = currentImage() === b && !prior ? 'rev-b' : 'rev-a';
    const template = (img: string) => ({ containers: [{ name: 'app', image: img }] });
    if (url.pathname.includes('/revisions/')) {
      const rev = url.pathname.split('/').at(-1)!;
      return Response.json({ id: (invalid('wrong-revision') ? appId + '-other' : appId) + '/revisions/' + rev, properties: { active: routed === rev, trafficWeight: invalid('split') ? 50 : routed === rev ? 100 : 0,
        provisioningState: 'Provisioned', healthState: invalid('unknown-health') ? 'None' : 'Healthy', template: template(rev === 'rev-b' && !invalid('wrong-image') ? b : a) } });
    }
    return Response.json({ id: invalid('wrong-app') ? appId + '-other' : appId, systemData: { createdAt: state.createdAt }, location: 'northeurope', properties: {
      template: template(currentImage()), provisioningState: prior ? 'Failed' : 'Succeeded',
      latestRevisionName: currentImage() === b ? 'rev-b' : 'rev-a', latestReadyRevisionName: routed,
      configuration: { activeRevisionsMode: 'Single', ingress: { fqdn: invalid('changed-host') ? 'other.example' : host, traffic: [{ latestRevision: true, weight: 100 }] } },
    } });
  });
  vi.spyOn(azure, 'resolveAzureEngineContext').mockImplementation(async () => ({ ...layout, project, environmentName,
    environment: ctx.repos.environments.findById(environment.id)!, tokens, connection,
    shared: { ...layout.shared, registryId: 'registry', registryLoginServer: 'registry.azurecr.io' },
  } as azure.AzureEngineContext));
  const build = vi.spyOn(acr, 'buildWithAcrTasks').mockImplementation(async (_tokens, params) => ({ image: params.source.commitSha === original ? a : b }));
  const connect = () => {
    vi.stubGlobal('fetch', tokens.fetchImpl);
    if (!ctx.repos.connections.findBestVerifiedMatch('azure', project.name)) {
      const connection = ctx.repos.connections.create({ provider: 'azure', scope: project.name, credentialsEncrypted: ctx.secretStore.encryptObject({
        tenantId: uuid, subscriptionId: uuid, clientId: uuid, deployPrincipalId: uuid, resourceGroup: 'hv-example', location: 'northeurope',
        clientSecret: 'fixture-only-secret', clientSecretExpiresAt: '2099-01-01T00:00:00Z',
      }) });
      ctx.repos.connections.updateStatus(connection.id, 'verified');
    }
  };
  const plan = async (change: 'create' | 'noop' = 'create', storage?: 'create' | 'noop') => {
    connect();
    let initialImage: string | undefined;
    vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan: async ({ configuration }: { configuration: { files: Record<string, unknown> } }) => {
      const apps = configuration.files['apps.tf.json'] as { resource: { azurerm_container_app?: Record<string, { template: Array<{ container: Array<{ image: string }> }> }> } } | undefined;
      const entries = Object.entries(apps?.resource.azurerm_container_app ?? {});
      const actions = entries.map(([name, app]) => {
        initialImage = app.template[0]!.container[0]!.image;
        return { id: 'service:' + name, type: change, verified: true, reason: 'Review workload creation.', resource: { kind: 'service', provider: 'azure', name },
          metadata: { engineSegment: { engine: 'opentofu', id: 'opentofu:preview', planDigest: 'd', configurationDigest: 'c', engineVersion: '1', providerVersions: {}, addresses: ['azurerm_container_app.' + name] } } };
      });
      const files = storage && configuration.files['storage.tf.json'] ? [{ id: 'storage:images', type: storage, verified: true,
        resource: { kind: 'storage', name: 'images', provider: 'azure' }, reason: 'Review Blob storage.' }] : [];
      return { ok: true, blockers: [], actions: [...actions, ...files] };
    } } as never);
    const result = await azure.planAzureInfrastructureEngine(ctx, { project, spec, environmentName, specRevision: 1 });
    return { result, initialImage };
  };
  const run = async (services?: string[]) => {
    const result = await releaseAzureEngineServices(ctx, { project, spec, environmentName, specRevision: 1, sourceDirectory: directory, services });
    if ('blocked' in result) throw new Error(result.blocked);
    return result.results[0]!;
  };
  return { ctx, project, spec, environment, layout, appId, jobId, state, original, build, binding, run, plan, connect };
}

it.each([true, false])('only retains a legacy Blob region mismatch on an existing container (backups %s)', async automatedBackups => {
  const f = fixture();
  f.spec.environments.testing!.storage = { images: { type: 'bucket', provider: 'azureblob', region: 'canadaeast', injectInto: ['web'], ...(automatedBackups && { automatedBackups: true }) } };
  const issue = expect.stringMatching(/images.*canadaeast.*northeurope/);
  expect((await f.plan('noop', 'create')).result).toMatchObject({ blocked: [issue] });
  expect((await f.plan('noop', 'noop')).result).toMatchObject({ warnings: expect.arrayContaining([issue]) });
});

it('includes setup placement in the saved Azure review for a restricted app', async () => {
  const f = fixture();
  f.spec.environments.testing!.hosting.allowedRegions = ['northeurope'];
  const { result } = await f.plan();
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  const saved = f.ctx.repos.runs.findById(result.planRunId)?.plan;
  expect(saved).toMatchObject({ warnings: expect.arrayContaining([expect.stringMatching(/Azure setup.*northeurope.*Key Vault/)]) });
  const report = f.ctx.repos.runs.planReport(result.planRunId)!;
  expect(readFileSync(report.htmlPath, 'utf8')).toContain('Azure setup is in northeurope');
});

it('does not apply a saved Azure plan after the default region changes', async () => {
  const f = fixture();
  const { result } = await f.plan();
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  const stored = f.ctx.repos.connections.findBestVerifiedMatch('azure', f.project.name)!;
  const credentials = f.ctx.secretStore.decryptObject<Record<string, unknown>>(stored.credentialsEncrypted);
  f.ctx.repos.connections.updateCredentials(stored.id, f.ctx.secretStore.encryptObject({ ...credentials, location: 'westus2' }));
  f.ctx.repos.connections.updateStatus(stored.id, 'verified');
  expect(await applyInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1,
    planId: result.planRunId, confirmActions: result.confirmActions })).toMatchObject({ kind: 'blocked', reason: expect.stringMatching(/region.*hv_plan/i) });
});

it('retires old imported database names only after their plan is applied and keeps them out of later workloads', async () => {
  const f = fixture();
  f.connect();
  const desired = f.spec.environments.testing!;
  desired.database = { provider: 'azure-postgres', engine: 'postgres', placement: 'dedicated' };
  desired.services.web!.databaseEnvAliases = { APP_DB: 'DIRECT_URL', OLDER_DB: 'DATABASE_URL' };
  const binding = { ...f.binding(), databaseLoginAt: '2026-01-01', databasePlacement: 'dedicated' };
  const environment = () => f.ctx.repos.environments.findById(f.environment.id)!;
  const setImports = (importedSecrets: string[], pendingImportedSecrets: string[]) => f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    azure: binding, engine: { importedSecrets, pendingImportedSecrets },
  });
  setImports(['APP_DB'], []);
  const configurations: EngineConfiguration[] = [];
  const plan = vi.fn(async (request: { configuration: EngineConfiguration }) => {
    configurations.push(request.configuration);
    return { ok: true, blockers: [], actions: [] };
  });
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan, inspectState: async () => ({ ok: true, present: false }) } as never);
  const params = { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'testing' };
  const review = async () => {
    const planned = await azure.planAzureInfrastructureEngine(f.ctx, params);
    if ('blocked' in planned) throw new Error(planned.blocked.join(' '));
    return planned;
  };
  const old = await review();
  expect(environment().platformBindings.engine).toEqual({ importedSecrets: ['APP_DB'], pendingImportedSecrets: [] });
  setImports(['APP_DB'], ['OLDER_DB']);
  expect(await applyInfrastructureEngine(f.ctx, { ...params, planId: old.planRunId, confirmActions: old.confirmActions }))
    .toMatchObject({ kind: 'blocked', reason: expect.stringContaining('target database aliases') });
  const current = await review();
  expect(current.actions).toContainEqual(expect.objectContaining({ id: 'database-alias-imports:retain',
    metadata: expect.objectContaining({ keys: ['APP_DB', 'OLDER_DB'] }) }));
  const applied = await applyInfrastructureEngine(f.ctx, { ...params, planId: current.planRunId, confirmActions: current.confirmActions });
  if (applied.kind === 'blocked') throw new Error(applied.reason);
  expect(applied.result.success, applied.result.error).toBe(true);
  expect(environment().platformBindings.engine).toEqual({ importedSecrets: [], pendingImportedSecrets: [], retainedDatabaseAliasImports: ['APP_DB', 'OLDER_DB'] });
  delete desired.services.web!.databaseEnvAliases;
  configurations.length = 0;
  expect((await review()).actions.some(action => action.id === 'database-alias-imports:retain')).toBe(false);
  const final = configurations.find(config => config.resources['azurerm_container_app.web']);
  expect(final).toBeDefined();
  expect(JSON.stringify(final!.files)).not.toMatch(/APP_DB|OLDER_DB|testing--app-db|testing--older-db/);
});

it.each(['production', 'staging'])('stops when Azure would create the shared server and no environment records a PostgreSQL version (planning %s)', async environmentName => {
  const f = fixture(false, 'production');
  f.connect();
  const spec = await declareAppDatabases(f.ctx, f.project, 'azure');
  // Planning any environment plans the shared server, so the stop does not depend on which one is selected.
  delete spec.environments.production!.database;
  const plan = vi.fn(async () => ({ ok: true, blockers: [], actions: [{ id: 'shared:database', type: 'create', verified: true,
    resource: { kind: 'database', name: 'shared database server', provider: 'azure' }, reason: 'OpenTofu will create azurerm_postgresql_flexible_server.postgres.' }] }));
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const result = await azure.planAzureInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 2, environmentName });
  expect(result).toEqual({ blocked: [expect.stringMatching(/^The new database server for staging needs a PostgreSQL version.*do not ask the user to pick.*Azure's current stable version.*environments\.staging\.database\.version/)] });
});

it('plans both newly declared databases on one private Flexible Server and retires only the staging tenant', async () => {
  const f = fixture(false, 'production');
  f.connect();
  const spec = await declareAppDatabases(f.ctx, f.project, 'azure');
  const plan = vi.fn(async (_request: { configuration: EngineConfiguration; state: EngineStateIdentity; destroy?: boolean }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan } as never);
  for (const environmentName of ['production', 'staging']) {
    const result = await azure.planAzureInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 2, environmentName });
    if ('blocked' in result) throw new Error(result.blocked.join(' '));
    expect(result.actions.find(action => action.id === 'database-login:postgres')?.metadata?.host).toBe(f.layout.shared.databaseHost);
    const server = plan.mock.calls.map(([request]) => request.configuration.files['database.tf.json']).filter(Boolean);
    expect(server).toHaveLength(1);
    expect(server[0]).toMatchObject({ resource: { azurerm_postgresql_flexible_server: { postgres: { name: f.layout.shared.serverName, public_network_access_enabled: false } } } });
    plan.mockClear();
  }
  const removal = await azure.planAzureTeardown(f.ctx, { project: f.project, spec, specRevision: 2, environmentName: 'staging' });
  if ('blocked' in removal) throw new Error(removal.blocked.join(' '));
  expect(removal.actions.find(action => action.id === 'database-drop:postgres')).toMatchObject({
    resource: { name: 'staging database' }, metadata: { host: f.layout.shared.databaseHost },
  });
  expect(removal.actions.find(action => action.id === 'cleanup:leftovers')?.metadata?.sharedRemoved).toBe(false);
  expect(removal.warnings.join(' ')).toContain(`hv_connections provider="azure" action="remove-project" project="${f.project.name}"`);
  expect(plan.mock.calls.some(([request]) => request.state.partition === 'project-shared')).toBe(false);
});

it('refuses a service-only secret when the shared runtime identity can grant data access to its vault', async () => {
  const f = fixture(true);
  f.connect();
  const spec = projectSpecSchema.parse({ ...f.spec, secrets: { SIGNING_KEY: { ownership: 'hypervibe',
    generator: 'random-base64url-32-v1', generation: 1, environments: ['testing'], services: ['nightly'] } } });
  const role = '8b54135c-b56d-4d72-a534-26097cfdc8d8';
  let scope = f.layout.vault.id;
  let paginated = false;
  let lastPage: Response | undefined;
  const fallback = fetch;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const request = new URL(url);
    if (request.hostname === new URL(f.layout.vault.uri).hostname && request.pathname === '/secrets') return Response.json({ value: [] });
    if (request.pathname.endsWith('/userAssignedIdentities/' + f.layout.prefix + '-runtime')) return Response.json({ properties: { principalId: uuid } });
    if (request.pathname.endsWith('/roleAssignments') && request.searchParams.get('$filter') === `principalId eq '${uuid}'`) {
      if (paginated && !request.searchParams.has('page')) return Response.json({ value: [], nextLink: request.href + '&page=2' });
      if (lastPage) return lastPage;
      return Response.json({ value: [{ properties: { principalId: uuid, scope, roleDefinitionId: '/providers/Microsoft.Authorization/roleDefinitions/' + role } }] });
    }
    return fallback(url, init);
  });
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan: async () => ({ ok: true, blockers: [], actions: [] }) } as never);
  const plan = () => azure.planAzureInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'testing' });
  expect(await plan()).toEqual({ blocked: [expect.stringMatching(/Key Vault Data Access Administrator.*SIGNING_KEY/)] });
  paginated = true;
  expect(await plan()).toEqual({ blocked: [expect.stringMatching(/Key Vault Data Access Administrator.*SIGNING_KEY/)] });
  scope += '-other';
  expect(await plan()).toHaveProperty('actions');
  for (const incomplete of [new Response(null, { status: 503 }), Response.json({ value: [] }, { status: 206 }),
    Response.json({ value: [], nextLink: false })]) {
    lastPage = incomplete;
    expect(await plan()).toEqual({ blocked: [expect.stringContaining('complete list of roles')] });
  }
});

it.each(['server ID', 'environment scope', 'missing scope'])('checks the production shared server %s before provisioning staging in another Azure subscription', async evidence => {
  const f = fixture(false, 'production');
  f.connect();
  const spec = await declareAppDatabases(f.ctx, f.project, 'azure');
  const previousSubscription = 'dddddddd-aaaa-bbbb-cccc-eeeeeeeeeeee';
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, evidence === 'server ID' ? {
    azure: { kind: 'opentofu', databasePlacement: 'app', database: { serverId: f.layout.shared.serverId.replace(uuid, previousSubscription) } },
  } : { ...(evidence === 'environment scope' && { provider: 'azure', projectId: previousSubscription, environmentId: 'hv-example' }),
    azure: { kind: 'opentofu', databaseLoginAt: '2026-10-01' } });
  const plan = vi.fn(async () => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const result = await azure.planAzureInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 2, environmentName: 'staging' });
  expect(result).toEqual({ blocked: [expect.stringContaining('production')] });
  expect(plan).not.toHaveBeenCalled();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { provider: 'azure', projectId: uuid, environmentId: 'hv-example',
    azure: { kind: 'opentofu', databasePlacement: 'app', database: { serverId: f.layout.shared.serverId } } });
  const ready = await azure.planAzureInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 2, environmentName: 'staging' });
  expect(ready).toHaveProperty('actions');
});

it.each([false, true])('rechecks Azure ownership before both plan and apply when a retained declaration is incomplete (missing database: %s)', async missingDatabase => {
  const f = fixture(false, 'staging');
  f.connect();
  if (missingDatabase) f.spec.environments.omitted = { ...f.spec.environments.staging! };
  const plan = vi.fn(async () => ({ ok: true, blockers: [], actions: [] }));
  const apply = vi.fn();
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan, apply } as never);
  const params = { project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1 };
  const reviewed = await azure.planAzureTeardown(f.ctx, params);
  if ('blocked' in reviewed) throw new Error(reviewed.blocked.join(' '));
  plan.mockClear();
  const sibling = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'omitted' });
  f.ctx.repos.environments.updatePlatformBindings(sibling.id, { azure: { kind: 'opentofu', databaseLoginAt: '2026-11-20' } });
  expect(await azure.planAzureTeardown(f.ctx, params)).toMatchObject({ blocked: [expect.stringContaining('omitted')] });
  expect(plan).not.toHaveBeenCalled();
  expect(await applyInfrastructureEngine(f.ctx, { ...params, planId: reviewed.planRunId, confirmActions: reviewed.confirmActions }))
    .toMatchObject({ kind: 'blocked', reason: expect.stringContaining('omitted') });
  expect(apply).not.toHaveBeenCalled();
});

it('reviews stuck Azure teardown separately, then refreshes the plan so Tofu does not delete the missing subnet', async () => {
  const f = fixture();
  f.connect();
  const { appsEnvironmentId, networkId, label } = f.layout.shared;
  const subnet = networkId + '/subnets/apps';
  const tags = { 'managed-by': 'hypervibe', 'hv-shared': label };
  const present = new Map([
    [appsEnvironmentId, { provisioningState: 'ScheduledForDelete', vnetConfiguration: { infrastructureSubnetId: subnet } }],
    [networkId, { provisioningState: 'Succeeded', subnets: [{ id: subnet, properties: {} }] }],
  ]);
  const deletes: string[] = [];
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const id = new URL(input).pathname;
    if (id !== appsEnvironmentId && id !== networkId) return fetch(input, init);
    if (init?.method === 'DELETE') {
      deletes.push(id);
      present.delete(id);
      return new Response(null, { status: 202 });
    }
    return present.has(id) ? Response.json({ id, tags, properties: present.get(id) }) : new Response(null, { status: 404 });
  });
  const apply = vi.fn();
  const plan = vi.fn(async ({ state }: { state: EngineStateIdentity }) => ({ ok: true, blockers: [], actions:
    state.partition === 'project-shared' && present.size ? [
      ['shared:apps', 'azurerm_container_app_environment.main'], ['shared:network', 'azurerm_virtual_network.main'], ['shared:network', 'azurerm_subnet.apps'],
    ].map(([id, address]) => ({ id, reason: 'Remove Azure resource.', resource: { kind: 'service', name: id, provider: 'azure' }, type: 'destroy', verified: true,
      metadata: { engineSegment: { id: 'shared', engine: 'opentofu', planDigest: 'reviewed', addresses: [address] } } })) : [],
  }));
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan, apply } as never);
  const params = { project: f.project, spec: f.spec, environmentName: 'testing', specRevision: 1 };
  const reviewed = await azure.planAzureTeardown(f.ctx, params);
  if ('blocked' in reviewed) throw new Error(reviewed.blocked.join(' '));
  expect(reviewed.actions.map(action => action.id)).toEqual(['shared-repair:stuck-teardown']);
  expect(deletes).toEqual([]);
  const applied = await applyInfrastructureEngine(f.ctx, { ...params, planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
  if (applied.kind === 'blocked') throw new Error(applied.reason);
  expect(applied.result.success, applied.result.error).toBe(true);
  expect(deletes).toEqual([networkId, appsEnvironmentId]);
  expect(apply).not.toHaveBeenCalled();
  const refreshed = await azure.planAzureTeardown(f.ctx, params);
  expect(refreshed).toMatchObject({ actions: [{ id: 'cleanup:leftovers' }] });
});

it.each(['app', 'dedicated'] as const)('tears down %s placement while retaining a sibling with the other placement', async (placement) => {
  const f = fixture(false, 'staging');
  f.connect();
  const selected = f.spec.environments.staging!;
  selected.database = { provider: 'azure-postgres', engine: 'postgres', placement };
  f.spec.environments.customer = { ...selected, database: { ...selected.database, placement: placement === 'app' ? 'dedicated' : 'app' } };
  const requests: Array<{ state: EngineStateIdentity; configuration: EngineConfiguration; destroy?: boolean; verifyPlannedChanges?: (v: unknown) => boolean }> = [];
  vi.spyOn(engine, 'openTofuEngine').mockResolvedValue({ plan: async (request: typeof requests[number]) => {
    requests.push(request);
    return { ok: true, blockers: [], actions: [] };
  } } as never);
  const result = await azure.planAzureTeardown(f.ctx, { project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1 });
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  const prerequisites = requests.find(req => req.state.environmentId === f.environment.id + '-build')!;
  expect(prerequisites.destroy).toBe(true);
  expect(Boolean(prerequisites.configuration.files['database.tf.json'])).toBe(placement === 'dedicated');
  const shared = requests.find(req => req.state.partition === 'project-shared');
  if (placement === 'app') {
    expect(shared!.destroy).toBeUndefined();
    expect(shared!.configuration.files['database.tf.json']).toBeUndefined();
    expect(shared!.configuration.files['database-dns.tf.json']).toBeDefined();
    const removal = (address: string, id = f.layout.shared.serverId) => ({ resource_changes: [{ mode: 'managed', address, change: {
      actions: ['delete'], before: { id, tags: { 'managed-by': 'hypervibe', 'hv-shared': f.layout.shared.label } },
    } }] });
    expect(shared!.verifyPlannedChanges!(removal('azurerm_postgresql_flexible_server.postgres'))).toBe(true);
    expect(shared!.verifyPlannedChanges!(removal('azurerm_postgresql_flexible_server.postgres', f.layout.shared.serverId + '-foreign'))).toBe(false);
    for (const retained of ['azurerm_private_dns_zone.postgres', 'azurerm_virtual_network.main', 'azurerm_container_registry.images']) {
      expect(shared!.verifyPlannedChanges!(removal(retained))).toBe(false);
    }
  } else {
    expect(shared).toBeUndefined();
  }
  expect(result.actions.some(action => action.id === 'database-drop:postgres')).toBe(false);
  expect(result.actions.find(action => action.id === 'cleanup:leftovers')?.metadata?.sharedRemoved).toBe(false);
});

it('explains the legacy dedicated label for a bound shared Azure tenant on a noop plan', async () => {
  const f = fixture();
  f.spec.environments.testing!.database = { provider: 'azure-postgres', engine: 'postgres', placement: 'dedicated' };
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { ...f.binding(), databaseLoginAt: '2026-11-20T00:00:00Z' } });
  const { result } = await f.plan('noop');
  expect(result).toHaveProperty('warnings');
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  expect(result.actions.every(action => action.type === 'noop')).toBe(true);
  expect(result.warnings).toContainEqual(expect.stringMatching(/dedicated.*shared.*placement.*app/i));
});

it('builds the admitted production archive on Azure after the checkout changes', async () => {
  const f = fixture(false, 'production');
  retainLocalEngineState(directory, f.layout.state);
  const selected = await switchedProductionCheckout(directory, f.spec);
  await selected.run(() => releaseEngineServices(f.ctx, {project: f.project, spec: f.spec, environmentName: 'production',
    specRevision: 1, sourceDirectory: selected.checkout}));
  expect(f.build).toHaveBeenCalledOnce();
  const request = f.build.mock.calls[0]![1].source;
  expect(execFileSync('tar', ['xzOf', '-', 'version.txt'], {input: request.archive, encoding: 'utf8'})).toBe('published');
  expect(request.commitSha).toBe(selected.source.commit);
});

it('rolls back the exact Azure image by Git SHA and verifies the routed revision', async () => {
  const f = fixture();
  f.spec.environments.testing!.database = { provider: 'azure-postgres', engine: 'postgres' };
  new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
  expect(await f.run()).toMatchObject({ status: 'released', imageUri: a });
  commit('release B');
  expect(await f.run()).toMatchObject({ status: 'released', imageUri: b });
  const commands = new CommandRegistry();
  registerHvDeployTools(commands, f.ctx);
  const input = { project: f.project.name, env: 'testing', toSha: f.original };
  const builds = f.build.mock.calls.length;
  const patches = f.state.patches;
  f.state.createdAt = '2026-02-01T00:00:00Z';
  expect((await commands.execute('hv_rollback', input)).ok).toBe(false);
  expect(f.state.patches).toBe(patches);
  f.state.createdAt = '2026-01-01T00:00:00Z';
  f.state.mode = 'replacement during health';
  expect((await commands.execute('hv_rollback', input)).ok).toBe(false);
  expect(f.state.patches).toBe(patches + 1);
  f.state.createdAt = '2026-01-01T00:00:00Z';
  f.state.mode = 'healthy';
  const result = await commands.execute('hv_rollback', input);
  expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true, data: { rollbackToSha: f.original,
    results: [{ service: 'web', imageUri: a, status: 'released' }] } });
  expect(f.binding()).toMatchObject({ image: a, imageCommit: f.original, verifiedWebReleases: { web: { image: a, hostname: host } } });
  expect(f.build.mock.calls).toHaveLength(builds);
});

it('accepts legacy receipt paths only when Azure confirms the workload predates the GitHub attempt and pins it for the write', async () => {
  const f = fixture();
  expect(await f.run()).toMatchObject({ status: 'released' });
  const workload = { name: 'web', kind: 'web' as const, resource: f.appId, image: a };
  const prepare = (runStartedAt?: string) => prepareAzureRollback(f.ctx, {
    project: f.project, spec: f.spec, environmentName: 'testing',
    candidate: { commit: f.original, sourceRunId: '123', runStartedAt, workloads: [workload] },
  });
  const patches = f.state.patches;
  for (const start of [undefined, 'invalid date', '2026-01-01T00:00:00Z', '2025-12-31T23:59:59Z']) {
    expect(await prepare(start)).toHaveProperty('blocked');
  }
  const start = '2026-01-01T00:00:01Z';
  const verified = await prepare(start);
  if ('blocked' in verified) throw new Error(verified.blocked);
  f.state.createdAt = '2026-01-02T00:00:00Z';
  await expect(verified.release(workload)).rejects.toThrow(/original workload creation time/);
  expect(f.state.patches).toBe(patches);
});

it.each(['prior', 'unhealthy', 'lost'])('preserves the verified image for planning after B rolls out with outcome %s', async mode => {
  const f = fixture();
  expect(await f.run()).toMatchObject({ service: 'web', status: 'released' });
  const previous = f.binding();
  commit('release B');
  f.state.mode = mode;
  const failed = await f.run();
  expect(failed.status).not.toBe('released');
  expect(f.binding()).toEqual(previous);
  expect(f.binding().image).toBe(a);
  expect(previous).toMatchObject({ verifiedWebReleases: { web: { image: a, commit: f.original, revisionId: f.appId + '/revisions/rev-a', hostname: host } } });
  if (mode === 'lost') expect(failed.message).toMatch(/unknown|could not confirm/i);
  else expect(failed).toMatchObject({
    observedServing: { revisionId: f.appId + '/revisions/' + (mode === 'prior' ? 'rev-a' : 'rev-b'), image: mode === 'prior' ? a : b, hostname: host },
    health: { status: mode === 'prior' ? 200 : 500, path: '/health' },
  });
  expect(f.state.hosts).toContain('https://' + host + '/health');
  const planned = await f.plan();
  expect(planned.result).not.toHaveProperty('blocked');
  expect(planned.initialImage).toBe(a);
  if (mode === 'prior') {
    expect(await f.run()).toMatchObject({ status: 'failed', message: expect.stringMatching(/deploy a corrected commit/i) });
    expect(f.binding()).toEqual(previous);
    expect(f.state.patches).toBe(1);
  }
  // A retry needs fresh provider and HTTP evidence, even for the exact same commit.
  f.state.mode = 'healthy';
  const retried = await f.run();
  expect(retried).toMatchObject({ status: 'released', observedServing: { image: b, hostname: host } });
  expect(f.binding()).toMatchObject({ image: b, verifiedWebReleases: { web: { image: b } } });
  expect(f.state.patches).toBe(1);
});

it.each([true, false])('blocks a failed legacy image for a new workload (retrying the original commit = %s)', async sameCommit => {
  const f = fixture();
  const broken = commit('historical B');
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { image: b, imageCommit: broken } });
  f.state.patched = true;
  const before = (await f.plan()).result;
  if ('blocked' in before) throw new Error(before.blocked.join(' '));
  planRunDocumentSchema.parse(f.ctx.repos.runs.findById(before.planRunId)?.plan);
  f.state.patched = false;
  if (!sameCommit) { commit('try another candidate'); f.build.mockResolvedValue({ image: image('c') }); }
  f.state.mode = 'prior';
  expect(await f.run()).toMatchObject({ status: 'failed' });
  expect(f.build).toHaveBeenCalledTimes(sameCommit ? 0 : 1);
  expect(await applyInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: before.planRunId, confirmActions: [] }))
    .toMatchObject({ kind: 'blocked', reason: expect.stringMatching(/incomplete web release/i) });
  expect(f.binding().verifiedWebReleases).toBeUndefined();
  expect((await f.plan()).result).toMatchObject({ blocked: [expect.stringMatching(/incomplete web release/i)] });
  expect((await f.plan('noop')).result).not.toHaveProperty('blocked');
});

it('only builds the first image after confirmed absence and leaves the serving history empty', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: {} });
  f.state.exists = false;
  expect(await f.run()).toMatchObject({ status: 'released', service: 'image' });
  expect(f.binding()).toMatchObject({ image: a, imageCommit: f.original, naming: 2 });
  expect(f.binding().verifiedWebReleases).toBeUndefined();
  expect(f.state.patches).toBe(0);
  expect((await f.plan()).initialImage).toBe(a);
  // A historical first-build-only run has no explicit imageEvidence field.
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { image: a, imageCommit: f.original } });
  expect((await f.plan()).result).not.toHaveProperty('blocked');
});

it.each(['wrong-app', 'wrong-revision', 'split', 'changed-host', 'unknown-health', 'wrong-image'])('does not promote B with %s evidence', async mode => {
  const f = fixture();
  expect((await f.run()).status).toBe('released');
  const previous = f.binding();
  commit('release B'); f.state.mode = mode;
  expect((await f.run()).status).not.toBe('released');
  expect(f.binding()).toEqual(previous);
  expect(f.state.hosts.every(url => url === 'https://' + host + '/health')).toBe(true);
});

it('preserves the declared HTTP policy for a redirect answered by the exact original hostname', async () => {
  const f = fixture();
  await f.run(); commit('release B'); f.state.mode = 'redirect';
  expect(await f.run()).toMatchObject({ status: 'released', health: { status: 302 }, observedServing: { hostname: host, image: b } });
});

it('does not seed from an older failed build when planning is the first upgraded command', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { image: b, imageCommit: 'b'.repeat(40) } });
  expect((await f.plan()).result).toMatchObject({ blocked: [expect.stringMatching(/saved Azure image/i)] });
  expect((await f.plan('noop')).result).not.toHaveProperty('blocked');
  expect(f.state.patches).toBe(0);
});

it('keeps the environment seed when the scheduled job fails after Azure accepted its update', async () => {
  const f = fixture(true);
  await f.run(); commit('release B');
  await f.run();
  expect(f.binding()).toMatchObject({ image: a, verifiedWebReleases: { web: { image: b } } });
});

it('can recover the seed by releasing to all existing workloads before a new worker is created', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { image: a, imageCommit: f.original, imageEvidence: 'unverified' } });
  f.spec.environments.testing!.services.worker = { ...f.spec.environments.testing!.services.web!, workloadKind: 'worker', startCommand: 'node worker.js' };
  commit('healthy update');
  f.state.missingStatus = 403;
  await f.run(['web']);
  expect(f.binding().image).toBe(a);
  f.state.missingStatus = 404;
  await f.run(['web']);
  expect(f.binding()).toMatchObject({ imageEvidence: 'release', image: b });
  expect((await f.plan()).result).not.toHaveProperty('blocked');
});

it('keeps a known failed web image out of plans that replace the web service with a worker', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { image: a, imageCommit: f.original, imageEvidence: 'unverified' } });
  f.spec.environments.testing!.services = { worker: { ...f.spec.environments.testing!.services.web!, workloadKind: 'worker', startCommand: 'node worker.js' } };
  expect((await f.plan()).result).toMatchObject({ blocked: [expect.stringMatching(/incomplete web release/i)] });
});

it.each([a, b])('checks a removed web app before planning a new worker from a legacy seed', async seed => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    azure: { image: seed, imageCommit: seed === a ? f.original : 'b'.repeat(40) },
    services: { web: { workloadKind: 'web', resourceType: 'container-app', serviceId: f.appId, region: 'northeurope', url: 'https://' + host } },
  });
  f.spec.environments.testing!.services = { worker: { ...f.spec.environments.testing!.services.web!, workloadKind: 'worker', startCommand: 'node worker.js' } };
  const planned = await f.plan();
  if (seed === b) expect(planned.result).toMatchObject({ blocked: [expect.stringMatching(/saved Azure image/i)] });
  else {
    expect(planned.result).not.toHaveProperty('blocked');
    expect(f.state.hosts).toContain('https://' + host + '/');
  }
  expect(f.state.patches).toBe(0);
});

it('can verify an older worker-only seed without requiring public web ingress', async () => {
  const f = fixture();
  f.state.missingStatus = 200;
  f.spec.environments.testing!.services = { worker: { ...f.spec.environments.testing!.services.web!, workloadKind: 'worker', startCommand: 'node worker.js' } };
  expect((await f.plan()).result).not.toHaveProperty('blocked');
  expect(f.state.hosts).toEqual([]);
  expect(f.state.patches).toBe(0);
});

it('requires every retained workload to be absent before building a first image', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    services: { web: { workloadKind: 'web', resourceType: 'container-app', serviceId: f.appId } },
  });
  f.spec.environments.testing!.services = { worker: { ...f.spec.environments.testing!.services.web!, workloadKind: 'worker', startCommand: 'node worker.js' } };
  commit('replacement worker');
  await expect(f.run()).rejects.toThrow(/absent/i);
  expect(f.build).not.toHaveBeenCalled();
  expect(f.binding().image).toBe(a);
  f.state.exists = false;
  await f.run();
  expect(f.binding()).toMatchObject({ image: b, imageEvidence: 'bootstrap' });
});

it('verifies the applied hostname on the first release after an upgrade', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    services: { web: { workloadKind: 'web', resourceType: 'container-app', serviceId: f.appId, url: 'https://original.azurecontainerapps.io' } },
  });
  commit('new web version');
  expect(await f.run()).toMatchObject({ status: 'unknown' });
  expect(f.state.patches).toBe(0);
  expect(f.binding()).toMatchObject({ image: a, imageEvidence: 'unverified' });
});

it('does not advance the environment image after releasing only the desired services while a retained job exists', async () => {
  const f = fixture(true);
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    services: { nightly: { workloadKind: 'cron', resourceType: 'container-job', serviceId: f.jobId } },
  });
  delete f.spec.environments.testing!.services.nightly;
  commit('new web version');
  expect(await f.run()).toMatchObject({ status: 'released' });
  expect(f.binding()).toMatchObject({ image: a, verifiedWebReleases: { web: { image: b } } });
});

// Same gap as the one observed live on AWS on 2026-12-01: a service added by a plan was created from the image of
// the last release, so it could not start when its code was newer than that release.
it('builds the checked-out commit for a service the plan creates, and leaves the release record alone', async () => {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { azure: { kind: 'opentofu', image: a, imageCommit: f.original, imageEvidence: 'release' } });
  const checkout = vi.spyOn(localRepository, 'localRepositoryFor').mockReturnValue(directory);

  // The checkout is the released commit: nothing to build.
  const same = await f.plan();
  if ('blocked' in same.result) throw new Error(same.result.blocked.join(' '));
  expect(same.initialImage).toBe(a);
  expect(same.result.actions.some(action => action.id === 'build:image')).toBe(false);

  const head = commit('adds the service');
  const planned = await f.plan();
  if ('blocked' in planned.result) throw new Error(planned.result.blocked.join(' '));
  expect(planned.initialImage).toMatch(new RegExp('\\.azurecr\\.io/app:' + head + '$'));
  const build = planned.result.actions.find(action => action.id === 'build:image')!;
  expect(build).toMatchObject({ reason: expect.stringContaining('web'), metadata: { commitSha: head, newWorkloads: ['web'] } });
  expect(planned.result.actions.find(action => action.id === 'service:web')!.dependsOn).toContain('build:image');
  expect(planned.result.warnings.join(' ')).not.toMatch(/image already released/);

  const context = await azure.resolveAzureEngineContext(f.ctx, f.project, 'testing');
  if ('blocked' in context) throw new Error(context.blocked);
  const built = await azure.runAzureAction(f.ctx, context, build, { project: f.project, spec: f.spec }, { buildImage: async () => ({ image: b }) });
  expect(built).toMatchObject({ success: true, data: { imageUri: b } });
  expect(f.binding()).toMatchObject({ image: a, imageCommit: f.original, imageEvidence: 'release' });

  // A service that already exists is not rebuilt, and without a checkout the plan says what the new one starts from.
  expect((await f.plan('noop')).result).not.toHaveProperty('blocked');
  expect(((await f.plan('noop')).result as { actions: Array<{ id: string }> }).actions.some(action => action.id === 'build:image')).toBe(false);
  checkout.mockReturnValue(undefined);
  const noCheckout = await f.plan();
  if ('blocked' in noCheckout.result) throw new Error(noCheckout.result.blocked.join(' '));
  expect(noCheckout.initialImage).toBe(a);
  expect(noCheckout.result.warnings.join(' ')).toMatch(/web is new and starts from the image already released/);
});
