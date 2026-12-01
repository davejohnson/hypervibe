import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { executeDatabaseCredential } from '../infrastructure-engine-database.js';
import { prepareGcpAppDatabasePermissions, verifyGcpAppDatabasePermissions } from '../gcp-app-database-permissions.js';
import { bootstrapGcpDatabaseOwner } from '../gcp-app-database-bootstrap.js';
import * as secrets from '../infrastructure-engine.js';
import * as data from '../../adapters/providers/gcp/gcp-data.client.js';
import * as values from '../../adapters/providers/gcp/gcp-secret-manager.client.js';

vi.mock('../infrastructure-engine.js', () => ({ observeSecret: vi.fn(), recordSecretVersionMetadata: vi.fn(), writeSecretVersion: vi.fn() }));
vi.mock('../../adapters/providers/gcp/gcp-data.client.js', () => ({ sqlAdmin: vi.fn(), waitForSqlOperation: vi.fn() }));
vi.mock('../../adapters/providers/gcp/gcp-secret-manager.client.js', () => ({ readSecretVersionValue: vi.fn() }));
vi.mock('../gcp-app-database-permissions.js', () => ({ AppDatabasePermissionError: class extends Error {}, DATABASE_LOGINS: ['app_a', 'app_b'], DATABASE_OWNER_ROLE: 'app_owner', prepareGcpAppDatabasePermissions: vi.fn(), verifyGcpAppDatabasePermissions: vi.fn() }));
vi.mock('../gcp-app-database-bootstrap.js', () => ({ bootstrapGcpDatabaseOwner: vi.fn() }));
vi.mock('@google-cloud/cloud-sql-connector', () => ({
  Connector: class { async startLocalProxy() {} close() {} }, GoogleAuth: class {}, IpAddressTypes: { PUBLIC: 'PUBLIC' },
}));
vi.mock('pg', () => ({ default: { Client: class {
  on() {} async connect() {} async end() {}
  async query(sql: string) {
    if (sql.includes('rolconfig')) return { rows: [{ config: ['role=app_owner'] }] };
    if (sql.includes('current_user')) return { rows: [{ role: 'app_owner' }] };
    return { rows: [] };
  }
} } }));
const project = 'example-project';
const database = 'environment-db';
const secretId = 'hv-demo-database-url';
const labels = { 'managed-by': 'hypervibe', 'hv-environment': 'sample', 'hv-db-instance': database, 'hv-db-login': 'app_a', 'hv-db-generation': '2' };
const metadata = { mode: 'restrict', appAccess: 'database-only', gcpProjectId: project, region: 'us-central1', instanceName: database,
  secretId, labels: { 'managed-by': 'hypervibe', 'hv-environment': 'sample' }, databaseName: 'app', login: 'app_a', expectedVersion: '3', generation: 2 };
const run = (overrides = {}) => executeDatabaseCredential('token', {}, { metadata: { ...metadata, ...overrides } } as unknown as PlanAction);
const secret = { state: 'present' as const, value: { labels, latestVersion: '3', hasEnabledVersion: true } };
const instance = { name: database, project, region: 'us-central1', instanceType: 'CLOUD_SQL_INSTANCE', databaseVersion: 'POSTGRES_16', state: 'RUNNABLE',
  connectionName: project + ':us-central1: ' + database, settings: {userLabels: metadata.labels} };
const reply = (data: unknown) => new Response(JSON.stringify(data));

describe('apply the reviewed Cloud SQL permission change', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(secrets.observeSecret).mockResolvedValue(secret);
    vi.mocked(data.sqlAdmin).mockImplementation(async (_token, _project, path, init) => {
      if (init) return reply({status: 'DONE'});
      return reply(path.endsWith('/users') ? {items: [{name: 'app_a'}, {name: 'app_b'}]} : instance);
    });
    vi.mocked(data.waitForSqlOperation).mockResolvedValue('done');
    vi.mocked(values.readSecretVersionValue).mockResolvedValue({state: 'present', value: 'postgresql://app_a:dummy@/app?host=/cloudsql/' + instance.connectionName});
    vi.mocked(secrets.recordSecretVersionMetadata).mockReturnValue(true);
  });
  it('keeps the current password when an approved permission change sees a newer secret', async () => {
    expect(await run({expectedVersion: '2'})).toMatchObject({success: false, status: 'blocked'});
    expect(vi.mocked(data.sqlAdmin).mock.calls.filter(call => call[3])).toHaveLength(0);
    expect(values.readSecretVersionValue).not.toHaveBeenCalled();
    expect(secrets.recordSecretVersionMetadata).not.toHaveBeenCalled();
  });
  it('refuses an instance that belongs to another environment before changing access', async () => {
    vi.mocked(data.sqlAdmin).mockResolvedValueOnce(reply({...instance, settings:{userLabels:{...metadata.labels, 'hv-environment': 'other'}}}));
    expect(await run()).toMatchObject({success: false, status: 'blocked'});
    expect(vi.mocked(data.sqlAdmin).mock.calls.filter(call => call[3])).toHaveLength(0);
  });
  it('refuses a saved connection string for another database on the same server', async () => {
    vi.mocked(values.readSecretVersionValue).mockResolvedValue({state: 'present', value: 'postgresql://app_a:dummy@/wrong?host=/cloudsql/' + instance.connectionName});
    expect(await run()).toMatchObject({success: false, status: 'blocked'});
    expect(vi.mocked(data.sqlAdmin).mock.calls.filter(call => call[3])).toHaveLength(0);
    expect(secrets.recordSecretVersionMetadata).not.toHaveBeenCalled();
  });

  it('replaces only role assignments, beginning with the idle login, and verifies before recording', async () => {
    expect(await run()).toMatchObject({success: true});
    const assignments = vi.mocked(data.sqlAdmin).mock.calls.filter(call => call[3]);
    expect(assignments.map(([, , path, init]) => [path, init?.method, JSON.parse(String(init?.body))])).toEqual(['app_b', 'app_a'].map(login => [
      'instances/' + database + '/users?name=' + login + '&databaseRoles=app_owner&revokeExistingRoles=true', 'PUT', { name: login },
    ]));
    expect(prepareGcpAppDatabasePermissions).toHaveBeenCalledOnce();
    expect(verifyGcpAppDatabasePermissions).toHaveBeenCalledOnce();
    expect(secrets.recordSecretVersionMetadata).toHaveBeenCalledWith(project, secretId, '3',{...labels, 'hv-db-access': 'database-only'});
    expect(secrets.writeSecretVersion).not.toHaveBeenCalled();
  });
  it('keeps the same connection and leaves permissions unconfirmed if the database still reports elevated access', async () => {
    vi.mocked(verifyGcpAppDatabasePermissions).mockRejectedValueOnce(new Error('The runtime login still has server administration rights.'));
    expect(await run()).toMatchObject({success: false});
    expect(secrets.recordSecretVersionMetadata).not.toHaveBeenCalled();
    expect(secrets.writeSecretVersion).not.toHaveBeenCalled();
  });
  it('can repeat a role change after Google finishes only the first login', async () => {
    vi.mocked(data.waitForSqlOperation).mockResolvedValueOnce('done').mockResolvedValueOnce('unknown');
    expect(await run()).toMatchObject({success: false, status: 'pending'});
    expect(verifyGcpAppDatabasePermissions).not.toHaveBeenCalled();
    expect(secrets.recordSecretVersionMetadata).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({success: true});
    expect(secrets.writeSecretVersion).not.toHaveBeenCalled();
  });
  it('refuses a legacy initialization or rotation plan against active scoped credentials', async () => {
    vi.mocked(secrets.observeSecret).mockResolvedValue({state: 'present', value:{...secret.value, labels:{...labels, 'hv-db-access': 'database-only'}}});
    for (const mode of ['initialize', 'rotate']) {
      expect(await run({mode, appAccess: undefined})).toMatchObject({success: false, status: 'blocked'});
    }
    expect(data.sqlAdmin).not.toHaveBeenCalled();
    expect(secrets.writeSecretVersion).not.toHaveBeenCalled();
  });

  it('creates new application users with explicit roles and verifies their access before publishing a password', async () => {
    vi.mocked(secrets.observeSecret).mockResolvedValue({state: 'present', value:{ labels: metadata.labels, hasEnabledVersion: false }});
    vi.mocked(data.sqlAdmin).mockImplementation(async (_token, _project, path, init) =>
      reply(init ? {status: 'DONE'} : path.endsWith('/users') ? {items: [{name: 'hv_app_setup'}]} : instance));
    expect(await run({mode: 'initialize', expectedVersion: undefined, setupLogin: true})).toMatchObject({success: true});
    expect(bootstrapGcpDatabaseOwner).toHaveBeenCalledOnce();
    const creates = vi.mocked(data.sqlAdmin).mock.calls.filter(call => call[3]?.method === 'POST');
    expect(creates.map(call => JSON.parse(String(call[3]?.body)).databaseRoles)).toEqual([['app_owner'],['app_owner']]);
    expect(verifyGcpAppDatabasePermissions).toHaveBeenCalledOnce();
    expect(secrets.writeSecretVersion).toHaveBeenCalledWith('token', project, secretId, expect.objectContaining({'hv-db-setup': 'managed', 'hv-db-access': 'database-only'}), expect.any(String));
  });
});
