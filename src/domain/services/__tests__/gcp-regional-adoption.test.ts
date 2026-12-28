import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { RunRepository } from '../../../adapters/db/repositories/run.repository.js';
import { OpenTofuEngine } from '../../../adapters/engine/opentofu/engine.js';
import * as install from '../../../adapters/engine/opentofu/install.js';
import { runCloudPrepare, verifyAndRecordBootstrapPreparation } from '../cloud-prepare.execute.js';
import { getCloudPrepareProfile, getCloudPreparation, isCloudPreparedForRegion } from '../cloud-prepare.js';
import { buildGcpBootstrapConfiguration, projectIamAddress } from '../../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { engineStatePaths, ensureEngineStateDirectories } from '../../../adapters/engine/opentofu/workspace.js';
import type { EngineConfiguration } from '../../ports/infrastructure-engine.port.js';

const gcpProjectId = 'legacy-engine-app';
const deploy = `hypervibe-deploy@${gcpProjectId}.iam.gserviceaccount.com`;
const runtime = `hypervibe-runtime@${gcpProjectId}.iam.gserviceaccount.com`;
const bucket = `${gcpProjectId}-hv-build-source`;
const repository = `projects/${gcpProjectId}/locations/us-central1/repositories/hypervibe`;
const repositoryAddress = 'google_artifact_registry_repository.release_images_us_central1';
let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-regional-adoption-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); initializeDatabase(path.join(directory, 'test.db'));
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/not-executed' });
  vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); fs.rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const profile = getCloudPrepareProfile('cloudrun')!;
  const project = new ProjectRepository().create({ name: 'legacy-regional-app', defaultPlatform: 'cloudrun', policies: { cloudPreparation: { cloudrun: {
    provider: 'cloudrun', version: profile.version, preparedAt: '2026-10-01T00:00:00Z', gcpProjectId,
    deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime, runtimeServiceAccountUniqueId: '123456789012345678902',
    requiredApis: [...profile.requiredApis], requiredRoles: [...profile.requiredRoles], runtimeRequiredRoles: ['roles/cloudsql.client', 'roles/secretmanager.secretAccessor'], runtimeServiceAccountAccessRoles: ['roles/iam.serviceAccountUser'],
  } } } });
  const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {
    provider: 'cloudrun', projectId: gcpProjectId, environmentId: 'us-central1', engine: { kind: 'opentofu' }, services: { web: { serviceId: 'web-staging' } },
  } });
  const reservation = new RunRepository().reserveApply({ projectId: project.id, environmentId: environment.id, planRunId: 'historical-engine-release', environmentName: 'staging', specRevision: 1 });
  if (!reservation.reserved) throw new Error('Could not seed release receipt');
  const released = reservation.run;
  new RunRepository().addReceipt(released.id, { step: 'release:web', status: 'success', timestamp: '2026-10-01T00:01:00Z', result: { imageUri: `us-central1-docker.pkg.dev/${gcpProjectId}/hypervibe/web@sha256:${'a'.repeat(64)}` } });
  new RunRepository().updateStatus(released.id, 'succeeded');
  const configurations: EngineConfiguration[] = [];
  const managed = new Set<string>();
  const plan = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration }) => {
    configurations.push(configuration);
    const segment = { id: 'setup-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [],
      actions: Object.entries(configuration.resources).map(([address, mapping]) => ({ id: mapping.actionId, type: managed.has(address) ? 'noop' as const : configuration.imports?.[address] ? 'update' as const : 'create' as const,
        resource: { kind: mapping.kind, name: mapping.name, provider: 'gcp' }, verified: true, reason: 'Saved setup preview',
        metadata: { engineSegment: { ...segment, addresses: [address] }, ...(configuration.imports?.[address] ? { engineAdopt: true } : {}) } })),
    };
  });
  const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async ({ approvedAddresses }) => ({ outcomes: Object.fromEntries(approvedAddresses.map((address) => [address, 'succeeded' as const])), diagnostics: [] }));
  let condition: 'owned' | 'foreign' | 'unknown' | 'malformed' | 'missing' | 'public' = 'owned';
  let access: 'present' | 'partial' | 'unknown' | 'unsupported-version' = 'present';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const policyRead = new URL(url).pathname.endsWith(':getIamPolicy');
    if (init?.method && init.method !== 'GET' && !(init.method === 'POST' && policyRead)) throw new Error('Provider infrastructure mutation is forbidden in the admission probe.');
    if (url.includes('cloudresourcemanager.googleapis.com/v3/projects/')) return Response.json({ projectId: gcpProjectId, name: 'projects/123456789', state: 'ACTIVE' });
    if (url.includes('serviceusage.googleapis.com/')) {
      const service = url.split('/').at(-1);
      return Response.json({ name: `projects/123456789/services/${service}`, parent: 'projects/123456789', config: { name: service },
        state: access === 'partial' && service === 'run.googleapis.com' ? 'DISABLED' : 'ENABLED' });
    }
    if (url.includes('/serviceAccounts/')) {
      const email = decodeURIComponent(url.split('/serviceAccounts/')[1]!.split(':getIamPolicy')[0]!);
      if (policyRead) return Response.json({ etag: 'test-etag', bindings: [{ role: 'roles/iam.serviceAccountUser', members: [`serviceAccount:${deploy}`] }, { role: 'roles/iam.serviceAccountTokenCreator', members: [`serviceAccount:${deploy}`] }] });
      return Response.json({ name: `projects/${gcpProjectId}/serviceAccounts/${email}`, projectId: gcpProjectId, email, uniqueId: email === runtime ? '123456789012345678902' : '123456789012345678901', disabled: false });
    }
    // Both resources hold content, so adoption depends on release evidence, not on being empty.
    if (url.includes(`storage.googleapis.com/storage/v1/b/${bucket}/o?`)) return Response.json({ items: [{ name: 'source.tgz' }] });
    if (url.includes('artifactregistry.googleapis.com/v1/') && url.includes('/packages?')) return Response.json({ packages: [{ name: `${repository}/packages/web` }] });
    if (url.includes(`storage.googleapis.com/storage/v1/b/${bucket}/iam?`)) {
      if (access === 'unknown') return new Response('', { status: 403 });
      return Response.json({ resourceId: 'projects/_/buckets/' + bucket, version: access === 'unsupported-version' ? 99 : 3, etag: 'bucket-etag',
        bindings: [{ role: 'roles/storage.objectAdmin', members: ['serviceAccount:' + (access === 'partial' ? runtime : deploy)] }] });
    }
    if (url.includes(`storage.googleapis.com/storage/v1/b/${bucket}`)) {
      if (condition === 'missing') return new Response('{}', { status: 404 });
      if (condition === 'unknown') return new Response('{}', { status: 403 });
      return Response.json({ name: condition === 'malformed' ? 'different-bucket' : bucket, projectNumber: '123456789', location: 'US', labels: { 'managed-by': condition === 'foreign' ? 'another-owner' : 'hypervibe' }, iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' }, lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 14 } }] } });
    }
    if (policyRead) {
      if (condition === 'public') return Response.json({ bindings: [{ role: 'roles/artifactregistry.reader', members: ['allUsers'] }] });
      return Response.json({ etag: 'project-etag', version: 3, bindings: [
        ...profile.requiredRoles.filter(role => !['roles/iam.serviceAccountUser', 'roles/cloudsql.client', 'roles/secretmanager.secretAccessor'].includes(role))
          .map(role => ({ role, members: ['serviceAccount:' + deploy], ...(access === 'partial' && role === 'roles/run.admin' && { condition: { expression: 'false' } }) })),
        { role: 'roles/logging.logWriter', members: ['serviceAccount:' + deploy] },
        { role: 'roles/cloudsql.client', members: ['serviceAccount:' + runtime] },
        { role: 'roles/secretmanager.secretAccessor', members: ['serviceAccount:' + runtime] },
      ] });
    }
    if (url.includes('artifactregistry.googleapis.com/v1/')) return Response.json({ name: repository, format: 'DOCKER', mode: 'STANDARD_REPOSITORY', description: 'Container images built by Hypervibe' });
    return new Response('{}', { status: 404 });
  }));
  return { project, environment, released, configurations, managed, plan, apply, setAccess: (value: typeof access) => { access = value; }, setCondition: (value: typeof condition) => { condition = value; }, params: { project, provider: 'cloudrun', gcpProjectId, deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime, adminAccessToken: 'private-admin-token' } };
}

describe('legacy engine regional setup adoption', () => {
  it('reviews existing project grants, scoped account grants, bucket access and enabled APIs as imports', async () => {
    const f = fixture();
    const result = await runCloudPrepare({ ...f.params, environmentProjectId: gcpProjectId });
    expect(result.success, String(result.error)).toBe(true);
    const imports = f.configurations[0]?.imports ?? {};
    expect(imports).toMatchObject({
      'google_project_service.run_googleapis_com': gcpProjectId + '/run.googleapis.com',
      [projectIamAddress('serviceAccount:' + deploy, 'roles/run.admin')]: gcpProjectId + ' roles/run.admin serviceAccount:' + deploy,
      'google_storage_bucket_iam_member.build_source': 'b/' + bucket + ' roles/storage.objectAdmin serviceAccount:' + deploy,
    });
    for (const account of [deploy, runtime]) expect(Object.values(imports)).toContain(
      'projects/' + gcpProjectId + '/serviceAccounts/' + account + ' roles/iam.serviceAccountUser serviceAccount:' + deploy);
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('leaves disabled APIs, conditional grants and another principal’s access for review, and refuses to apply a changed preview', async () => {
    const f = fixture();
    f.setAccess('partial');
    const preview = await runCloudPrepare(f.params);
    expect(preview.success, String(preview.error)).toBe(true);
    const imports = f.configurations[0]!.imports!;
    expect(imports['google_project_service.run_googleapis_com']).toBeUndefined();
    expect(imports[projectIamAddress('serviceAccount:' + deploy, 'roles/run.admin')]).toBeUndefined();
    expect(imports['google_storage_bucket_iam_member.build_source']).toBeUndefined();
    expect(imports[projectIamAddress('serviceAccount:' + runtime, 'roles/cloudsql.client')]).toBeDefined();
    f.setAccess('present');
    expect(await runCloudPrepare({ ...f.params, authorization: { mode: 'explicit_confirm', planId: preview.planId as string } })).toMatchObject({ success: false });
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each(['unknown', 'unsupported-version'] as const)('cannot propose new grants with %s bucket policy evidence', async access => {
    const f = fixture();
    f.setAccess(access);
    expect(await runCloudPrepare(f.params)).toMatchObject({ success: false });
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([undefined, gcpProjectId])('previews imports for the exact repository and bucket used by a release (project selection: %s)', async environmentProjectId => {
    const f = fixture(); const result = await runCloudPrepare({ ...f.params, environmentProjectId });
    expect(result.success, String(result.error)).toBe(true);
    expect(f.configurations[0]?.imports).toMatchObject({ 'google_storage_bucket.build_source': bucket, [repositoryAddress]: repository });
    expect(JSON.stringify(f.configurations[0])).toContain('prevent_destroy');
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('records the exact bootstrap region for a dedicated project alongside older preparation', async () => {
    const f = fixture();
    const projects = new ProjectRepository();
    const legacyEvidence = { gcpProjectId: 'repository-default', version: 'legacy', preparedAt: '2025-01-01' };
    projects.update(f.project.id, { policies: { cloudPreparation: { cloudrun: legacyEvidence } } });

    const preview = await runCloudPrepare({ ...f.params, environmentProjectId: gcpProjectId });
    expect(preview.success, String(preview.error)).toBe(true);
    expect(Object.keys(f.configurations[0]!.imports ?? {})).toEqual([]);
    await expect(verifyAndRecordBootstrapPreparation(f.project, 'test-token', gcpProjectId, deploy, runtime,
      'us-east1', gcpProjectId)).rejects.toThrow(/repository identity/i);
    expect(getCloudPreparation(projects.findById(f.project.id)!, 'cloudrun', gcpProjectId)).toBeNull();
    await verifyAndRecordBootstrapPreparation(f.project, 'test-token', gcpProjectId, deploy, runtime, 'us-central1', gcpProjectId);

    const updated = projects.findById(f.project.id)!;
    expect(isCloudPreparedForRegion(updated, 'us-central1', gcpProjectId)).toBe(true);
    expect(isCloudPreparedForRegion(updated, 'us-east1', gcpProjectId)).toBe(false);
    expect(getCloudPreparation(updated, 'cloudrun')).toMatchObject(legacyEvidence);
  });

  it('retains durable release evidence after more than 200 unrelated successful applies', async () => {
    const f = fixture();
    const runs = new RunRepository();
    const unrelatedEnvironment = new EnvironmentRepository().create({ projectId: f.project.id, name: 'unrelated', platformBindings: {} });
    for (let index = 0; index < 201; index++) {
      for (const environment of [f.environment, unrelatedEnvironment]) {
        const reservation = runs.reserveApply({ projectId: f.project.id, environmentId: environment.id, planRunId: `unrelated-${environment.id}-${index}`, environmentName: environment.name, specRevision: 1 });
        if (!reservation.reserved) throw new Error('Could not seed unrelated activity');
        runs.addReceipt(reservation.run.id, { step: environment === f.environment ? 'credentials:rotate' : 'release:web', status: 'success', timestamp: new Date().toISOString(), result: { imageUri: `us-central1-docker.pkg.dev/${gcpProjectId}/hypervibe/web@sha256:${'b'.repeat(64)}` } });
        runs.updateStatus(reservation.run.id, 'succeeded');
      }
    }
    expect(runs.findByProjectId(f.project.id, 200).map(run => run.id)).not.toContain(f.released.id);
    const result = await runCloudPrepare(f.params);
    expect(result.success, String(result.error)).toBe(true);
    expect(f.configurations[0]?.imports).toMatchObject({ 'google_storage_bucket.build_source': bucket, [repositoryAddress]: repository });
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each(['foreign', 'unknown', 'malformed', 'missing', 'public'] as const)('blocks %s resource evidence before any engine plan or apply', async condition => {
    const f = fixture(); f.setCondition(condition);
    const result = await runCloudPrepare(f.params);
    expect(result.success).toBe(false);
    expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });
  it('confirms the unchanged saved import artifact without replanning', async () => {
    const f = fixture(); const preview = await runCloudPrepare(f.params);
    expect(preview.success, String(preview.error)).toBe(true);
    const confirmed = await runCloudPrepare({ ...f.params, authorization: { mode: 'explicit_confirm' } });
    expect(confirmed.success, String(confirmed.error)).toBe(true);
    expect(f.plan).toHaveBeenCalledOnce(); expect(f.apply).toHaveBeenCalledOnce();
    expect(f.apply.mock.calls[0]![0].planId).toBe(preview.planId);
    expect(f.apply.mock.calls[0]![0].approvedAddresses).toEqual(expect.arrayContaining(['google_storage_bucket.build_source', repositoryAddress]));
  });
  it('retains an approved import when an interrupted apply left a verified grant outside engine state', async () => {
    const f = fixture();
    const preview = await runCloudPrepare(f.params);
    expect(preview.success, String(preview.error)).toBe(true);
    const paths = engineStatePaths({ provider: 'gcp', projectId: f.project.id, environmentId: gcpProjectId, partition: 'project-shared' }, directory);
    const configuration = f.configurations[0]!;
    const pending = projectIamAddress('serviceAccount:' + deploy, 'roles/run.admin');
    const saved = fs.readdirSync(paths.plans).find(name => /^setup-[0-9a-f]{64}\.json$/.test(name))!;
    const receipt = JSON.parse(fs.readFileSync(path.join(paths.plans, saved), 'utf8'));
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify(receipt.manifest), { mode: 0o600 });
    Object.keys(configuration.resources).filter(address => address !== pending).forEach(address => f.managed.add(address));
    const retry = await runCloudPrepare(f.params);
    expect(retry.success, String(retry.error)).toBe(true);
    expect(f.configurations[1]?.imports?.[pending]).toBe(configuration.imports?.[pending]);
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('does not adopt a matching name without durable release evidence', async () => {
    const f = fixture(); new RunRepository().updateStatus(f.released.id, 'failed');
    const result = await runCloudPrepare(f.params);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('matching name alone') });
    expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });
  it('keeps previously approved bootstrap resources in their existing contribution', async () => {
    const f = fixture();
    const bootstrap = buildGcpBootstrapConfiguration({ projectId: gcpProjectId, displayName: 'Hypervibe', billingAccountName: 'billingAccounts/123456-ABCDEF-789012', deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime });
    Object.keys(bootstrap.resources).forEach((address) => f.managed.add(address));
    const paths = engineStatePaths({ provider: 'gcp', projectId: f.project.id, environmentId: gcpProjectId, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { bootstrap } }), { mode: 0o600 });
    const preview = await runCloudPrepare(f.params);
    expect(preview.success, String(preview.error)).toBe(true);
    expect(f.configurations[0]?.imports ?? {}).toEqual({});
    const manifests = fs.readdirSync(paths.plans).filter(name => /^setup-[0-9a-f]{64}\.json$/.test(name));
    expect(manifests).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(paths.plans, manifests[0]!), 'utf8')) as {
      planId: string; manifest: { contributions: Record<string, EngineConfiguration> }
    };
    expect(saved.planId).toBe(preview.planId);
    const base = saved.manifest.contributions['prepare-base-us-central1']!;
    expect(base.resources).not.toHaveProperty('google_storage_bucket.build_source');
    expect(base.resources).not.toHaveProperty(repositoryAddress);
    expect(saved.manifest.contributions.bootstrap!.resources).toHaveProperty(repositoryAddress);
  });
  it('blocks a create for an observed existing resource when shared engine state is missing', async () => {
    const f = fixture();
    const bootstrap = buildGcpBootstrapConfiguration({ projectId: gcpProjectId, displayName: 'Hypervibe', billingAccountName: 'billingAccounts/123456-ABCDEF-789012', deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime });
    const paths = engineStatePaths({ provider: 'gcp', projectId: f.project.id, environmentId: gcpProjectId, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { bootstrap } }), { mode: 0o600 });
    const result = await runCloudPrepare(f.params);
    expect(result.success).toBe(false); expect(f.apply).not.toHaveBeenCalled();
  });

  it('rechecks ownership before confirming the saved import without replacing its plan', async () => {
    const f = fixture(); const preview = await runCloudPrepare(f.params);
    expect(preview.success, String(preview.error)).toBe(true);
    f.setCondition('foreign');
    const confirmed = await runCloudPrepare({ ...f.params, authorization: { mode: 'explicit_confirm' } });
    expect(confirmed.success).toBe(false);
    expect(f.plan).toHaveBeenCalledOnce(); expect(f.apply).not.toHaveBeenCalled();
  });

});
