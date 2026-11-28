import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import * as engine from '../infrastructure-engine.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-engine-plan-routing-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in command routing tests'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: 'aws' | 'cloudrun' | 'railway') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'engine-plan-routing', defaultPlatform: provider });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider }, services: { web: {} } },
  } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const infrastructure = vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['INFRASTRUCTURE_REACHED'] });
  const teardown = vi.spyOn(awsEngine, 'planAwsTeardown').mockResolvedValue({ blocked: ['AWS_TEARDOWN_REACHED'] });
  const scoped = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ error: 'SCOPED_PLANNER_REACHED' } as never);
  return { ctx, project, spec, commands, infrastructure, teardown, scoped };
}

// Contracts: GCP selects its engine automatically (ARCHITECTURE.md); AWS teardown
// includes optional final-snapshot deletion, including after spec removal
// (docs/opentofu-engine-aws.md). Terminal planners are replaced to forbid writes;
// the public command validation, persisted spec selection and dispatch stay real.
describe('engine hv_plan command boundaries', () => {
  it('shows the zero-traffic estimate in plans and an unknown billing result when AWS has no environment binding', async () => {
    const f = fixture('aws');
    f.infrastructure.mockResolvedValue({ planRunId: 'review', environmentName: 'staging', specRevision: 1, actions: [], confirmActions: [], warnings: [] });
    const plan = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging' });
    expect(plan).toMatchObject({ ok: true, data: { costReview: { assumptions: expect.stringContaining('Zero incoming requests'), modeledFixedCostsUsd: 15,
      modeledSharedCostsUsd: 25, total: 'unknown' } } });
    const status = await f.commands.execute('hv_status', { project: f.project.name, env: 'staging' });
    expect(status).toMatchObject({ ok: true, data: { spend: { state: 'unknown' } } });
  });

  it.each(['pending', 'response lost', 'rejected'] as const)('previews without billing and reconciles a %s Google export query in status', async outcome => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-12T12:00:00Z'));
    try {
      const f = fixture('cloudrun');
      const projectId = 'demo-project', account = 'AABBCC-DDEEFF-112233';
      const tableId = 'gcp_billing_export_v1_AABBCC_DDEEFF_112233';
      const source = { table: 'billing-export.charges.' + tableId, maximumBytesBilled: 50 * 1024 ** 2 };
      const env = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging', platformBindings: { provider: 'cloudrun', projectId, environmentId: 'us-central1' } });
      new ProjectSpecRepository().insert(f.project.id, 2, { ...f.spec, environments: { staging: { ...f.spec.environments.staging!, billingExport: source } } });
      vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({ environment: env, gcpProjectId: projectId, adapter: { engineAccessToken: async () => 'test-token' } } as never);
      vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
      let inserted: { jobReference: { jobId: string }; configuration: { query: unknown } } | undefined;
      let charged = 0, dryRuns = 0, resultReads = 0;
      const wire = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/billingInfo')) return Response.json({ name: 'projects/demo-project/billingInfo', projectId, billingEnabled: true, billingAccountName: 'billingAccounts/' + account });
        if (url.includes('/datasets/charges/tables/')) return Response.json({ tableReference: { projectId: 'billing-export', datasetId: 'charges', tableId }, type: 'TABLE', location: 'US', creationTime: '100' });
        if (url.includes('/queries/')) {
          resultReads++;
          return Response.json({ jobComplete: true, jobReference: inserted!.jobReference, totalRows: '4', schema: { fields: ['day','service','currency','amount'].map(name => ({ name })) },
            rows: [['2026-03-01','Compute','CAD','20'],['2026-03-10','Storage','CAD','5'],['2026-04-01','Storage','CAD','25'],['2026-04-10','Compute','CAD','8']]
              .map(row => ({ f: row.map(v => ({ v })) })) });
        }
        if (url.includes('/jobs/')) return inserted ? Response.json({ ...inserted, status: { state: 'DONE' } }) : Response.json({ error: { errors: [{ reason: 'notFound' }] } }, { status: 404 });
        if (url.endsWith('/jobs') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          expect(body.configuration.query).toMatchObject({ useLegacySql: false, maximumBytesBilled: String(source.maximumBytesBilled),
            query: expect.stringContaining("label.key = 'hv-environment'"), queryParameters: expect.arrayContaining([
              { name: 'project', parameterType: { type: 'STRING' }, parameterValue: { value: projectId } },
              { name: 'environment', parameterType: { type: 'STRING' }, parameterValue: { value: env.id.toLowerCase() } }]) });
          if (body.configuration.dryRun === true) { dryRuns++; return Response.json({ statistics: { totalBytesProcessed: '12000000' } }); }
          if (outcome === 'rejected') return Response.json({ error: { code: 403 } }, { status: 403 });
          charged++; inserted = body;
          if (outcome === 'response lost') throw new Error('The submitted job response was lost');
          return Response.json({ ...body, status: { state: 'RUNNING' } });
        }
        throw new Error('Unexpected billing request');
      });
      vi.stubGlobal('fetch', wire);
      const inputs = { project: f.project.name, env: 'staging' };
      const plan = await f.commands.execute('hv_plan', { ...inputs, scope: 'spend' });
      expect(plan).toMatchObject({ ok: true, data: { scope: 'spend' } });
      const { planId, confirmActions } = plan.data as { planId: string; confirmActions: string[] };
      expect([dryRuns, charged]).toEqual([1, 0]);
      await f.commands.execute('hv_apply', { project: f.project.name, planId, confirmActions: [] });
      expect(charged).toBe(0);
      await f.commands.execute('hv_apply', { project: f.project.name, planId, confirmActions });
      if (outcome === 'rejected') {
        expect([charged, resultReads]).toEqual([0, 0]);
        const status = await f.commands.execute('hv_status', inputs);
        expect(status).toMatchObject({ data: { spend: { state: 'unknown' } } });
        return;
      }
      expect([charged, resultReads]).toEqual([1, 0]);
      await f.commands.execute('hv_apply', { project: f.project.name, planId, confirmActions });
      const status = await f.commands.execute('hv_status', inputs);
      expect(status).toMatchObject({ data: { spend: { state: 'reported', through: '2026-04-10', monthToDate: 33, currency: 'CAD', projectedTotal: 99,
        biggestChange: { service: 'Storage', amount: 20 } } } });
      expect([dryRuns, charged, resultReads]).toEqual([1, 1, 1]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['complete', 'lost', 'rejected', 'capped'] as const)('only charges for approved Cost Explorer requests and handles a %s result', async outcome => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-12T12:00:00Z'));
    try {
      const f = fixture('aws');
      const accountId = '123456789012';
      const environment = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging',
        platformBindings: { provider: 'aws', projectId: accountId, environmentId: 'us-east-1' } });
      vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockImplementation(async () => ({
        environment: f.ctx.repos.environments.findById(environment.id), connection: { accountId, region: 'us-east-1' }, credentials: {},
      }) as never);
      const paid = vi.spyOn(CostExplorerClient.prototype, 'send').mockImplementation(async command => {
        const input = command.input as { NextPageToken?: string };
        expect(input).toMatchObject({ TimePeriod: { Start: '2026-03-01', End: '2026-04-12' },
          Filter: { And: [{ Tags: { Key: 'hv-environment', Values: [environment.id.toLowerCase()] } },
            { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [accountId] } }] }, GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }] });
        if (outcome === 'rejected') throw Object.assign(new Error('Denied'), { name: 'AccessDeniedException' });
        if (outcome === 'lost') throw new Error('Lost the response to the submitted request');
        const row = (Start: string, amount: string) => ({ TimePeriod: { Start }, Groups: [{ Keys: ['Storage'], Metrics: { UnblendedCost: { Amount: amount, Unit: 'USD' } } }] });
        return { GroupDefinitions: [{ Key: 'SERVICE', Type: 'DIMENSION' }],
          ResultsByTime: input.NextPageToken ? [row('2026-04-10', '30')] : [row('2026-03-10', '15')],
          NextPageToken: outcome === 'capped' || !input.NextPageToken ? 'page-' + paid.mock.calls.length : undefined };
      });
      const inputs = { project: f.project.name, env: 'staging' };
      const plan = await f.commands.execute('hv_plan', { ...inputs, scope: 'spend' });
      expect(plan).toMatchObject({ ok: true, data: { actions: [{ change: expect.stringContaining('USD 0.04 maximum') }] } });
      const { planId, confirmActions } = plan.data as { planId: string; confirmActions: string[] };
      await f.commands.execute('hv_apply', { project: f.project.name, planId });
      expect(paid).not.toHaveBeenCalled();
      await f.commands.execute('hv_apply', { project: f.project.name, planId, confirmActions });
      await f.commands.execute('hv_apply', { project: f.project.name, planId, confirmActions });
      if (outcome === 'complete' || outcome === 'capped') {
        const status = await f.commands.execute('hv_status', inputs);
        const spend = outcome === 'complete' ? { state: 'reported', monthToDate: 30, through: '2026-04-10', projectedTotal: 90,
          biggestChange: { service: 'Storage', amount: 15 } } : { state: 'unknown', reason: expect.stringContaining('partial') };
        expect(status).toMatchObject({ data: { spend } });
      }
      expect(paid).toHaveBeenCalledTimes(outcome === 'complete' ? 2 : outcome === 'capped' ? 4 : 1);
    } finally { vi.useRealTimers(); }
  });

  it.each([undefined, false, true])('reaches AWS teardown with deleteFinalSnapshot=%s', async deleteFinalSnapshot => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown',
      ...(deleteFinalSnapshot !== undefined ? { deleteFinalSnapshot } : {}) });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['AWS_TEARDOWN_REACHED'] } } });
    expect(f.teardown).toHaveBeenCalledExactlyOnceWith(f.ctx, {
      project: expect.objectContaining({ id: f.project.id }), spec: f.spec, specRevision: 1, environmentName: 'staging',
      ...(deleteFinalSnapshot ? { deleteFinalSnapshot } : {}),
    });
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps final snapshot cleanup reachable after the AWS environment leaves the spec', async () => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'removed-environment',
      scope: 'teardown', deleteFinalSnapshot: true });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['AWS_TEARDOWN_REACHED'] } } });
    expect(f.teardown).toHaveBeenCalledWith(f.ctx, expect.objectContaining({ environmentName: 'removed-environment', deleteFinalSnapshot: true }));
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it('keeps AWS explicit infrastructure dispatch available', async () => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'infrastructure' });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['INFRASTRUCTURE_REACHED'] } } });
    expect(f.infrastructure).toHaveBeenCalledOnce();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  // Contract: unsupported desired state fails explicitly before any effect
  // (ARCHITECTURE.md, Provider Boundary). The real engine planner runs; only the
  // network is forbidden, so a missing admission check would surface as a
  // connection blocker instead of naming the field.
  it.each([
    ['backups', { backups: { mode: 'daily' } }],
    ['email', { email: { enabled: true } }],
    ['webhooks', { webhooks: { twilio: { vendor: 'twilio', service: 'web', path: '/webhooks/twilio' } } }],
    ['deploy.promoteFrom', { deploy: { strategy: 'branch', trigger: 'ci', autoDeploy: false, promoteFrom: 'source' } }],
    ['database.seedCommand', { database: { engine: 'postgres', provider: 'rds', seedCommand: 'npm run seed' } }],
  ] as const)('blocks AWS infrastructure planning that declares unsupported %s', async (field, extra) => {
    const f = fixture('aws');
    f.infrastructure.mockRestore();
    // The unsupported field is set on the parsed spec: admission, not schema shape, is under test.
    const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
      testing: { hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: {} } },
      source: { hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci' } },
    } });
    Object.assign(spec.environments.testing!, extra);
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'testing', scope: 'infrastructure' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(`${field} is not yet`);
    expect(fetch).not.toHaveBeenCalled();
  });

  // Contract: the engine is not a setting (ARCHITECTURE.md, Provider Scope). An AWS
  // or Azure environment with no engine flag is accepted and plans through OpenTofu.
  it.each(['aws', 'azure'] as const)('accepts %s hosting with no engine flag and routes default planning to the engine', async (provider) => {
    const f = fixture('aws');
    const spec = { version: 1, project: f.project.name, environments: { cloud: { hosting: { provider }, services: { web: {} } } } };
    const saved = await f.commands.execute('hv_spec', { project: f.project.name, spec }) as { ok: boolean; error?: { message?: string } };
    expect(saved.error?.message ?? '').not.toContain('Unknown hosting provider');
    expect(saved.ok).toBe(true);
    for (const scope of [undefined, 'full', 'infrastructure'] as const) {
      f.infrastructure.mockClear();
      const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'cloud', ...(scope ? { scope } : {}) });
      expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['INFRASTRUCTURE_REACHED'] } } });
      expect(f.infrastructure).toHaveBeenCalledOnce();
    }
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it('reports explicitly requested AWS backup coverage without creating a mutation plan', async () => {
    const f = fixture('aws');
    const environment = f.spec.environments.staging!;
    const spec = { ...f.spec, environments: { staging: { ...environment, backups: { mode: 'daily' } } } };
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'backups' });
    expect(result).toMatchObject({ ok: true, data: { mode: 'observation', scope: 'backups',
      backupCoverage: { policy: { mode: 'daily', source: 'explicit' }, resources: [] } } });
    expect(result.data).not.toHaveProperty('planId');
    expect(f.scoped).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
  });

  it('reaches Google Cloud teardown, and no other planner', async () => {
    const f = fixture('cloudrun');
    const gcpTeardown = vi.spyOn(engine, 'planGcpTeardown').mockResolvedValue({ blocked: ['GCP_TEARDOWN_REACHED'] });
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    expect(JSON.stringify(result)).toContain('GCP_TEARDOWN_REACHED');
    expect(gcpTeardown).toHaveBeenCalledExactlyOnceWith(f.ctx, expect.objectContaining({ environmentName: 'staging' }));
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each(['railway'] as const)('rejects teardown of %s before any planner', async provider => {
    const f = fixture(provider);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    expect(result.ok).toBe(false);
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each([
    ['cloudrun', undefined], ['cloudrun', 'full'], ['cloudrun', 'credentials'],
    ['aws', 'full'], ['aws', 'infrastructure'], ['aws', 'credentials'],
    ['railway', undefined], ['railway', 'backups'],
  ] as const)('rejects teardown-only inputs for %s scope=%s', async (provider, scope) => {
    const f = fixture(provider);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging',
      ...(scope ? { scope } : {}), deleteFinalSnapshot: false });
    expect(result).toMatchObject({ ok: false, error: { message: 'deleteFinalSnapshot applies to scope="teardown" only.' } });
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each([
    { services: [] }, { envVars: {} }, { envFile: '' }, { includeEnvFile: false },
    { secretRefs: {} }, { credential: 'database-login' }, { intent: 'rotate' },
  ])('rejects deploy/credential inputs on AWS teardown: %j', async input => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown', ...input });
    expect(result.ok).toBe(false);
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });
});
