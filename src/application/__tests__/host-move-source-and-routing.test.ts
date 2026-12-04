import { describe, expect, it } from 'vitest';
import { reviewHostedSourceChange } from '../gcp-host-move-source.js';
import { hostedWorkloadConnection } from '../../adapters/providers/gcp/gcp-host-move-workloads.js';

describe('the dedicated instance a hosted move may change', () => {
  const source = { project: 'child-project', instance: 'source', connection: 'child-project:us-central1:source',
    createdAt: '2026-01-10T00:00:00Z', major: 18, databaseIdentity: 'source-id', secret: 'url', version: '1' };
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': 'staging' };
  const before = { project: source.project, name: source.instance, region: 'us-central1', connection_name: source.connection,
    deletion_protection: true, settings: [{ user_labels: labels, deletion_protection_enabled: true }] };
  const after = { ...before, deletion_protection: false, settings: [{ user_labels: labels, deletion_protection_enabled: false }] };
  const resource = { address: 'google_sql_database_instance.db', mode: 'managed', type: 'google_sql_database_instance' };
  const update = { ...resource, change: { actions: ['update'], before, after } };
  const remove = { ...resource, change: { actions: ['delete'], before, after: null } };
  it('accepts the reviewed protection change and removal in their separate stages', () => {
    expect(reviewHostedSourceChange({ resource_changes: [update] }, 'unprotect', source, 'staging')).toBe(true);
    expect(reviewHostedSourceChange({ resource_changes: [remove] }, 'remove', source, 'staging')).toBe(true);
    expect(reviewHostedSourceChange({ resource_changes: [remove] }, 'unprotect', source, 'staging')).toBe(false);
  });
  it('holds the source when the saved plan changes a second setting or database', () => {
    const resized = { ...update, change: { ...update.change, after: { ...after, settings: [{ ...after.settings[0], tier: 'other' }] } } };
    const hosted = { ...remove, address: 'google_sql_database_instance.other', change: { ...remove.change, before: { ...before, project: 'host-project' } } };
    expect(reviewHostedSourceChange({ resource_changes: [resized] }, 'unprotect', source, 'staging')).toBe(false);
    expect(reviewHostedSourceChange({ resource_changes: [remove, hosted] }, 'remove', source, 'staging')).toBe(false);
  });
});

describe.each([['services', 'trafficStatuses'], ['workerPools', 'instanceSplitStatuses']] as const)('%s database switch', (kind, split) => {
  const expected = { secretId: 'url', connectionName: 'host-project:us-central1:host' };
  const template = { volumes: [{ name: 'sql', cloudSqlInstance: { instances: [expected.connectionName] } }],
    containers: [{ volumeMounts: [{ name: 'sql', mountPath: '/cloudsql' }],
      env: [{ name: 'DATABASE_URL', valueSource: { secretKeyRef: { secret: 'url', version: '2' } } }] }] };
  const deployed = { template, generation: '7', observedGeneration: '7', latestReadyRevision: 'new', latestCreatedRevision: 'new',
    terminalCondition: { state: 'CONDITION_SUCCEEDED' } };
  it('requires all traffic and any directly reachable tagged revision on the verified connection', () => {
    const check = (rows: { revision: string; percent: number; tag?: string }[]) =>
      hostedWorkloadConnection(kind, { ...deployed, [split]: rows }, 'child-project', expected);
    expect(check([{ revision: 'new', percent: 100 }])).toBe(true);
    expect(check([{ revision: 'new', percent: 90 }, { revision: 'old', percent: 10 }])).toBe(false);
    if (kind === 'services') expect(check([{ revision: 'new', percent: 100 }, { revision: 'old', percent: 0, tag: 'previous' }])).toBe(false);
  });
});
