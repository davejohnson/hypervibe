import { azureEnvironmentSpend } from '../../adapters/providers/azure/azure-environment-spend.js';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { awsBudgetAccountScope, awsBudgetSpend } from '../../adapters/providers/aws/aws-environment-spend.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { fullEnvironmentInput } from '../../adapters/providers/azure/tofu/__tests__/azure-fixtures.js';

import { describe, expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { estimateMonthlyCost } from '../launch.js';
import { continuousWorkerWarnings } from '../environment-costs.js';
import { cloudEngineFor } from '../cloud-engines.js';

describe('the cost an owner reviews before launch', () => {
  it('uses the selected shared server capacity in the estimate', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'sample',
      databaseServers: { aws: { minCapacity: 1, maxCapacity: 4 }, azure: { skuName: 'B_Standard_B2ms', storageMb: 65536 } },
      environments: { dev: { hosting: { provider: 'aws' }, database: {} }, test: { hosting: { provider: 'azure' }, database: {} }, worker: { hosting: { provider: 'azure' } } } });
    const aurora = cloudEngineFor(spec, 'dev')!.costReview(spec.environments.dev!, 'dev', spec).items.find(line => line.item.includes('Aurora'));
    expect(aurora).toMatchObject({ item: expect.stringContaining('1–4'), estimate: expect.stringContaining('even when idle') });
    spec.databaseServers!.aws = { minCapacity: 0, maxCapacity: 2, pauseAfterSeconds: 900 };
    expect(cloudEngineFor(spec, 'dev')!.costReview(spec.environments.dev!, 'dev', spec).items)
      .toContainEqual(expect.objectContaining({ item: expect.stringMatching(/900 seconds/) }));
    const postgres = cloudEngineFor(spec, 'worker')!.costReview(spec.environments.worker!, 'worker', spec).items.find(line => line.item.includes('Postgres'));
    expect(postgres?.item).toContain('B_Standard_B2ms, 64 GiB');
    expect(postgres).not.toHaveProperty('sharedMonthlyUsd');
  });

  it('prices an always-on web instance separately from scale-to-zero web and scheduled jobs', () => {
    const environment = projectSpecSchema.parse({ version: 1, project: 'sample', environments: { production: {
      hosting: { provider: 'cloudrun' }, services: { web: { alwaysOn: true, cpu: '2', memory: '2Gi' }, public: {},
        cron: { workloadKind: 'cron', cronSchedule: '0 1 * * *', startCommand: 'true' } },
    } } }).environments.production!;
    const estimate = estimateMonthlyCost(environment);
    expect(estimate.find(line => line.item.includes('web (always on'))?.estimate).toMatch(/about \$105 per month/);
    expect(estimate.find(line => line.item.includes('scale to zero'))?.item).toContain('1 ');
    expect(estimate.find(line => line.item.includes('scheduled job'))?.item).toContain('1 ');
  });

  it('prices GCP worker pools using Tier 1 worker-pool rates rather than web-service rates', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'sample', environments: {
      prod: {
        hosting: { provider: 'cloudrun' },
        services: {
          fixed: { workloadKind: 'worker', mode: 'continuous' },
          polled: { workloadKind: 'worker', mode: 'on-demand', onDemand: { pendingWorkQuery: 'SELECT count(*) FROM jobs' } },
        },
        database: {},
      },
    } });
    const lines = estimateMonthlyCost(spec.environments.prod!);
    expect(lines.find(line => line.item.startsWith('Worker fixed'))).toMatchObject({
      fixedMonthlyUsd: 31,
      estimate: 'about $31 per month',
    });
    expect(lines.find(line => line.item.startsWith('Worker polled'))).toMatchObject({
      fixedMonthlyUsd: 2,
      estimate: 'about $2 per month for the checks, plus about $0.04 per hour while working',
    });
  });

  it('warns about continuous worker monthly cost across GCP, AWS and Azure, with non-prod guidance', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'sample', environments: {
      gcpStaging: {
        production: false,
        hosting: { provider: 'cloudrun' },
        services: {
          legacy: { workloadKind: 'worker' },
          explicit: { workloadKind: 'worker', mode: 'continuous' },
          paused: { workloadKind: 'worker', workerPaused: true },
        },
      },
      awsStaging: {
        production: false,
        hosting: { provider: 'aws' },
        services: { worker: { workloadKind: 'worker', mode: 'continuous' } },
      },
      azureStaging: {
        production: false,
        hosting: { provider: 'azure' },
        services: { worker: { workloadKind: 'worker', mode: 'continuous' } },
      },
      gcpProd: {
        production: true,
        hosting: { provider: 'cloudrun' },
        services: { worker: { workloadKind: 'worker', mode: 'continuous' } },
      },
      railway: {
        hosting: { provider: 'railway' },
        services: { worker: { workloadKind: 'worker' } },
      },
    } });
    const gcpWarnings = continuousWorkerWarnings(spec.environments.gcpStaging!);
    expect(gcpWarnings).toHaveLength(2);
    expect(gcpWarnings[0]).toContain('Worker legacy runs continuously: about $31 per month');
    expect(gcpWarnings[0]).toContain('non-production environment');
    expect(gcpWarnings[0]).toContain('Set mode to "continuous"');
    expect(gcpWarnings[1]).toContain('Worker explicit runs continuously: about $31 per month');
    expect(gcpWarnings[1]).toContain('non-production environment');
    expect(gcpWarnings[1]).not.toContain('Set mode to "continuous"');

    const awsWarnings = continuousWorkerWarnings(spec.environments.awsStaging!);
    expect(awsWarnings).toEqual([expect.stringContaining('about $13 per month')]);
    expect(awsWarnings[0]).toContain('non-production environment');

    const azureWarnings = continuousWorkerWarnings(spec.environments.azureStaging!);
    expect(azureWarnings).toEqual([expect.stringContaining('Container Apps replica')]);
    expect(azureWarnings[0]).toContain('non-production environment');
    expect(azureWarnings[0]).not.toContain('pause');

    const prodWarnings = continuousWorkerWarnings(spec.environments.gcpProd!);
    expect(prodWarnings).toEqual([expect.stringContaining('about $31 per month')]);
    expect(prodWarnings[0]).not.toContain('non-production');

    expect(continuousWorkerWarnings(spec.environments.railway!)).toEqual([]);
  });
});

const spendWarning = { monthlyAmount: 25, ownerEmail: 'owner@example.org' };
const environmentId = 'ENV01';
const aws = { accountId: '123456789012', region: 'us-east-1', environmentId, prefix: 'hv-project-dev', parameterPath: '/hypervibe/env01/' };
const gcp = { projectId: 'demo-project', region: 'us-central1', environmentId, services: [] };

describe('opt-in native monthly warnings', () => {
  const configs = [
    [buildCloudRunConfiguration({ ...gcp, retireSpendWarning: true }), buildCloudRunConfiguration({ ...gcp, spendWarning }), 'google_billing_budget'],
    [buildAwsConfiguration({ ...aws, retireSpendWarning: true }), buildAwsConfiguration({ ...aws, spendWarning }), 'aws_budgets_budget'],
    [buildAzureEnvironmentConfiguration({ ...fullEnvironmentInput, retireSpendWarning: true }), buildAzureEnvironmentConfiguration({ ...fullEnvironmentInput, environmentId, spendWarning }), 'azurerm_consumption_budget_resource_group'],
  ] as const;
  it.each(configs)('requires reviewed creation and removal of each native budget', (before, after, type) => {
    expect(before.files['budget.tf.json']).toBeUndefined();
    expect(before.resources[type + '.environment']).toMatchObject({ requiresConfirm: true });
    expect(after.resources[type + '.environment']).toMatchObject({ actionId: 'billing:monthly-warning', requiresConfirm: true,
      name: expect.stringContaining('owner@example.org') });
    const file = after.files['budget.tf.json'] as { resource: Record<string, unknown> };
    expect(file.resource[type]).toBeDefined();
    expect(JSON.stringify(file)).toContain('owner@example.org');
    expect(JSON.stringify(file)).toContain('hv-environment');
    expect(JSON.stringify(file)).toContain('env01');
    expect(JSON.stringify(file)).toContain('25');
  });
});

describe('environment-attributed provider billing', () => {
  const now = new Date('2026-04-12T12:00:00Z');
  const budget = { BudgetName: 'hv-budget-hv-project-dev-env01', BudgetType: 'COST' as const, TimeUnit: 'MONTHLY' as const,
    CostFilters: { TagKeyValue: ['user:hv-environment$env01'] }, TimePeriod: { Start: new Date('2026-01-01Z') },
    CalculatedSpend: { ActualSpend: { Amount: '12.45', Unit: 'USD' }, ForecastedSpend: { Amount: '41.55', Unit: 'USD' } } };
  it('reads the reported AWS amount and forecast but never invents a reporting date or service breakdown', () => {
    expect(awsBudgetSpend(budget, aws.prefix, environmentId, aws.accountId, 'standalone', now)).toMatchObject({ state: 'reported', currency: 'USD', monthToDate: 12.45,
      projectedTotal: 41.55, through: 'unknown', biggestChange: 'unknown' });
    expect(awsBudgetSpend(budget, aws.prefix, environmentId, aws.accountId, 'payer', now).state).toBe('unknown');
    expect(awsBudgetSpend({ ...budget, BillingViewArn: 'arn:aws:billing::123456789012:billingview/custom' }, aws.prefix, environmentId, aws.accountId, 'member', now).state).toBe('unknown');
    const payerBudget = { ...budget, CostFilters: { ...budget.CostFilters, LinkedAccount: [aws.accountId] } };
    expect(awsBudgetSpend(payerBudget, aws.prefix, environmentId, aws.accountId, 'payer', now).state).toBe('reported');
    const payerConfig = buildAwsConfiguration({ ...aws, spendWarning, payerBudget: true });
    expect(JSON.stringify(payerConfig.files['budget.tf.json'])).toContain('LinkedAccount');
    for (const other of [{ ...budget, CostFilters: {} }, { ...budget, BudgetName: 'another' },
      { ...budget, CalculatedSpend: { ActualSpend: { Amount: '0', Unit: 'USD' } } }]) expect(awsBudgetSpend(other, aws.prefix, environmentId, aws.accountId, 'standalone', now).state).toBe('unknown');
  });

  it('distinguishes a payer, member, standalone account and denied membership read', async () => {
    const inactive = Object.assign(new Error(), { name: 'AWSOrganizationsNotInUseException' });
    const denied = Object.assign(new Error(), { name: 'AccessDeniedException' });
    const send = vi.spyOn(OrganizationsClient.prototype, 'send')
      .mockImplementationOnce(async () => ({ Organization: { MasterAccountId: aws.accountId } }))
      .mockImplementationOnce(async () => ({ Organization: { MasterAccountId: '222233334444' } }))
      .mockRejectedValueOnce(inactive).mockRejectedValueOnce(denied);
    try {
      const credentials = { accessKeyId: 'example', secretAccessKey: 'synthetic', sessionToken: 'temporary' };
      for (const result of ['payer', 'member', 'standalone', 'unknown']) {
        await expect(awsBudgetAccountScope(aws.accountId, credentials)).resolves.toBe(result);
      }
    } finally { send.mockRestore(); }
  });
  const access = { tenantId: 'tenant', subscriptionId: 'sub', resourceGroup: 'project', clientId: 'client', clientSecret: 'temporary-test-value' };
  const rows = [[20, 20260301, 'Compute', 'EUR'], [5, 20260310, 'Storage', 'EUR'], [25, 20260401, 'Storage', 'EUR'], [8, 20260410, 'Compute', 'EUR']];
  async function read(charges: unknown[][], properties: Record<string, unknown> = {}) {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ access_token: 'test' }))
      .mockResolvedValueOnce(Response.json({ properties: { rows: charges, columns: ['PreTaxCost','UsageDate','ServiceName','Currency'].map(name => ({ name })), ...properties } }));
    const result = await azureEnvironmentSpend(access, environmentId, now, request);
    expect(request.mock.calls[1]![0]).toContain('/subscriptions/sub/resourceGroups/project/providers/Microsoft.CostManagement/query');
    expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toMatchObject({ type: 'ActualCost',
      dataset: { filter: { tags: { name: 'hv-environment', values: ['env01'] } } } });
    return result;
  }
  it('uses latest reported usage, the actual currency and matched days for the largest change', async () => {
    await expect(read(rows)).resolves.toMatchObject({ monthToDate: 33, through: '2026-04-10', projectedTotal: 99, currency: 'EUR',
      biggestChange: { service: 'Storage', amount: 20, comparison: expect.stringContaining('2026-03-10') } });
  });
  it('collects paginated Azure costs only from the bound resource group', async () => {
    const url = 'https://management.azure.com/subscriptions/sub/resourceGroups/project/providers/Microsoft.CostManagement/query';
    const nextLink = url + '?api-version=2025-03-01&$skiptoken=page2';
    const columns = ['PreTaxCost','UsageDate','ServiceName','Currency'].map(name => ({ name }));
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(Response.json({ properties: { rows: rows.slice(0, 2), columns, nextLink } }))
      .mockResolvedValueOnce(Response.json({ properties: { rows: rows.slice(2), columns } }));
    await expect(azureEnvironmentSpend(access, environmentId, now, request)).resolves.toMatchObject({ monthToDate: 33 });
    expect(new URL(String(request.mock.calls[2]![0])).searchParams.get('$skiptoken')).toBe('page2');
  });
  it('keeps empty, partial, invalid and mixed-currency reports unknown', async () => {
    for (const charges of [[], [...rows, [9, 20260411, 'db', 'USD']], [...rows, [8, 20260432, 'db', 'EUR']]]) {
      expect((await read(charges)).state).toBe('unknown');
    }
    expect((await read(rows, { nextLink: 'https://example.org/another-page' })).state).toBe('unknown');
  });
});
