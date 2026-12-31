import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { getDb, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { registerHvMigrateTools } from '../../tools/hv-migrate.tools.js';
import { registerHvLaunchTools } from '../../tools/hv-launch.tools.js';
import { CommandRegistry } from '../commands.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import * as prepare from '../../domain/services/cloud-prepare.execute.js';
import * as preparation from '../../domain/services/cloud-prepare.js';
import * as bootstrap from '../../domain/services/gcp-bootstrap.service.js';
import * as projectSetup from '../../domain/services/gcp-project-setup.service.js';
import { GcpBootstrapClient } from '../../adapters/providers/gcp/gcp-bootstrap.client.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { engineGcpAdapter, resolveEngineContext } from '../infrastructure-engine.js';
import { gcpRuntimeEmail, gcpRuntimeSetupConfiguration } from '../gcp-environment-runtime.js';
import { launchEnvironment } from '../launch.js';
import { gcpCiReleaseScopes } from '../gcp-ci-release-scope.js';

let directory: string;
const repository = 'example/app';
const production = 'example-app-production';
const staging = 'example-app-staging';
const pinnedHosting = { provider: 'cloudrun' as const, gcpProjectId: production };
const projectInput = { name: 'app', gitRemoteUrl: 'https://github.com/example/app.git' };

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-environment-project-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected provider call'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function connect(scope: string, projectId: string, credentials = JSON.stringify({
  type: 'service_account', project_id: projectId, client_email: `deployer@${projectId}.iam.gserviceaccount.com`, private_key: 'synthetic-key',
}), runtimeServiceAccountEmail?: string) {
  const ctx = createCommandContext();
  const row = ctx.repos.connections.upsert({ provider: 'cloudrun', scope,
    credentialsEncrypted: ctx.secretStore.encryptObject({ projectId, credentials, runtimeServiceAccountEmail }) });
  ctx.repos.connections.updateStatus(row.id, 'verified');
}

function specFor(provider = 'cloudrun', gcpProjectId = production) {
  return { version: 1, project: 'app', environments: {
    production: { hosting: { provider, gcpProjectId }, services: { web: {} } },
  } };
}

it('only accepts a valid project ID on Google Cloud hosting', () => {
  expect(projectSpecSchema.safeParse(specFor()).success).toBe(true);
  expect(projectSpecSchema.safeParse(specFor('railway')).success).toBe(false);
  expect(projectSpecSchema.safeParse(specFor('cloudrun', 'example/app')).success).toBe(false);
});

it.each([true, false])('selects the live Google project for a checkout-defined preview (pinned: %s)', async pinned => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const runtime = (projectId: string) => 'runner@' + projectId + '.iam.gserviceaccount.com';
  connect(repository, staging, undefined, runtime(staging));
  connect(repository + '#gcp:' + production, production, undefined, runtime(production));
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const edit = { version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl, primaryEnvironment: 'site', environments: {
    site: { ...cloud, hosting: pinned ? pinnedHosting : cloud.hosting }, rehearsal: cloud,
  } };
  const checkout = path.join(directory, 'checkout');
  mkdirSync(path.join(checkout, '.hypervibe'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: checkout });
  execFileSync('git', ['remote', 'add', 'origin', projectInput.gitRemoteUrl], { cwd: checkout });
  writeFileSync(path.join(checkout, '.hypervibe', 'spec.json'), JSON.stringify(edit));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  const saved = await runWithWorkspaceDirectories([checkout], async () => new SpecStore().get(project));
  expect(saved?.source?.kind).toBe('repo');
  const spec = saved!.spec;
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject({
    blocked: expect.stringContaining(`runtime account for rehearsal in Google project ${production}`),
  });
  const preview = ctx.repos.environments.create({ projectId: project.id, name: 'rehearsal' });
  const email = gcpRuntimeEmail(production, preview);
  ctx.repos.environments.updatePlatformBindings(preview.id, { gcpRuntime: { projectId: production, email, queues: false, onDemand: false } });
  const context = { gcpProjectId: production, runtimeServiceAccountEmail: email, schedulerServiceAccountEmail: runtime(production) };
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject(context);
  ctx.repos.environments.updatePlatformBindings(preview.id, { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' });
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject(context);
  expect(fetch).not.toHaveBeenCalled();
});

it('creates a preview account without access to the live project’s secrets, buckets or queues', () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  const preview = ctx.repos.environments.create({ projectId: project.id, name: 'rehearsal' });
  const deploy = `deployer@${production}.iam.gserviceaccount.com`;
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { rehearsal: {
    hosting: { provider: 'cloudrun' }, services: { web: {} }, queues: { work: {} },
  } } });
  const setup = gcpRuntimeSetupConfiguration(production, preview, spec.environments.rehearsal!, deploy);
  const { resource } = setup.files['project-setup.tf.json'] as { resource: Record<string, Record<string, { member?: string; role?: string }>> };
  const grants = Object.values(resource.google_project_iam_member ?? {});
  const member = 'serviceAccount:' + gcpRuntimeEmail(production, preview);
  expect(grants.filter(grant => grant.member === member).map(grant => grant.role)).toEqual(['roles/cloudsql.client']);
  expect(grants).toContainEqual(expect.objectContaining({
    member: 'serviceAccount:' + deploy, role: `projects/${production}/roles/hypervibeQueueRuntimeAccess`,
  }));
  expect(Object.values(resource.google_service_account_iam_member ?? {})).toEqual([
    expect.objectContaining({ member: 'serviceAccount:' + deploy, role: 'roles/iam.serviceAccountUser' }),
  ]);
});

it('launches a preview after approval of its exact runtime setup', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site',
    environments: { site: cloud, rehearsal: cloud } });
  vi.spyOn(preparation, 'isCloudPreparedForRegion').mockReturnValue(true);
  vi.spyOn(prepare, 'getDefaultAdminAccessToken').mockResolvedValue('synthetic-admin');
  vi.spyOn(GcpBootstrapClient.prototype, 'getProject').mockResolvedValue({ projectId: production, name: 'projects/101', state: 'ACTIVE' });
  const setup = vi.spyOn(projectSetup, 'runGcpProjectSetup').mockResolvedValueOnce({ success: true, mode: 'preview', planId: 'exact-review' })
    .mockResolvedValueOnce({ success: true, mode: 'confirm' });
  const account = vi.spyOn(GcpBootstrapClient.prototype, 'getServiceAccount');
  const request = { project, spec, specRevision: 1, environmentName: 'rehearsal', stopAfter: 'prepare' as const };
  expect(await launchEnvironment(ctx, request)).toMatchObject({
    status: 'needs_access', accessId: 'gcp-runtime', grants: { planId: 'exact-review' },
  });
  const preview = ctx.repos.environments.findByProjectAndName(project.id, 'rehearsal')!;
  expect(preview.platformBindings.gcpRuntime).toBeUndefined();
  expect(account).not.toHaveBeenCalled();
  const email = gcpRuntimeEmail(production, preview);
  account.mockResolvedValue({ name: `projects/${production}/serviceAccounts/${email}`, projectId: production, email, uniqueId: '201' });
  expect(await launchEnvironment(ctx, { ...request, browserAccess: 'gcp-runtime', gcpSetupPlanId: 'exact-review' })).toMatchObject({
    status: 'ready', phase: 'prepare',
  });
  expect(setup).toHaveBeenLastCalledWith(expect.objectContaining({
    gcpProjectId: production, authenticationScope: `projects/101:${preview.id}`,
    authorization: { mode: 'browser_approval', planId: 'exact-review' },
  }));
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject({ gcpProjectId: production, runtimeServiceAccountEmail: email });
  expect(fetch).not.toHaveBeenCalled();
});

it('requires a separate runtime before planning a new preview on the live project', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site',
    environments: { site: cloud, rehearsal: cloud } });
  expect(await resolveEngineContext(ctx, project, spec, 'site')).toMatchObject({ runtimeServiceAccountEmail: `runner@${production}.iam.gserviceaccount.com` });
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject({ blocked: expect.stringContaining('runtime account') });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not use the live runtime when an older checkout lists its new preview first', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { rehearsal: cloud, site: cloud } });
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject({ blocked: expect.stringContaining('runtime account') });
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps the live account out of a preview-only checkout', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    preview: { hosting: pinnedHosting, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'preview' } },
  } });
  expect(await resolveEngineContext(ctx, project, spec, 'preview')).toMatchObject({ blocked: expect.stringContaining('runtime account') });
  expect(gcpCiReleaseScopes(ctx, project, spec, repository, 'preview', production)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps the repository account for a bound environment even when a different account targets the same project', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  const runtime = `runner@${production}.iam.gserviceaccount.com`;
  connect(repository, production, undefined, runtime);
  connect(repository + '#gcp:' + production, production, undefined, `other-runtime@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'rehearsal',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site', environments: {
    site: { hosting: pinnedHosting, services: { web: {} } },
    rehearsal: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
  } });
  expect(await resolveEngineContext(ctx, project, spec, 'rehearsal')).toMatchObject({ runtimeServiceAccountEmail: runtime });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([['one', 'two'], ['two', 'one']])('never treats %s as the primary Google environment based on key order', async (first, second) => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  const cloud = { hosting: pinnedHosting, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { [first]: cloud, [second]: cloud } });
  for (const name of [first, second]) {
    expect(await resolveEngineContext(ctx, project, spec, name)).toMatchObject({ blocked: expect.stringContaining('runtime account') });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['not-json', 'null', '{"client_email":5}',
  JSON.stringify({ type: 'service_account', project_id: staging, client_email: `deployer@${production}.iam.gserviceaccount.com` }),
  JSON.stringify({ type: 'service_account', project_id: production, client_email: `bad user@${production}.iam.gserviceaccount.com` }),
])('blocks runtime setup on an unusable Google deployment identity (%s)', async credentials => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, credentials, `runner@${production}.iam.gserviceaccount.com`);
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site',
    environments: { site: cloud, rehearsal: cloud } });
  vi.spyOn(preparation, 'isCloudPreparedForRegion').mockReturnValue(true);
  const admin = vi.spyOn(prepare, 'getDefaultAdminAccessToken').mockRejectedValue(new Error('Unexpected admin request'));
  const result = await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'rehearsal', stopAfter: 'prepare' });
  expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/deployment account|reconnect/i) });
  expect(admin).not.toHaveBeenCalled();
  expect(ctx.repos.environments.findByProjectAndName(project.id, 'rehearsal')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not let a preview branch into the live GitHub deployment account', () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site', environments: {
    site: { ...cloud, deploy: { strategy: 'branch', branch: 'main' } },
    rehearsal: { ...cloud, deploy: { strategy: 'branch', branch: 'preview' } },
  } });
  expect(gcpCiReleaseScopes(ctx, project, spec, repository, 'site', production).map(scope => scope.environmentName)).toEqual(['site']);
  expect(gcpCiReleaseScopes(ctx, project, spec, repository, 'rehearsal', production).map(scope => scope.environmentName)).toEqual(['site']);
});

it('allows a GitHub release to prepare after verifying the preview runtime', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production, undefined, `runner@${production}.iam.gserviceaccount.com`);
  ctx.repos.environments.create({ projectId: project.id, name: 'site',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  const preview = ctx.repos.environments.create({ projectId: project.id, name: 'rehearsal' });
  ctx.repos.environments.updatePlatformBindings(preview.id, { gcpRuntime: {
    projectId: production, email: gcpRuntimeEmail(production, preview), queues: false, onDemand: false, ci: true,
  } });
  const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, primaryEnvironment: 'site', environments: {
    site: { ...cloud, deploy: { strategy: 'branch', branch: 'main' } },
    rehearsal: { ...cloud, deploy: { strategy: 'branch', branch: 'preview' } },
  } });
  vi.spyOn(preparation, 'isCloudPreparedForRegion').mockReturnValue(true);
  expect(await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'rehearsal', stopAfter: 'prepare' })).toMatchObject({
    status: 'ready', phase: 'prepare',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('isolates the default and dedicated connections and checks their native target', async () => {
  connect(repository, staging);
  expect((await engineGcpAdapter(projectInput))?.engineConnection().projectId).toBe(staging);
  expect(await engineGcpAdapter(projectInput, pinnedHosting)).toBeUndefined();
  connect(repository + '#gcp:' + production, staging);
  await expect(engineGcpAdapter(projectInput, pinnedHosting)).rejects.toThrow(/does not identify/);
  connect(repository + '#gcp:' + production, production);
  expect((await engineGcpAdapter(projectInput, pinnedHosting))?.engineConnection().projectId).toBe(production);
  expect((await engineGcpAdapter(projectInput))?.engineConnection().projectId).toBe(staging);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['a different native project', JSON.stringify({ type: 'service_account', project_id: staging, client_email: `deployer@${production}.iam.gserviceaccount.com` })],
  ['a different service account project', JSON.stringify({ type: 'service_account', project_id: production, client_email: `deployer@${staging}.iam.gserviceaccount.com` })],
  ['missing identity fields', '{}'],
  ['malformed JSON', '{'],
])('declines a production-labeled connection with %s before contacting Google', async (_detail, credentials) => {
  connect(repository, production);
  connect(repository + '#gcp:' + production, production, credentials);
  await expect(engineGcpAdapter(projectInput, pinnedHosting)).rejects.toThrow(/does not identify/);
  expect(fetch).not.toHaveBeenCalled();
});

it('respects failed and verified project overrides ahead of a valid repository default', async () => {
  const ctx = createCommandContext();
  connect(repository, production);
  const credentials = JSON.stringify({ type: 'service_account', project_id: production, client_email: `override@${production}.iam.gserviceaccount.com` });
  const scope = repository + '#gcp:' + production;
  connect(scope, production, credentials);
  expect((await engineGcpAdapter(projectInput, pinnedHosting))?.engineConnection().credentials).toBe(credentials);
  ctx.repos.connections.updateStatus(ctx.repos.connections.findByProviderAndScope('cloudrun', scope)!.id, 'failed');
  await expect(engineGcpAdapter(projectInput, pinnedHosting)).rejects.toThrow(/Verify the saved Cloud Run connection/);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects a global, wildcard, foreign repository or unproven service-account identity for a pinned project', async () => {
  for (const scope of ['global', 'example/*', 'other/app']) connect(scope, production);
  expect(await engineGcpAdapter(projectInput, pinnedHosting)).toBeUndefined();
  connect(repository, production, JSON.stringify({ type: 'service_account', project_id: production, client_email: `deployer@${staging}.iam.gserviceaccount.com` }));
  expect(await engineGcpAdapter(projectInput, pinnedHosting)).toBeUndefined();
  connect(repository, production);
  expect(await engineGcpAdapter({ gitRemoteUrl: 'https://github.com/other/app/tree/example/app' }, pinnedHosting)).toBeUndefined();
  expect(await engineGcpAdapter({ gitRemoteUrl: 'file://github.com/example/app' }, pinnedHosting)).toBeUndefined();
  // A project ID from an operation alone cannot opt into repository-key reuse.
  expect(await engineGcpAdapter(projectInput, production)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('previews billing for the dedicated target even when the repository already has a working connection', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, staging);
  const preview = vi.spyOn(bootstrap, 'runGcpBootstrap').mockResolvedValue({ success: true, mode: 'preview',
    target: { projectId: production }, openBillingAccounts: [{ name: 'billingAccounts/EXAMPLE' }] });
  const spec = projectSpecSchema.parse(specFor());
  const result = await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
  expect(result).toMatchObject({ status: 'needs_billing_choice', gcpProjectId: production });
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ environmentProjectId: production, environment: 'production' }));
  expect(fetch).not.toHaveBeenCalled();
});

it('launches a pinned project using the same repository’s verified Google identity without choosing billing again', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'existing',
    platformBindings: { provider: 'cloudrun', projectId: production, environmentId: 'us-central1' } });
  connect(repository, production);
  connect(repository + '#gcp:' + staging, staging);
  new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse(specFor()));
  const commands = new CommandRegistry();
  registerHvLaunchTools(commands, ctx);
  const bootstrapPreview = vi.spyOn(bootstrap, 'runGcpBootstrap').mockResolvedValue({ success: true, mode: 'preview',
    target: { projectId: production }, openBillingAccounts: [{ name: 'billingAccounts/EXAMPLE' }] });
  const regionReview = vi.spyOn(prepare, 'runCloudPrepare').mockResolvedValue({ success: true, requiresConfirmation: true });
  const result = await commands.execute('hv_launch', { project: project.name, env: 'production' });
  expect(result).toMatchObject({ ok: true, data: { status: 'needs_access', accessId: 'gcp-region' } });
  expect(regionReview).toHaveBeenCalledWith(expect.objectContaining({ environmentProjectId: production, gcpProjectId: production, authorization: { mode: 'preview' } }));
  expect(bootstrapPreview).not.toHaveBeenCalled();
  expect(ctx.repos.connections.findAllByProvider('cloudrun')).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('prepares the pinned project using the deployment identity saved for that repository', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  connect(repository, production);
  // Stop at the administrator boundary after the actual preparation plan has selected its member.
  const preview = await prepare.runCloudPrepare({ project, provider: 'cloudrun', environmentProjectId: production, authorization: { mode: 'explicit_confirm' } });
  expect(preview).toMatchObject({ success: false, plan: { gcpProjectId: production,
    member: 'serviceAccount:deployer@' + production + '.iam.gserviceaccount.com' } });
  expect(fetch).not.toHaveBeenCalled();
});

it('blocks retargeting a bound environment before starting project setup', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'production',
    platformBindings: { provider: 'cloudrun', projectId: staging, environmentId: 'us-central1' } });
  const preview = vi.spyOn(bootstrap, 'runGcpBootstrap');
  const spec = projectSpecSchema.parse(specFor());
  const result = await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'production',
    billingAccountName: 'billingAccounts/EXAMPLE', approveAccess: ['gcp-setup'] });
  expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining(staging) });
  expect(preview).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('saves the chosen project when migration proposes a target and refuses a different project on retry', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'source' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    source: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
  } });
  const specs = new ProjectSpecRepository();
  specs.insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerHvMigrateTools(commands, ctx);
  const preview = vi.spyOn(bootstrap, 'runGcpBootstrap').mockResolvedValue({ success: true, mode: 'preview',
    target: { projectId: production }, openBillingAccounts: [{ name: 'billingAccounts/EXAMPLE' }] });
  const input = { project: project.name, from: 'source', to: 'production', gcpProjectId: production };
  const first = await commands.execute('hv_migrate', input);
  expect(first).toMatchObject({ ok: true, data: { status: 'needs_setup_approval' } });
  const { confirmSetup } = first.data as { confirmSetup: string };
  expect(await commands.execute('hv_migrate', { ...input, gcpProjectId: staging, confirmSetup })).toMatchObject({ ok: false });
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  expect(await commands.execute('hv_migrate', { ...input, confirmSetup })).toMatchObject({ ok: true, data: { status: 'setup_saved' } });
  expect(await commands.execute('hv_migrate', input)).toMatchObject({ ok: true, data: { status: 'needs_billing_choice', gcpProjectId: production } });
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ environmentProjectId: production }));
  preview.mockClear();
  const retry = await commands.execute('hv_migrate', { ...input, gcpProjectId: staging });
  expect(retry).toMatchObject({ ok: false, error: { message: expect.stringContaining(production) } });
  expect(preview).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

function boundMigration(declareTarget = true) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'source' });
  const binding = { provider: 'cloudrun', projectId: production, environmentId: 'europe-west1' };
  const target = ctx.repos.environments.create({ projectId: project.id, name: 'target', platformBindings: binding });
  const specs = new ProjectSpecRepository();
  specs.insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    source: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
    ...(declareTarget && { target: { hosting: { provider: 'cloudrun', region: binding.environmentId }, services: { web: {} } } }),
  } }));
  const commands = new CommandRegistry();
  registerHvMigrateTools(commands, ctx);
  registerCoreTools(commands, ctx);
  const migrate = (extra: Record<string, unknown> = {}) => commands.execute('hv_migrate', { project: project.name, from: 'source', to: 'target', ...extra });
  return { ctx, project, binding, target, specs, commands, migrate };
}

it.each([{}, { gcpProjectId: production }, { verifyOnly: true }])('gives the exact spec repair for the recorded Google project with %j', async options => {
  const { ctx, project, target, binding, specs, commands, migrate } = boundMigration();
  connect(repository, staging);
  connect(repository + '#gcp:' + production, production);
  const repair = { environments: { target: { hosting: { gcpProjectId: production } } } };
  const refused = await migrate(options);
  expect(refused).toMatchObject({ ok: false, error: { message: expect.stringContaining(
    'hv_spec project="app" spec=' + JSON.stringify(repair)) } });
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  expect(ctx.repos.environments.findById(target.id)?.platformBindings).toEqual(binding);
  expect(await commands.execute('hv_spec', { project: project.name, spec: repair })).toMatchObject({ ok: true });
  const region = vi.spyOn(prepare, 'runCloudPrepare').mockResolvedValue({ success: true, requiresConfirmation: true });
  expect(await migrate()).toMatchObject({ ok: true, data: { status: 'needs_access' } });
  expect(region).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectId: production, environmentProjectId: production, region: binding.environmentId }));
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps a matching repository default and blocks a different requested project', async () => {
  const { project, specs, migrate } = boundMigration();
  connect(repository, production);
  const region = vi.spyOn(prepare, 'runCloudPrepare').mockResolvedValue({ success: true, requiresConfirmation: true });
  for (const args of [{}, { gcpProjectId: production }]) {
    expect(await migrate(args)).toMatchObject({ ok: true, data: { status: 'needs_access' } });
  }
  expect(region).toHaveBeenCalledTimes(2);
  expect(region).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectId: production }));
  expect(await migrate({ gcpProjectId: staging })).toMatchObject({ ok: false, error: { message: expect.stringContaining(production) } });
  expect(region).toHaveBeenCalledTimes(2);
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves a bound project and region when proposing missing target settings', async () => {
  const { ctx, project, target, binding, specs, migrate } = boundMigration(false);
  const preview = await migrate();
  expect(preview).toMatchObject({ ok: true, data: { status: 'needs_setup_approval', message: expect.stringContaining(production) } });
  expect(await migrate({ gcpProjectId: staging })).toMatchObject({ ok: false });
  expect(await migrate({ region: 'us-central1' })).toMatchObject({ ok: false });
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  const { confirmSetup } = preview.data as { confirmSetup: string };
  ctx.repos.environments.update(target.id, { platformBindings: { ...binding, projectId: staging } });
  expect(await migrate({ confirmSetup })).toMatchObject({ ok: false });
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  ctx.repos.environments.update(target.id, { platformBindings: binding });
  expect(await migrate({ confirmSetup })).toMatchObject({ ok: true, data: { status: 'setup_saved' } });
  expect(specs.findLatest(project.id)?.document).toMatchObject({ environments: { target: { hosting: {
    provider: 'cloudrun', gcpProjectId: production, region: binding.environmentId,
  } } } });
  expect(ctx.repos.environments.findById(target.id)?.platformBindings).toEqual(binding);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps the new binding if another writer changes the target just before confirmation takes the write lock', async () => {
  const { ctx, project, target, binding, specs, migrate } = boundMigration(false);
  const preview = await migrate();
  const { confirmSetup } = preview.data as { confirmSetup: string };
  const db = getDb();
  const transaction = db.transaction.bind(db);
  const changed = { ...binding, projectId: staging };
  vi.spyOn(db, 'transaction').mockImplementationOnce(callback => {
    const other = new Database(db.name);
    try {
      other.prepare('UPDATE environments SET platform_bindings = ? WHERE id = ?').run(JSON.stringify(changed), target.id);
    } finally { other.close(); }
    return transaction(callback);
  });
  expect(await migrate({ confirmSetup })).toMatchObject({ ok: false });
  expect(ctx.repos.environments.findById(target.id)?.platformBindings).toEqual(changed);
  expect(specs.findLatest(project.id)?.revision).toBe(1);
});

it.each([
  { provider: 'aws', projectId: production },
  { provider: 'azure', projectId: production },
  { projectId: production },
  { provider: 'cloudrun', projectId: 'invalid/project' },
])('refuses to recreate Google target settings from an unproven binding %j', async bindings => {
  const { ctx, target, project, specs, migrate } = boundMigration(false);
  ctx.repos.environments.update(target.id, { platformBindings: bindings });
  expect(await migrate()).toMatchObject({ ok: false });
  expect(specs.findLatest(project.id)?.revision).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('directs both guided journeys to the scoped connection repair before any deployment', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'source' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    source: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
    production: { hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId: production }, services: { web: {} } },
  } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerHvMigrateTools(commands, ctx);
  registerHvLaunchTools(commands, ctx);
  const billingAccountName = 'billingAccounts/EXAMPLE';
  const retryCall = { action: 'bootstrap', provider: 'cloudrun', environment: 'production', recoverProjectState: 'reviewed-token' };
  const setup = vi.spyOn(bootstrap, 'runGcpBootstrap').mockImplementation(async input => input.billingAccountName
    ? { success: false, mode: 'preview', error: 'The protected project needs a local state repair.', projectRecovery: {
        projectId: production, projectNumber: '123', previousPlanId: 'setup-prior', recoverProjectState: 'reviewed-token', retryCall,
      } }
    : { success: true, mode: 'preview', target: { projectId: production }, openBillingAccounts: [{ name: billingAccountName }] });
  const args = { project: project.name, billingAccountName };
  const migrated = await commands.execute('hv_migrate', { ...args, from: 'source', to: 'production', gcpProjectId: production });
  const launched = await commands.execute('hv_launch', { ...args, env: 'production' });
  for (const result of [migrated, launched]) {
    expect(result).toMatchObject({ ok: false, next: ['hv_connections'], error: { details: { projectRecovery: { retryCall } } } });
  }

  const remainingId = 'setup-bd747bf4-7b2c-4401-9f36-24cdb02041e6';
  setup.mockImplementation(async input => {
    if (!input.billingAccountName) return { success: true, mode: 'preview', target: { projectId: production }, openBillingAccounts: [{ name: billingAccountName }] };
    if (input.authorization && input.authorization.mode !== 'preview') return { success: false, mode: 'confirm', error: 'Stopped at the saved approval boundary.' };
    return { success: true, mode: 'preview', planId: remainingId, requiresPlanId: true };
  });
  for (const [tool, selector] of [['hv_migrate', { from: 'source', to: 'production' }], ['hv_launch', { env: 'production' }]] as const) {
    const preview = await commands.execute(tool, { ...args, ...selector });
    expect(preview).toMatchObject({ ok: true, agentInstruction: { message: expect.stringContaining(remainingId) } });
    setup.mockClear();
    await commands.execute(tool, { ...args, ...selector, approveAccess: ['gcp-setup'], gcpSetupPlanId: remainingId });
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ authorization: { mode: 'explicit_confirm', planId: remainingId } }));
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('prevents a direct engine operation from adopting an environment owned by another provider', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create(projectInput);
  ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: { provider: 'railway' } });
  const result = await resolveEngineContext(ctx, project, projectSpecSchema.parse(specFor()), 'production');
  expect(result).toEqual({ blocked: expect.stringContaining('different hosting provider') });
  expect(fetch).not.toHaveBeenCalled();
});
