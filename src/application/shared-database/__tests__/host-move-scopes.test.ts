import { expect, it, vi } from 'vitest';
import { sharedDatabase, type SharedDatabasePlanRequest } from '../index.js';

it('prepares an isolated database on the owner instance while keeping staging on its original socket and secret version', async () => {
  const child = 'staging-project', owner = 'production-project', region = 'us-central1';
  const source = 'stage-pg', dest = 'live-pg';
  const identity = { id: 'production', name: 'live', gcpProjectId: owner, instanceName: dest, region, createdAt: '2026-10-01T00:00:00Z' };
  const target = {
    project: { id: 'p', name: 'sample' }, environment: { id: 'staging', name: 'staging' }, gcpProjectId: child, region,
    host: { identity, administrator: 'hv_setup', moveSource: { instance: source, major: 16, project: child } },
    binding: { database: { instanceName: source } }, desired: { provider: 'cloudsql', engine: 'postgres', hostEnvironment: 'live' },
    secret: { id: 'hv-staging-database-url', labels: { 'managed-by': 'hypervibe', 'hv-environment': 'staging' } },
    runningSecretVersions: async () => ({ versions: ['3'], unsettled: [] }), engine: {},
    cloud: {
      listServers: async (project: string) => { expect(project).toBe(owner); return { state: 'listed', servers: [{
        instanceName: dest, region, runnable: true, majorVersion: 16, createdAt: identity.createdAt, nativeConnectionName: [owner, region, dest].join(':'),
        labels: { 'managed-by': 'hypervibe', 'hv-environment': 'production' } }] }; },
      observeConnectionSecret: async (project: string) => { expect(project).toBe(child); return { state: 'present', value: { hasEnabledVersion: true, latestVersion: '3',
        labels: { 'managed-by': 'hypervibe', 'hv-environment': 'staging', 'hv-db-instance': source, 'hv-db-login': 'app_a' } } }; },
      readSecretVersion: async (project: string) => { expect(project).toBe(child); return { state: 'present', value: 'postgresql://app_a:test@/app?host=/cloudsql/' + [child, region, source].join(':') }; },
      withSession: async (input: { connectionName: string }, work: (session: unknown) => Promise<unknown>) => {
        expect(input.connectionName).toBe([child, region, source].join(':'));
        return work({ query: vi.fn().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ bytes: '2048', major: '16', extensions: null }] })
          .mockResolvedValueOnce({ rows: [{ facts: '0|0|0|0|0|0' }] }).mockResolvedValueOnce({ rows: [] }) });
      },
    },
  } as unknown as SharedDatabasePlanRequest;
  const result = await sharedDatabase.plan(target);
  expect(result).toMatchObject({ move: { stage: 'prepare', instanceName: source, ownServer: 'keep', workloads: { secretVersion: '3' },
    before: [{ id: 'shared-database:allocate', requiresConfirm: true, metadata: { host: identity, gcpProjectId: child, instanceName: dest, ownInstance: source } }] } });
});
