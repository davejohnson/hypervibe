/**
 * Runs the real pinned OpenTofu binary across two completely isolated Hypervibe
 * installations (Alice and Bob) collaborating through a shared bare Git remote
 * and a shared encrypted project state backend.
 *
 * Uses the built-in `terraform_data` resource so it exercises real OpenTofu state,
 * locking, lineage checks, stale-plan rejection, and Hypervibe Git/bindings sync
 * in ordinary CI without requiring cloud credentials.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { EngineStateIdentity } from '../../src/domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../../src/adapters/engine/opentofu/engine.js';
import { ensureEngineBinary } from '../../src/adapters/engine/opentofu/install.js';
import { encryptionEnvironment } from '../../src/adapters/engine/opentofu/workspace.js';
import { builtinBackend, config, auth } from '../../src/adapters/engine/opentofu/__tests__/live-engine.fixture.js';
import { canonicalJsonSha256 } from '../../src/lib/canonical-json.js';
import { CollaborationHarness, type Collaborator } from './collaboration-harness.js';

const ALICE_KEY = '11'.repeat(32);
const BOB_KEY = '22'.repeat(32);
const PROJECT_PASSPHRASE = 'project-shared-collaboration-passphrase-123456';
const GCP_PROJECT = 'collab-tofu-gcp';
const REGION = 'us-central1';

function configurationFromSpec(spec: {
  environments: {
    staging: {
      services: Record<string, { startCommand?: string }>;
      envVars?: Record<string, string>;
    };
  };
}) {
  const env = spec.environments.staging;
  const banner = env.envVars?.APP_BANNER ?? 'default';
  const resources = Object.fromEntries(
    Object.entries(env.services).map(([name, svc]) => [
      name,
      { input: `${name}:${svc.startCommand ?? ''}:${banner}` },
    ])
  );
  return config(resources);
}

describe('two-user collaboration with real OpenTofu engine and shared Git repository', () => {
  let binary: string;
  let binaryInstallDir: string;
  let harness: CollaborationHarness | undefined;

  beforeAll(async () => {
    binaryInstallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-collab-tofu-bin-'));
    const previous = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = binaryInstallDir;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) throw new Error(installed.error);
      binary = installed.binary;
    } finally {
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
    }
  }, 300_000);

  afterEach(() => {
    harness?.cleanup();
    harness = undefined;
  });

  afterAll(() => {
    if (binaryInstallDir) fs.rmSync(binaryInstallDir, { recursive: true, force: true });
  });

  it('converges create (Alice), clone/noop/update (Bob), stale-plan rejection (Alice), and service removal (Alice → Bob)', async () => {
    harness = new CollaborationHarness({ repository: 'example/collab-tofu' });
    const sharedStateFile = path.join(harness.root, 'shared-project.tfstate');
    const alice = harness.addCollaborator('alice', { secretKey: ALICE_KEY });
    harness.writeFiles(alice, {
      'Dockerfile': 'FROM node:22-alpine\nCMD ["node", "server.mjs"]\n',
    });
    alice.commitAndPush('Alice commits initial app');

    const engineFor = (user: Collaborator) =>
      new OpenTofuEngine({
        binary,
        dataDir: user.dataDir,
        cipher: {
          encrypt: (plain) => `${user.name}:${plain}`,
          decrypt: (value) => {
            if (!value.startsWith(`${user.name}:`)) throw new Error(`Wrong installation key for ${user.name}`);
            return value.slice(user.name.length + 1);
          },
        },
      });

    const sharedAuthFor = (lineage?: string, onLineage?: (value: string) => void) => ({
      ...auth,
      ...(onLineage ? { afterProjectStateWrite: (_state: EngineStateIdentity, written: string) => onLineage(written) } : {}),
      projectState: () => ({
        backend: { local: { path: sharedStateFile } },
        encryption: encryptionEnvironment(PROJECT_PASSPHRASE, 'project').TF_ENCRYPTION!,
        ...(lineage ? { lineage } : {}),
      }),
    });

    // 1. Alice defines the initial app spec (web + worker) via hv_spec.
    expect((await alice.run('hv_spec', {
      project: 'collab-tofu',
      spec: {
        environments: {
          staging: {
            production: false,
            hosting: { provider: 'cloudrun', gcpProjectId: GCP_PROJECT, region: REGION },
            services: {
              web: { workloadKind: 'web', public: true, startCommand: 'node server.mjs' },
              worker: { workloadKind: 'worker', startCommand: 'node server.mjs worker' },
            },
            envVars: { APP_BANNER: 'alice-initial' },
          },
        },
      },
    })).ok).toBe(true);

    const ids = await alice.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-tofu' });
      const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')
        ?? ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
      return { projectId: project.id, environmentId: env.id };
    });
    const stateIdentity: EngineStateIdentity = {
      provider: 'test',
      projectId: ids.projectId,
      environmentId: ids.environmentId,
      partition: 'environment',
    };

    // Alice plans and applies with the real OpenTofu binary into the shared encrypted state backend.
    const aliceEngine = engineFor(alice);
    let recordedLineage: string | undefined;
    const aliceConfig1 = configurationFromSpec(alice.readSpec());
    const alicePlan1 = await aliceEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(),
      state: stateIdentity,
      configuration: aliceConfig1,
      planId: 'alice-create',
    });
    if (!alicePlan1.ok) throw new Error(alicePlan1.error);
    const initialAddresses = Object.keys(aliceConfig1.resources);
    const aliceApply1 = await aliceEngine.apply({
      backend: builtinBackend,
      auth: sharedAuthFor(undefined, (written) => { recordedLineage = written; }),
      state: stateIdentity,
      planId: 'alice-create',
      segment: { ...alicePlan1.segment, addresses: initialAddresses },
      approvedAddresses: initialAddresses,
    });
    expect(aliceApply1.outcomes).toEqual({
      'terraform_data.web': 'succeeded',
      'terraform_data.worker': 'succeeded',
    });
    expect(recordedLineage).toBeTruthy();

    // Alice records the real OpenTofu lineage in .hypervibe/bindings.json and pushes to origin/main.
    const bucket = 'hv-state-' + canonicalJsonSha256([harness.repository, 'collab-tofu', GCP_PROJECT, REGION]).slice(0, 24);
    await alice.withInstallation((ctx) => {
      const env = ctx.repos.environments.findById(ids.environmentId)!;
      ctx.repos.environments.updatePlatformBindings(env.id, {
        provider: 'cloudrun',
        projectId: GCP_PROJECT,
        environmentId: REGION,
        services: {
          web: { serviceId: 'hv-collab-tofu-staging-web', url: 'https://collab-tofu.run.app' },
          worker: { serviceId: 'hv-collab-tofu-staging-worker' },
        },
        projectState: {
          version: 1,
          repository: harness!.repository.toLowerCase(),
          project: ids.projectId,
          environment: ids.environmentId,
          stage: 'active',
          store: { provider: 'gcp', project: GCP_PROJECT, region: REGION, bucket },
          partitions: [{ environmentId: ids.environmentId, partition: 'environment', lineage: recordedLineage }],
        },
      });
    });
    alice.commitAndPush('Alice creates initial infrastructure');

    // Alice saves a plan before going offline so we can prove Bob's apply invalidates it.
    const aliceOutdatedConfig = config({
      web: { input: 'web:node server.mjs:alice-stale-edit' },
      worker: { input: 'worker:node server.mjs worker:alice-stale-edit' },
    });
    const aliceStalePlan = await aliceEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(recordedLineage),
      state: stateIdentity,
      configuration: aliceOutdatedConfig,
      planId: 'alice-stale-edit',
    });
    if (!aliceStalePlan.ok) throw new Error(aliceStalePlan.error);

    // 2. Bob clones the repo into a brand-new checkout + independent Hypervibe dataDir.
    const bob = harness.addCollaborator('bob', { secretKey: BOB_KEY, clone: true });
    expect((await bob.run('hv_spec', { project: 'collab-tofu', spec: {} })).ok).toBe(true);

    // Bob derives his OpenTofu state identity and lineage purely from his hydrated checkout bindings.
    const bobHydrated = await bob.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-tofu' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'staging');
      const ps = env.platformBindings.projectState as {
        project: string;
        environment: string;
        partitions: Array<{ lineage?: string }>;
      };
      return {
        state: { provider: 'test' as const, projectId: project.id, environmentId: env.id, partition: 'environment' as const },
        lineage: ps.partitions[0]!.lineage!,
      };
    });
    expect(bobHydrated.state).toEqual(stateIdentity);
    expect(bobHydrated.lineage).toBe(recordedLineage);

    // Bob's initial plan against Alice's published spec must be a clean noop.
    const bobEngine = engineFor(bob);
    const bobInitialPlan = await bobEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(bobHydrated.lineage),
      state: bobHydrated.state,
      configuration: configurationFromSpec(bob.readSpec()),
      planId: 'bob-verify-noop',
    });
    if (!bobInitialPlan.ok) throw new Error(bobInitialPlan.error);
    expect(bobInitialPlan.actions.map((a) => a.type)).toEqual(['noop', 'noop']);

    // 3. Bob adds a scheduled job via hv_spec, applies with real OpenTofu, updates bindings, and pushes.
    expect((await bob.run('hv_spec', {
      project: 'collab-tofu',
      spec: {
        environments: {
          staging: {
            services: {
              cron: { workloadKind: 'cron', cronSchedule: '*/5 * * * *', startCommand: 'node server.mjs cron' },
            },
          },
        },
      },
    })).ok).toBe(true);
    const bobExpandedConfig = configurationFromSpec(bob.readSpec());
    const bobAddPlan = await bobEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(bobHydrated.lineage),
      state: bobHydrated.state,
      configuration: bobExpandedConfig,
      planId: 'bob-add-cron',
    });
    if (!bobAddPlan.ok) throw new Error(bobAddPlan.error);
    expect(bobAddPlan.actions.filter((a) => a.type !== 'noop').map((a) => [a.id, a.type])).toEqual([['service:cron', 'create']]);
    const bobApply = await bobEngine.apply({
      backend: builtinBackend,
      auth: sharedAuthFor(bobHydrated.lineage),
      state: bobHydrated.state,
      planId: 'bob-add-cron',
      segment: { ...bobAddPlan.segment, addresses: ['terraform_data.cron'] },
      approvedAddresses: ['terraform_data.cron'],
    });
    expect(bobApply.outcomes).toEqual({ 'terraform_data.cron': 'succeeded' });
    await bob.withInstallation((ctx) => {
      const project = ctx.resolveProjectOrThrow({ project: 'collab-tofu' });
      const env = ctx.resolveEnvironmentOrThrow(project, 'staging');
      ctx.repos.environments.updatePlatformBindings(env.id, {
        ...env.platformBindings,
        services: {
          ...(env.platformBindings.services as Record<string, unknown>),
          cron: { serviceId: 'hv-collab-tofu-staging-cron' },
        },
      });
    });
    bob.commitAndPush('Bob adds scheduled cron job');

    // 4. Alice comes back and tries to apply her pre-Bob saved plan -> rejected as stale, zero mutations.
    const rejectedStale = await aliceEngine.apply({
      backend: builtinBackend,
      auth: sharedAuthFor(recordedLineage),
      state: stateIdentity,
      planId: 'alice-stale-edit',
      segment: { ...aliceStalePlan.segment, addresses: initialAddresses },
      approvedAddresses: initialAddresses,
    });
    expect(rejectedStale.outcomes).toEqual({
      'terraform_data.web': 'not_started',
      'terraform_data.worker': 'not_started',
    });
    expect(rejectedStale.diagnostics.join(' ')).toMatch(/stale/i);

    // 5. Alice pulls Bob's commit, syncs via hv_spec, and verifies real OpenTofu plans a clean noop.
    alice.pull();
    const aliceSynced = await alice.run('hv_spec', { project: 'collab-tofu', spec: {} });
    expect(aliceSynced.ok, aliceSynced.error?.message).toBe(true);
    const aliceSyncedPlan = await aliceEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(recordedLineage),
      state: stateIdentity,
      configuration: configurationFromSpec(alice.readSpec()),
      planId: 'alice-verify-after-pull',
    });
    if (!aliceSyncedPlan.ok) throw new Error(aliceSyncedPlan.error);
    expect(aliceSyncedPlan.actions.map((a) => a.type)).toEqual(['noop', 'noop', 'noop']);

    // 6. Alice removes the worker service, applies with real OpenTofu, and pushes; Bob pulls and verifies noop.
    expect((await alice.run('hv_spec', {
      project: 'collab-tofu',
      spec: {
        environments: {
          staging: {
            services: { worker: null },
          },
        },
      },
    })).ok).toBe(true);
    const aliceTrimmedPlan = await aliceEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(recordedLineage),
      state: stateIdentity,
      configuration: configurationFromSpec(alice.readSpec()),
      planId: 'alice-remove-worker',
    });
    if (!aliceTrimmedPlan.ok) throw new Error(aliceTrimmedPlan.error);
    expect(aliceTrimmedPlan.actions.filter((a) => a.type !== 'noop').map((a) => [a.id, a.type])).toEqual([['service:worker', 'destroy']]);
    const aliceRemove = await aliceEngine.apply({
      backend: builtinBackend,
      auth: sharedAuthFor(recordedLineage),
      state: stateIdentity,
      planId: 'alice-remove-worker',
      segment: { ...aliceTrimmedPlan.segment, addresses: ['terraform_data.worker'] },
      approvedAddresses: ['terraform_data.worker'],
    });
    expect(aliceRemove.outcomes).toEqual({ 'terraform_data.worker': 'succeeded' });
    alice.commitAndPush('Alice removes worker service');

    bob.pull();
    expect((await bob.run('hv_spec', { project: 'collab-tofu', spec: {} })).ok).toBe(true);
    const bobFinalPlan = await bobEngine.plan({
      backend: builtinBackend,
      auth: sharedAuthFor(bobHydrated.lineage),
      state: bobHydrated.state,
      configuration: configurationFromSpec(bob.readSpec()),
      planId: 'bob-verify-final-noop',
    });
    if (!bobFinalPlan.ok) throw new Error(bobFinalPlan.error);
    expect(bobFinalPlan.actions.map((a) => a.type)).toEqual(['noop', 'noop']);
  }, 300_000);
});
