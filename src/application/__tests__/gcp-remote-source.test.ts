import YAML from 'yaml';
import { serveReleaseArtifact } from './engine-ci-rollback.fixture.js';
import { gcpBoundRelease } from '../launch.js';
import { renderReleaseWorkflow } from '../infrastructure-engine-ci.js';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import '../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { releaseWorkflowRecord } from '../../domain/spec/release-workflow-record.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as sharedEngine from '../engine-shared.js';
import { createCommandContext } from '../context.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import * as publishedSetup from '../production-git.js';
import { switchedProductionCheckout } from './production-archive.fixture.js';
import { releaseEngineServices, releaseGcpEngineServices } from '../infrastructure-engine.js';
import { formatCommandResult } from '../presentation.js';
import { CommandRegistry, createCommandRegistry } from '../commands.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { registerHvObservabilityTools } from '../../tools/hv-observability.tools.js';
import { registerHvCiTools } from '../../tools/hv-ci.tools.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';

// #680: GitHub's archive API authenticates the exact repository/ref, responds
// with a 302 archive URL, and archives have a wrapper directory. Fixtures are
// reconstructed from https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar
// and https://docs.github.com/en/rest/commits/commits#get-a-commit.
let directory: string;
const sha = 'a'.repeat(40);
const webUid = 'ca4ed8b7-df82-4e4d-a8d4-4a822da3c87f';
const token = 'synthetic-private-repository-token';
const root = `owner-app-${sha.slice(0, 7)}`;
let archive: Buffer;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-remote-release-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  mkdirSync(path.join(directory, root));
  writeFileSync(path.join(directory, root, 'package.json'), '{"name":"exact-source"}\n');
  archive = execFileSync('tar', ['czf', '-', '-C', directory, root], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function fixture(githubScope?: string, verified = true, privateKey = 'test-private-key') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'remote-release', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/owner/app.git' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  ctx.repos.environments.updatePlatformBindings(environment.id, { projectId: 'demo-project', environmentId: 'us-central1',
    engine: { kind: 'opentofu' }, services: { web: { serviceId: 'web-staging', resourceUid: webUid } } });
  const connections = new ConnectionRepository();
  const connection = connections.create({ provider: 'cloudrun', scope: 'owner/app', credentialsEncrypted: getSecretStore().encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: privateKey, client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  connections.updateStatus(connection.id, 'verified');
  if (githubScope) {
    const github = connections.create({ provider: 'github', scope: githubScope, credentialsEncrypted: getSecretStore().encryptObject({ apiToken: token }) });
    if (verified) connections.updateStatus(github.id, 'verified');
  }
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
  } });
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('synthetic-access-token');
  const uploadBuild = vi.spyOn(CloudRunAdapter.prototype, 'buildReleaseImageFromArchive').mockResolvedValue({ success: false, error: 'Stopped at the build boundary.' });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET');
    if (url.startsWith('https://api.github.com/repos/owner/app/commits/')) return Response.json({ sha, url: `https://api.github.com/repos/owner/app/commits/${sha}` });
    if (url === `https://api.github.com/repos/owner/app/tarball/${sha}`) return new Response(null, { status: 302,
      headers: { location: `https://codeload.github.com/owner/app/legacy.tar.gz/${sha}?token=private-receipt` } });
    if (url.startsWith('https://codeload.github.com/')) return new Response(new Uint8Array(archive), { headers: { 'content-type': 'application/gzip' } });
    if (url.endsWith('/services/web-staging')) return Response.json({ name: 'projects/demo-project/locations/us-central1/services/web-staging',
      uid: webUid, etag: 'service-etag', labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' } });
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', fetch);
  const release = (revision = sha) => releaseGcpEngineServices(ctx, { project, spec, environmentName: 'staging', specRevision: 1, revision });
  return { project, spec, ctx, uploadBuild, fetch, release };
}

describe('GCP release without a local checkout', () => {
  it('checks the bound Cloud Run workload before paying for a build from a teammate’s clean clone', async () => {
    const f = fixture();
    f.spec.environments.staging!.production = false;
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const checkout = path.join(directory, 'clone');
    mkdirSync(path.join(checkout, '.hypervibe'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
    git('init', '--quiet');
    git('remote', 'add', 'origin', f.project.gitRemoteUrl!);
    writeFileSync(path.join(checkout, '.hypervibe', 'spec.json'), JSON.stringify(f.spec));
    const file = path.join(checkout, '.hypervibe', 'bindings.json');
    const staging = { platformBindings: { ...env.platformBindings, services: { web: {
      serviceId: 'web-staging', resourceUid: webUid, environmentLabel: env.id.toLowerCase(),
    } } } };
    const bindings = (region: string) => ({ version: 1, project: f.project.name, environments: {
      staging, preview: { platformBindings: { provider: 'aws', environmentId: region } },
    } });
    writeFileSync(file, JSON.stringify(bindings('us-east-1')));
    git('add', '.');
    git('-c', 'user.name=Teammate', '-c', 'user.email=teammate@example.invalid', 'commit', '--quiet', '-m', 'New release');

    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'teammate.db')).migrate();
    const connections = new ConnectionRepository();
    const access = connections.create({ provider: 'cloudrun', scope: 'owner/app', credentialsEncrypted: getSecretStore().encryptObject({
      projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      credentials: JSON.stringify({ type: 'service_account', private_key: 'test-teammate-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' })
    }) });
    connections.updateStatus(access.id, 'verified');

    const url = 'https://run.googleapis.com/v2/projects/demo-project/locations/us-central1/services/web-staging';
    f.fetch.mockImplementation(async (target: string) => {
      expect(String(target)).toBe(url);
      return new Response(null, { status: 404 });
    });
    vi.spyOn(publishedSetup, 'readPublishedSetup').mockResolvedValue({ defaultBranch: 'main',
      defaultCommit: git('rev-parse', 'HEAD').toString().trim(), spec: f.spec });
    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    try {
      const result = await runWithWorkspaceDirectories([checkout], () => commands.execute('hv_deploy', { env: 'staging' }));
      expect(result.ok).toBe(false);
      expect(f.uploadBuild).not.toHaveBeenCalled();
      expect(f.fetch).toHaveBeenCalled();

      const image = 'registry.example/site@sha256:' + 'c'.repeat(64);
      const resource = { name: url.slice('https://run.googleapis.com/v2/'.length), uid: webUid, etag: 'service-etag',
        labels: { 'managed-by': 'hypervibe', 'hv-service': 'web', 'hv-environment': env.id.toLowerCase() }, template: { containers: [{ image }] },
        uri: 'https://ready.example.test', terminalCondition: { state: 'CONDITION_SUCCEEDED' }, latestReadyRevision: 'web-1', latestCreatedRevision: 'web-1' };
      f.fetch.mockImplementation(async () => Response.json({ ...resource, labels: { 'managed-by': 'someone-else', 'hv-service': 'web' } }));
      const deploy = () => runWithWorkspaceDirectories([checkout], () => commands.execute('hv_deploy', { env: 'staging' }));
      expect(await deploy()).toMatchObject({ ok: false });
      expect(f.uploadBuild).not.toHaveBeenCalled();

      f.fetch.mockImplementation(async () => Response.json({ ...resource, uid: 'replacement' }));
      expect(await deploy()).toMatchObject({ ok: false });
      expect(f.uploadBuild).not.toHaveBeenCalled();

      writeFileSync(file, JSON.stringify(bindings('us-west-2')));
      git('-c', 'user.name=Teammate', '-c', 'user.email=teammate@example.invalid', 'commit', '-qam', 'Move only preview');
      f.uploadBuild.mockResolvedValue({ success: true, imageUri: image });
      f.fetch.mockImplementation(async (target, init) => {
        if (String(target) === 'https://ready.example.test/') return new Response(null, { status: 200 });
        expect(String(target).split('?')[0]).toBe(url);
        if (init?.method === 'PATCH') {
          expect(JSON.parse(String(init.body))).toMatchObject({ etag: 'service-etag' });
          return Response.json({ done: true });
        }
        return Response.json(resource);
      });
      expect(await deploy()).toMatchObject({ ok: true, data: { status: 'succeeded', results: [{ health: { status: 200 } }] } });
      expect(f.uploadBuild).toHaveBeenCalledOnce();
      const project = ctx.repos.projects.findByName(f.project.name)!;
      expect(ctx.repos.environments.findByProjectAndName(project.id, 'preview')?.platformBindings.environmentId).toBe('us-east-1');
      expect(JSON.parse(readFileSync(file, 'utf8')).environments.preview).toEqual(bindings('us-west-2').environments.preview);

      writeFileSync(path.join(checkout, '.hypervibe', 'spec.json'), JSON.stringify({ ...f.spec, gitRemoteUrl: 'https://github.com/other/repository' }));
      git('add', '.');
      git('-c', 'user.name=Teammate', '-c', 'user.email=teammate@example.invalid', 'commit', '--quiet', '-m', 'Different source repository');
      expect(await deploy()).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('Git origin') } });
      expect(f.uploadBuild).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });
  it('stops before build when an older binding has no UID and a same-name service belongs to another environment', async () => {
    const f = fixture('owner/app');
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { services: { web: { serviceId: 'web-staging', url: 'https://old.example' } } });
    const original = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url, init) => url.endsWith('/services/web-staging')
      ? Response.json({ name: 'projects/demo-project/locations/us-central1/services/web-staging', uid: 'replacement', etag: 'latest',
          labels: { 'managed-by': 'hypervibe', 'hv-service': 'web', 'hv-environment': 'another-environment' } })
      : original(url, init));
    expect(await f.release()).toHaveProperty('blocked');
    expect(f.uploadBuild).not.toHaveBeenCalled();
  });

  it.each(['local', 'project'])('recovers a legacy binding only from the retained %s state for its exact resource', async location => {
    const f = fixture('owner/app');
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { services: { web: { serviceId: 'web-staging' } } });
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    try {
      const paths = engineStatePaths({ provider: 'gcp', projectId: f.project.id, environmentId: env.id, partition: 'environment' });
      if (location === 'local') {
        mkdirSync(paths.root, { recursive: true }); writeFileSync(paths.statePath, 'synthetic fixture');
      } else {
        const bucket = 'hv-state-' + canonicalJsonSha256(['owner/app', f.project.name, 'demo-project', 'us-central1']).slice(0, 24);
        f.ctx.repos.environments.updatePlatformBindings(env.id, { projectState: {
          version: 1, project: f.project.id, environment: env.id, repository: 'owner/app', stage: 'active',
          store: { provider: 'gcp', project: 'demo-project', region: 'us-central1', bucket },
          partitions: [{ environmentId: env.id, partition: 'environment' }],
        } });
      }
      const tofu = Object.create(OpenTofuEngine.prototype) as OpenTofuEngine;
      vi.spyOn(sharedEngine, 'openTofuEngine').mockResolvedValue(tofu);
      const values = { id: 'projects/another-project/locations/us-central1/services/web-staging', uid: webUid };
      vi.spyOn(tofu, 'inspectState').mockImplementation(async input => ({ ok: true, present: true, value: input.project({
        values: { root_module: { resources: [{ address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', mode: 'managed', values }] } }
      }) }));
      expect(await f.release()).toHaveProperty('blocked');
      expect(f.uploadBuild).not.toHaveBeenCalled();
      values.id = 'projects/demo-project/locations/us-central1/services/web-staging';
      expect(await f.release()).not.toHaveProperty('blocked');
      expect(f.uploadBuild).toHaveBeenCalledOnce();
      expect(f.ctx.repos.environments.findById(env.id)?.platformBindings.services).toMatchObject({ web: { resourceUid: webUid } });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['enabled', 'disabled'])('releases the same workload after billing labels were %s by an older client', async mode => {
    const f = fixture('owner/app');
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const owner = env.id.toLowerCase();
    const enabled = mode === 'enabled';
    f.ctx.repos.environments.updatePlatformBindings(env.id, { services: { web: {
      serviceId: 'web-staging', resourceUid: webUid, ...(!enabled ? { environmentLabel: owner } : {}),
    } } });
    const normal = f.fetch.getMockImplementation()!;
    let label: string | undefined = 'different-environment';
    f.fetch.mockImplementation(async (url, init) => url.endsWith('/services/web-staging')
      ? Response.json({ name: 'projects/demo-project/locations/us-central1/services/web-staging', uid: webUid, etag: 'observed',
        labels: { 'managed-by': 'hypervibe', 'hv-service': 'web', ...(label && { 'hv-environment': label }) } }) : normal(url, init));
    expect(await f.release()).toHaveProperty('blocked');
    expect(f.uploadBuild).not.toHaveBeenCalled();
    label = enabled ? owner : undefined;
    expect(await f.release()).not.toHaveProperty('blocked');
    expect(f.uploadBuild).toHaveBeenCalledOnce();
    expect(f.ctx.repos.environments.findById(env.id)?.platformBindings.services).toEqual({ web: {
      serviceId: 'web-staging', resourceUid: webUid, environmentLabel: owner,
    } });
  });

  it.each(['unverified binding', 'pinned historical worker'])('refuses legacy recovery after a %s', async mode => {
    const f = fixture('owner/app'), worker = mode === 'pinned historical worker';
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { services: { web: { serviceId: 'web-staging', ...(worker ? { resourceUid: 'original-worker' } : { releaseIdentityUnknown: true }) } } });
    if (worker) f.spec.environments.staging!.services.web!.workloadKind = 'worker';
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    try {
      const paths = engineStatePaths({ provider: 'gcp', projectId: f.project.id, environmentId: env.id, partition: 'environment' });
      mkdirSync(paths.root, { recursive: true }); writeFileSync(paths.statePath, '{}');
      const tofu = Object.create(OpenTofuEngine.prototype) as OpenTofuEngine;
      vi.spyOn(sharedEngine, 'openTofuEngine').mockResolvedValue(tofu);
      const kind = worker ? 'workerPools' : 'services', type = 'google_cloud_run_v2_' + (worker ? 'worker_pool' : 'service');
      const id = 'projects/demo-project/locations/us-central1/' + kind + '/web-staging';
      vi.spyOn(tofu, 'inspectState').mockImplementation(async input => ({ ok: true, present: true, value: input.project({
        values: { root_module: { resources: [{ address: type + '.web', type, mode: 'managed', values: { id, uid: 'replacement' } }] } },
      }) }));
      const originalFetch = f.fetch.getMockImplementation()!;
      f.fetch.mockImplementation(async (url, init) => url.endsWith('/' + kind + '/web-staging') ? Response.json({ name: id, uid: 'replacement', etag: 'current',
        labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' } }) : originalFetch(url, init));
      expect(await f.release()).toMatchObject({ blocked: worker ? expect.stringContaining('worker pool identity')
        : expect.stringContaining('previously verified binding for that UID') });
      expect(f.uploadBuild).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('authenticates GitHub once, freezes the commit, and uploads its archive without giving the token to the build', async () => {
    const f = fixture('owner/app');
    const result = await f.release();
    expect(result).not.toHaveProperty('blocked');
    expect(f.uploadBuild).toHaveBeenCalledOnce();
    expect(f.uploadBuild.mock.calls[0]![2]).toEqual({ archive, commitSha: sha, bucket: 'demo-project-hv-build-source', sourceDirectory: root });
    expect(JSON.stringify(f.uploadBuild.mock.calls)).not.toContain(token);
    expect(f.fetch.mock.calls.slice(0, 2).every(([, init]) => new Headers(init?.headers).get('authorization') === `Bearer ${token}`)).toBe(true);
    expect(new Headers(f.fetch.mock.calls[2]![1]?.headers).has('authorization')).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private-receipt');
  });

  it('builds the admitted production archive after the checkout changes', async () => {
    const f = fixture('owner/app');
    f.spec.environments.production = f.spec.environments.staging!;
    const existing = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.create({projectId: f.project.id, name: 'production', platformBindings: existing.platformBindings});
    const selected = await switchedProductionCheckout(directory, f.spec);
    await selected.run(() => releaseEngineServices(f.ctx, {project: f.project, spec: f.spec, environmentName: 'production',
      specRevision: 1, sourceDirectory: selected.checkout}));
    const request = f.uploadBuild.mock.calls[0]![2];
    expect(execFileSync('tar', ['xzOf', '-', 'version.txt'], {input: request.archive, encoding: 'utf8'})).toBe('published');
    expect(request.commitSha).toBe(selected.source.commit);
  });

  it('requests the admitted commit when the checkout disappears and rejects a different GitHub response', async () => {
    const f = fixture('owner/app');
    f.spec.environments.production = f.spec.environments.staging!;
    const existing = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.create({projectId: f.project.id, name: 'production', platformBindings: existing.platformBindings});
    const selected = await switchedProductionCheckout(directory, f.spec);
    const result = await selected.run(() => {
      rmSync(selected.checkout, {recursive: true, force: true});
      return releaseEngineServices(f.ctx, {project: f.project, spec: f.spec, environmentName: 'production',
        specRevision: 1, sourceDirectory: selected.checkout});
    });
    expect(f.fetch.mock.calls[0]?.[0]).toBe('https://api.github.com/repos/owner/app/commits/' + selected.source.commit);
    expect(result).toHaveProperty('blocked');
    expect(f.uploadBuild).not.toHaveBeenCalled();
  });

  it.each([[undefined, true], ['other/repository', true], ['owner/app', false]] as const)(
    'blocks before the build when the GitHub connection is missing, unrelated, or unverified (%s)', async (scope, verified) => {
      const f = fixture(scope, verified);
      expect(await f.release()).toMatchObject({ blocked: expect.stringMatching(/local.*repository.*connect GitHub/i) });
      expect(f.uploadBuild).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    });

  it('uses the declared deployment branch through the public deploy command', async () => {
    const f = fixture('owner/app');
    f.spec.environments.staging!.deploy = { strategy: 'manual', branch: 'release/next' };
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const commands = new CommandRegistry();
    registerHvDeployTools(commands, f.ctx);
    const result = await commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    expect(result).toMatchObject({ ok: false, error: { details: { results: [{ message: 'Stopped at the build boundary.' }] } } });
    expect(f.fetch.mock.calls[0]![0]).toBe('https://api.github.com/repos/owner/app/commits/release%2Fnext');
    const plan = new RunRepository().findByProjectId(f.project.id).find(run => run.type === 'plan');
    expect(plan?.plan).toMatchObject({ actions: [{ reason: expect.stringContaining(`release/next (${sha})`) }] });
    expect(f.uploadBuild).toHaveBeenCalledOnce();
  });

  it('blocks mismatching project/spec repository identities before source or build requests', async () => {
    const f = fixture('owner/app');
    f.spec.gitRemoteUrl = 'https://github.com/other/app.git';
    expect(await f.release()).toMatchObject({ blocked: expect.stringContaining('different source repositories') });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.uploadBuild).not.toHaveBeenCalled();
  });
});

// #706. The transport fixtures follow Google's Cloud Run Execution and Cloud Logging
// monitored-resource contracts. The job's name deliberately differs from the selector.
// https://docs.cloud.google.com/logging/docs/api/v2/resource-list#tag_cloud_run_job
// https://docs.cloud.google.com/logging/docs/api/platform-logs#run
// https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.jobs.executions
describe('Google release command results and logs', () => {
  const job = 'bound-migration-job';
  const region = 'europe-west1';
  const projectId = 'demo-project';
  const image = `registry.example/app@sha256:${'b'.repeat(64)}`;
  const executionPrefix = `projects/${projectId}/locations/${region}/jobs/${job}/executions/`;
  const jobIdentity = { name: `projects/${projectId}/locations/${region}/jobs/${job}`, uid: 'original-job',
    labels: { 'managed-by': 'hypervibe', 'hv-service': 'release' } };
  const webIdentity = { name: `projects/${projectId}/locations/${region}/services/web-staging`, uid: webUid,
    labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' } };
  const logs = { source: 'release-command', project: 'remote-release', env: 'staging' };
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  function setup(outcome: 'success' | 'failure' | 'unknown' = 'success', httpStatus = 200) {
    const f = fixture('owner/app', true, privateKey);
    const environment = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const bindings = { projectId, environmentId: region, engine: { kind: 'opentofu', releaseJob: job, releaseJobIdentity: { resourceUid: 'original-job' } },
      services: { web: { serviceId: 'web-staging', resourceUid: webUid }, 'release-command': { serviceId: 'a-real-service' } } };
    f.ctx.repos.environments.updatePlatformBindings(environment.id, bindings);
    f.spec.environments.staging!.hosting.region = region;
    f.spec.environments.staging!.migrations = { mode: 'releaseCommand', command: 'npm run migrate' };
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    f.uploadBuild.mockResolvedValue({ success: true, imageUri: image });
    const github = f.fetch.getMockImplementation()!;
    const prefix = `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}`;
    let runs = 0;
    f.fetch.mockImplementation(async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 });
      if (url === `${prefix}/jobs/${job}`) return Response.json(init?.method === 'PATCH' ? { done: true } :
        { ...jobIdentity, etag: 'job-etag',
          template: { template: { containers: [{ image, command: ['/bin/sh'], args: ['-lc', 'npm run migrate'] }] } },
          generation: '1', observedGeneration: '1', terminalCondition: { state: 'CONDITION_SUCCEEDED' } });
      if (url === `${prefix}/jobs/${job}:run`) {
        if (outcome === 'unknown') throw new Error('Simulated connection loss');
        return Response.json({ done: true, response: { name: `${executionPrefix}${job}-${++runs}`,
          ...(outcome === 'success' ? { succeededCount: 1 } : { failedCount: 1 }) } });
      }
      if (String(url).split('?')[0] === `${prefix}/services/web-staging`) return Response.json(init?.method === 'PATCH' ? { done: true } :
        { ...webIdentity, trafficStatuses: [{ percent: 100, revision: 'web-1' }], etag: 'service-etag', generation: '1', observedGeneration: '1', template: { containers: [{ image }] }, uri: 'https://web.example.test',
          latestReadyRevision: 'web-1', latestCreatedRevision: 'web-1', terminalCondition: { state: 'CONDITION_SUCCEEDED' } });
      if (String(url) === 'https://web.example.test/') return new Response(null, { status: httpStatus });
      if (url === 'https://logging.googleapis.com/v2/entries:list') return Response.json({ entries: [{
        resource: { type: 'cloud_run_job', labels: { project_id: projectId, location: region, job_name: job } },
        severity: 'INFO', timestamp: '2026-11-10T12:00:00Z', textPayload: 'Applied two migrations',
      }] });
      return github(url, init);
    });
    const commands = new CommandRegistry();
    registerHvDeployTools(commands, f.ctx);
    registerHvObservabilityTools(commands, f.ctx);
    return { ...f, commands, environment, bindings, prefix };
  }

  it('consumes the generated GitHub workflow receipt through hv_rollback and rejects altered source programs', async () => {
    const f = setup();
    const environmentName = 'staging';
    // A successful older local release has a digest but no provider instance identifier.
    const addReceipt = RunRepository.prototype.addReceipt;
    const legacyWriter = vi.spyOn(RunRepository.prototype, 'addReceipt').mockImplementation(function (this: RunRepository, id, receipt) {
      if (receipt.step === 'release:web' && receipt.result) {
        const { resourceUid: omitted, ...legacy } = receipt.result;
        expect(omitted).toBe(webUid);
        return addReceipt.call(this, id, { ...receipt, result: legacy });
      }
      return addReceipt.call(this, id, receipt);
    });
    expect(await f.commands.execute('hv_deploy', { project: f.project.name, env: environmentName })).toMatchObject({ ok: true });
    legacyWriter.mockRestore();
    f.fetch.mockClear();
    f.uploadBuild.mockClear();
    f.spec.environments.staging!.deploy = { strategy: 'branch', branch: 'main', trigger: 'ci' };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
    const ci = { repository: 'owner/app', provider: 'projects/123/locations/global/workloadIdentityPools/p/providers/g', releaseIdentity: 'release@demo-project.iam.gserviceaccount.com' };
    const bindings = { ...f.bindings, engine: { ...f.bindings.engine, kind: 'opentofu' as const, ci } };
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, bindings);
    const config = gcpBoundRelease(f.spec, environmentName, bindings, { gcpProjectId: projectId, region }, ci);
    if ('blocked' in config) throw new Error(config.blocked);
    // This older producing commit has an accepted push workflow and predates recorded roles.
    expect(config.production).toBeUndefined();
    const workflow = renderReleaseWorkflow({ ...config, production: false });
    const steps = YAML.parse(workflow).jobs.release.steps;
    const produce = steps.find((s: { name?: string }) => s.name === 'Record released images');
    const digest = 'sha256:' + 'b'.repeat(64);
    const released = steps.find((s: { name?: string }) => s.name === 'Release web');
    const uid = 'ca4ed8b7-df82-4e4d-a8d4-4a822da3c87f';
    const resourceName = JSON.parse(produce.env.RELEASE_RESULTS)[0].serviceId;
    const fetchStub = path.join(directory, 'cloud-run-fetch.mjs');
    writeFileSync(fetchStub, `const service = { name: ${JSON.stringify(resourceName)}, uid: ${JSON.stringify(uid)}, etag: 'etag',
      template: { containers: [{ image: 'previous' }] }, uri: 'https://web.example.test/',
      latestReadyRevision: 'web-1', latestCreatedRevision: 'web-1' };
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).startsWith(service.uri)) return new Response(null, { status: 200 });
        if (!String(url).startsWith('https://run.googleapis.com/v2/' + service.name)) throw new Error('Unexpected Cloud Run target');
        if (init.method === 'PATCH') {
          const body = JSON.parse(init.body);
          if (body.etag !== service.etag) throw new Error('Missing Cloud Run precondition');
          service.template = body.template;
          return Response.json({ done: true });
        }
        return Response.json(service);
      };`);
    const output = path.join(directory, 'release-output');
    execFileSync('bash', ['-e', '-c', released.run.replace('${{ steps.build_web.outputs.digest }}', digest)], {
      cwd: directory, env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(fetchStub).href,
        GCP_PROJECT: projectId, GCP_REGION: region, GITHUB_OUTPUT: output },
    });
    const producedUid = readFileSync(output, 'utf8').trim().split('=')[1];
    expect(producedUid).toBe(uid);
    execFileSync('bash', ['-e', '-c', produce.run], { env: { ...process.env, RUNNER_TEMP: directory, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SHA: sha, GITHUB_REPOSITORY: ci.repository, ...produce.env, RELEASE_RESULTS: produce.env.RELEASE_RESULTS.replace('${{ steps.build_web.outputs.digest }}', digest).replace('${{ steps.release_web.outputs.uid }}', producedUid!) } });
    const receipt = JSON.parse(readFileSync(path.join(directory, 'hypervibe-release.json'), 'utf8'));
    const historical = { sha, repository: ci.repository, environment: environmentName, spec: f.spec, workflow, receipt,
      bindings: { version: 1, project: f.project.name, environments: { staging: { platformBindings: bindings } } } };
    const { artifact } = serveReleaseArtifact(historical);
    const restore = { project: f.project.name, env: environmentName, toSha: sha, confirm: true };
    const expected = config.services[0]!.image + '@' + digest;
    const transport = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url, init) => {
      const response = await transport(url, init);
      if (!String(url).startsWith(f.prefix + '/services/web-staging') || init?.method === 'PATCH') return response;
      const service = await response.json() as { uid: string; template: { containers: Array<{ image: string }> } };
      service.template.containers[0]!.image = expected;
      return Response.json(service);
    });
    const preview = await f.commands.execute('hv_rollback', { ...restore, action: 'preview' });
    expect(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true, data: { sourceRunId: '123', workloads: [{ image: expected }] } });
    historical.workflow += '\n# modified';
    expect(await f.commands.execute('hv_rollback', restore)).toMatchObject({ ok: false });
    expect(f.fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
    historical.workflow = workflow;
    artifact.expired = true;
    expect(await f.commands.execute('hv_rollback', restore)).toMatchObject({ ok: false });
    artifact.expired = false;
    expect(await f.commands.execute('hv_rollback', { ...restore, confirm: true })).toMatchObject({ ok: true, data: { restoreVerified: true,
      results: [{ service: 'web', imageUri: expected, status: 'released' }] } });
    expect(f.fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    expect(f.uploadBuild).not.toHaveBeenCalled();
  });

  it.each(['web', 'worker'])('checks the recorded Cloud Run workflow’s %s command before restoring an image', async changed => {
    const f = setup();
    const env = f.spec.environments.staging!;
    env.deploy = { strategy: 'branch', branch: 'main', trigger: 'ci', autoDeploy: false };
    env.services.web!.startCommand = 'node web.js';
    env.services.worker = { workloadKind: 'worker', startCommand: 'node worker.js' };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);

    const ci = { repository: 'owner/app', provider: 'projects/123/locations/global/workloadIdentityPools/p/providers/g', releaseIdentity: 'release@demo-project.iam.gserviceaccount.com' };
    const targets = { ...f.bindings, engine: { ...f.bindings.engine, kind: 'opentofu' as const, ci },
      services: { ...f.bindings.services, worker: { workerPoolName: 'worker-staging' } } };
    const config = gcpBoundRelease(f.spec, 'staging', targets, { gcpProjectId: projectId, region }, ci);
    if ('blocked' in config) throw new Error(config.blocked);
    // Both files came from the generator. Only one used the commands declared at the release commit.
    const previousTemplate = (workflow: string) => workflow.replace('runs-on: ubuntu-latest', 'runs-on: ubuntu-24.04');
    const compatible = previousTemplate(renderReleaseWorkflow(config));
    const stale = previousTemplate(renderReleaseWorkflow({ ...config, services: config.services.map(target =>
      target.name === changed ? { ...target, startCommand: 'node previous.js' } : target) }));
    const first = { ...targets, ...releaseWorkflowRecord(targets, compatible) };
    const bindings = { ...first, ...releaseWorkflowRecord(first, stale) };
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, bindings);
    const commitWithCompatibleRelease = 'c'.repeat(40);
    const serveRun = (workflow: string, revision: string, runId: number) => {
      const steps = YAML.parse(workflow).jobs.release.steps;
      const record = steps.find((s: { name?: string }) => s.name === 'Record released images');
      execFileSync('bash', ['-e', '-c', record.run], { env: { ...process.env,
        ...record.env, RUNNER_TEMP: directory, GITHUB_RUN_ID: String(runId), GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: revision,
        GITHUB_REPOSITORY: ci.repository, RELEASE_RESULTS: record.env.RELEASE_RESULTS
          .replace(/\$\{\{ steps\.build_\w+\.outputs\.digest \}\}/g, 'sha256:' + 'b'.repeat(64))
          .replace('${{ steps.release_web.outputs.uid }}', webUid)
          .replace('${{ steps.release_worker.outputs.uid }}', 'bfbb4159-444e-4037-b904-f7e3ac10c29a') } });
      const receipt = JSON.parse(readFileSync(path.join(directory, 'hypervibe-release.json'), 'utf8'));
      const { run, adapter } = serveReleaseArtifact({ runId, sha: revision, repository: ci.repository, environment: 'staging', spec: f.spec, workflow, receipt,
        bindings: { version: 1, project: f.project.name, environments: { staging: { platformBindings: bindings } } } });
      run.event = 'workflow_dispatch';
      return adapter;
    };
    const rollback = (revision: string, action: 'preview' | 'execute') =>
      f.commands.execute('hv_rollback', { project: f.project.name, env: 'staging', toSha: revision, action, confirm: true });
    const adapter = serveRun(stale, sha, 123);
    for (const action of ['preview', 'execute'] as const) {
      const refused = await rollback(sha, action);
      expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Select another successful release.*new commit on main.*hv_ci_trigger/) } });
    }
    expect(f.fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
    // Dispatch the restored app code on the release branch, then preview the newly produced receipt.
    const definition = 'hypervibe-release-staging.yml';
    expect(YAML.parse(compatible).on).toEqual({ workflow_dispatch: {} });
    registerHvCiTools(f.commands, f.ctx);
    const dispatch = vi.spyOn(adapter, 'triggerWorkflow').mockResolvedValue();
    const result = await f.commands.execute('hv_ci_trigger', { project: f.project.name, definition, ref: 'main' });
    expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true });
    expect(dispatch).toHaveBeenCalledWith('owner', 'app', definition, 'main', {});
    serveRun(compatible, commitWithCompatibleRelease, 124);
    expect(await rollback(commitWithCompatibleRelease, 'preview')).toMatchObject({ ok: true, data: {
      sourceRunId: '124', workloads: [{ name: 'web' }, { name: 'worker' }] } });
  });

  it('authenticates the rollback of a private release recorded by the previous workflow and refuses a denied probe', async () => {
    const f = setup();
    const env = f.spec.environments.staging;
    if (!env) throw new Error('Missing staging fixture');
    delete env.migrations;
    env.deploy = { strategy: 'branch', branch: 'main', trigger: 'ci' };
    env.services.web = { workloadKind: 'web', public: false, healthCheckPath: '/health' };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
    const workflow = readFileSync(new URL('./fixtures/cloud-run-private-e0c70eca.yml', import.meta.url), 'utf8');
    const ci = { repository: 'owner/app', provider: 'projects/123/locations/global/workloadIdentityPools/p/providers/g', releaseIdentity: 'release@demo-project.iam.gserviceaccount.com' };
    const bindings = { ...f.bindings, ...releaseWorkflowRecord(f.bindings, workflow), engine: { kind: 'opentofu', ci },
      services: { web: f.bindings.services.web } };
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, bindings);
    const restored = `${region}-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:` + 'c'.repeat(64);
    const receipt = { version: 1, status: 'released', environment: 'staging', repository: ci.repository, revision: sha, runId: '123',
      runAttempt: '1', results: [{ service: 'web', serviceId: webIdentity.name, imageUri: restored, resourceUid: webUid, status: 'released' }] };
    serveReleaseArtifact({ sha, repository: ci.repository, environment: 'staging', spec: f.spec, workflow, receipt,
      bindings: { version: 1, project: f.project.name, environments: { staging: { platformBindings: bindings } } } });
    const origin = 'https://web-staging.a.run.app';
    const token = vi.spyOn(CloudRunAdapter.prototype, 'engineIdToken').mockResolvedValue('rollback-id');
    const transport = f.fetch.getMockImplementation();
    if (!transport) throw new Error('Missing fixture transport');
    let authorization: string | null = null;
    f.fetch.mockImplementation(async (url, init) => {
      if (String(url) === origin + '/health') {
        authorization = new Headers(init?.headers).get('authorization');
        return new Response(null, { status: 403 });
      }
      const response = await transport(url, init);
      if (String(url) !== f.prefix + '/services/web-staging' || init?.method === 'PATCH') return response;
      const service = await response.json();
      if (!service || typeof service !== 'object') throw new Error('Expected a Cloud Run service');
      return Response.json({ ...service, uri: origin, template: { containers: [{ image: restored }] } });
    });
    const restore = { project: f.project.name, env: 'staging', toSha: sha, confirm: true };
    const preview = await f.commands.execute('hv_rollback', { ...restore, action: 'preview' });
    expect(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true, data: { workloads: [{ image: restored }] } });
    const result = await f.commands.execute('hv_rollback', restore);
    expect(token).toHaveBeenCalledWith(origin);
    expect(authorization).toBe('Bearer rollback-id');
    expect(result).toMatchObject({ ok: false, error: { code: 'PROVIDER_ERROR',
      details: { results: [{ status: 'failed', health: { status: 403, path: '/health' } }] } } });
    expect(JSON.stringify(result)).not.toContain('rollback-id');
  });

  it('rolls a data-backed app back by SHA without rebuilding or running its release command', async () => {
    const f = setup();
    f.spec.environments.staging!.database = { provider: 'cloudsql', engine: 'postgres' };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
    const args = { project: f.project.name, env: 'staging' };
    const deploy = await f.commands.execute('hv_deploy', args);
    expect(deploy.ok, JSON.stringify(deploy.error)).toBe(true);
    const otherImage = image.replace('b'.repeat(64), 'c'.repeat(64));
    const beforeRollback = f.fetch.getMockImplementation()!;
    let serving = otherImage;
    let uid = 'replacement-web';
    let replaceOnPatch = false;
    f.fetch.mockImplementation(async (url, init) => {
      const response = await beforeRollback(url, init);
      if (!String(url).startsWith(f.prefix + '/services/web-staging')) return response;
      if (init?.method === 'PATCH') {
        serving = JSON.parse(String(init.body)).template.containers[0].image;
        if (replaceOnPatch) uid = 'replacement-web';
        return response;
      }
      const service = await response.json() as { uid: string; template: { containers: Array<Record<string, unknown>> } };
      service.uid = uid;
      service.template.containers[0] = { image: serving, env: [{ name: 'DATABASE', value: 'current' }], args: ['serve'] };
      return Response.json(service);
    });
    const restore = { ...args, toSha: sha, confirm: true };
    f.fetch.mockClear();
    const preview = await f.commands.execute('hv_rollback', { ...restore, action: 'preview' });
    expect(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true, data: { rollbackToSha: sha, restoreVerified: false } });
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await f.commands.execute('hv_rollback', restore)).ok).toBe(false);
    expect(f.fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
    uid = 'ca4ed8b7-df82-4e4d-a8d4-4a822da3c87f';
    replaceOnPatch = true;
    expect((await f.commands.execute('hv_rollback', restore)).ok).toBe(false);
    expect(f.fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    f.fetch.mockClear();
    replaceOnPatch = false;
    uid = 'ca4ed8b7-df82-4e4d-a8d4-4a822da3c87f';
    const result = await f.commands.execute('hv_rollback', restore);
    expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true, data: { status: 'succeeded', rollbackToSha: sha } });
    const mutations = f.fetch.mock.calls.filter(([url, init]) => init?.method === 'PATCH' || String(url).endsWith(':run'));
    expect(mutations.map(([url, init]) => [String(url), JSON.parse(String(init?.body)).template.containers[0].image])).toEqual([
      [f.prefix + '/services/web-staging?updateMask=template.containers', image],
    ]);
    expect(JSON.parse(String(mutations[0]![1]?.body)).template.containers).toEqual([
      { image, env: [{ name: 'DATABASE', value: 'current' }], args: ['serve'] },
    ]);
    expect(serving).toBe(image);
    expect(f.uploadBuild).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['success', 200, true, 'released'],
    ['success', 503, false, 'released'],
    ['failure', 200, false, 'failed'],
    ['unknown', 200, false, 'unknown'],
  ] as const)('reports %s job execution with a working logs pointer when health returns %d', async (outcome, health, ok, status) => {
    const f = setup(outcome, health);
    const deploy = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    const results = ok ? deploy.data : deploy.error?.details;
    expect(deploy.ok, JSON.stringify(results)).toBe(ok);
    expect(results).toMatchObject({ results: [
      { service: 'release command', status, ...(outcome === 'unknown' ? {} : { logs: { command: 'hv_logs', arguments: { ...logs, execution: `${executionPrefix}${job}-1` } } }) },
      { service: 'web', status: ok ? 'released' : 'failed' },
    ] });
    const rendered = formatCommandResult('hv_deploy', deploy);
    expect(rendered).toContain('hv_logs');
    if (outcome !== 'unknown') expect(rendered).toContain(`execution="${executionPrefix}${job}-1"`);
    if (outcome === 'failure') {
      const binding = f.ctx.repos.environments.findById(f.environment.id)!.platformBindings;
      expect(binding).not.toHaveProperty('engine.releaseRun');
    }
    if (ok) expect(deploy.data).toMatchObject({ message: 'Released 1 service(s).' });
    const changedWeb = f.fetch.mock.calls.some(([url, init]) => String(url).includes('/services/') && init?.method === 'PATCH');
    expect(changedWeb).toBe(outcome === 'success');
  });

  it('keeps the first execution readable after a second deploy runs the same job', async () => {
    const f = setup();
    const deploy = async () => {
      const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
      expect(result.ok).toBe(true);
      return (result.data as { results: Array<{ logs: { command: string; arguments: Record<string, string> } }> }).results[0]!.logs;
    };
    const first = await deploy();
    const second = await deploy();
    expect(first.arguments.execution).toBe(`${executionPrefix}${job}-1`);
    expect(second.arguments.execution).toBe(`${executionPrefix}${job}-2`);
    const normal = f.fetch.getMockImplementation()!;
    let returnedExecution = `${job}-1`;
    f.fetch.mockImplementation(async (url, init) => {
      if (!String(url).includes('logging.googleapis.com')) return normal(url, init);
      const filter: string = JSON.parse(String(init?.body)).filter;
      expect(filter).toContain(`labels."run.googleapis.com/execution_name"="${job}-1"`);
      return Response.json({ entries: [{ labels: { 'run.googleapis.com/execution_name': returnedExecution },
        resource: { type: 'cloud_run_job', labels: { project_id: projectId, location: region, job_name: job } },
        timestamp: '2026-11-10T12:00:00Z', textPayload: 'First execution output' }] });
    });
    const read = await f.commands.execute(first.command, first.arguments);
    expect(read).toMatchObject({ ok: true, data: { execution: first.arguments.execution, logs: [{ message: 'First execution output' }] } });
    const foreign = await f.commands.execute(first.command, { ...first.arguments, execution: first.arguments.execution!.replace('/demo-project/', '/foreign/') });
    expect(foreign.ok).toBe(false);
    expect(f.fetch.mock.calls.filter(([url]) => String(url).includes('logging.googleapis.com'))).toHaveLength(1);
    returnedExecution = `${job}-2`;
    const mixed = await f.commands.execute(first.command, first.arguments);
    expect(mixed.ok).toBe(false);
    expect(JSON.stringify(mixed)).not.toContain('First execution output');
  });

  it('finishes one cutover release across a pending migration job, a failed health check and a launch retry', async () => {
    const f = setup();
    const execution = executionPrefix + job + '-cutover';
    const normal = f.fetch.getMockImplementation()!;
    let healthy = false;
    let switched = false;
    f.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith(':run')) return Response.json({ done: true, response: { name: execution } });
      if (String(url).endsWith(execution)) return Response.json({ name: execution, completionTime: '2026-11-10T12:00:00Z', succeededCount: 1 });
      if (String(url) === 'https://web.example.test/') return new Response(null, { status: healthy ? 200 : 503 });
      if (String(url).includes('/services/web-staging')) {
        if (init?.method === 'PATCH') switched = true;
        if (!switched) return Response.json({ ...webIdentity, etag: 'old', template: { containers: [{ image: 'previous-image' }] } });
      }
      return normal(url, init);
    });
    const params = { project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1, revision: sha, cutoverReleaseId: 'final-copy-attempt' };
    const release = (reviewedCommit = sha) => releaseGcpEngineServices(f.ctx, { ...params, reviewedCommit });
    expect(await release()).toMatchObject({ results: [{ status: 'unknown' }, { status: 'failed' }] });
    // Existing cutovers persist this fingerprint without the temporary worker-binding repair flag.
    expect(f.ctx.repos.environments.findById(f.environment.id)!.platformBindings).toMatchObject({
      engine: { cutoverRelease: { fingerprint: 'c66bf3bdda38459e3263104d812c06a4b16a412290ca4db44cf379e8adfed1c2' } },
    });
    const web = f.spec.environments.staging!.services.web!;
    web.memory = '1Gi';
    expect(await release()).toMatchObject({ results: [{ status: 'released' }, { status: 'failed' }] });
    web.startCommand = 'different command';
    expect(await release()).toMatchObject({ blocked: expect.stringMatching(/restore.*release settings/i) });
    delete web.startCommand;
    healthy = true;
    for (let i = 0; i < 2; i++) {
      expect(await release('b'.repeat(40))).toMatchObject({ source: { commitSha: sha }, results: [{ status: 'released' }, { status: 'released' }] });
    }
    expect(f.fetch.mock.calls.filter(([url]) => String(url).endsWith(':run'))).toHaveLength(1);
    expect(f.fetch.mock.calls.filter(([url, init]) => String(url).includes('/services/') && init?.method === 'PATCH')).toHaveLength(1);
    expect(f.uploadBuild).toHaveBeenCalledOnce();
    expect(f.fetch.mock.calls.filter(([url]) => String(url).includes('/tarball/'))).toHaveLength(1);
  });

  it('rechecks the original release job before running a cutover image already in place', async () => {
    const f = setup();
    const normal = f.fetch.getMockImplementation()!;
    let replaced = false;
    f.uploadBuild.mockImplementationOnce(async () => {
      replaced = true;
      return { success: true, imageUri: image };
    });
    f.fetch.mockImplementation(async (url, init) => {
      if (replaced && url === `${f.prefix}/jobs/${job}` && !init?.method) {
        const original = await (await normal(url, init)).json() as Record<string, unknown>;
        return Response.json({ ...original, uid: 'replacement-job', etag: 'replacement-version' });
      }
      return normal(url, init);
    });
    const result = await releaseGcpEngineServices(f.ctx, { project: f.project, spec: f.spec, environmentName: 'staging',
      specRevision: 1, revision: sha, cutoverReleaseId: 'replaced-job' });
    expect(result).toMatchObject({ results: [{ status: 'unknown' }, { status: 'failed' }] });
    expect(f.fetch.mock.calls.some(([url]) => String(url).endsWith(':run'))).toBe(false);
  });

  it.each([false, true])('preserves a cutover completed by another caller before acquiring the lock (recover legacy job: %s)', async legacy => {
    const f = setup();
    if (legacy) {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { kind: 'opentofu', releaseJob: job } });
      const bucket = 'hv-state-' + canonicalJsonSha256(['owner/app', f.project.name, projectId, region]).slice(0, 24);
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { projectState: {
        version: 1, project: f.project.id, environment: f.environment.id, repository: 'owner/app', stage: 'active',
        store: { provider: 'gcp', project: projectId, region, bucket },
        partitions: [{ environmentId: f.environment.id, partition: 'environment' }],
      } });
      const tofu = Object.create(OpenTofuEngine.prototype) as OpenTofuEngine;
      vi.spyOn(sharedEngine, 'openTofuEngine').mockResolvedValue(tofu);
      vi.spyOn(tofu, 'inspectState').mockImplementation(async input => ({ ok: true, present: true, value: input.project({
        values: { root_module: { resources: [{ address: 'google_cloud_run_v2_job.release_command', type: 'google_cloud_run_v2_job',
          mode: 'managed', values: { id: jobIdentity.name, uid: jobIdentity.uid } }] } },
      }) }));
    }
    let enterSource!: () => void;
    let resumeSource!: () => void;
    const sourceRead = new Promise<void>(resolve => { enterSource = resolve; });
    const continueRead = new Promise<void>(resolve => { resumeSource = resolve; });
    const normal = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementationOnce(async (url, init) => {
      enterSource();
      await continueRead;
      return normal(url, init);
    });
    const params = { project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1, revision: sha,
      cutoverReleaseId: 'one-paused-copy' };
    const delayed = releaseGcpEngineServices(f.ctx, params);
    await sourceRead;
    const first = await releaseGcpEngineServices(f.ctx, params);
    resumeSource();
    const second = await delayed;
    for (const result of [first, second]) expect(result).toMatchObject({ results: [{ status: 'released' }, { status: 'released' }] });
    expect(f.fetch.mock.calls.filter(([url]) => String(url).endsWith(':run'))).toHaveLength(1);
    expect(f.uploadBuild).toHaveBeenCalledOnce();
  });

  it.each([{ observedGeneration: '2', reconciling: true }, { observedGeneration: '3', state: 'CONDITION_FAILED' },
    { observedGeneration: '3', command: 'different migration' }, { observedGeneration: '3', missingEtag: true }])(
    'waits for the target release job to reconcile before running the cutover command (%j)', async observation => {
      const f = setup();
      const normal = f.fetch.getMockImplementation()!;
      f.fetch.mockImplementation(async (url, init) => {
        if (url === `${f.prefix}/jobs/${job}`) return Response.json({ ...jobIdentity, generation: '3', ...observation, etag: observation.missingEtag ? undefined : 'job-etag',
          terminalCondition: { state: observation.state ?? 'CONDITION_SUCCEEDED' },
          template: { template: { containers: [{ image, command: ['/bin/sh'], args: ['-lc', observation.command ?? 'npm run migrate'] }] } } });
        return normal(url, init);
      });
      const params = { project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1, revision: sha,
        cutoverReleaseId: 'unverified-job' };
      const result = await releaseGcpEngineServices(f.ctx, params);
      if (observation.missingEtag) {
        expect(result).toMatchObject({ blocked: expect.stringContaining('identity and ownership') });
        expect(f.uploadBuild).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ results: [{ status: 'unknown' }, { status: 'failed' }] });
      }
      expect(f.fetch.mock.calls.some(([url]) => String(url).endsWith(':run'))).toBe(false);
    });

  it('waits for the preceding cutover command to finish before launching the replacement copy', async () => {
    const f = setup();
    const normal = f.fetch.getMockImplementation()!;
    const execution = executionPrefix + job + '-first';
    let started = 0;
    let finished = false;
    f.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith(':run') && ++started === 1) return Response.json({ done: true, response: { name: execution } });
      if (String(url).endsWith(execution)) return Response.json({ name: execution,
        ...(finished && { completionTime: '2026-11-10T12:00:00Z', succeededCount: 1 }) });
      return normal(url, init);
    });
    const release = (cutoverReleaseId: string) => releaseGcpEngineServices(f.ctx, { project: f.project, spec: f.spec,
      environmentName: 'staging', specRevision: 1, revision: sha, cutoverReleaseId });
    expect(await release('original')).toMatchObject({ results: [{ status: 'unknown' }, { status: 'failed' }] });
    expect(await release('replacement')).toMatchObject({ results: [{ status: 'unknown' }, { status: 'failed' }] });
    expect(started).toBe(1);
    finished = true;
    expect(await release('replacement')).toMatchObject({ results: [{ status: 'released' }, { status: 'released' }] });
    expect(started).toBe(2);
  });

  // Cloud Run v2 RunJobRequest accepts the observed Job etag as its precondition.
  // https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.jobs/run
  it.each([false, true])('guards a cutover command start with the last verified job version (image updated: %s)', async updateImage => {
    const f = setup();
    const normal = f.fetch.getMockImplementation()!;
    let updated = false;
    f.fetch.mockImplementation(async (url, init) => {
      if (url === `${f.prefix}/jobs/${job}` && init?.method === 'PATCH') updated = true;
      if (url === `${f.prefix}/jobs/${job}` && !init?.method) {
        const jobBody = await (await normal(url, init)).json() as {
          etag: string; template: { template: { containers: Array<{ image: string }> } };
        };
        jobBody.etag = updated ? 'after-patch' : 'before-patch';
        if (updateImage && !updated) jobBody.template.template.containers[0].image = 'previous-image';
        return Response.json(jobBody);
      }
      if (String(url).endsWith(':run') && JSON.parse(String(init?.body)).etag === (updateImage ? 'after-patch' : 'before-patch')) {
        // Cloud Run has accepted another writer's change since that GET.
        return Response.json({ error: { message: 'Job version changed' } }, { status: 409 });
      }
      return normal(url, init);
    });
    const result = await releaseGcpEngineServices(f.ctx, { project: f.project, spec: f.spec, environmentName: 'staging',
      specRevision: 1, revision: sha, cutoverReleaseId: 'job-version' });
    expect(result).toMatchObject({ results: [{ status: 'failed', message: expect.stringMatching(/changed|409/) }, { status: 'failed' }] });
    expect(f.fetch.mock.calls.filter(([url]) => String(url).endsWith(':run'))).toHaveLength(1);
    expect(f.fetch.mock.calls.some(([url, init]) => String(url).includes('/services/web-staging') && init?.method === 'PATCH')).toBe(false);
    expect(f.ctx.repos.environments.findById(f.environment.id)!.platformBindings).not.toHaveProperty('engine.releaseRun');
  });

  it('reports a competing manual deploy as a cutover blocker', async () => {
    const f = setup('unknown');
    expect((await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' })).ok).toBe(false);
    const result = await releaseGcpEngineServices(f.ctx, { project: f.project, spec: f.spec, environmentName: 'staging',
      specRevision: 1, revision: sha, cutoverReleaseId: 'after-manual-deploy' });
    expect(result).toMatchObject({ blocked: expect.stringContaining('another release') });
    expect(f.fetch.mock.calls.filter(([url]) => String(url).endsWith(':run'))).toHaveLength(1);
  });

  // Reconstructed from Cloud Build's Build/StorageSource and Cloud Run's Execution.
  // The interrupted client saved only the digest, start time and execution name.
  async function interruptedRelease(fault = '') {
    const f = setup();
    const digest = 'sha256:' + 'c'.repeat(64);
    const repository = 'europe-west1-docker.pkg.dev/demo-project/hypervibe/staging-web';
    const pinned = repository + '@' + digest;
    let built = 0;
    let attempted = 0;
    const buildStart = () => new Date(built).toISOString();
    const buildTag = () => repository + ':aaaaaaaaaaaa-' + buildStart().replace(/\D/g, '').slice(0, 14);
    const execution = executionPrefix + job + '-prior';
    // Live v2 GetJob returned the short ID. GetExecution returned the full resource name.
    const reference = fault === 'short ID' ? job + '-prior'
      : fault === 'foreign project' ? execution.replace('/demo-project/', '/other-project/')
      : fault === 'foreign region' ? execution.replace('/europe-west1/', '/us-west1/')
      : fault === 'foreign job' ? execution.replace('/jobs/' + job + '/', '/jobs/other/') : execution;
    const scriptFor = (tag: string) => [
      'set -euo pipefail', 'export DOCKER_BUILDKIT=1', 'if [ -f "Dockerfile" ]; then',
      '  docker build --pull -t "' + tag + '" -f "Dockerfile" .', 'elif false; then',
      '  echo "No explicit project runtime was found. Run hv_spec to review repository evidence." >&2',
      '  exit 1', '  docker build --pull -t "' + tag + '" -f Dockerfile.infraprint .', 'else',
      '  echo "No repository Dockerfile or manifest for an explicit project runtime was found. Run hv_spec to review runtime evidence; custom languages require a Dockerfile." >&2',
      '  exit 1', 'fi',
    ].join('\n');
    const container = { image: pinned, command: ['/bin/sh'], args: ['-lc', 'npm run migrate'] };
    const normal = f.fetch.getMockImplementation();
    if (!normal) throw new Error('Missing Cloud Run transport');
    let recovering = false;
    let switched = false;
    let lostReply = false;
    let downloaded = false;
    const otherCommit = 'd'.repeat(40);
    f.uploadBuild.mockImplementation(async () => {
      built = Date.now() - (fault === 'prior build' ? 3_600_000 : 0);
      return { success: true, imageUri: pinned };
    });
    f.fetch.mockImplementation(async (url, init) => {
      const target = String(url);
      if (recovering && fault === 'changed commit' && target.includes('/commits/')) {
        return Response.json({ sha: otherCommit, url: 'https://api.github.com/repos/owner/app/commits/' + otherCommit });
      }
      if (recovering && target.endsWith('/tarball/' + otherCommit)) return normal('https://api.github.com/repos/owner/app/tarball/' + sha);
      if (target.endsWith(':run')) {
        attempted = Date.now() - (fault === 'prior execution' ? 3_600_000 : 0);
        return Response.json({ done: true, response: { name: execution } });
      }
      if (target.endsWith(execution)) return Response.json({
        name: execution, job: jobIdentity.name, createTime: new Date(attempted).toISOString(),
        taskCount: fault === 'partial completion' ? 2 : 1, completionTime: new Date(attempted + 5000).toISOString(),
        conditions: [{ type: 'Completed', state: fault === 'failed condition' ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED' }],
        template: { containers: [{ ...container, ...(fault === 'execution image' && { image }) }] },
        ...(recovering && fault !== 'unknown task' && { succeededCount: 1 }),
        ...(fault === 'failed task' && { failedCount: 1 }),
      });
      if (target.startsWith('https://cloudbuild.googleapis.com/v1/projects/demo-project/builds?')) {
        if (fault === 'unreadable build') return new Response('private error detail', { status: 403 });
        if (fault === 'invalid history') return new Response('private error detail');
        const query = new URL(target).searchParams;
        if (!query.get('filter')?.includes(digest)) throw new Error('Unscoped build request');
        if (!query.has('pageToken')) return Response.json({ nextPageToken: 'next' });
        const tag = buildTag();
        const source = { bucket: 'demo-project-hv-build-source', object: 'source/staging/web/' + sha + '-' + built + '.tar.gz', generation: '251' };
        return Response.json({ builds: [{
          createTime: buildStart(), finishTime: buildStart(),
          id: 'build', projectId: fault === 'other project' ? 'other' : projectId, status: 'SUCCESS', images: [tag],
          results: { images: [{ name: tag, digest }] },
          steps: [{ name: 'gcr.io/cloud-builders/docker', entrypoint: 'bash', dir: root, args: ['-lc', fault === 'build command' ? 'other' : scriptFor(tag)] }],
          sourceProvenance: { resolvedStorageSource: { ...source, ...(fault === 'no generation' && { generation: undefined }) } },
        }] });
      }
      if (target.startsWith('https://storage.googleapis.com/storage/v1/')) {
        const uri = new URL(target);
        if (uri.pathname !== '/storage/v1/b/demo-project-hv-build-source/o/' + encodeURIComponent('source/staging/web/' + sha + '-' + built + '.tar.gz')
          || uri.searchParams.get('generation') !== '251' || uri.searchParams.get('alt') !== 'media') throw new Error('Wrong object');
        downloaded = true;
        return new Response(new Uint8Array(fault === 'source' ? Buffer.from('other archive') : archive));
      }
      const response = await normal(url, init);
      if (target.endsWith('/jobs/' + job) && !init?.method) return Response.json({ ...jobIdentity, etag: 'job-etag',
        generation: '1', observedGeneration: '1', terminalCondition: { state: 'CONDITION_SUCCEEDED' },
        latestCreatedExecution: { name: (recovering && fault === 'replaced job') || (downloaded && fault === 'late execution') ? execution + '-other' : reference,
          completionStatus: fault === 'job status' ? 'EXECUTION_FAILED' : 'EXECUTION_SUCCEEDED' },
        template: { template: { containers: [container] } } });
      if (target.includes('/services/web-staging')) {
        if (init?.method === 'PATCH') {
          if (fault === 'changed etag' && !lostReply) {
            lostReply = true;
            return new Response(null, { status: 412 });
          }
          switched = JSON.parse(String(init.body)).template.containers[0].image === pinned;
          if (fault === 'lost response' && !lostReply) {
            lostReply = true;
            throw new Error('Connection dropped after the switch');
          }
        } else {
          const service = await response.json();
          if (!service || typeof service !== 'object') throw new Error('Missing Cloud Run service');
          const changed = fault === 'newer command';
          const updateTime = fault === 'newer release' || changed || switched ? new Date(attempted + 300_000) : new Date(built - 1000);
          return Response.json({ ...service, updateTime: updateTime.toISOString(),
            ...(fault === 'missing update time' && { generation: '3', updateTime: undefined, createTime: buildStart() }),
            ...(switched && fault === 'old traffic' && { trafficStatuses: [{ percent: 100, revision: 'old' }] }),
            ...(switched && fault === 'no URI' && { uri: undefined }),
            template: { containers: [{ image: switched || changed ? pinned : image, ...(changed && { args: ['other'] }) }] } });
        }
      }
      return response;
    });
    const input = { project: f.project.name, env: 'staging', services: ['web'] };
    const prior = await f.commands.execute('hv_deploy', input);
    expect(prior).toMatchObject({ ok: false, error: { details: { results: [{ status: 'unknown' }, { status: 'failed' }] } } });
    const attempt = f.ctx.repos.runs.findByEnvironmentId(f.environment.id).find(r => r.type === 'apply');
    if (!attempt) throw new Error('No interrupted apply');
    f.uploadBuild.mockRestore();
    f.fetch.mockClear();
    recovering = true;
    const resume = (resumeRunId = attempt.id) => f.commands.execute('hv_deploy', { ...input, resumeRunId });
    const writes = () => f.fetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET'
      && init.method !== 'HEAD').map(([url]) => String(url).split('?')[0]);
    return { resume, writes, f, pinned, attempt, switched: () => switched };
  }

  it.each(['short ID', 'full name'])('resumes without a second upload, build or migration (%s)', async form => {
    const { resume, writes, f, switched, pinned } = await interruptedRelease(form);
    const result = await resume();
    expect(f.fetch.mock.calls.some(([url]) => String(url).includes('artifactregistry.googleapis.com'))).toBe(false);
    expect(result).toMatchObject({ ok: true, data: { results: [
      { status: 'released', message: expect.stringMatching(/already/) }, { status: 'released', imageUri: pinned },
    ] } });
    expect(switched()).toBe(true);
    expect(writes()).toEqual([f.prefix + '/services/web-staging']);
    expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings).not.toHaveProperty('engine.releaseRun');
    expect((await resume()).ok).toBe(false);
    expect(writes()).toHaveLength(1);
  });

  it.each(['lost response', 'changed etag'])('retains the original job across a service switch error (%s)', async fault => {
    const { resume, f, writes } = await interruptedRelease(fault);
    expect((await resume()).ok).toBe(false);
    expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings).toHaveProperty('engine.releaseRun.execution');
    expect((await resume()).ok).toBe(true);
    const patch = f.prefix + '/services/web-staging';
    expect(writes()).toEqual(fault === 'lost response' ? [patch] : [patch, patch]);
    expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings).not.toHaveProperty('engine.releaseRun');
  });

  it.each(['old traffic', 'no URI'])('keeps an unverified web switch pending (%s)', async fault => {
    const { resume, f, writes } = await interruptedRelease(fault);
    expect((await resume()).ok).toBe(false);
    expect(writes()).toEqual([f.prefix + '/services/web-staging']);
    expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings).toHaveProperty('engine.releaseRun.execution');
  });

  it('allows only one concurrent attempt to switch the service', async () => {
    const { resume, writes, f } = await interruptedRelease();
    const attempts = await Promise.all([resume(), resume()]);
    expect(attempts.filter(r => r.ok)).toHaveLength(1);
    expect(writes()).toEqual([f.prefix + '/services/web-staging']);
  });

  it('requires a local apply in place of a branch workflow run or plan ID', async () => {
    const { resume, writes, attempt } = await interruptedRelease();
    expect((await resume('345627874')).ok).toBe(false);
    if (!('planRunId' in attempt.plan) || typeof attempt.plan.planRunId !== 'string') throw new Error('Missing plan');
    expect((await resume(attempt.plan.planRunId)).ok).toBe(false);
    expect(writes()).toEqual([]);
  });

  it.each(['worker', 'cron'] as const)('will not resume a web release into a %s', async kind => {
    const { attempt, f, writes } = await interruptedRelease();
    const service = f.spec.environments.staging?.services.web;
    if (!service) throw new Error('Missing web service');
    service.workloadKind = kind;
    const result = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec: f.spec, environmentName: 'staging', specRevision: 1, services: ['web'], resumeRunId: attempt.id,
    });
    expect(result).toMatchObject({ blocked: expect.stringContaining('web service') });
    expect(writes()).toEqual([]);
  });

  it('rejects an unrelated apply before contacting Cloud Build', async () => {
    const { resume, writes, f } = await interruptedRelease();
    const other = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'other' });
    const scope = { projectId: f.project.id, environmentId: other.id };
    const plan = f.ctx.repos.runs.create({ ...scope, type: 'plan', plan: {} });
    const attempt = f.ctx.repos.runs.reserveApply({ ...scope, planRunId: plan.id, environmentName: other.name, specRevision: 1 });
    if (!attempt.reserved) throw new Error('Missing second environment');
    f.ctx.repos.runs.updateStatus(attempt.run.id, 'failed');
    expect((await resume(attempt.run.id)).ok).toBe(false);
    expect(f.fetch.mock.calls.some(([url]) => String(url).includes('cloudbuild.googleapis.com'))).toBe(false);
    expect(writes()).toEqual([]);
  });

  it.each(['source', 'other project', 'changed commit', 'execution image', 'build command', 'replaced job',
    'no generation', 'unreadable build', 'unknown task', 'failed task', 'prior build', 'prior execution',
    'job status', 'failed condition', 'partial completion', 'invalid history', 'late execution', 'newer release',
    'newer command', 'missing update time', 'foreign project', 'foreign region', 'foreign job'])(
    'never rebuilds or switches on an unverified interrupted release (%s)', async fault => {
      const { resume, writes } = await interruptedRelease(fault);
      const result = await resume();
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private error detail');
      expect(writes()).toEqual([]);
    },
  );

  it('keeps an execution with no terminal task evidence pending across deploy retries', async () => {
    const f = setup();
    const name = executionPrefix + job + '-unknown';
    const normal = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url, init) => {
      if (url.endsWith(':run')) return Response.json({ done: true, response: { name } });
      if (url.endsWith(name)) return Response.json({ name, completionTime: '2026-11-10T12:00:00Z' });
      return normal(url, init);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
      expect(result).toMatchObject({ ok: false, error: { details: { results: [
        { service: 'release command', status: 'unknown', logs: { arguments: { execution: name } } }, { service: 'web', status: 'failed' },
      ] } } });
      const binding = f.ctx.repos.environments.findById(f.environment.id)!.platformBindings;
      expect(binding).toMatchObject({ engine: { releaseRun: { execution: name } } });
    }
    expect(f.fetch.mock.calls.filter(([url]) => String(url).endsWith(':run'))).toHaveLength(1);
    expect(f.fetch.mock.calls.some(([url, init]) => String(url).includes('/services/web-staging') && init?.method === 'PATCH')).toBe(false);
  });

  it('omits execution logs when the build fails before the job can run', async () => {
    const f = setup();
    f.uploadBuild.mockResolvedValue({ success: false, error: 'Build failed before dispatch.' });
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    const { results } = result.error!.details as { results: Array<Record<string, unknown>> };
    expect(results[0]).toMatchObject({ service: 'release command', status: 'failed' });
    expect(results[0]).not.toHaveProperty('logs');
  });

  it('reads exactly the bound migration job even when a service has the same selector name', async () => {
    const f = setup();
    const read = await f.commands.execute('hv_logs', { ...logs, limit: 2 });
    expect(read).toMatchObject({ ok: true, data: { source: 'release-command', count: 1, logs: [{ message: 'Applied two migrations' }] } });
    expect(formatCommandResult('hv_logs', read)).toContain('Applied two migrations');
    const logging = f.fetch.mock.calls.filter(([url]) => url === 'https://logging.googleapis.com/v2/entries:list');
    expect(logging).toHaveLength(1);
    const body = JSON.parse(String(logging[0]![1]?.body));
    expect(body).toMatchObject({ resourceNames: [`projects/${projectId}`], pageSize: 2, orderBy: 'timestamp desc' });
    for (const filter of ['resource.type="cloud_run_job"', `resource.labels.job_name="${job}"`, `resource.labels.location="${region}"`, `resource.labels.project_id="${projectId}"`]) {
      expect(body.filter).toContain(filter);
    }
    expect(body.filter).not.toContain('a-real-service');
  });

  it('checks returned job identity and scrubs the connection token from job output and errors', async () => {
    const f = setup();
    const response = (entry: object) => Response.json({ entries: [entry] });
    const entry = { resource: { type: 'cloud_run_job', labels: { project_id: projectId, location: region, job_name: job } },
      timestamp: '2026-11-10T12:00:00Z', severity: 'DEFAULT', textPayload: 'Migration failed: synthetic-access-token' };
    const normal = f.fetch.getMockImplementation()!;
    let result = response(entry);
    f.fetch.mockImplementation((url, init) => String(url).includes('logging.googleapis.com') ? Promise.resolve(result) : normal(url, init));
    const read = () => f.commands.execute('hv_logs', { ...logs, errorsOnly: true, limit: 1 });
    expect(await read()).toMatchObject({ ok: true, data: { logs: [{ message: 'Migration failed: [redacted]' }] } });
    const query = f.fetch.mock.calls.find(([url]) => String(url).includes('logging.googleapis.com'))!;
    expect(JSON.parse(String(query[1]?.body)).filter).not.toContain('severity>=');
    result = response({ ...entry, resource: { ...entry.resource, labels: { ...entry.resource.labels, job_name: 'other-job' } } });
    const outside = await read();
    expect(outside.ok).toBe(false);
    expect(JSON.stringify(outside)).not.toContain('synthetic-access-token');
    result = new Response('synthetic-access-token', { status: 500 });
    const error = await read();
    expect(error.ok).toBe(false);
    expect(JSON.stringify(error)).not.toContain('synthetic-access-token');
  });

  it.each([
    { engine: { kind: 'opentofu' } },
    { projectId: 'different-project' },
    { environmentId: undefined },
  ])('requires the bound job, project and region before querying logs', async (missing) => {
    const f = setup();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { ...f.bindings, ...missing });
    const read = await f.commands.execute('hv_logs', logs);
    expect(read.ok).toBe(false);
    expect(f.fetch.mock.calls.some(([url]) => String(url).includes('logging.googleapis.com'))).toBe(false);
  });
});

describe('GCP queue-triggered on-demand worker release boundary', () => {
  it('releases a queue-triggered on-demand worker bound as a Cloud Run service without treating it as a legacy worker pool', async () => {
    const f = fixture('owner/app');
    const workerUid = 'bb4ed8b7-df82-4e4d-a8d4-4a822da3c87f';
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, {
      ...env.platformBindings,
      services: {
        web: { serviceId: 'web-staging', resourceUid: webUid },
        queueworker: { serviceId: 'queueworker-staging', resourceUid: workerUid },
      },
    });
    const spec = projectSpecSchema.parse({
      version: 1, project: f.project.name, gitRemoteUrl: f.project.gitRemoteUrl,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun' },
          services: {
            web: {},
            queueworker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          },
        },
      },
    });
    const prevFetch = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/services/queueworker-staging')) {
        return Response.json({
          name: 'projects/demo-project/locations/us-central1/services/queueworker-staging',
          uid: workerUid, etag: 'worker-etag',
          labels: { 'managed-by': 'hypervibe', 'hv-service': 'queueworker' },
        });
      }
      return prevFetch(url, init);
    });
    const result = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    expect(result).not.toHaveProperty('blocked');
    expect(f.fetch.mock.calls.some(([url]) => String(url).endsWith('/services/queueworker-staging'))).toBe(true);
    expect(f.fetch.mock.calls.some(([url]) => String(url).includes('/workerPools/'))).toBe(false);
  });
});

describe('GCP release post-deploy health checks for private and IAP-protected Cloud Run services', () => {
  function registerPinnedGcpConnection() {
    const connections = new ConnectionRepository();
    const pinned = connections.create({
      provider: 'cloudrun',
      scope: 'owner/app#gcp:demo-project',
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: 'demo-project',
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
        credentials: JSON.stringify({
          type: 'service_account',
          project_id: 'demo-project',
          private_key: 'test-private-key',
          client_email: 'deploy@demo-project.iam.gserviceaccount.com',
        }),
      }),
    });
    connections.updateStatus(pinned.id, 'verified');
  }

  it('probes only the bound public hostname for restricted ingress and refuses a different service receipt', async () => {
    const f = fixture('owner/app');
    const env = f.spec.environments.staging!;
    env.services.web!.healthCheckPath = '/health';
    env.googleHttpsLoadBalancer = { hostname: 'app.example.com', service: 'web', loadBalancerOnly: true,
      dns: { provider: 'cloudflare', zone: { id: 'zone', accountId: 'account', name: 'example.com' } } };
    const target = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const bind = (service: string) => f.ctx.repos.environments.updatePlatformBindings(target.id, { engine: { kind: 'opentofu',
      httpsFrontend: { service, hostname: 'app.example.com', proofName: '_acme-challenge_abc.app.example.com' } } });
    const image = 'us-central1-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:' + 'b'.repeat(64);
    f.uploadBuild.mockResolvedValue({ success: true, imageUri: image });
    const previous = f.fetch.getMockImplementation()!;
    const requests: string[] = [];
    let updated = false;
    f.fetch.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const to = String(url);
      if (to.includes('/services/web-staging')) {
        if (init?.method === 'PATCH') {
          updated = true;
          return Response.json({ name: 'projects/demo-project/locations/us-central1/operations/op-1', done: true });
        }
        return Response.json({ name: 'projects/demo-project/locations/us-central1/services/web-staging',
          uid: webUid, etag: 'service-etag', uri: 'https://web.a.run.app',
          labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' },
          template: { containers: [{ image: updated ? image : image.replace(/b{64}$/, '0'.repeat(64)) }] },
          terminalCondition: { state: 'CONDITION_SUCCEEDED' }, latestReadyRevision: 'r2', latestCreatedRevision: 'r2' });
      }
      if (to.endsWith('/health')) {
        requests.push(to);
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return new Response('healthy');
      }
      return previous(to, init);
    });
    bind('another-service');
    expect(await f.release()).toHaveProperty('blocked');
    expect(f.uploadBuild).not.toHaveBeenCalled();
    expect(updated).toBe(false);
    bind('web');
    expect(await f.release()).toMatchObject({ results: [{ status: 'released', health: { status: 200 } }] });
    expect(requests).toEqual(['https://app.example.com/health']);
  });

  it('does not mint a Cloud Run service-audience OIDC token for gcpIap services and accepts IAP 302 without failing', async () => {
    const f = fixture('owner/app');
    registerPinnedGcpConnection();
    const image = `us-central1-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:${'b'.repeat(64)}`;
    const serviceUrl = 'https://web-iap.a.run.app';
    f.uploadBuild.mockResolvedValue({ success: true, imageUri: image });
    const idTokenSpy = vi.spyOn(CloudRunAdapter.prototype, 'engineIdToken').mockResolvedValue('wrong-audience-oidc-token');
    const spec = projectSpecSchema.parse({
      version: 1, project: f.project.name, gitRemoteUrl: f.project.gitRemoteUrl,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'demo-project', region: 'us-central1' },
          services: {
            web: { workloadKind: 'web', public: false, gcpIap: true, healthCheckPath: '/api/health' },
          },
        },
      },
    });
    let currentImage = 'us-central1-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:' + '0'.repeat(64);
    let healthStatusWhenUnauthed = 302;
    const prevFetch = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/services/web-staging')) {
        if (init?.method === 'PATCH') {
          currentImage = image;
          return Response.json({ name: 'projects/demo-project/locations/us-central1/operations/op-1', done: true });
        }
        return Response.json({
          name: 'projects/demo-project/locations/us-central1/services/web-staging',
          uid: webUid, etag: 'service-etag', uri: serviceUrl,
          labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' },
          template: { containers: [{ image: currentImage }] },
          terminalCondition: { state: 'CONDITION_SUCCEEDED' },
          latestReadyRevision: 'web-staging-00002', latestCreatedRevision: 'web-staging-00002',
        });
      }
      if (target === `${serviceUrl}/api/health`) {
        expect(init?.redirect).toBe('manual');
        const headers = new Headers(init?.headers);
        // Real Google Cloud IAP rejects a Cloud Run service-audience OIDC Bearer token with 401.
        if (headers.get('authorization')) return new Response('Invalid IAP credentials', { status: 401 });
        return new Response(null, { status: healthStatusWhenUnauthed, headers: { location: 'https://accounts.google.com/o/oauth2/v2/auth' } });
      }
      return prevFetch(target, init);
    });

    const released = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in released) throw new Error(released.blocked);
    expect(idTokenSpy).not.toHaveBeenCalled();
    expect(released.results).toEqual([
      expect.objectContaining({ service: 'web', status: 'released', health: { status: 302, path: '/api/health' },
        message: expect.stringMatching(/redirect.*app/i) }),
    ]);

    healthStatusWhenUnauthed = 403;
    const refused = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in refused) throw new Error(refused.blocked);
    expect(refused.results[0]).toMatchObject({ status: 'failed', health: { status: 403, path: '/api/health' } });

    // Counterexample: a 5xx from the IAP-protected endpoint still fails the release loudly.
    healthStatusWhenUnauthed = 503;
    const failed = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in failed) throw new Error(failed.blocked);
    expect(failed.results[0]).toMatchObject({ service: 'web', status: 'failed', health: { status: 503, path: '/api/health' } });
  });

  it('still mints a Cloud Run OIDC token and enforces strict < 400 health checks for non-IAP private services', async () => {
    const f = fixture('owner/app');
    registerPinnedGcpConnection();
    const image = `us-central1-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:${'d'.repeat(64)}`;
    const serviceUrl = 'https://web-private.a.run.app';
    f.uploadBuild.mockResolvedValue({ success: true, imageUri: image });
    const idTokenSpy = vi.spyOn(CloudRunAdapter.prototype, 'engineIdToken').mockResolvedValue('valid-cloudrun-oidc-token');
    const spec = projectSpecSchema.parse({
      version: 1, project: f.project.name, gitRemoteUrl: f.project.gitRemoteUrl,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'demo-project', region: 'us-central1' },
          services: {
            web: { workloadKind: 'web', public: false, healthCheckPath: '/health' },
          },
        },
      },
    });
    let currentImage = 'us-central1-docker.pkg.dev/demo-project/hypervibe/staging-web@sha256:' + '0'.repeat(64);
    let probeStatus = 200;
    const prevFetch = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/services/web-staging')) {
        if (init?.method === 'PATCH') {
          currentImage = image;
          return Response.json({ name: 'projects/demo-project/locations/us-central1/operations/op-2', done: true });
        }
        return Response.json({
          name: 'projects/demo-project/locations/us-central1/services/web-staging',
          uid: webUid, etag: 'service-etag', uri: serviceUrl,
          labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' },
          template: { containers: [{ image: currentImage }] },
          terminalCondition: { state: 'CONDITION_SUCCEEDED' },
          latestReadyRevision: 'web-staging-00003', latestCreatedRevision: 'web-staging-00003',
        });
      }
      if (target === `${serviceUrl}/health`) {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer valid-cloudrun-oidc-token');
        return new Response('ok', { status: probeStatus });
      }
      return prevFetch(target, init);
    });

    const ok = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in ok) throw new Error(ok.blocked);
    expect(idTokenSpy).toHaveBeenCalledWith(serviceUrl);
    expect(ok.results[0]).toMatchObject({ service: 'web', status: 'released', health: { status: 200, path: '/health' } });

    probeStatus = 401;
    const denied = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in denied) throw new Error(denied.blocked);
    expect(denied.results[0]).toMatchObject({ service: 'web', status: 'failed', health: { status: 401, path: '/health' } });

    idTokenSpy.mockResolvedValueOnce(' ');
    f.fetch.mockClear();
    const empty = await releaseGcpEngineServices(f.ctx, {
      project: f.project, spec, environmentName: 'staging', specRevision: 1, revision: sha,
    });
    if ('blocked' in empty) throw new Error(empty.blocked);
    expect(empty.results[0]).toMatchObject({ status: 'failed', health: { status: 0, path: '/health' } });
    expect(f.fetch.mock.calls.some(([url]) => String(url) === serviceUrl + '/health')).toBe(false);
  });
});
