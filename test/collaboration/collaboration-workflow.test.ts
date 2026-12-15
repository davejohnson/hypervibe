import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RunRepository } from '../../src/adapters/db/repositories/run.repository.js';
import { CommandRegistry } from '../../src/application/commands.js';
import { canonicalJsonSha256 } from '../../src/lib/canonical-json.js';
import { CollaborationHarness, type Collaborator } from './collaboration-harness.js';

const ALICE_KEY = '11'.repeat(32);
const BOB_KEY = '22'.repeat(32);
const GCP_PROJECT = 'collab-gcp-project';
const REGION = 'us-central1';

let harness: CollaborationHarness | undefined;

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    throw new Error(`Unexpected network fetch in offline collaboration test: ${String(input)}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  harness?.cleanup();
  harness = undefined;
});

function gcpProjectStateBinding(params: {
  repository: string;
  projectName: string;
  projectId: string;
  environmentId: string;
  lineage: string;
}) {
  const bucket = 'hv-state-' + canonicalJsonSha256([params.repository, params.projectName, GCP_PROJECT, REGION]).slice(0, 24);
  return {
    version: 1,
    repository: params.repository.toLowerCase(),
    project: params.projectId,
    environment: params.environmentId,
    stage: 'active',
    store: { provider: 'gcp', project: GCP_PROJECT, region: REGION, bucket },
    partitions: [{ environmentId: params.environmentId, partition: 'environment', lineage: params.lineage }],
  };
}

/**
 * Registers lightweight handlers inside the real CommandRegistry so production-source guards
 * execute verbatim without hitting external cloud APIs.
 */
function executeGuarded(
  collaborator: Collaborator,
  command: 'hv_plan' | 'hv_apply' | 'hv_deploy' | 'hv_spec' | 'hv_status',
  args: Record<string, unknown>,
  projectId: string,
  environmentId: string
) {
  return collaborator.withInstallation(async (ctx) => {
    const registry = new CommandRegistry(ctx);
    const ran: string[] = [];
    for (const name of ['hv_plan', 'hv_apply', 'hv_deploy', 'hv_spec', 'hv_status'] as const) {
      registry.register(
        name,
        name,
        {
          scope: z.string().optional(),
          env: z.string().optional(),
          planId: z.string().optional(),
          project: z.string().optional(),
          spec: z.object({}).optional(),
        },
        () => {
          ran.push(name);
          const run = name === 'hv_plan'
            ? new RunRepository().create({
                projectId,
                environmentId,
                type: 'plan',
                plan: {
                  kind: 'hv_plan',
                  environmentName: 'production',
                  specRevision: 1,
                  observedFingerprint: null,
                  actions: [],
                  unmanaged: [],
                  warnings: [],
                },
              })
            : null;
          return { ok: true, data: run ? { planId: run.id } : {} };
        }
      );
    }
    const result = await registry.execute(command, args);
    return { result, ran };
  });
}

describe('two-user collaboration workflow (isolated installations + shared Git remote)', () => {
  it('syncs app creation, teammate changes, stale-checkout protection, and reverts across two independent installations', async () => {
    harness = new CollaborationHarness({ repository: 'example/collab-app' });
    const alice = harness.addCollaborator('alice', { secretKey: ALICE_KEY });
    harness.writeFiles(alice, {
      'Dockerfile': 'FROM node:22-alpine\nCMD ["node", "server.mjs"]\n',
      'server.mjs': 'console.log("v1");\n',
    });
    alice.commitAndPush('Alice commits initial app');

    // 1. Alice creates the app through hv_spec. Because the repo has a GitHub remote,
    // Hypervibe selects project-owned managementState automatically.
    const created = await alice.run('hv_spec', {
      project: 'collab-app',
      spec: {
        environments: {
          production: {
            production: true,
            hosting: { provider: 'cloudrun', gcpProjectId: GCP_PROJECT, region: REGION },
            services: { web: { workloadKind: 'web', public: true, startCommand: 'node server.mjs' } },
            envVars: { APP_BANNER: 'alice-v1' },
          },
        },
      },
    });
    expect(created.ok, created.error?.message).toBe(true);
    expect(alice.readSpec().environments.production.hosting.managementState).toBe('project');

    // Alice records the applied provider bindings + shared project state identity and publishes to origin/main.
    const lineage = 'a1b2c3d4-1111-4222-8333-444455556666';
    const aliceIds = await alice.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-app' });
      const env = ctx.repos.environments.findByProjectAndName(project.id, 'production')
        ?? ctx.repos.environments.create({ projectId: project.id, name: 'production' });
      ctx.repos.environments.updatePlatformBindings(env.id, {
        provider: 'cloudrun',
        projectId: GCP_PROJECT,
        environmentId: REGION,
        services: {
          web: { serviceId: 'hv-collab-app-production-web', url: 'https://collab-web-v1.run.app' },
        },
        projectState: gcpProjectStateBinding({
          repository: harness!.repository,
          projectName: 'collab-app',
          projectId: project.id,
          environmentId: env.id,
          lineage,
        }),
      });
      return { projectId: project.id, environmentId: env.id };
    });
    alice.commitAndPush('Alice initializes app and infrastructure bindings');

    // Also verify Alice's local secret store is unreadable by Bob (separate keys & data dirs).
    const aliceEncrypted = await alice.withInstallation((ctx) => ctx.secretStore.encrypt('alice-only-token'));

    // 2. Bob clones the repository into a fresh checkout with an independent Hypervibe installation.
    const bob = harness.addCollaborator('bob', { secretKey: BOB_KEY, clone: true });
    await bob.withInstallation((ctx) => {
      expect(() => ctx.secretStore.decrypt(aliceEncrypted)).toThrow();
    });

    // Read-only preview before Bob adopts the repo refuses cleanly without mutating Bob's DB or checkout.
    const beforeAdopt = await bob.run('hv_plan', { project: 'collab-app', env: 'production' });
    expect(beforeAdopt).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' }, next: ['hv_spec'] });
    expect(bob.git('status', '--porcelain')).toBe('');

    // Bob explicitly adopts the repository setup via hv_spec.
    const bobAdopted = await bob.run('hv_spec', { project: 'collab-app', spec: {} });
    expect(bobAdopted.ok, bobAdopted.error?.message).toBe(true);

    // Bob's installation must converge on the exact project ID, environment ID, and bindings Alice published.
    const bobIds = await bob.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-app' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'production');
      return { projectId: project.id, environmentId: env.id, bindings: env.platformBindings };
    });
    expect(bobIds.projectId).toBe(aliceIds.projectId);
    expect(bobIds.environmentId).toBe(aliceIds.environmentId);
    expect(bobIds.bindings).toMatchObject({
      provider: 'cloudrun',
      services: { web: { serviceId: 'hv-collab-app-production-web', url: 'https://collab-web-v1.run.app' } },
      projectState: {
        stage: 'active',
        partitions: [{ environmentId: aliceIds.environmentId, partition: 'environment', lineage }],
      },
    });

    // 3. Before Bob pushes, Alice creates a production plan at commit 1 so we can prove staleness later.
    const aliceStalePlan = await executeGuarded(
      alice,
      'hv_plan',
      { project: 'collab-app', env: 'production' },
      aliceIds.projectId,
      aliceIds.environmentId
    );
    expect(aliceStalePlan.result.ok).toBe(true);
    const stalePlanId = (aliceStalePlan.result.data as { planId: string }).planId;

    // 4. Bob makes an app and infrastructure change (adds a worker + updates env var + records worker binding),
    // commits, and pushes to origin/main.
    harness.writeFiles(bob, { 'server.mjs': 'console.log("v2-by-bob");\n' });
    const bobEdit = await bob.run('hv_spec', {
      project: 'collab-app',
      spec: {
        environments: {
          production: {
            services: {
              worker: { workloadKind: 'worker', startCommand: 'node server.mjs worker' },
            },
            envVars: { APP_BANNER: 'bob-v2' },
          },
        },
      },
    });
    expect(bobEdit.ok, bobEdit.error?.message).toBe(true);
    await bob.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-app' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'production');
      ctx.repos.environments.updatePlatformBindings(env.id, {
        ...env.platformBindings,
        services: {
          ...(env.platformBindings.services as Record<string, unknown>),
          worker: { serviceId: 'hv-collab-app-production-worker' },
        },
      });
    });
    bob.commitAndPush('Bob adds worker service and updates app banner');

    // 5. Alice is now behind origin/main: production deploy from her stale checkout must be blocked.
    const staleDeploy = await executeGuarded(
      alice,
      'hv_deploy',
      { project: 'collab-app', env: 'production' },
      aliceIds.projectId,
      aliceIds.environmentId
    );
    expect(staleDeploy.result.ok).toBe(false);
    expect(staleDeploy.ran).toEqual([]);

    // Even after pulling Bob's commit, Alice's earlier saved production plan must be rejected on apply.
    alice.pull();
    const staleApply = await executeGuarded(
      alice,
      'hv_apply',
      { project: 'collab-app', env: 'production', planId: stalePlanId },
      aliceIds.projectId,
      aliceIds.environmentId
    );
    expect(staleApply.result.ok).toBe(false);
    expect(staleApply.ran).toEqual([]);

    // 6. Alice syncs her installation to Bob's pulled commit via hv_spec and sees all of Bob's updates.
    const aliceSynced = await alice.run('hv_spec', { project: 'collab-app', spec: {} });
    expect(aliceSynced.ok, aliceSynced.error?.message).toBe(true);
    const aliceAfterSync = await alice.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-app' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'production');
      return { projectId: project.id, environmentId: env.id, bindings: env.platformBindings };
    });
    expect(aliceAfterSync.projectId).toBe(aliceIds.projectId);
    expect(aliceAfterSync.environmentId).toBe(aliceIds.environmentId);
    expect(aliceAfterSync.bindings).toMatchObject({
      services: {
        web: { serviceId: 'hv-collab-app-production-web' },
        worker: { serviceId: 'hv-collab-app-production-worker' },
      },
    });
    expect(alice.readSpec().environments.production).toMatchObject({
      envVars: { APP_BANNER: 'bob-v2' },
      services: {
        web: { startCommand: 'node server.mjs' },
        worker: { startCommand: 'node server.mjs worker' },
      },
    });

    // With a fresh plan on the current commit, Alice can apply cleanly.
    const freshPlan = await executeGuarded(
      alice,
      'hv_plan',
      { project: 'collab-app', env: 'production' },
      aliceIds.projectId,
      aliceIds.environmentId
    );
    expect(freshPlan.result.ok).toBe(true);
    const freshApply = await executeGuarded(
      alice,
      'hv_apply',
      { project: 'collab-app', env: 'production', planId: (freshPlan.result.data as { planId: string }).planId },
      aliceIds.projectId,
      aliceIds.environmentId
    );
    expect(freshApply.result.ok).toBe(true);

    // 7. Bob reverts his commit and pushes; Alice pulls and sees the reverted desired state.
    bob.git('revert', '--no-edit', 'HEAD');
    bob.git('push', '--quiet', 'origin', 'HEAD');
    alice.pull();
    const afterRevert = await alice.run('hv_spec', { project: 'collab-app', spec: {} });
    expect(afterRevert.ok, afterRevert.error?.message).toBe(true);
    expect(alice.readSpec().environments.production.envVars).toEqual({ APP_BANNER: 'alice-v1' });
    expect(alice.readSpec().environments.production.services.worker).toBeUndefined();
  }, 30_000);

  it('accepts a teammate’s published replacement bindings when clean, and blocks when local bindings diverged', async () => {
    harness = new CollaborationHarness({ repository: 'example/bindings-sync' });
    const alice = harness.addCollaborator('alice', { secretKey: ALICE_KEY });
    harness.writeFiles(alice, { 'Dockerfile': 'FROM scratch\n' });
    alice.commitAndPush('Initial app');

    expect((await alice.run('hv_spec', {
      project: 'bindings-sync',
      spec: {
        environments: {
          staging: {
            production: false,
            hosting: { provider: 'cloudrun', gcpProjectId: GCP_PROJECT, region: REGION },
            services: { web: { public: true } },
          },
        },
      },
    })).ok).toBe(true);

    const lineage = 'b2c3d4e5-1111-4222-8333-444455556666';
    await alice.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'bindings-sync' });
      const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')
        ?? ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
      ctx.repos.environments.updatePlatformBindings(env.id, {
        provider: 'cloudrun',
        projectId: GCP_PROJECT,
        environmentId: REGION,
        services: { web: { serviceId: 'web-original', url: 'https://web-v1.run.app' } },
        projectState: gcpProjectStateBinding({
          repository: harness!.repository,
          projectName: 'bindings-sync',
          projectId: project.id,
          environmentId: env.id,
          lineage,
        }),
      });
    });
    alice.commitAndPush('Initial bindings');

    const bob = harness.addCollaborator('bob', { secretKey: BOB_KEY, clone: true });
    expect((await bob.run('hv_spec', { project: 'bindings-sync', spec: {} })).ok).toBe(true);
    expect(bob.git('diff', '--', '.hypervibe/spec.json')).toBe('');
    const carol = harness.addCollaborator('carol', { secretKey: '33'.repeat(32), clone: true });
    expect((await carol.run('hv_spec', { project: 'bindings-sync', spec: {} })).ok).toBe(true);

    // Bob publishes a replacement web service ID (e.g., after a reviewed replacement) and pushes.
    await bob.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'bindings-sync' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'staging');
      ctx.repos.environments.updatePlatformBindings(env.id, {
        ...env.platformBindings,
        services: { web: { serviceId: 'web-replaced-by-bob', url: 'https://web-v2.run.app' } },
      });
    });
    bob.commitAndPush('Bob publishes replacement web service binding');

    // Alice (who made no conflicting local provider change) pulls and cleanly adopts Bob's replacement.
    alice.pull();
    const aliceAccepts = await alice.run('hv_spec', { project: 'bindings-sync', spec: {} });
    expect(aliceAccepts.ok, aliceAccepts.error?.message).toBe(true);
    const aliceServiceId = await alice.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'bindings-sync' });
      return (ctx.resolveEnvironmentOrThrow(project, 'staging').platformBindings.services as Record<string, { serviceId: string }>).web.serviceId;
    });
    expect(aliceServiceId).toBe('web-replaced-by-bob');

    // Carol makes an unpublished local provider binding change without pushing, then pulls Bob's replacement.
    await carol.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'bindings-sync' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'staging');
      ctx.repos.environments.updatePlatformBindings(env.id, {
        ...env.platformBindings,
        services: { web: { serviceId: 'web-carol-local-unpublished', url: 'https://web-carol.run.app' } },
      });
    });
    // Reset Carol's working-tree bindings file so pull succeeds cleanly while Carol's SQLite DB holds her unpublished ID.
    carol.git('checkout', '--', '.hypervibe/bindings.json');
    carol.pull();

    const carolConflict = await carol.run('hv_spec', { project: 'bindings-sync', spec: {} });
    expect(carolConflict.ok).toBe(false);
    expect(carolConflict.error?.message).toMatch(/bindings conflict/i);
    expect(carolConflict.hint).toMatch(/hv_runs.*progress.*checkout/i);
  }, 30_000);
});
