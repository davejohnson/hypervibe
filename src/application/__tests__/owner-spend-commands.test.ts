import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import * as engine from '../infrastructure-engine.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-owner-spend-'));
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

function fixture(provider: 'aws' | 'cloudrun') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'owner-spend', defaultPlatform: provider });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider }, services: { web: {} } },
  } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const infrastructure = vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['INFRASTRUCTURE_REACHED'] });
  return { ctx, project, spec, commands, infrastructure };
}

describe('owner spending across the public command boundary', () => {
  it('shows the zero-traffic estimate in plans and an unknown billing result when AWS has no environment binding', async () => {
    const f = fixture('aws');
    f.infrastructure.mockResolvedValue({ planRunId: 'review', environmentName: 'staging', specRevision: 1, actions: [], confirmActions: [], warnings: [] });
    const plan = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging' });
    expect(plan).toMatchObject({ ok: true, data: { costReview: { assumptions: expect.stringContaining('Zero incoming requests'), modeledFixedCostsUsd: 15,
      modeledSharedCostsUsd: 25, total: 'unknown' } } });
    const status = await f.commands.execute('hv_status', { project: f.project.name, env: 'staging' });
    expect(status).toMatchObject({ ok: true, data: { spend: { state: 'unknown' } } });
  });

  it('only retires a monthly warning if that named environment requested it on the same cloud', () => {
    const f = fixture('aws');
    const specs = new ProjectSpecRepository();
    expect(specs.hadSpendWarning(f.project.id, 'staging', 'aws')).toBe(false);
    specs.insert(f.project.id, 2, { ...f.spec, environments: { staging: { ...f.spec.environments.staging!,
      spendWarning: { monthlyAmount: 25, ownerEmail: 'owner@example.org' } } } });
    specs.insert(f.project.id, 3, f.spec);
    expect(specs.hadSpendWarning(f.project.id, 'staging', 'aws')).toBe(true);
    expect(specs.hadSpendWarning(f.project.id, 'production', 'aws')).toBe(false);
    expect(specs.hadSpendWarning(f.project.id, 'staging', 'azure')).toBe(false);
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
          expect(body.configuration.reservation).toBe('none');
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
});
