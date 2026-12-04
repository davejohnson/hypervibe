import { afterEach, expect, it, vi } from 'vitest';
import * as hosts from '../gcp-database-host.js';
import { inspectRetiredHostSource } from '../gcp-host-move-retirement.js';

afterEach(() => vi.restoreAllMocks());

it('recovers a submitted deletion only after both stores show absence and the original tenant still serves every workload', async () => {
  const host = { id: 'host-id', name: 'prod', region: 'region', instanceName: 'shared', gcpProjectId: 'host-project', createdAt: '2026-10-01T00:00:00Z' };
  const source = { instance: 'old', project: 'child-project' };
  const receipt = { identity: host, consumerProjectId: source.project, moveSource: source };
  const database = { placement: 'app', instanceName: 'shared', gcpProjectId: 'host-project', databaseName: 'tenant', region: 'region',
    hostEnvironment: host, activeLogin: 'app_login', movedFrom: { instanceName: 'old', removalPlanId: 'approved-plan',
      verifiedCopy: { target: { identity: '123:74656e616e74', oid: '42' }, targetVersion: '3' } } };
  const engine = { database, databaseHost: receipt };
  const context = { region: 'region', gcpProjectId: 'child-project', environment: { name: 'stage', platformBindings: { engine } } };
  const location = 'host-project:region:shared';
  const listServers = vi.fn().mockResolvedValue({ state: 'listed', servers: [] });
  const pins = vi.fn().mockResolvedValue({ versions: ['3'], unsettled: [] });
  const sql = vi.fn().mockResolvedValue({ rows: [{ identity: '123:74656e616e74', oid: '42' }] });
  const withSession = vi.fn(async (_target, read) => read({ query: sql }));
  const cloud = { listServers, readSecretVersion: vi.fn().mockResolvedValue({ state: 'present',
    value: 'postgresql://app_login:password@/tenant?host=/cloudsql/' + location }), withSession };
  const state = vi.spyOn(hosts, 'freshHostConsumer').mockResolvedValue(true);
  const resolveHost = vi.spyOn(hosts, 'resolveDatabaseHost').mockResolvedValue({ receipt, cloud: () => cloud } as never);
  const input = { ctx: {}, project: {}, spec: { environments: { stage: { database: { hostEnvironment: 'prod' } } } }, context, cloud, pins };
  const inspect = () => inspectRetiredHostSource(input as never);

  listServers.mockResolvedValueOnce({ state: 'listed', servers: [{ instanceName: 'old' }] });
  expect(await inspect()).toBeUndefined();
  listServers.mockResolvedValueOnce({ state: 'unknown' });
  expect(await inspect()).toHaveProperty('blocked');
  state.mockResolvedValueOnce(false);
  expect(await inspect()).toHaveProperty('blocked');
  expect(resolveHost).not.toHaveBeenCalled();
  pins.mockResolvedValueOnce({ versions: ['2'], unsettled: [] });
  expect(await inspect()).toHaveProperty('blocked');
  sql.mockResolvedValueOnce({ rows: [{ identity: '123:74656e616e74', oid: '99' }] });
  expect(await inspect()).toHaveProperty('blocked');
  expect(await inspect()).toEqual({ sourcePlan: 'approved-plan', host });
  expect(database.movedFrom).toHaveProperty('removalPlanId');
  expect(pins).toHaveBeenCalledWith({ secretId: 'hv-stage-database-url', connectionName: location });
});
