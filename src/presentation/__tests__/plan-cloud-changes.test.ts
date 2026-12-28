import { describe, expect, it } from 'vitest';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { buildAwsSharedConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureConfiguration, buildAzureSharedConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { fullEnvironmentInput, fullSharedInput } from '../../adapters/providers/azure/tofu/__tests__/azure-fixtures.js';
import { dedicatedDatabase } from '../../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { buildCloudRunConfiguration, secretEngineKey } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import { actionForReport } from '../../domain/plan/plan-report.js';
import { renderPlanReportHtml } from '../plan-report-html.js';
import { reviewDetail } from '../local-review.js';
import { describeCloudChanges } from '../plan-cloud-changes.js';

const components = (action: Parameters<typeof describeCloudChanges>[0]) => describeCloudChanges(action)?.components ?? [];

const database = dedicatedDatabase({
  projectId: 'sample-project', region: 'us-central1', workerLoginEmail: 'worker@sample-project.iam.gserviceaccount.com',
  database: { instanceName: 'sample-db', databaseName: 'sample', wireServices: true },
});
const databasePlan = { files: {}, resources: database.mappings };
const segment = { id: 'opentofu:example', engine: 'opentofu' as const, planDigest: 'plan', configurationDigest: 'config',
  engineVersion: '1.13.9', providerVersions: {} };

function reportActions(configuration: EngineConfiguration, provider: string,
  changes: Array<{ address: string; actions: string[]; before?: unknown; after?: unknown; importing?: unknown }>) {
  const resource_changes = changes.map(({ address, ...change }) => ({ address, type: address.split('.')[0], change }));
  const plan = translateEnginePlan({ configuration, provider, segment,
    parsed: parseEnginePlan(JSON.stringify({ resource_changes })) });
  expect(plan.blockers).toEqual([]);
  expect(plan.actions).toHaveLength(1);
  const native = plan.actions[0]!;
  const { metadata: _metadata, ...command } = native;
  return [actionForReport(native)!, actionForReport(command)!];
}

describe('cloud component changes in the plan review', () => {
  it.each([
    ['google_sql_user.worker_waker', database.resource.google_sql_user.worker_waker],
    ['google_sql_database.app', database.resource.google_sql_database.app],
  ] as const)('leaves physical deletion unresolved for %s when reports omit the deletion setting', (address, declaration) => {
    // Worker login declarations before 0771fcf7 used this same address without specifying a deletion policy.
    const { deletion_policy, ...implicit } = declaration as Record<string, unknown>;
    expect(deletion_policy).toBe('ABANDON');
    for (const actions of [['delete'], ['delete', 'create']]) {
      const reportsFor = (before: Record<string, unknown>) => reportActions(databasePlan, 'gcp', [
        { address: 'google_sql_database_instance.db', actions: ['no-op'] },
        { address, actions, before, after: actions.length === 1 ? null : { ...before, name: 'replacement' } },
      ]);
      const reports = reportsFor(implicit);
      expect(reportsFor({ ...implicit, deletion_policy: 'DELETE' })).toEqual(reports);
      expect(reportsFor({ ...implicit, deletion_policy: 'ABANDON' })).toEqual(reports);
      for (const report of reports) {
        expect(report).toMatchObject({ id: 'database:postgres', type: actions.length === 1 ? 'destroy' : 'replace', requiresConfirm: true });
        const warning = components(report).find(item => item.address === address)?.deletionWarning;
        if (!warning) throw new Error('Missing deletion warning for ' + address);
        const input = { planId: 'test', project: 'demo', scope: 'full', actions: [report], warnings: [], blocked: [] };
        const page = reviewDetail({ id: 'test', kind: 'plan', project: 'demo', title: 'Review', report: input,
          status: 'Awaiting approval', approval: { digest: 'example' }, details: [], aliases: [] }, '/', '/test', [], 'csrf');
        expect(page.split('<form ')[0]).toContain(warning);
        expect(renderPlanReportHtml(input).split('id="resource-map"')[0]).toContain(warning);
      }
    }
  });

  it('uses each component’s own operation when the group includes a removal and an update', () => {
    const reports = reportActions(databasePlan, 'gcp', [
      { address: 'google_sql_user.worker_waker', actions: ['delete'] },
      { address: 'google_sql_database_instance.db', actions: ['update'], before: { database_version: 'POSTGRES_16' }, after: { database_version: 'POSTGRES_17' } },
    ]);
    for (const report of reports) {
      expect(report.type).toBe('destroy');
      expect(components(report)).toMatchObject([
        { address: 'google_sql_user.worker_waker', operation: 'delete', deletionWarning: expect.any(String) },
        { address: 'google_sql_database_instance.db', operation: 'update', deletionWarning: undefined },
      ]);
    }
  });

  it('distinguishes replacing the database’s network settings from adopting an existing server', () => {
    const aws = buildAwsSharedConfiguration({ accountId: '111122223333', region: 'us-west-2', prefix: 'hv-sample',
      environmentId: 'shared-example', database: { engineVersion: '18.6', minCapacity: 0, maxCapacity: 2 } });
    const replaced = reportActions(aws, 'aws', [{ address: 'aws_db_subnet_group.postgres', actions: ['create', 'delete'] }]);
    for (const report of replaced) expect(components(report)).toMatchObject([{ operation: 'replace', address: 'aws_db_subnet_group.postgres' }]);

    const adopted = reportActions(databasePlan, 'gcp', [{ address: 'google_sql_database_instance.db',
      actions: ['no-op'], importing: { id: 'synthetic-existing-server' } }]);
    for (const report of adopted) {
      expect(report.type).toBe('update');
      expect(components(report)).toMatchObject([{ operation: 'adopt', address: 'google_sql_database_instance.db' }]);
    }
    const updated = reportActions(databasePlan, 'gcp', [{ address: 'google_sql_database_instance.db', actions: ['update'],
      before: { deletion_protection: false }, after: { deletion_protection: true }, importing: { id: 'synthetic-existing-server' } }]);
    for (const report of updated) expect(components(report)).toMatchObject([{ operation: 'adopt-update' }]);
  });

  it('reports the firewall change and accounts for a database component without a plain label', () => {
    const azure = buildAzureSharedConfiguration(fullSharedInput);
    const reports = reportActions(azure, 'azure', [
      { address: 'azurerm_postgresql_flexible_server_firewall_rule.public', actions: ['delete'] },
      { address: 'azurerm_private_dns_zone.postgres', actions: ['create'] },
    ]);
    for (const report of reports) {
      expect(report.type).toBe('replace');
      expect(components(report)).toMatchObject([
        { operation: 'delete', address: 'azurerm_postgresql_flexible_server_firewall_rule.public' },
        { operation: 'create', subject: undefined },
      ]);
    }
  });

  it('distinguishes removing an image-read permission from deleting the account the app runs as', () => {
    const azure = buildAzureConfiguration(fullEnvironmentInput);
    const reports = reportActions(azure, 'azure', [
      { address: 'azurerm_user_assigned_identity.runtime', actions: ['no-op'] },
      { address: 'azurerm_role_assignment.runtime_pull', actions: ['delete'] },
    ]);
    for (const report of reports) {
      expect(components(report)).toMatchObject([{ operation: 'delete', address: 'azurerm_role_assignment.runtime_pull' }]);
    }
  });

  it('describes a service moving to background workers using both sides of the replacement', () => {
    const gcp = buildCloudRunConfiguration({ projectId: 'sample-project', region: 'us-central1',
      services: [{ workload: 'worker', logicalName: 'orders-worker', resourceName: 'orders-worker', public: false,
        runtimeServiceAccountEmail: 'runtime@sample-project.iam.gserviceaccount.com',
        initialImage: 'us-docker.pkg.dev/sample-project/app/orders@sha256:' + 'a'.repeat(64) }] });
    const reports = reportActions(gcp, 'gcp', [
      { address: 'google_cloud_run_v2_service.orders_worker', actions: ['delete'] },
      { address: 'google_cloud_run_v2_worker_pool.orders_worker', actions: ['create'] },
    ]);
    for (const report of reports) {
      expect(report.type).toBe('replace');
      expect(components(report)).toMatchObject([
        { operation: 'delete', address: 'google_cloud_run_v2_service.orders_worker' },
        { operation: 'create', address: 'google_cloud_run_v2_worker_pool.orders_worker' },
      ]);
    }
  });

  it('explains the secret read grant only for the reviewed secret and its own generated address', () => {
    const name = 'sample-token';
    const address = 'google_secret_manager_secret_iam_member.' + secretEngineKey(name);
    const runtime = 'runtime@sample-project.iam.gserviceaccount.com';
    const gcp = buildCloudRunConfiguration({ projectId: 'sample-project', region: 'us-central1', environmentId: 'env1',
      runtimeServiceAccountEmail: runtime, gcpRuntimeSecretGrants: 'per-secret',
      secrets: [{ secretId: name, labels: { 'managed-by': 'hypervibe', 'hv-environment': 'env1' } }],
      services: [{ workload: 'web', logicalName: 'web', resourceName: 'web', public: false, runtimeServiceAccountEmail: runtime,
        initialImage: 'us-docker.pkg.dev/sample-project/app/web@sha256:' + 'a'.repeat(64), secretEnv: { DEMO: { secretId: name, version: '1' } } }] });
    const reports = reportActions(gcp, 'gcp', [{ address, actions: ['create'] }]);
    for (const report of reports) {
      expect(components(report)).toMatchObject([{ operation: 'create', address }]);
      expect(components({ ...report, name: 'different', id: 'secret-runtime-access:different' })).toEqual([]);
    }
  });

  it('ignores contradictory, partial or unrestricted evidence from saved and command reports', () => {
    const address = 'google_sql_user.worker_waker';
    const [native, command] = reportActions(databasePlan, 'gcp', [{ address, actions: ['delete'] }]);
    expect(components({ ...native, addresses: ['google_sql_database_instance.db'] })).toEqual([]);
    for (const changes of [
      { kind: 'service' }, { id: 'database:restore-copy' }, { provider: 'aws' }, { name: 'other' }, { verified: false },
      { reason: 'OpenTofu will create ' + address + '.' }, { reason: 'OpenTofu will delete ' + address + ', delete ' + address + '.' },
      { reason: 'OpenTofu will delete ' + address + '. Run /private/local-command.' },
      { reason: 'OpenTofu will delete ' + address + ', update something["unreviewed-value"].' },
    ]) {
      expect(components({ ...command, ...changes })).toEqual([]);
    }
  });
});
