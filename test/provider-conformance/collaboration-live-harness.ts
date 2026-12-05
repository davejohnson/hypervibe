import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EngineFixtureCloud } from './engine-fixture.js';
import { resourceKey, type NativeFixtureResource } from './lifecycle-live-harness.js';

export type CollaborationGitTransport = 'local-bare' | 'real';

export interface CollaborationLiveInputs {
  profile: 'gcp-collaboration' | 'aws-collaboration' | 'azure-collaboration';
  cloud: EngineFixtureCloud;
  projectName: string;
  fixtureDir: string;
  ownerDataDir: string;
  teammateDataDir: string;
  markerFile: string;
  mode: 'preview' | 'run';
  cleanupOnly: boolean;
  region?: string;
  gitTransport: CollaborationGitTransport;
}

export interface CollaborationJournal {
  version: 1;
  profile: string;
  project: string;
  environment: string;
  phase:
    | 'prepared'
    | 'creating'
    | 'teammate-verifying'
    | 'teammate-updating'
    | 'owner-verifying'
    | 'cleaning'
    | 'cleaned'
    | 'cleanup-required';
  resources: NativeFixtureResource[];
  /** Newly created project-level state store resources intentionally kept after environment teardown. */
  retainedProjectState?: NativeFixtureResource[];
  checks: {
    ownerCreated: boolean;
    teammateNoop: boolean;
    teammateUpdated: boolean;
    ownerStaleRejected: boolean;
    ownerSyncedNoop: boolean;
    teammateTornDown: boolean;
    absent: boolean;
  };
}

export interface CollaborationLifecycleDriver {
  /** Fresh complete native inventory beyond baseline; errors must throw, never return []. */
  inventory(): Promise<NativeFixtureResource[]>;
  /** Owner creates project state (if needed), creates environment, deploys, verifies, commits & pushes. */
  ownerCreateAndPublish(): Promise<void>;
  /** Owner saves a plan before the teammate mutates the environment, to verify staleness rejection later. */
  ownerPrepareStalePlan(): Promise<void>;
  /** Teammate clones fresh, adopts via hv_spec, and verifies an unchanged plan is a strict noop. */
  teammateCloneAndAssertNoop(): Promise<void>;
  /** Teammate edits app & spec, applies, deploys, verifies live response + preserved DB data, commits & pushes. */
  teammateUpdateAndPublish(): Promise<void>;
  /** Owner tries to apply the pre-teammate saved plan and must be rejected with zero mutations. */
  ownerAssertStalePlanRejected(): Promise<void>;
  /** Owner pulls teammate's commits, syncs via hv_spec, and verifies plan is a strict noop. */
  ownerSyncAndAssertNoop(): Promise<void>;
  /** Teammate tears down the environment (or owner falls back during cleanup-only) and publishes removal. */
  tearDown(cleanupOnly: boolean): Promise<void>;
  /** Observe exact native resource presence after teardown. */
  observe(resource: NativeFixtureResource): Promise<'present' | 'absent' | 'unknown'>;
  /** Resources the provider replaces on restart (e.g. AWS container ENIs). */
  replacedOnRestart?(resource: NativeFixtureResource): boolean;
}

const VALID_PROFILES = new Map<string, EngineFixtureCloud>([
  ['gcp-collaboration', 'gcp'],
  ['aws-collaboration', 'aws'],
  ['azure-collaboration', 'azure'],
]);

const VALID_PHASES = new Set<CollaborationJournal['phase']>([
  'prepared',
  'creating',
  'teammate-verifying',
  'teammate-updating',
  'owner-verifying',
  'cleaning',
  'cleaned',
  'cleanup-required',
]);

function requiredVar(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Selected live collaboration fixture requires ${name}. No live result can be claimed without configured two-user access.`);
  return value;
}

function pathsOverlap(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return ra === rb || ra.startsWith(rb + path.sep) || rb.startsWith(ra + path.sep);
}

/** Validate all required environment inputs and enforce strict directory isolation between owner and teammate. */
export function validateCollaborationInputs(env: Record<string, string | undefined>): CollaborationLiveInputs {
  const profile = requiredVar(env, 'HYPERVIBE_LIVE_COLLABORATION');
  const cloud = VALID_PROFILES.get(profile);
  if (!cloud) throw new Error(`Unsupported collaboration live profile "${profile}".`);
  const projectName = requiredVar(env, 'HYPERVIBE_LIVE_PROJECT');
  const fixtureDir = requiredVar(env, 'HYPERVIBE_LIVE_FIXTURE_DIR');
  const ownerDataDir = requiredVar(env, 'HYPERVIBE_LIVE_DATA_DIR_OWNER');
  const teammateDataDir = requiredVar(env, 'HYPERVIBE_LIVE_DATA_DIR_TEAMMATE');
  const markerFile = requiredVar(env, 'HYPERVIBE_LIVE_FIXTURE_MARKER');
  const mode = (env.HYPERVIBE_LIVE_MODE?.trim() || 'preview') as 'preview' | 'run';
  if (mode !== 'preview' && mode !== 'run') throw new Error('HYPERVIBE_LIVE_MODE must be preview or run.');
  const gitTransport = (env.HYPERVIBE_LIVE_GIT_REMOTE_TRANSPORT?.trim() || 'local-bare') as CollaborationGitTransport;
  if (gitTransport !== 'local-bare' && gitTransport !== 'real') {
    throw new Error('HYPERVIBE_LIVE_GIT_REMOTE_TRANSPORT must be local-bare or real.');
  }
  for (const [label, dir] of [['HYPERVIBE_LIVE_FIXTURE_DIR', fixtureDir], ['HYPERVIBE_LIVE_DATA_DIR_OWNER', ownerDataDir], ['HYPERVIBE_LIVE_DATA_DIR_TEAMMATE', teammateDataDir]] as const) {
    if (!path.isAbsolute(dir)) throw new Error(`${label} must be an absolute path.`);
  }
  if (pathsOverlap(ownerDataDir, teammateDataDir)) {
    throw new Error('HYPERVIBE_LIVE_DATA_DIR_OWNER and HYPERVIBE_LIVE_DATA_DIR_TEAMMATE must be separate, non-overlapping directories.');
  }
  if (pathsOverlap(fixtureDir, ownerDataDir) || pathsOverlap(fixtureDir, teammateDataDir)) {
    throw new Error('HYPERVIBE_LIVE_FIXTURE_DIR must not overlap either Hypervibe data directory.');
  }
  return {
    profile: profile as CollaborationLiveInputs['profile'],
    cloud,
    projectName,
    fixtureDir,
    ownerDataDir,
    teammateDataDir,
    markerFile,
    mode,
    cleanupOnly: env.HYPERVIBE_LIVE_CLEANUP_ONLY === '1',
    region: env.HYPERVIBE_LIVE_REGION?.trim() || undefined,
    gitTransport,
  };
}

const SPEC_NAMES = {
  aws: { hosting: { provider: 'aws', engine: 'opentofu', managementState: 'project' }, database: { provider: 'rds', placement: 'app' } },
  azure: { hosting: { provider: 'azure', engine: 'opentofu', managementState: 'project' }, database: { provider: 'azure-postgres', placement: 'app', version: 17 } },
  gcp: { hosting: { provider: 'cloudrun', managementState: 'project' }, database: { provider: 'cloudsql', deletionProtection: false } },
} as const;

/**
 * Minimal disposable environment for two-person cloud collaboration proof:
 * one public web service and PostgreSQL, with `hosting.managementState: "project"`.
 */
export function collaborationFixtureEnvironment(
  cloud: EngineFixtureCloud,
  revision: 'alice-create' | 'bob-update',
  connectionRegion: string,
  region?: string
): Record<string, unknown> {
  return {
    production: false,
    hosting: {
      ...SPEC_NAMES[cloud].hosting,
      ...(region ? { region } : cloud === 'gcp' ? { region: connectionRegion } : {}),
    },
    database: SPEC_NAMES[cloud].database,
    services: {
      web: { workloadKind: 'web', startCommand: 'node server.mjs', healthCheckPath: '/health', public: true },
    },
    email: { enabled: false },
    envVars: {
      CONFORMANCE_APP_REVISION: revision,
      COLLAB_AUTHOR: revision.startsWith('bob') ? 'bob' : 'alice',
    },
    deploy: { strategy: 'manual' },
  };
}

/** Verify the live fixture serves the expected collaboration revision with a working database. */
export function collaborationResponseProblem(status: number, value: unknown, revision: string): string | undefined {
  const body = value as { service?: string; revision?: string; database?: boolean } | null;
  if (status !== 200 || body?.service !== 'hypervibe-provider-conformance') {
    return `the collaboration web service did not answer as the fixture (HTTP ${status})`;
  }
  if (body.revision !== revision) return `the collaboration web service is serving ${JSON.stringify(body.revision ?? null)}, not ${revision}`;
  if (body.database !== true) return 'the collaboration web service could not use its database';
  return undefined;
}

/**
 * Identifies project-level state store resources (`hv-state-<24 hex>`) intentionally retained
 * after an environment teardown so remaining/future environments keep their shared state store.
 * Application buckets, databases, and workloads are never classified as project state.
 */
export function isProjectStateResource(resource: NativeFixtureResource): boolean {
  if (resource.provider === 'gcp' && resource.type === 'bucket') {
    return /^hv-state-[a-f0-9]{24}$/.test(resource.id);
  }
  if (resource.provider === 'aws' && resource.type === 's3-bucket') {
    return /^hv-state-[a-f0-9]{24}$/.test(resource.id);
  }
  return false;
}

export function readCollaborationJournal(file: string): CollaborationJournal {
  const result = JSON.parse(readFileSync(file, 'utf8')) as CollaborationJournal;
  if (
    result.version !== 1
    || !result.profile
    || !result.project
    || !result.environment
    || !Array.isArray(result.resources)
    || !result.checks
    || !VALID_PHASES.has(result.phase)
  ) {
    throw new Error('The collaboration fixture journal is invalid; preserve it for recovery.');
  }
  result.resources.forEach(resourceKey);
  result.retainedProjectState?.forEach(resourceKey);
  return result;
}

export function saveCollaborationJournal(file: string, journal: CollaborationJournal): void {
  const projectSafe = (items: NativeFixtureResource[]) =>
    items.map(({ provider, type, id, address }) => ({ provider, type, id, address }));
  const safe: CollaborationJournal = {
    version: 1,
    profile: journal.profile,
    project: journal.project,
    environment: journal.environment,
    phase: journal.phase,
    checks: { ...journal.checks },
    resources: projectSafe(journal.resources),
    ...(journal.retainedProjectState ? { retainedProjectState: projectSafe(journal.retainedProjectState) } : {}),
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(safe, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Coordinates the full two-person live collaboration lifecycle with fail-closed teardown
 * and explicit reporting of any retained project-level state store resources.
 */
export async function runCollaborationLifecycle(params: {
  journal: CollaborationJournal;
  save(journal: CollaborationJournal): void;
  driver: CollaborationLifecycleDriver;
  cleanupOnly?: boolean;
  signal?: AbortSignal;
}): Promise<CollaborationJournal> {
  const { journal, save, driver } = params;
  if (!params.cleanupOnly && journal.phase !== 'prepared') {
    throw new Error('A previous collaboration fixture may still exist. Resume with HYPERVIBE_LIVE_CLEANUP_ONLY=1 before starting another run.');
  }
  const persist = () => save(journal);
  const remember = async () => {
    const current = await driver.inventory();
    const envByKey = new Map(journal.resources.map((r) => [resourceKey(r), r]));
    const retainedByKey = new Map((journal.retainedProjectState ?? []).map((r) => [resourceKey(r), r]));
    for (const resource of current) {
      if (isProjectStateResource(resource)) retainedByKey.set(resourceKey(resource), resource);
      else envByKey.set(resourceKey(resource), resource);
    }
    journal.resources = [...envByKey.values()];
    if (retainedByKey.size) journal.retainedProjectState = [...retainedByKey.values()];
    persist();
  };
  const interrupted = () => {
    if (params.signal?.aborted) throw new Error('Collaboration fixture interrupted; cleanup is required.');
  };

  let primaryFailure: unknown;
  try {
    if (!params.cleanupOnly) {
      const preExisting = (await driver.inventory()).filter((r) => !isProjectStateResource(r));
      if (preExisting.length) {
        throw new Error('The dedicated collaboration fixture target is not empty; existing resources are not authorized for this test.');
      }
      interrupted();
      journal.phase = 'creating';
      persist();
      try { await driver.ownerCreateAndPublish(); } finally { await remember(); }
      if (!journal.resources.length) throw new Error('Owner apply produced no exact native environment resource inventory.');
      journal.checks.ownerCreated = true;
      persist();

      interrupted();
      await driver.ownerPrepareStalePlan();

      interrupted();
      journal.phase = 'teammate-verifying';
      persist();
      await driver.teammateCloneAndAssertNoop();
      journal.checks.teammateNoop = true;
      persist();

      interrupted();
      journal.phase = 'teammate-updating';
      persist();
      try { await driver.teammateUpdateAndPublish(); } finally { await remember(); }
      journal.checks.teammateUpdated = true;
      persist();

      interrupted();
      journal.phase = 'owner-verifying';
      persist();
      await driver.ownerAssertStalePlanRejected();
      journal.checks.ownerStaleRejected = true;
      persist();

      await driver.ownerSyncAndAssertNoop();
      journal.checks.ownerSyncedNoop = true;
      persist();
    }
  } catch (error) {
    primaryFailure = error;
  }

  let cleanupFailure: unknown;
  try {
    journal.phase = 'cleaning';
    persist();
    await driver.tearDown(Boolean(params.cleanupOnly || primaryFailure));
    if (!params.cleanupOnly && !primaryFailure) {
      journal.checks.teammateTornDown = true;
      persist();
    }
    const remaining = (await driver.inventory()).filter((r) => !isProjectStateResource(r));
    if (remaining.length) {
      throw new Error(`Collaboration teardown left native resources behind: ${remaining.map(resourceKey).join(', ')}.`);
    }
    for (const resource of journal.resources) {
      if (driver.replacedOnRestart?.(resource)) continue;
      const observed = await driver.observe(resource);
      if (observed !== 'absent') {
        throw new Error(`Recorded native resource ${resourceKey(resource)} is ${observed} after collaboration teardown; cleanup is unverified.`);
      }
    }
    journal.checks.absent = true;
    journal.phase = 'cleaned';
    persist();
  } catch (error) {
    cleanupFailure = error;
    journal.phase = 'cleanup-required';
    persist();
  }

  if (primaryFailure && cleanupFailure) {
    throw new Error(`Collaboration fixture failed (${String(primaryFailure)}) and cleanup is unverified (${String(cleanupFailure)}).`);
  }
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailure) throw cleanupFailure;
  return journal;
}
