import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createCommandRegistry } from '../commands.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { executeProjectServiceRemovalV1 } from '../hosted/project-service-removal.js';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as installer from '../../adapters/engine/opentofu/install.js';
import { createCommandContext } from '../context.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

let root: string;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  if (root) rmSync(root, { recursive: true, force: true });
});

it.each(['success', 'lost-response', 'etag-conflict'] as const)(
  'a second operator removes one previously managed Cloud Run service without receiving a key (%s)',
  async (mode) => {
    root = mkdtempSync(path.join(tmpdir(), 'hv-project-executor-'));
    const dataDirectory = path.join(root, 'executor-private'),
      checkoutDirectory = path.join(root, 'repo');
    mkdirSync(dataDirectory, { mode: 0o700 });
    mkdirSync(checkoutDirectory);
    vi.stubEnv('HYPERVIBE_DATA_DIR', dataDirectory);
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    initializeDatabase();
    const ctx = createCommandContext();
    const repository = 'example/team-app',
      cloudProjectId = 'sample-team-project',
      region = 'us-central1',
      environment = 'production';
    const enrollment = {
      actorSubject: 'google:23456789012',
      cloudProjectNumber: '12345678901',
      hostServiceAccountEmail: 'runner@' + cloudProjectId + '.iam.gserviceaccount.com',
      runtimeServiceAccountEmail: 'runtime@' + cloudProjectId + '.iam.gserviceaccount.com',
      repository,
      project: 'team-app',
      environment,
      cloudProjectId,
      region,
      dataDirectory,
      checkoutDirectory,
    };
    const owner = ctx.repos.projects.create({ name: 'team-app', gitRemoteUrl: 'https://github.com/' + repository + '.git' });
    const surviving = { serviceId: 'keep-native', resourceUid: 'd97801bf-ea74-48a1-a6e1-0a073f260713' };
    const bound = ctx.repos.environments.create({
      projectId: owner.id,
      name: environment,
      platformBindings: {
        provider: 'cloudrun',
        projectId: cloudProjectId,
        environmentId: region,
        region,
        engine: { kind: 'opentofu' },
        services: { old: { serviceId: 'old-native' }, keep: surviving },
      },
    });
    const original = {
      version: 1,
      project: owner.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', gcpProjectId: cloudProjectId, region },
          services: { old: { public: false }, keep: { public: false } },
        },
      },
    };
    new ProjectSpecRepository().insert(owner.id, 1, projectSpecSchema.parse(original));
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', checkoutDirectory, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', owner.gitRemoteUrl!);
    mkdirSync(path.join(checkoutDirectory, '.hypervibe'));
    const spec = structuredClone(original);
    delete (spec.environments.production.services as Record<string, unknown>).old;
    writeFileSync(path.join(checkoutDirectory, '.hypervibe', 'spec.json'), JSON.stringify(spec));
    git('add', '.hypervibe/spec.json');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'Remove the retired web service',
    );
    const sourceRevision = git('rev-parse', 'HEAD'),
      service = 'old',
      projectPath = 'projects/' + cloudProjectId + '/locations/' + region + '/services/';
    const uid = '11992a62-8d4e-4f54-80f9-b054914ad800',
      resources = new Set(['old-native', 'keep-native']);
    let writes = 0,
      deleteCalls = 0;
    let privateStatePresent = true;
    let includeCompanion = false;
    let cloudEtag = 'fixture-v1';
    const loopback = globalThis.fetch;
    vi.spyOn(installer, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/synthetic/tofu' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = new URL(url);
        const name = u.pathname.split('/').pop()!;
        if (u.hostname === 'metadata.google.internal') {
          const headers = { 'Metadata-Flavor': 'Google' };
          expect(new Headers(init?.headers).get('Metadata-Flavor')).toBe('Google');
          if (name === 'project-id') return new Response(cloudProjectId, { headers });
          if (name === 'numeric-project-id') return new Response(enrollment.cloudProjectNumber, { headers });
          if (name === 'email') return new Response(enrollment.hostServiceAccountEmail, { headers });
          if (name === 'token' && decodeURIComponent(u.pathname).includes('/' + enrollment.hostServiceAccountEmail + '/'))
            return Response.json(
              {
                access_token: 'executor-only-token',
                token_type: 'Bearer',
                expires_in: 3600,
              },
              { headers },
            );
          throw new Error('Unexpected metadata endpoint');
        }
        if (u.hostname === 'run.googleapis.com' && init?.method === 'DELETE') {
          deleteCalls++;
          expect(new Headers(init.headers).get('authorization')).toBe('Bearer executor-only-token');
          expect(u.pathname).toBe('/v2/' + projectPath + 'old-native');
          if (u.searchParams.get('etag') !== cloudEtag)
            return Response.json({ error: { code: 412, status: 'FAILED_PRECONDITION' } }, { status: 412 });
          if (mode === 'lost-response') throw new Error('Lost native response');
          writes++;
          resources.delete(name);
          return Response.json({
            name: 'projects/' + cloudProjectId + '/locations/' + region + '/operations/operation-demo',
            done: true,
          });
        }
        if (u.hostname === 'run.googleapis.com' && u.pathname.includes('/services/'))
          return resources.has(name)
            ? Response.json({
                name: projectPath + name,
                uid,
                etag: cloudEtag,
                generation: '1',
                labels: { 'managed-by': 'hypervibe', 'hv-service': name.split('-')[0] },
                template: { containers: [{ image: 'us-docker.pkg.dev/sample-team-project/images/app:release' }] },
              })
            : Response.json({ error: { code: 404, status: 'NOT_FOUND' } }, { status: 404 });
        if (u.hostname === 'secretmanager.googleapis.com' && name === 'secrets') return Response.json({ secrets: [] });
        if (u.hostname === 'artifactregistry.googleapis.com')
          return Response.json({ name: u.pathname.split('/v1/')[1], format: 'DOCKER' });
        throw new Error('Unexpected provider request ' + u.hostname + u.pathname);
      }),
    );
    const address = 'google_cloud_run_v2_service.old';
    const raw = {
      resource_changes: [
        {
          address: 'google_cloud_run_v2_service.keep',
          mode: 'managed',
          type: 'google_cloud_run_v2_service',
          change: { actions: ['no-op'], before: { template: [{ scaling: [] }] }, after: { template: [{ scaling: [] }] } },
        },
        {
          address,
          type: 'google_cloud_run_v2_service',
          mode: 'managed',
          change: { actions: ['delete'], before: { id: projectPath + 'old-native', uid }, after: null },
        },
      ],
    };
    vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async ({ project }) =>
      privateStatePresent
        ? {
            ok: true,
            present: true,
            value: project({
              values: {
                root_module: {
                  resources: [
                    {
                      address,
                      type: 'google_cloud_run_v2_service',
                      mode: 'managed',
                      values: { id: projectPath + 'old-native', uid },
                    },
                  ],
                },
              },
            }),
          }
        : { ok: true, present: false },
    );
    vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ planId, verifyPlannedChanges }) => {
      expect(await verifyPlannedChanges?.(raw)).toBe(true);
      const segment = {
        id: 'opentofu:' + planId,
        engine: 'opentofu' as const,
        addresses: includeCompanion ? [address, 'google_cloud_run_v2_service_iam_member.old_public'] : [address],
        configurationDigest: 'test-config',
        planDigest: 'test-plan',
        providerVersions: {},
        engineVersion: '1.13.9',
      };
      return {
        ok: true,
        segment,
        segmentId: segment.id,
        planFile: 'synthetic.tfplan',
        blockers: [],
        unmanagedDeletes: [],
        actions: [
          {
            id: 'service:old',
            type: 'destroy',
            requiresConfirm: true,
            verified: true,
            resource: { kind: 'service', name: 'old', provider: 'gcp' },
            reason: 'Delete the recorded service',
            metadata: {
              engineSegment: {
                id: 'opentofu:' + planId,
                engine: 'opentofu',
                addresses: segment.addresses,
                configurationDigest: 'test-config',
                planDigest: 'test-plan',
                providerVersions: {},
                engineVersion: '1.13.9',
              },
            },
          },
        ],
      };
    });
    vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async ({ approvedAddresses, verifySavedPlan, auth }) => {
      expect(approvedAddresses).toEqual([address]);
      expect(await verifySavedPlan?.(raw)).toBe(true);
      expect(auth.env).not.toHaveProperty('GOOGLE_CREDENTIALS');
      if (mode === 'etag-conflict') cloudEtag = 'replacement-v2';
      const response = await loopback(new URL(projectPath + 'old-native', auth.env.GOOGLE_CLOUD_RUN_V2_CUSTOM_ENDPOINT), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + auth.env.GOOGLE_OAUTH_ACCESS_TOKEN },
      });
      return { outcomes: { [address]: response.ok ? 'succeeded' : 'failed' }, diagnostics: [] };
    });
    const run = executeProjectServiceRemovalV1;
    expect(run).toBeTypeOf('function');
    const privateConnection = ctx.repos.connections.upsert({
      provider: 'cloudrun',
      scope: repository,
      credentialsEncrypted: ctx.secretStore.encryptObject({ private_key: 'fixture-personal-key' }),
    });
    expect(await run(enrollment, { operation: 'plan', sourceRevision, service })).toMatchObject({
      status: 'blocked',
      code: 'executor_requires_keyless_workspace',
    });
    ctx.repos.connections.delete(privateConnection.id);
    privateStatePresent = false;
    expect(await run(enrollment, { operation: 'plan', sourceRevision, service })).toMatchObject({
      status: 'blocked',
      code: 'ownership_unverified',
    });
    privateStatePresent = true;
    expect(await run(enrollment, { operation: 'plan', sourceRevision: '0'.repeat(40), service })).toMatchObject({
      status: 'blocked',
      code: 'source_mismatch',
    });
    includeCompanion = true;
    expect(await run(enrollment, { operation: 'plan', sourceRevision, service })).toMatchObject({
      status: 'blocked',
      code: 'additional_changes_require_review',
    });
    const refused = ctx.repos.runs.findByEnvironmentId(bound.id).find((row) => row.type === 'plan');
    expect(refused).toBeDefined();
    const ordinaryApply = async (planId: string) =>
      runWithWorkspaceDirectories([checkoutDirectory], () =>
        createCommandRegistry(ctx).execute('hv_apply', { project: owner.name, planId, confirmActions: ['service:old'] }),
      );
    expect((await ordinaryApply(refused!.id)).error?.message).toMatch(/project executor/i);
    expect(new ProjectSpecRepository().findLatest(owner.id)?.revision).toBe(1);
    includeCompanion = false;
    const beforePreview = new ProjectSpecRepository().findLatest(owner.id)?.revision;
    const review = await run(enrollment, { operation: 'plan', sourceRevision, service });
    expect(review, JSON.stringify(review)).toMatchObject({
      status: 'review',
      sourceRevision,
      actions: [{ id: 'service:old', type: 'destroy', service, nativeName: projectPath + 'old-native', nativeUid: uid }],
      confirmActions: ['service:old'],
    });
    expect(new ProjectSpecRepository().findLatest(owner.id)?.revision).toBe(beforePreview);
    if (review.status !== 'review') throw new Error('Missing review');
    const request = {
      operation: 'apply' as const,
      sourceRevision,
      service,
      planId: review.planId,
      confirmActions: review.confirmActions,
    };
    const ordinary = await runWithWorkspaceDirectories([checkoutDirectory], () =>
      createCommandRegistry(ctx).execute('hv_apply', {
        project: owner.name,
        planId: review.planId,
        confirmActions: review.confirmActions,
      }),
    );
    expect(ordinary.ok).toBe(false);
    expect(ordinary.error?.message).toMatch(/project executor/i);
    expect(new ProjectSpecRepository().findLatest(owner.id)?.revision).toBe(1);
    expect(OpenTofuEngine.prototype.apply).not.toHaveBeenCalled();
    expect(await run({ ...enrollment, actorSubject: 'google:other' }, request)).toMatchObject({ status: 'blocked' });
    expect(await run(enrollment, { ...request, confirmActions: [] })).toMatchObject({ status: 'blocked' });
    expect(writes).toBe(0);
    const result = await run(enrollment, request);
    if (mode !== 'success') {
      expect(result).toMatchObject({ status: mode === 'lost-response' ? 'unknown' : 'blocked' });
      expect(await run(enrollment, request)).toMatchObject({ status: mode === 'lost-response' ? 'unknown' : 'blocked' });
      expect(deleteCalls).toBe(1);
      expect(writes).toBe(0);
      expect([...resources]).toEqual(['old-native', 'keep-native']);
      expect(ctx.repos.environments.findById(bound.id)?.platformBindings.services).toHaveProperty('old');
      return;
    }
    expect(result).toMatchObject({ status: 'removed', nativeName: projectPath + 'old-native' });
    expect(await run(enrollment, request)).toEqual(result);
    expect(writes).toBe(1);
    expect(new ProjectSpecRepository().findLatest(owner.id)?.revision).toBe(2);
    expect([...resources]).toEqual(['keep-native']);
    expect(ctx.repos.environments.findById(bound.id)?.platformBindings.services).toEqual({
      keep: surviving,
    });
    expect(JSON.stringify([review, result])).not.toMatch(/executor-only|private_key|secretStore|engineSegment/);
  },
);
