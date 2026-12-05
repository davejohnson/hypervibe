import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { awsEngineProblems } from '../../src/application/infrastructure-engine-aws.js';
import { azureEngineProblems } from '../../src/application/infrastructure-engine-azure.js';
import { projectSpecSchema } from '../../src/domain/spec/spec.schema.js';
import {
  collaborationFixtureEnvironment,
  collaborationResponseProblem,
  isProjectStateResource,
  readCollaborationJournal,
  runCollaborationLifecycle,
  saveCollaborationJournal,
  validateCollaborationInputs,
  type CollaborationJournal,
  type CollaborationLifecycleDriver,
} from './collaboration-live-harness.js';
import { resourceKey, type NativeFixtureResource } from './lifecycle-live-harness.js';
import { selectLiveFixtureProfile } from './live-fixture-profiles.js';

describe('collaboration live input validation', () => {
  const validEnv = {
    HYPERVIBE_LIVE_COLLABORATION: 'gcp-collaboration',
    HYPERVIBE_LIVE_PROJECT: 'collab-fixture',
    HYPERVIBE_LIVE_FIXTURE_DIR: '/tmp/hv-collab-work',
    HYPERVIBE_LIVE_DATA_DIR_OWNER: '/tmp/hv-owner-data',
    HYPERVIBE_LIVE_DATA_DIR_TEAMMATE: '/tmp/hv-teammate-data',
    HYPERVIBE_LIVE_FIXTURE_MARKER: '/tmp/marker.json',
  };

  it('accepts distinct absolute owner, teammate, and fixture directories with safe preview default', () => {
    expect(validateCollaborationInputs(validEnv)).toEqual({
      profile: 'gcp-collaboration',
      cloud: 'gcp',
      projectName: 'collab-fixture',
      fixtureDir: '/tmp/hv-collab-work',
      ownerDataDir: '/tmp/hv-owner-data',
      teammateDataDir: '/tmp/hv-teammate-data',
      markerFile: '/tmp/marker.json',
      mode: 'preview',
      cleanupOnly: false,
      region: undefined,
      gitTransport: 'local-bare',
    });
  });

  it('rejects shared or overlapping data directories, relative paths, and unknown profiles or modes', () => {
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_DATA_DIR_TEAMMATE: validEnv.HYPERVIBE_LIVE_DATA_DIR_OWNER }))
      .toThrow(/separate, non-overlapping/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_DATA_DIR_TEAMMATE: '/tmp/hv-owner-data/sub' }))
      .toThrow(/separate, non-overlapping/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_FIXTURE_DIR: '/tmp/hv-teammate-data/work' }))
      .toThrow(/must not overlap/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_DATA_DIR_OWNER: 'relative/path' }))
      .toThrow(/absolute path/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_COLLABORATION: 'railway-collaboration' }))
      .toThrow(/Unsupported collaboration/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_MODE: 'apply' }))
      .toThrow(/preview or run/);
    expect(() => validateCollaborationInputs({ ...validEnv, HYPERVIBE_LIVE_GIT_REMOTE_TRANSPORT: 'ssh' }))
      .toThrow(/local-bare or real/);
  });
});

describe('collaboration fixture desired state and checks', () => {
  it.each([
    ['gcp', 'us-central1', undefined],
    ['aws', 'us-east-1', awsEngineProblems],
    ['azure', 'westus2', azureEngineProblems],
  ] as const)('declares a project-state %s environment admitted by the schema and planner', (cloud, region, problems) => {
    const env = collaborationFixtureEnvironment(cloud, 'alice-create', region);
    const spec = projectSpecSchema.parse({ version: 1, project: 'collab-fixture', environments: { 'cx-0a1b2c3d': env } });
    expect(spec.environments['cx-0a1b2c3d']).toMatchObject({
      production: false,
      hosting: { managementState: 'project' },
      envVars: { CONFORMANCE_APP_REVISION: 'alice-create', COLLAB_AUTHOR: 'alice' },
    });
    if (cloud === 'gcp') {
      expect(spec.environments['cx-0a1b2c3d']!.database).toMatchObject({ deletionProtection: false });
    }
    if (problems) expect(problems(spec, 'cx-0a1b2c3d')).toEqual([]);
    expect(selectLiveFixtureProfile(`${cloud}-collaboration`)).toMatchObject({ provider: cloud, path: 'collaboration' });

    const bobEnv = collaborationFixtureEnvironment(cloud, 'bob-update', region);
    expect(bobEnv.envVars).toEqual({ CONFORMANCE_APP_REVISION: 'bob-update', COLLAB_AUTHOR: 'bob' });
  });

  it('requires HTTP 200, fixture identity, exact revision, and database readiness', () => {
    const good = { service: 'hypervibe-provider-conformance', revision: 'bob-update', database: true };
    expect(collaborationResponseProblem(200, good, 'bob-update')).toBeUndefined();
    expect(collaborationResponseProblem(200, good, 'alice-create')).toMatch(/not alice-create/);
    expect(collaborationResponseProblem(200, { ...good, database: false }, 'bob-update')).toMatch(/database/);
    expect(collaborationResponseProblem(502, good, 'bob-update')).toMatch(/HTTP 502/);
  });

  it('identifies only project-state buckets as retained project state', () => {
    const stateHash = 'a'.repeat(24);
    expect(isProjectStateResource({ provider: 'gcp', type: 'bucket', id: `hv-state-${stateHash}`, address: `bucket/hv-state-${stateHash}` })).toBe(true);
    expect(isProjectStateResource({ provider: 'aws', type: 's3-bucket', id: `hv-state-${stateHash}`, address: `s3-bucket/hv-state-${stateHash}` })).toBe(true);
    expect(isProjectStateResource({ provider: 'gcp', type: 'bucket', id: 'hv-app-files-1234', address: 'bucket/hv-app-files-1234' })).toBe(false);
    expect(isProjectStateResource({ provider: 'gcp', type: 'sql-instance', id: `hv-state-${stateHash}`, address: 'sql' })).toBe(false);
  });
});

describe('collaboration lifecycle state machine', () => {
  const stateBucket: NativeFixtureResource = {
    provider: 'gcp',
    type: 'bucket',
    id: 'hv-state-' + '1'.repeat(24),
    address: 'bucket/hv-state-' + '1'.repeat(24),
  };
  const web: NativeFixtureResource = { provider: 'gcp', type: 'run-service', id: 'hv-cx-web', address: 'run-service/hv-cx-web' };
  const db: NativeFixtureResource = { provider: 'gcp', type: 'sql-instance', id: 'hv-cx-db', address: 'sql-instance/hv-cx-db' };

  function freshJournal(): CollaborationJournal {
    return {
      version: 1,
      profile: 'gcp-collaboration',
      project: 'collab-fixture',
      environment: 'cx-0a1b2c3d',
      phase: 'prepared',
      resources: [],
      checks: {
        ownerCreated: false,
        teammateNoop: false,
        teammateUpdated: false,
        ownerStaleRejected: false,
        ownerSyncedNoop: false,
        teammateTornDown: false,
        absent: false,
      },
    };
  }

  function makeDriver(overrides: Partial<CollaborationLifecycleDriver> = {}) {
    let live: NativeFixtureResource[] = [];
    const order: string[] = [];
    const driver: CollaborationLifecycleDriver = {
      inventory: async () => [...live],
      ownerCreateAndPublish: async () => { order.push('ownerCreate'); live = [stateBucket, web, db]; },
      ownerPrepareStalePlan: async () => { order.push('ownerStalePlan'); },
      teammateCloneAndAssertNoop: async () => { order.push('teammateNoop'); },
      teammateUpdateAndPublish: async () => { order.push('teammateUpdate'); },
      ownerAssertStalePlanRejected: async () => { order.push('ownerStaleRejected'); },
      ownerSyncAndAssertNoop: async () => { order.push('ownerSyncedNoop'); },
      tearDown: async () => { order.push('tearDown'); live = [stateBucket]; },
      observe: async (resource) => live.some((r) => resourceKey(r) === resourceKey(resource)) ? 'present' : 'absent',
      ...overrides,
    };
    return { driver, order, setLive: (items: NativeFixtureResource[]) => { live = items; } };
  }

  it('completes all collaboration stages, records retained project state, and persists safe journal JSON', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hv-collab-journal-'));
    const file = path.join(dir, 'fixture-evidence.json');
    try {
      const journal = freshJournal();
      const { driver, order } = makeDriver();
      const result = await runCollaborationLifecycle({
        journal,
        save: (value) => saveCollaborationJournal(file, value),
        driver,
      });
      expect(order).toEqual([
        'ownerCreate',
        'ownerStalePlan',
        'teammateNoop',
        'teammateUpdate',
        'ownerStaleRejected',
        'ownerSyncedNoop',
        'tearDown',
      ]);
      expect(result.phase).toBe('cleaned');
      expect(result.checks).toEqual({
        ownerCreated: true,
        teammateNoop: true,
        teammateUpdated: true,
        ownerStaleRejected: true,
        ownerSyncedNoop: true,
        teammateTornDown: true,
        absent: true,
      });
      expect(result.retainedProjectState).toEqual([stateBucket]);
      expect(readCollaborationJournal(file)).toEqual(result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers cleanup and fails when a collaboration invariant breaks (e.g. stale plan not rejected)', async () => {
    const journal = freshJournal();
    const { driver, order } = makeDriver({
      ownerAssertStalePlanRejected: async () => { throw new Error('Stale plan unexpectedly succeeded.'); },
    });
    await expect(runCollaborationLifecycle({ journal, save: () => undefined, driver })).rejects.toThrow(/Stale plan unexpectedly succeeded/);
    expect(order).toContain('tearDown');
    expect(journal.phase).toBe('cleaned');
    expect(journal.checks.ownerStaleRejected).toBe(false);
    expect(journal.checks.teammateTornDown).toBe(false);
  });

  it('preserves cleanup-required when teardown leaves an environment resource behind', async () => {
    const journal = freshJournal();
    const { driver, setLive } = makeDriver({
      tearDown: async () => { setLive([stateBucket, db]); },
    });
    await expect(runCollaborationLifecycle({ journal, save: () => undefined, driver })).rejects.toThrow(/left native resources behind/);
    expect(journal.phase).toBe('cleanup-required');
    expect(journal.checks.absent).toBe(false);
  });

  it('resumes cleanup-only without claiming collaboration lifecycle proof', async () => {
    const journal = freshJournal();
    journal.phase = 'cleanup-required';
    journal.resources = [web, db];
    const { driver, order, setLive } = makeDriver();
    setLive([stateBucket, web, db]);
    const result = await runCollaborationLifecycle({ journal, save: () => undefined, driver, cleanupOnly: true });
    expect(order).toEqual(['tearDown']);
    expect(result.phase).toBe('cleaned');
    expect(result.checks.absent).toBe(true);
    expect(result.checks.ownerCreated).toBe(false);
    expect(result.checks.teammateUpdated).toBe(false);
  });
});
