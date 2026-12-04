import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { getDb, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as native from '../../adapters/providers/aws/aws-engine.client.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import * as backend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import * as operator from '../aws-project-operator.js';
import * as spend from '../../adapters/providers/aws/aws-environment-spend.js';
import * as shared from '../engine-shared.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import { createCommandContext } from '../context.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-teardown-scope-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const refusal = 'could not verify the budget account scope';

async function arrange() {
  const accountId = '111122223333', region = 'us-west-2';
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'warned-app', defaultPlatform: 'aws' });
  ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { kind: 'opentofu' } } });
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({ accountId, region,
    roleArn: `arn:aws:iam::${accountId}:role/hypervibe/hypervibe-deploy`, accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: {}, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  vi.spyOn(spend, 'awsBudgetAccountScope').mockResolvedValue('unknown');
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan: vi.fn(async () => ({ ok: true, blockers: [], actions: [] })) } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
    services: {}, spendWarning: SPEND } } });
  return { ctx, project, spec };
}
const SPEND = { monthlyAmount: 50, ownerEmail: 'owner@example.com' };

it('still refuses an ordinary plan when the account\'s place in the organization cannot be read', async () => {
  const { ctx, project, spec } = await arrange();
  expect(await awsEngine.planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' })).toEqual({ blocked: [expect.stringContaining(refusal)] });
});

it('does not hold the removal of an environment on that read', async () => {
  const { ctx, project, spec } = await arrange();
  const result = await awsEngine.planAwsTeardown(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  expect(JSON.stringify(result)).not.toContain(refusal);
});

function mockTeardownBucket() {
  const keys = new Set<string>();
  const response = { failWrite: false, read: 'complete', loseWrite: false, loseDelete: false };
  const s3 = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    expect(command.input).toMatchObject({ ExpectedBucketOwner: '111122223333' });
    if (command instanceof PutObjectCommand) {
      const key = command.input.Key!;
      expect(command.input.IfNoneMatch).toBe('*');
      if (keys.has(key)) throw Object.assign(new Error(), { name: 'PreconditionFailed' });
      if (response.failWrite && keys.size === 1) throw Object.assign(new Error(), { name: 'AccessDenied' });
      keys.add(key);
      if (response.loseWrite) throw new Error('Response lost after S3 saved the record.');
      return {};
    }
    if (command instanceof ListObjectsV2Command) {
      if (response.read === 'incomplete') return {};
      if (response.read === 'denied') throw Object.assign(new Error(), { name: 'AccessDenied' });
      return { IsTruncated: false, Contents: [...keys].filter(key => key.startsWith(command.input.Prefix!)).map(Key => ({ Key })) };
    }
    if (command instanceof DeleteObjectsCommand) {
      for (const { Key } of command.input.Delete!.Objects!) keys.delete(Key!);
      if (response.loseDelete) throw new Error('Response lost after S3 cleared the records.');
      return {};
    }
    throw new Error('Unexpected S3 request');
  });
  return { keys, s3, response };
}

it.each(['current', 'older', 'teammate'])('a retry checks job schedules and worker workflows after a %s client dispatched deletion', async client => {
  const setup = await arrange();
  let ctx = setup.ctx;
  const project = setup.project;
  const { keys, s3, response } = mockTeardownBucket();
  const secondComputer = path.join(directory, 'teammate.db');
  if (client === 'teammate') {
    const repository = 'example/warned-app', account = '111122223333', region = 'us-west-2';
    project.gitRemoteUrl = 'https://github.com/' + repository;
    const environment = ctx.repos.environments.findByProjectAndName(project.id, 'testing')!;
    ctx.repos.environments.updatePlatformBindings(environment.id, { projectState: {
      version: 1, stage: 'active', repository, project: project.id, environment: environment.id,
      store: { provider: 'aws', region, account, bucket: operator.awsProjectStateBucket(repository, project.name, account, region),
        key: `arn:aws:kms:${region}:${account}:key/01234567-89ab-4def-8123-456789abcdef` },
      partitions: [{ environmentId: environment.id, partition: 'environment', lineage: '01234567-89ab-4def-8123-456789abcdef' }],
    } });
    vi.spyOn(operator, 'awsProjectOperatorAuthentication').mockResolvedValue({ env: {}, redact: [] });
    await getDb().backup(secondComputer);
  }
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws' } } } });
  const params = { project, spec, specRevision: 1, environmentName: 'testing' };
  const target = await awsEngine.resolveAwsEngineContext(ctx, project, 'testing', spec);
  if ('blocked' in target) throw new Error(target.blocked);
  const { accountId, region } = target.connection;
  const schedule = `arn:aws:scheduler:${region}:${accountId}:schedule/default/${target.prefix}-`;
  const machine = `arn:aws:states:${region}:${accountId}:stateMachine:${target.prefix}-worker-waker`;
  const ids = [schedule + 'daily', schedule + 'worker-waker', schedule + 'worker-waker-next', machine];
  const types = ['aws_scheduler_schedule', 'aws_scheduler_schedule', 'aws_scheduler_schedule', 'aws_sfn_state_machine'];
  const addresses = ['daily', 'worker_waker', 'worker_waker_next', 'worker_waker'].map((key, i) => types[i] + '.' + key);
  const rows = ids.map((arn, i) => ({ mode: 'managed', address: addresses[i], type: types[i], change: { actions: ['delete'], before: { arn } } }));
  let removedFromState = false;
  const plan = vi.fn(async (request: Parameters<OpenTofuEngine['plan']>[0]) => {
    if (request.state.environmentId !== target.environment.id || removedFromState) return { ok: true, blockers: [], actions: [] };
    expect(() => request.verifyPlannedChanges?.({ resource_changes: [{ ...rows[0], change: { actions: ['delete'], before: { arn: schedule.replace(accountId, '000000000000') + 'daily' } } }] }))
      .toThrow('reviewed AWS environment');
    expect(request.verifyPlannedChanges?.({ resource_changes: rows })).toBe(true);
    const segment = { engine: 'opentofu', id: 'opentofu:' + request.planId, planDigest: 'p', configurationDigest: 'c', engineVersion: '1.13.9', providerVersions: {} };
    return { ok: true, blockers: [], actions: [{
      id: 'service:worker', type: 'destroy', verified: true, resource: { kind: 'service', name: 'worker', provider: 'aws' },
      reason: 'Remove scheduled resources', metadata: { engineSegment: { ...segment, addresses } },
    }] };
  });
  let originalFileAvailable = true;
  const inspectReviewedPlan = vi.fn(async (request: { project: (shown: unknown) => string[] }) => originalFileAvailable
    ? { ok: true, value: request.project({ resource_changes: rows }) } : { ok: false, error: 'File unavailable' });
  vi.mocked(shared.openTofuEngine).mockResolvedValue({ plan, inspectReviewedPlan, apply: vi.fn(async () => {
    removedFromState = true;
    throw new Error('Interrupted after AWS accepted the request');
  }) } as never);
  const cleanup = vi.spyOn(native, 'removeLeftovers').mockResolvedValue({success: false, message: 'The worker workflow is still deleting.'});
  const forget = vi.spyOn(SpecStore.prototype, 'merge').mockReturnValue(undefined as never);
  const run = async () => {
    const review = await awsEngine.planAwsTeardown(ctx, params);
    if ('blocked' in review) throw new Error(review.blocked.join(' '));
    return awsEngine.applyAwsInfrastructureEngine(ctx, { ...params, planId: review.planRunId, confirmActions: review.confirmActions });
  };
  if (client === 'older') {
    const old = await awsEngine.planAwsTeardown(ctx, params);
    if ('blocked' in old) throw new Error(old.blocked.join(' '));
    const saved = ctx.repos.runs.findById(old.planRunId)!.plan as Record<string, unknown>;
    const { teardownResourceIds: _ids, ...engine } = saved.engine as Record<string, unknown>;
    ctx.repos.runs.updatePlan(old.planRunId, { ...saved, engine });
    const apply = ctx.repos.runs.reserveApply({ projectId: project.id, environmentId: target.environment.id, planRunId: old.planRunId,
      environmentName: params.environmentName, specRevision: 1 });
    if (!apply.reserved) throw new Error(apply.reason);
    removedFromState = true;
    ctx.repos.runs.updateStatus(apply.run.id, 'failed');
    const ci = { provider: 'aws', roleArn: 'recorded-release-role' };
    ctx.repos.environments.updatePlatformBindings(target.environment.id, { engineCi: ci });
    originalFileAvailable = false;
    expect(await run()).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('saved teardown plan') });
    expect(ctx.repos.environments.findById(target.environment.id)?.platformBindings.engineCi).toEqual(ci);
    originalFileAvailable = true;
  } else {
    if (client === 'teammate') {
      // An old approval did not include any S3 requests.
      const old = await awsEngine.planAwsTeardown(ctx, params);
      if ('blocked' in old) throw new Error(old.blocked.join(' '));
      const saved = ctx.repos.runs.findById(old.planRunId)!.plan as { actions: PlanAction[] };
      const cleanupAction = saved.actions.find(action => action.id === 'cleanup:leftovers')!;
      delete cleanupAction.metadata!.recordBucket;
      ctx.repos.runs.updatePlan(old.planRunId, saved);
      expect(await awsEngine.applyAwsInfrastructureEngine(ctx, { ...params, planId: old.planRunId, confirmActions: old.confirmActions }))
        .toMatchObject({ kind: 'blocked', reason: expect.stringContaining('shared record') });
      expect(s3).not.toHaveBeenCalled();
      response.failWrite = true;
      expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
      expect(removedFromState).toBe(false);
      expect(keys.size).toBe(1);
      response.failWrite = false;
      response.loseWrite = true;
      expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
      expect(removedFromState).toBe(false);
      response.loseWrite = false;
    }
    expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(removedFromState).toBe(true);
    if (client === 'teammate') {
      SqliteAdapter.resetInstance();
      SqliteAdapter.getInstance(secondComputer);
      ctx = createCommandContext();
      expect(ctx.repos.runs.findByEnvironmentId(target.environment.id)).toEqual([]);
      expect(new Set([...keys].map(key => decodeURIComponent(key.split('/').at(-1)!)))).toEqual(new Set(ids));
      for (response.read of ['denied', 'incomplete']) {
        expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
        expect(cleanup).not.toHaveBeenCalled();
      }
      response.read = 'complete';
    }
  }
  expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(cleanup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ accountId, teardownResourceIds: ids }));
  expect(inspectReviewedPlan).toHaveBeenCalledTimes(client === 'older' ? 2 : 0);
  expect(forget).not.toHaveBeenCalled();
  cleanup.mockResolvedValue({ success: true, message: 'AWS confirms removal.' });
  if (client === 'teammate') {
    response.loseDelete = true;
    expect(await run()).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(forget).not.toHaveBeenCalled();
    response.loseDelete = false;
  }
  expect(await run()).toMatchObject({ kind: 'executed', result: { success: true } });
  expect(forget).toHaveBeenCalledOnce();
  expect(keys.size).toBe(0);
  if (client !== 'teammate') expect(s3).not.toHaveBeenCalled();
  expect(ctx.repos.environments.findById(target.environment.id)?.platformBindings.engine).toEqual({});
});
