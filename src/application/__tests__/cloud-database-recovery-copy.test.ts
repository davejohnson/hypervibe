import { describe, expect, it } from 'vitest';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { configurationDigest } from '../../adapters/engine/opentofu/workspace.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { fullEnvironmentInput } from '../../adapters/providers/azure/tofu/__tests__/azure-fixtures.js';
import { recoveryCopyName, type DatabaseRecoverySource } from '../../adapters/providers/database-restore-copy.js';

const at = '2026-05-01T12:30:00Z';
const azureId = '/subscriptions/' + fullEnvironmentInput.subscriptionId + '/resourceGroups/' + fullEnvironmentInput.resourceGroup;
const sources = {
  cloudrun: 'demo-project:us-central1:main-postgres',
  aws: 'arn:aws:rds:us-east-1:111122223333:cluster:main-postgres',
  azure: azureId + '/providers/Microsoft.DBforPostgreSQL/flexibleServers/main-postgres',
};
function configuration(cloud: keyof typeof sources, recoveryCopy?: DatabaseRecoverySource) {
  if (cloud === 'cloudrun') return buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [], ...(recoveryCopy && { recoveryCopy: { ...recoveryCopy, owner: { tag: 'hv-environment', value: 'env1' } } }) });
  if (cloud === 'aws') return buildAwsConfiguration({ accountId: '111122223333', region: 'us-east-1', environmentId: 'e1', prefix: 'hv-app-prod',
    parameterPath: '/hypervibe/e1/', services: [], database: { name: 'app', clusterArn: sources.aws }, recoveryCopy });
  return buildAzureEnvironmentConfiguration({ ...fullEnvironmentInput, ...(recoveryCopy && { recoveryCopy: { ...recoveryCopy,
    sharedLabel: 'testing', privateSubnetId: azureId + '/providers/Microsoft.Network/virtualNetworks/app-net/subnets/endpoints',
    dnsZoneId: azureId + '/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com',
    principalId: fullEnvironmentInput.tenantId, principalName: 'deploy' } }) });
}

describe('normal infrastructure review for recovery copies', () => {
  it.each(['aws', 'cloudrun', 'azure'] as const)('reviews a separate billed %s copy; retains the source and current workload config', provider => {
    const selected = { database: 'app', source: sources[provider], point: { at } };
    const before = configuration(provider);
    const requested = configuration(provider, selected);
    const { ['restore-copy.tf.json']: restore, ...unchanged } = requested.files;
    expect(unchanged).toEqual(before.files);
    expect(Object.values(before.resources).some(mapping => mapping.actionId === 'database:restore-copy')).toBe(false);
    expect(before.files).not.toHaveProperty('restore-copy.tf.json');
    const name = recoveryCopyName(selected);
    expect(JSON.stringify(restore)).toContain(name);
    expect(recoveryCopyName({ ...selected, point: { at: '2026-04-15T10:00:00Z' } })).not.toBe(name);
    const addresses = Object.keys((restore as { resource: Record<string,unknown> }).resource).map(type => type + '.restore_copy');
    const previous = 'hv-recovery-00000000000000aa';
    const beforeValues = (type: string) => type === 'aws_rds_cluster' ? { cluster_identifier: previous }
      : type === 'aws_rds_cluster_instance' ? { identifier: previous + '-writer' }
      : type.endsWith('administrator') ? { server_name: previous } : { name: previous };
    for (const operation of ['create', 'delete', 'replace', 'unverified-delete', 'delete-outside-environment', 'sensitive-delete']) {
      const config = ['create', 'replace'].includes(operation) ? requested : before;
      const plan = translateEnginePlan({ provider: provider === 'cloudrun' ? 'gcp' : provider, configuration: config, environmentState: operation !== 'delete-outside-environment',
        segment: { id: 'opentofu:review', engine: 'opentofu', planDigest: 'c'.repeat(64), configurationDigest: configurationDigest(config),
          engineVersion: '1.13.9', providerVersions: {} },
        parsed: parseEnginePlan(JSON.stringify({ format_version: '1.2', resource_changes: addresses.map(address => ({
          address, mode: 'managed', type: address.split('.')[0], change: { actions: operation === 'replace' ? ['delete', 'create'] : [operation.includes('delete') ? 'delete' : operation],
            before_sensitive: operation === 'sensitive-delete', before: operation === 'create' ? null : operation === 'unverified-delete' ? {} : beforeValues(address.split('.')[0]!),
            after: ['create', 'replace'].includes(operation) ? { name } : null } })) })),
      });
      if (['unverified-delete', 'delete-outside-environment', 'sensitive-delete'].includes(operation)) {
        expect(plan.blockers.length).toBeGreaterThan(0);
        continue;
      }
      expect(plan.blockers).toEqual([]);
      expect(plan.actions).toHaveLength(1);
      expect(plan.actions[0]).toMatchObject({ id: 'database:restore-copy', requiresConfirm: true,
        ...(operation === 'create' ? { billable: true } : { dataBearing: true }) });
      if (operation !== 'create') expect(plan.actions[0].reason).toContain(previous);
      if (operation === 'replace') expect(plan.actions[0].resource.name).toContain(name);
      if (operation === 'create') expect(plan.actions[0].resource.name).toContain(selected.source);
    }
  });
});
