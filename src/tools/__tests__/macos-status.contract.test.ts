import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import '../../application/providers.js';
import { afterEach, expect, it, vi } from 'vitest';
import { saveSignIn } from '../../application/saved-sign-ins.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { CommandRegistry } from '../../application/commands.js';
import { createCommandContext } from '../../application/context.js';
import * as githubSignIn from '../../application/github-sign-in.js';
import * as cloudLogin from '../../application/cloud-login.js';
import * as engine from '../../application/infrastructure-engine.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { registerCoreTools } from '../core.tools.js';
import { createCommandRegistry } from '../../application/commands.js';
import * as hostingEnv from '../../domain/services/hosting-env.service.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';

const fixture = fileURLToPath(new URL('../../../apps/macos/Tests/HypervibeCompanionCoreTests/Fixtures/current-core-status.json', import.meta.url));
let directory: string | undefined;
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); SqliteAdapter.resetInstance();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

it('captures current registered hv_status responses for the companion decoder contract', async () => {
  directory = mkdtempSync(join(tmpdir(), 'hv-companion-status-'));
  SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(join(directory, 'data.sqlite')).migrate();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('No network in companion contract capture.'); }));
  // These are synthetic observation inputs; the public command constructs every
  // serialized envelope below. Swift never maintains its own expected core JSON.
  const workerStatus = vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [
    { service: 'queue-worker', mode: 'on-demand', instances: 0, waker: { state: 'SUCCEEDED', lastRunAt: '2026-11-17T11:59:00.000Z', pendingWork: 0 } },
    { service: 'always-worker', mode: 'always-on', instances: 2 },
    { service: 'unobserved-worker', mode: 'always-on' },
    { service: 'blocked-worker', mode: 'on-demand', instances: 1, waker: { state: 'FAILED', readError: 'access denied' } },
  ], warnings: ['Worker blocked-worker cannot read pending work.'] });
  vi.spyOn(PlanService.prototype, 'observeEnvironment').mockResolvedValue({ observed: {
    provider: 'fixture-lifecycle-hosting', observedAt: '2026-11-17T12:00:00.000Z', projectExists: true, services: [], databases: [],
    partial: false, warnings: [],
  }, warnings: [] });
  const ctx = createCommandContext();
  const commands = new CommandRegistry(); registerCoreTools(commands, ctx);
  const captures: Record<string, unknown> = {};
  const { version: packageVersion } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  const template = providerRegistry.get('cloudrun')!;
  providerRegistry.register({ ...template, metadata: { ...template.metadata, name: 'fixture-lifecycle-hosting',
    lifecycle: { ...template.metadata.lifecycle, hosting: { workloadKinds: ['web', 'worker', 'cron'], customDomains: 'unsupported', teardownBoundary: 'services' } },
    maturity: { ...template.metadata.maturity, lifecycle: { ...template.metadata.maturity?.lifecycle,
      hosting: { status: 'ready-for-live' } } } } });
  providerRegistry.register({ ...template, metadata: { ...template.metadata, name: 'fixture-planned-hosting',
    maturity: { ...template.metadata.maturity, lifecycle: { ...template.metadata.maturity?.lifecycle,
      hosting: { status: 'planned', reason: 'Synthetic planned provider for interface compatibility.' } } } } });
  for (const [name, provider] of Object.entries({ gcp: 'cloudrun', gcpNoWorkers: 'cloudrun', aws: 'aws', azure: 'azure', lifecycle: 'fixture-lifecycle-hosting', plannedProvider: 'fixture-planned-hosting' })) {
    if (name === 'gcpNoWorkers') workerStatus.mockResolvedValueOnce({ workers: [], warnings: [] });
    const project = ctx.repos.projects.create({ name: `companion-${name}`, defaultPlatform: provider });
    // The lifecycle fixture declares a service the provider does not have, so its answer carries a waiting change.
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider }, services: name === 'lifecycle' ? { web: {} } : {} } } });
    new ProjectSpecRepository().insert(project.id, 1, spec);
    const response = await commands.execute('hv_status', { project: project.name, env: 'testing' });
    if (response.error?.build) {
      expect(response.error.build.version).toBe(packageVersion);
      // Keep the Swift decoder fixture identical across npm releases.
      response.error.build.version = '0.0.0';
    }
    captures[name] = response;
  }
  const serialized = JSON.stringify(captures, null, 2) + '\n';
  if (process.env.HYPERVIBE_UPDATE_COMPANION_FIXTURES === '1') {
    mkdirSync(dirname(fixture), { recursive: true }); writeFileSync(fixture, serialized);
  }
  expect(serialized, 'Regenerate with HYPERVIBE_UPDATE_COMPANION_FIXTURES=1 npm test -- src/tools/__tests__/macos-status.contract.test.ts, then run the Swift contract tests.').toBe(readFileSync(fixture, 'utf8'));
  expect(captures).toMatchObject({ gcp: { ok: true, data: { engine: 'opentofu' } }, aws: { ok: true }, azure: { ok: true }, lifecycle: { ok: true }, plannedProvider: { ok: false } });
});

// The companion also reads the spec, recent runs, connections, CI definitions,
// hosting variables and health. Each
// answer below comes from the public command; the Swift suite decodes it with the
// decoder the app uses, so changing an answer's shape fails CI (workflow DG-137).
const refreshFixture = fixture.replace('current-core-status.json', 'current-core-refresh.json');
it('captures the other answers the companion refresh decodes', async () => {
  directory = mkdtempSync(join(tmpdir(), 'hv-companion-refresh-'));
  execFileSync('git', ['init', '-q', directory]); mkdirSync(join(directory, '.hypervibe'));
  SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(join(directory, 'data.sqlite')).migrate();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('No network in companion contract capture.'); }));
  const spec = projectSpecSchema.parse({ version: 1, project: 'companion-refresh', environments: {
    production: { hosting: { provider: 'cloudrun' }, services: { web: {} }, database: { provider: 'cloudsql' } },
  } });
  writeFileSync(join(directory, '.hypervibe', 'spec.json'), JSON.stringify(spec));
  const cwd = process.cwd(); const disabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
  process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0'; process.chdir(directory);
  const root = process.cwd();
  const captures: Record<string, unknown> = {};
  try {
    const ctx = createCommandContext(); const commands = createCommandRegistry(ctx);
    captures.spec = await commands.execute('hv_spec', {});
    const project = ctx.repos.projects.findByName('companion-refresh') ?? ctx.repos.projects.create({ name: 'companion-refresh', defaultPlatform: 'cloudrun' });
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: {} });
    const run = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'deploy' });
    ctx.repos.runs.updateStatus(run.id, 'succeeded');
    const github = ctx.repos.connections.create({ provider: 'github', scope: 'example/companion-refresh', credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'synthetic-token' }) });
    captures.runs = await commands.execute('hv_runs', { action: 'list', project: project.name, limit: 10 });
    captures.connections = await commands.execute('hv_connections', { project: project.name });
    // The dashboard lists what this project needs, not every credential saved on the Mac.
    ctx.repos.connections.create({ provider: 'sendgrid', scope: 'another-project', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-key' }) });
    captures.connectionNeeds = await commands.execute('hv_connections', { project: project.name, view: 'requirements' });
    // Upgraded iOS project with a saved verified App Store Connect key but without the opt-in plugin installed.
    const iosProject = ctx.repos.projects.create({ name: 'companion-ios-upgrade', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(iosProject.id, 1, projectSpecSchema.parse({
      version: 1,
      project: iosProject.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          ios: { bundleId: 'com.example.companion' },
        },
      },
    }));
    const appStoreConn = ctx.repos.connections.create({
      provider: 'appstoreconnect',
      scope: 'com.example.companion',
      credentialsEncrypted: getSecretStore().encryptObject({ keyId: 'K1', issuerId: 'I1', privateKey: 'synthetic-p8' }),
    });
    ctx.repos.connections.updateStatus(appStoreConn.id, 'verified');
    captures.iosPluginMissingNeeds = await commands.execute('hv_connections', { project: iosProject.name, view: 'requirements' });
    ctx.repos.connections.delete(appStoreConn.id);
    ctx.repos.projects.delete(iosProject.id);
    // Upgraded Cloud Run + Cloudflare DNS project with a saved verified Cloudflare key (pre-extraction baseline).
    const cfProject = ctx.repos.projects.create({ name: 'companion-cloudflare-upgrade', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(cfProject.id, 1, projectSpecSchema.parse({
      version: 1,
      project: cfProject.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          domain: 'app.example.com',
          dns: {
            provider: 'cloudflare',
            zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) },
          },
        },
      },
    }));
    const cfConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'synthetic-cf-token', accountId: 'b'.repeat(32) }),
    });
    ctx.repos.connections.updateStatus(cfConn.id, 'verified');
    captures.cloudflareUpgradeNeeds = await commands.execute('hv_connections', { project: cfProject.name, view: 'requirements' });
    ctx.repos.connections.delete(cfConn.id);
    ctx.repos.projects.delete(cfProject.id);
    // Upgraded Cloud Run + SendGrid email project with a saved verified SendGrid key (pre-extraction baseline).
    const sgProject = ctx.repos.projects.create({ name: 'companion-sendgrid-upgrade', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(sgProject.id, 1, projectSpecSchema.parse({
      version: 1,
      project: sgProject.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          email: { enabled: true, sender: { address: 'hello@example.com' } },
        },
      },
    }));
    const sgConn = ctx.repos.connections.create({
      provider: 'sendgrid',
      scope: sgProject.name,
      credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'SG.synthetic-upgrade-key' }),
    });
    ctx.repos.connections.updateStatus(sgConn.id, 'verified');
    captures.sendgridUpgradeNeeds = await commands.execute('hv_connections', { project: sgProject.name, view: 'requirements' });
    ctx.repos.connections.delete(sgConn.id);
    ctx.repos.projects.delete(sgProject.id);
    // Capture a Stripe project whose saved connection exists after @hypervibe/plugin-stripe extraction (plugin_missing).
    const stripeProject = ctx.repos.projects.create({ name: 'companion-stripe-upgrade', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(stripeProject.id, 1, projectSpecSchema.parse({
      version: 1,
      project: stripeProject.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          payments: {
            stripe: {
              mode: 'live',
              environment: 'production',
              credentials: { secretKeyEnvVar: 'STRIPE_SECRET_KEY' },
            },
          },
        },
      },
    }));
    const stripeConn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'production',
      credentialsEncrypted: getSecretStore().encryptObject({ secretKey: 'rk_live_upgrade_fixture' }),
    });
    ctx.repos.connections.updateStatus(stripeConn.id, 'verified');
    captures.stripeUpgradeNeeds = await commands.execute('hv_connections', { project: stripeProject.name, view: 'requirements' });
    ctx.repos.connections.delete(stripeConn.id);
    ctx.repos.projects.delete(stripeProject.id);
    vi.spyOn(cloudLogin, 'readLocalCloudAccounts').mockResolvedValue({
      aws: { status: 'signed_in', user: 'pat (session for Deploy)', accountId: '123456789012' },
      azure: { status: 'not_signed_in' }, gcp: { status: 'unknown' },
    });
    captures.cloudAccounts = await commands.execute('hv_connections', { view: 'cloud-accounts' });
    // One cloud signed in, one whose sign-in is still to be made, one with no account chosen.
    const chose = (provider: string, identity: string) => ctx.secretStore.encryptObject({ projectId: project.id, provider, identity });
    ctx.repos.projects.updatePolicies(project.id, current => ({ ...current.policies,
      'localLogin.cloudrun': chose('cloudrun', '42'), 'localLogin.aws': chose('aws', 'arn:aws:iam::123456789012:user/pat') }));
    const session = { id: '42', email: 'pat@example.org', expiresAt: '2026-11-17T12:00:00.000Z' };
    saveSignIn('cloudrun', '42', session);
    captures.signIns = await commands.execute('hv_connections', { view: 'sign-ins', project: project.name });
    captures.catalog = await commands.execute('hv_connections', { repositoryContext: true });
    const origin = 'https://github.com/example/companion-refresh.git';
    execFileSync('git', ['-C', directory, 'remote', 'add', 'origin', origin]);
    ctx.repos.projects.update(project.id, { gitRemoteUrl: origin });
    const connect = vi.spyOn(githubSignIn, 'connectGitHub');
    const repository = 'example/companion-refresh';
    const chooseUrl = 'https://github.com/apps/hypervibe-auth/installations/new';
    const gitHubRequest = { provider: 'github', action: 'connect' };
    connect.mockResolvedValueOnce({ status: 'waiting', userCode: 'ABCD-EFGH', verificationUrl: 'https://github.com/login/device', expiresAt: '2026-11-17T12:15:00.000Z' });
    captures.gitHubWaiting = await commands.execute('hv_connections', gitHubRequest);
    for (const state of ['ready', 'choose', 'unknown'] as const) {
      connect.mockResolvedValueOnce({ status: 'connected', login: 'octo', accounts: ['example'], chooseUrl,
        repositoryAccess: state === 'choose' ? { state, repository, chooseUrl } : { state, repository } });
      captures['gitHub' + state] = await commands.execute('hv_connections', gitHubRequest);
    }
    expect(connect).toHaveBeenLastCalledWith({ repository });
    connect.mockRestore();

    let canReadMerges = true;
    let includeOtherChecks = false;
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: RequestInit = {}) => {
      if (String(url).endsWith('/graphql') && !canReadMerges) return Response.json({ errors: [{ message: 'No pull request access.' }] });
      if (String(url).endsWith('/graphql')) return Response.json({ data: { repository: {
        nameWithOwner: repository, defaultBranchRef: { name: 'trunk', target: { oid: 'a'.repeat(40) } }, pullRequests: { nodes: [
          { number: 12, mergedAt: '2026-11-17T11:00:00Z', mergeCommit: { oid: 'a'.repeat(40) }, mergedBy: { login: 'automation-bot' } },
          { number: 9, mergedAt: '2026-11-14T10:00:00Z', mergeCommit: null, mergedBy: null },
        ] },
      } } });
      if (String(url).includes('/repos/example/companion-refresh/actions/runs?')) {
        const run = { id: 56, path: '.github/workflows/hypervibe-release-production.yml', event: 'push', head_sha: 'a'.repeat(40),
          workflow_id: 1, name: 'Release', head_branch: 'trunk', created_at: '2026-11-17T11:01:00Z',
          status: 'completed', conclusion: 'success', updated_at: '2026-11-17T11:05:00Z' };
        const test = { ...run, id: 57, workflow_id: 2, path: '.github/workflows/test.yml' };
        return Response.json({ workflow_runs: [run,
          // The failed run finished late. Only a later push of the same workflow can resolve it.
          { ...test, id: 52, head_sha: 'b'.repeat(40), created_at: '2026-11-17T10:00:00Z',
            conclusion: 'failure', updated_at: '2026-11-17T11:10:00Z' },
          test,
          { ...test, id: 61, event: 'pull_request', conclusion: 'failure' },
          { ...test, id: 62, head_branch: 'main', conclusion: 'failure' },
          { ...test, id: 63, event: 'workflow_dispatch', conclusion: 'failure' },
          { ...test, id: 68, event: 'schedule', conclusion: 'failure' },
          { ...test, id: 69, event: 'schedule', workflow_id: 6, path: '.github/workflows/nightly.yml',
            name: 'Nightly browser tests', head_sha: 'b'.repeat(40) },
          ...(includeOtherChecks ? [
            { ...test, id: 64, workflow_id: 3, path: '.github/workflows/unit-tests.yaml', conclusion: 'failure' },
            { ...test, id: 65, workflow_id: 3, path: '.github/workflows/unit-tests.yaml', status: 'in_progress', conclusion: null },
            { ...test, id: 66, workflow_id: 4, path: '.github/workflows/integration-tests.yml', head_sha: 'd'.repeat(40) },
            { ...test, id: 67, workflow_id: 5, path: '.github/workflows/deploy-test.yml', conclusion: 'failure' },
          ] : []),
          { ...run, id: 58, event: 'pull_request' },
          { ...run, id: 59, event: 'workflow_dispatch', conclusion: 'failure', updated_at: '2026-11-17T11:06:00Z' },
          { ...run, id: 60, path: '.github/workflows/hypervibe-release-other.yml' },
        ] });
      }
      if (init.method === 'POST' && String(url).endsWith('/actions/workflows/101/dispatches')) return new Response(null, { status: 204 });
      if (String(url).startsWith('https://web.example.com')) return new Response('ok', { status: 200 });
      if (String(url).includes('/users/example/settings/billing/usage')) return Response.json({ usageItems: [
        { date: '2026-11-03T00:00:00Z', product: 'actions', sku: 'Actions Linux', unitType: 'Minutes', quantity: 400, pricePerUnit: 0.008, grossAmount: 3.2, discountAmount: 3.2, netAmount: 0, repositoryName: 'companion-refresh' },
        { date: '2026-11-16T00:00:00Z', product: 'actions', sku: 'Actions macOS', unitType: 'Minutes', quantity: 150, pricePerUnit: 0.08, grossAmount: 12, discountAmount: 4, netAmount: 8, repositoryName: 'another-project' },
      ] });
      if (String(url).includes('/actions/workflows')) return Response.json({ total_count: 1, workflows: [{ id: 101, name: 'Hypervibe / release', path: '.github/workflows/hypervibe-release.yml', state: 'active' }] });
      if (String(url).endsWith('/contents/.github/workflows/hypervibe-release.yml')) return Response.json({ sha: 'a'.repeat(40), content: Buffer.from('jobs: {}').toString('base64') });
      if (String(url).endsWith('/repos/example/companion-refresh')) return Response.json({ id: 4242, node_id: 'R_synthetic', full_name: 'example/companion-refresh', name: 'companion-refresh', owner: { login: 'example' }, default_branch: 'main', private: true });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }));
    ctx.repos.environments.update(environment.id, { platformBindings: { services: { web: { serviceId: 'svc-web', url: 'https://web.example.com' } } } });
    ctx.repos.connections.updateStatus(github.id, 'verified');
    captures.guidance = await commands.execute('hv_connections', { action: 'describe', provider: 'github', repositoryContext: true });
    captures.ciDefinitions = await commands.execute('hv_ci_status', { project: project.name, include: ['definitions'] });
    captures.ciUsage = await commands.execute('hv_ci_status', { project: project.name, include: ['usage'] });
    captures.activity = await commands.execute('hv_ci_status', { project: project.name, include: ['activity'] });
    expect(captures.activity).toMatchObject({ ok: true, data: { activity: { repository, merges: [
      { number: 12, actor: 'automation-bot' }, { number: 9 },
    ], releases: [
      { id: 59, environment: 'production', status: 'failed' },
      { id: 56, environment: 'production', status: 'succeeded', pullRequest: 12 },
    ], tests: { branch: 'trunk', runs: [
      { id: 57, workflow: 'test', event: 'push', status: 'succeeded', current: true, previousFailure: { id: 52, at: '2026-11-17T11:10:00Z' } },
      { id: 68, event: 'schedule', status: 'failed' },
      { id: 69, event: 'schedule', status: 'succeeded', current: false },
    ] } } } });
    expect(captures.activity).not.toHaveProperty('data.activity.releases.0.pullRequest');
    includeOtherChecks = true;
    expect(await commands.execute('hv_ci_status', { project: project.name, include: ['activity'] })).toMatchObject({
      ok: true, data: { activity: { tests: { runs: [
        { id: 57, current: true, status: 'succeeded', previousFailure: { id: 52, at: '2026-11-17T11:10:00Z' } },
        { id: 68, event: 'schedule', status: 'failed' },
        { id: 69, event: 'schedule', status: 'succeeded', current: false },
        { id: 65, current: true, status: 'running', previousFailure: { id: 64 } },
        { id: 66, current: false, status: 'succeeded' },
      ] } } },
    });
    canReadMerges = false;
    captures.partialActivity = await commands.execute('hv_ci_status', { project: project.name, include: ['activity'] });
    expect(captures.partialActivity).toMatchObject({ ok: true, data: { activity: { merges: null, tests: null, releases: [{ id: 59 }, { id: 56 }] } } });
    expect(await commands.execute('hv_ci_status', { project: project.name, include: ['activity'], repo: 'other/project' }))
      .toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({ success: true, provider: 'cloudrun', variables: { API_KEY: 'provider-secret-value' } });
    captures.variables = await commands.execute('hv_secrets', { project: project.name, env: 'production', service: 'web' });
    captures.health = await commands.execute('hv_health', { project: project.name, env: 'production', service: 'web' });
    captures.publicHealth = await commands.execute('hv_health', { project: project.name, env: 'production', service: 'web', publicEndpointOnly: true });
    expect(captures.publicHealth).toMatchObject({ ok: true, data: { service: 'web', check: { ok: true } } });
    // The companion dispatches the saved project's workflow without a local source checkout.
    captures.ciDeployment = await runWithWorkspaceDirectories([], () => commands.execute('hv_ci_trigger', {
      project: project.name, definition: '101', ref: 'main', inputs: { commit_sha: 'a'.repeat(40), environment: 'production' },
    }));
    const renamed = await commands.execute('hv_spec', { project: project.name, renameEnvironment: { from: 'production', to: 'live' } });
    expect(renamed).toMatchObject({ ok: true });
    expect(await commands.execute('hv_ci_status', { project: project.name, include: ['activity'] })).toMatchObject({
      ok: true, data: { activity: { releases: [{ id: 59, environment: 'live' }, { id: 56, environment: 'live' }] } },
    });
    const named = await commands.execute('hv_spec', { project: project.name });
    const topology = named.data as { project: { name: string }; revision: number; spec: { environments: Record<string, unknown> }; environmentKeys: Record<string, string> };
    captures.renamedTopology = { ok: named.ok, data: { project: { name: topology.project.name }, revision: topology.revision,
      spec: { environments: topology.spec.environments }, environmentKeys: topology.environmentKeys } };
    captures.removed = await commands.execute('hv_connections', { action: 'remove', provider: 'github', scope: 'example/companion-refresh' });
  } finally {
    process.chdir(cwd);
    if (disabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC; else process.env.HYPERVIBE_DISABLE_REPO_SPEC = disabled;
  }
  // Row ids are random; number them in order of appearance so the capture is stable.
  const ids = new Map<string, string>();
  const serialized = (JSON.stringify(captures, null, 2) + '\n').replaceAll(root, '/repo').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
    if (!ids.has(id)) ids.set(id, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, '0')}`);
    return ids.get(id)!;
  });
  if (process.env.HYPERVIBE_UPDATE_COMPANION_FIXTURES === '1') writeFileSync(refreshFixture, serialized);
  expect(serialized, 'Regenerate with HYPERVIBE_UPDATE_COMPANION_FIXTURES=1 npm test -- src/tools/__tests__/macos-status.contract.test.ts, then run the Swift contract tests.').toBe(readFileSync(refreshFixture, 'utf8'));
  expect(serialized).not.toContain('synthetic-token'); expect(serialized).not.toContain('provider-secret-value');
  expect(captures).toMatchObject({ spec: { ok: true }, runs: { ok: true }, connections: { ok: true }, catalog: { ok: true }, cloudAccounts: { ok: true },
    guidance: { ok: true }, ciDefinitions: { ok: true }, ciUsage: { ok: true, data: { usage: { state: 'reported' } } }, variables: { ok: true }, health: { ok: true }, removed: { ok: true }, ciDeployment: { ok: true } });
});
