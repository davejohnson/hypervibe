import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { awsEngine, cloudEngines } from '../cloud-engines.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { recordEnginePlan } from '../engine-shared.js';
import * as projectState from '../project-management-state.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-saved-cloud-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected cloud request'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

const gcp = { gcpProjectId: 'reviewed-project', region: 'us-central1' };
const aws = { aws: { accountId: '123456789012', region: 'us-east-1', prefix: 'reviewed' } };
const azure = { azure: { subscriptionId: '12345678-1234-4234-8234-123456789012', resourceGroup: 'reviewed-rg', prefix: 'reviewed' } };
const snapshot = { id: 'database-snapshot:final', type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
  resource: { kind: 'database', provider: 'aws', name: 'reviewed-snapshot' },
  metadata: { operation: 'awsSnapshotDelete', accountId: aws.aws.accountId, identifier: 'reviewed-snapshot' }, reason: 'Remove the reviewed final snapshot.' };

function fixture(initial: string, review: Record<string, unknown>, current: string | null = initial, options: {
  scope?: string; actions?: Array<Record<string, unknown>>; foreign?: boolean; hosting?: Record<string, string>;
  initialHosting?: Record<string, string>; currentAtReview?: boolean; previousEnvironment?: boolean;
} = {}) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'cloud-owner', defaultPlatform: 'railway' });
  const owner = options.foreign ? ctx.repos.projects.create({ name: 'other-owner', defaultPlatform: 'railway' }) : project;
  const env = ctx.repos.environments.create({ projectId: owner.id, name: 'staging' });
  const spec = (provider: string | null, hosting = {}) => projectSpecSchema.parse({
    version: 1, project: project.name, environments: {
      sibling: { hosting: { provider: 'railway' }, services: { web: {} } },
      ...(provider && { staging: { hosting: { provider, ...hosting }, services: { web: {} } } }),
    },
  });
  const specs = new ProjectSpecRepository();
  specs.insert(project.id, 1, options.currentAtReview ? spec(current, options.hosting) : spec(initial, options.initialHosting));
  // These literal documents represent already-saved reviews, independent of today's plan writer.
  const actions = options.actions ?? [];
  const state = !review.serverRemoval && (review.gcpProjectId || review.aws || review.azure)
    ? { provider: initial === 'cloudrun' ? 'gcp' : initial, projectId: owner.id, environmentId: env.id, partition: 'environment' } : undefined;
  const filedUnder = options.previousEnvironment ? ctx.repos.environments.create({ projectId: owner.id, name: 'previous' }) : env;
  const plan = ctx.repos.runs.create({ projectId: owner.id, environmentId: filedUnder.id, type: 'plan', plan: {
    kind: 'hv_plan', scope: options.scope ?? 'infrastructure-engine', environmentName: env.name, specRevision: 1,
    observedFingerprint: null, actions, warnings: [], engine: { planId: 'reviewed-plan', ...(state && { state }), ...review },
  } });
  ctx.repos.runs.updateStatus(plan.id, 'succeeded');
  if (!options.currentAtReview && (current !== initial || options.hosting)) specs.insert(project.id, 2, spec(current, options.hosting));
  const reached: string[] = [];
  for (const engine of cloudEngines) vi.spyOn(engine, 'apply').mockImplementation(async () => {
    reached.push(engine.id);
    return { kind: 'blocked', reason: 'Reached reviewed engine.' };
  });
  const registry = createCommandRegistry(ctx);
  const apply = () => registry.execute('hv_apply', { project: project.name, planId: plan.id, confirmActions: actions.map(a => a.id) });
  return { apply, reached, project, registry, env };
}

describe('the cloud that owns a saved apply', () => {
  it.each([['cloudrun', gcp, 'gcp'], ['aws', aws, 'aws'], ['azure', azure, 'azure']] as const)(
    'routes an unchanged %s review to the same engine', async (hosting, reviewed, expected) => {
      const f = fixture(hosting, reviewed);
      await f.apply();
      expect(f.reached).toEqual([expected]);
    });

  it.each([
    ['Google review and new AWS spec', 'cloudrun', gcp, 'aws'],
    ['AWS review and new Azure spec', 'aws', aws, 'azure'],
    ['Azure review and new Google spec', 'azure', azure, 'cloudrun'],
    ['two native targets', 'aws', { ...aws, ...azure }, null],
    ['a Google target with an empty AWS marker', 'cloudrun', { ...gcp, aws: {} }, 'cloudrun'],
    ['conflicting state provider', 'aws', { ...aws, state: { provider: 'azure' } }, 'aws'],
    ['state belonging to a different project and environment', 'azure', { ...azure, state: {
      provider: 'azure', projectId: 'other', environmentId: 'other', partition: 'environment' } }, 'azure'],
    ['native account without its reviewed state', 'aws', { ...aws, state: undefined }, 'aws'],
    ['markerless legacy infrastructure', 'aws', {}, 'aws'],
    ['missing target and environment', 'cloudrun', {}, null],
    ['removed Azure environment', 'azure', azure, null],
    ['environment replaced by Railway', 'cloudrun', gcp, 'railway'],
  ] as const)('stops before dispatch for %s', async (_scenario, initial, review, current) => {
    const f = fixture(initial, review, current, { currentAtReview: true });
    const result = await f.apply();
    expect(f.reached).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringMatching(/cloud target|reviewed infrastructure state/) }] } } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops a review from another project before engine dispatch', async () => {
    const f = fixture('aws', aws, 'aws', { foreign: true });
    await f.apply();
    expect(f.reached).toEqual([]);
  });

  it('accepts the new review returned by hv_plan after the environment changes clouds', async () => {
    const f = fixture('cloudrun', gcp, 'aws');
    expect(await f.apply()).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('hv_plan') }] } } });
    expect(f.reached).toEqual([]);
    vi.spyOn(awsEngine, 'plan').mockImplementation(async (_ctx, params) => recordEnginePlan({
      projectId: params.project.id, environmentId: f.env.id, environmentName: params.environmentName, specRevision: params.specRevision,
      actions: [], warnings: [], engine: { planId: 'fresh-aws-review', ...aws,
        state: { provider: 'aws', projectId: f.project.id, environmentId: f.env.id, partition: 'environment' } },
    }));
    const fresh = await f.registry.execute('hv_plan', { project: f.project.name, env: f.env.name, scope: 'infrastructure' });
    expect(fresh).toMatchObject({ ok: true, data: { planId: expect.any(String) } });
    const { planId } = fresh.data as { planId: string };
    await f.registry.execute('hv_apply', { project: f.project.name, planId });
    expect(f.reached).toEqual(['aws']);
  });

  it.each([
    ['cloudrun', gcp, { gcpProjectId: 'replacement-project' }], ['cloudrun', gcp, { region: 'europe-west1' }],
    ['aws', aws, { region: 'eu-west-1' }],
  ] as const)('checks the native project or region on a current %s review', async (provider, native, hosting) => {
    const f = fixture(provider, native, provider, { currentAtReview: true, hosting });
    const result = await f.apply();
    expect(f.reached).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('cloud target') }] } } });
  });

  it('stops before requesting credentials if the reviewed Google project selection was cleared', async () => {
    const f = fixture('cloudrun', gcp, 'cloudrun', { initialHosting: { gcpProjectId: gcp.gcpProjectId }, hosting: {} });
    await f.apply();
    expect(f.reached).toEqual([]);
  });

  it.each([undefined, 'europe-west1'])('checks the saved Google region %s against the environment default', async region => {
    const f = fixture('cloudrun', { ...gcp, region });
    const result = await f.apply();
    expect(f.reached).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('cloud target') }] } } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still dispatches the reviewed AWS snapshot after its environment leaves the spec', async () => {
    const f = fixture('aws', { ...aws, teardown: true }, null, { actions: [snapshot], currentAtReview: true });
    const result = await f.apply();
    expect(f.reached, JSON.stringify(result)).toEqual(['aws']);
  });

  const previousSnapshot = { ...snapshot, id: 'database-snapshot:previous' };
  it.each([
    ['the earlier snapshot', [previousSnapshot]],
    ['the earlier and final snapshots', [previousSnapshot, snapshot]],
  ] as const)('allows a declared AWS teardown to review %s', async (_scenario, actions) => {
    const f = fixture('aws', { ...aws, teardown: true }, 'aws', { actions: [...actions], currentAtReview: true });
    await f.apply();
    expect(f.reached).toEqual(['aws']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['removed', null, [previousSnapshot]],
    ['removed', null, [previousSnapshot, snapshot]],
    ['declared', 'aws', [previousSnapshot, previousSnapshot]],
    ['declared', 'aws', [snapshot, snapshot]],
  ] as const)('refuses inapplicable or repeated snapshot approvals on a %s environment', async (_scenario, current, actions) => {
    const f = fixture('aws', { ...aws, teardown: true }, current, { actions: [...actions], currentAtReview: true });
    await f.apply();
    expect(f.reached).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ accountId: '999999999999' }, { identifier: 'different-snapshot' }])(
    'refuses contradictory ownership on the retained snapshot action %j', async changed => {
      const action = { ...snapshot, metadata: { ...snapshot.metadata, ...changed } };
      const f = fixture('aws', { ...aws, teardown: true }, null, { actions: [action], currentAtReview: true });
      const result = await f.apply();
      expect(f.reached).toEqual([]);
      expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('hv_plan') }] } } });
    });

  describe.each([['removed', null], ['declared', 'aws']] as const)('with a %s AWS environment', (_label, current) => {
    it.each([
      ['a different approval ID', { id: 'unrelated-record' }],
      ['a different resource and confirmation', { resource: { ...snapshot.resource, kind: 'service' }, requiresConfirm: false, dataBearing: false }],
      ['unverified evidence', { verified: false }],
      ['extra operation metadata', { metadata: { ...snapshot.metadata, engineSegment: 'unrecognized' } }],
      ['background execution', { background: true }],
    ] as const)('refuses a final snapshot review with %s before calling AWS', async (_scenario, changed) => {
      const f = fixture('aws', { ...aws, teardown: true }, current, { actions: [{ ...snapshot, ...changed }], currentAtReview: true });
      const result = await f.apply();
      expect(f.reached).toEqual([]);
      expect(result).toMatchObject({ ok: false });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it('uses the shared Google server review when its filing environment now runs on AWS', async () => {
    const action = { id: 'shared-database:unprotect-server', type: 'update', verified: true, requiresConfirm: true,
      dataBearing: true, resource: { kind: 'database', provider: 'gcp', name: 'reviewed-server' },
      metadata: { operation: 'gcpSharedDatabase', step: 'unprotect-server' }, reason: 'Review the shared server.' };
    const f = fixture('cloudrun', { ...gcp, serverRemoval: true, sharedDatabase: {} }, 'aws', { actions: [action], currentAtReview: true });
    const result = await f.apply();
    expect(f.reached, JSON.stringify(result)).toEqual(['gcp']);
  });

  it('keeps a deployment receipt out of infrastructure apply', async () => {
    const f = fixture('aws', { release: true, sourceCommit: 'a'.repeat(40) });
    const result = await f.apply();
    expect(f.reached).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringMatching(/deploy|release/i) }] } } });
  });

  const stateAction = { id: 'project-state:reuse', type: 'update', requiresConfirm: true, verified: true, reason: 'Reuse the reviewed project store.',
    resource: { kind: 'storage', provider: 'gcp', name: 'reviewed-project' } };
  const stateReview = { step: 'reuse', configuration: 'reviewed', repository: 'example/project', sources: [],
    bindingDigest: 'binding', existingStore: 'a'.repeat(64), label: 'reviewed-project' };

  it('checks the saved environment identity before preparing a project-state review', async () => {
    const f = fixture('cloudrun', { projectManagement: stateReview }, 'cloudrun',
      { scope: 'project-engine-state', actions: [stateAction], previousEnvironment: true, currentAtReview: true });
    const prepare = vi.spyOn(projectState, 'applyProjectManagement').mockResolvedValue({ kind: 'blocked', reason: 'Reached state manager.' });
    const result = await f.apply();
    expect(prepare).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('environment that owns this plan') }] } } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps a project-state review bound to its own environment when it also carries a shared-server flag', async () => {
    const f = fixture('cloudrun', { projectManagement: stateReview, serverRemoval: true }, 'cloudrun',
      { scope: 'project-engine-state', actions: [stateAction], previousEnvironment: true });
    const prepare = vi.spyOn(projectState, 'applyProjectManagement').mockResolvedValue({ kind: 'blocked', reason: 'Reached state manager.' });
    const result = await f.apply();
    expect(prepare).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/hv_plan/i) } });
  });

  it('checks the owner recorded on a project-state action before opening the current cloud', async () => {
    const f = fixture('cloudrun', { projectManagement: stateReview }, 'aws', { scope: 'project-engine-state', actions: [stateAction], currentAtReview: true });
    const prepare = vi.spyOn(projectState, 'applyProjectManagement').mockResolvedValue({ kind: 'blocked', reason: 'Reached state manager.' });
    const result = await f.apply();
    expect(prepare).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringMatching(/hv_plan/i) }] } } });
  });
});
