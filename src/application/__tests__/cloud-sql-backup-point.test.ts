import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { environmentSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { readEngineDatabaseBackupPoint } from '../engine-database-backup-point.js';
import { engineBackupStatus } from '../engine-backup-status.js';
import { residencyWarnings } from '../data-residency.js';

const projectId = 'backup-target';
const region = 'us-central1';
const instanceName = 'hv-green-db-fb34ab';
const instancePath = `/v1/projects/${projectId}/instances/${instanceName}`;
const instanceFor = (environmentId: string) => ({
  project: projectId, name: instanceName, region, connectionName: `${projectId}:${region}:${instanceName}`,
  state: 'RUNNABLE', instanceType: 'CLOUD_SQL_INSTANCE', databaseVersion: 'POSTGRES_16',
  settings: {
    userLabels: { 'managed-by': 'hypervibe', 'hv-environment': environmentId.toLowerCase() },
  },
});
const recoveryTime = { kind: 'sql#getLatestRecoveryTime', latestRecoveryTime: '2025-06-01T14:30:22.000001Z' };
const repository = 'example/backup-check';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' });

let f: ReturnType<typeof fixture>;
beforeAll(() => {
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(':memory:').migrate();
  f = fixture();
});
afterAll(() => SqliteAdapter.resetInstance());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function connect(ctx: ReturnType<typeof createCommandContext>, scope: string, keyProject = projectId) {
  const credentials = JSON.stringify({ type: 'service_account', project_id: keyProject,
    client_email: `deployer@${keyProject}.iam.gserviceaccount.com`, private_key: privateKey });
  const connection = ctx.repos.connections.upsert({ provider: 'cloudrun', scope, credentialsEncrypted: ctx.secretStore.encryptObject({ projectId, credentials }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
}

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'app', gitRemoteUrl: `https://github.com/${repository}.git` });
  const destination = ctx.repos.environments.create({ projectId: project.id, name: 'green', platformBindings: {
    provider: 'cloudrun', projectId, environmentId: region, region, engine: { kind: 'opentofu', database: { instanceName } },
  } });
  connect(ctx, `${repository}#gcp:${projectId}`);
  connect(ctx, repository);
  const target = environmentSpecSchema.parse({ hosting: { provider: 'cloudrun', region, gcpProjectId: projectId },
    services: { web: { public: true } }, database: { provider: 'cloudsql' } });
  return { ctx, project, destination, target, instance: instanceFor(destination.id) };
}

// Reconstructed Cloud SQL v1 responses. The destination uses the real connection, token exchange and HTTP client.
// https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/get
// https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/projects.instances/getLatestRecoveryTime
function transport(instanceResponse = Response.json(f.instance), recoveryResponse = Response.json(recoveryTime), backupsResponse?: Response) {
  const observed: Array<{ path: string; method: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const request = new Request(url, init);
    const { origin, pathname } = new URL(request.url);
    if (origin === 'https://oauth2.googleapis.com' && pathname === '/token' && request.method === 'POST') {
      return Response.json({ access_token: 'fixture-token', expires_in: 3600 });
    }
    observed.push({ path: pathname, method: request.method });
    if (origin === 'https://sqladmin.googleapis.com' && request.method === 'GET'
      && request.headers.get('Authorization') === 'Bearer fixture-token') {
      if (pathname === instancePath) return instanceResponse;
      if (pathname === instancePath + '/backupRuns' && backupsResponse) return backupsResponse;
      if (pathname === instancePath + '/getLatestRecoveryTime') return recoveryResponse;
    }
    throw new Error('Unexpected provider request');
  }));
  return observed;
}

it.each(['selected project', 'repository default'])('reads the owned instance recovery point using the %s connection', async scope => {
  const requests = transport();
  const target = scope === 'selected project' ? f.target : { ...f.target, hosting: { provider: 'cloudrun' } };
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, target)).toEqual({
    source: f.instance.connectionName, kind: 'point-in-time', latestAt: '2025-06-01T14:30:22.000Z',
  });
  expect(requests.map(request => request.path)).toEqual([instancePath, instancePath + '/getLatestRecoveryTime']);
});

it.each([
  ['wrong project', { project: 'other-project' }], ['wrong region', { region: 'us-east1' }], ['wrong instance', { name: 'other-db' }],
  ['wrong connection name', { connectionName: 'other-project:us-central1:other-db' }],
  ['replica', { instanceType: 'READ_REPLICA_INSTANCE' }], ['non-PostgreSQL server', { databaseVersion: 'MYSQL_8_0' }],
  ['unavailable server', { state: 'SUSPENDED' }],
] as const)('declines a recovery point from an instance reporting %s', async (_label, change) => {
  const observed = transport(Response.json({ ...f.instance, ...change }));
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, f.target)).toBeUndefined();
  expect(observed).toEqual([{ path: instancePath, method: 'GET' }]);
});

it.each([{}, { 'managed-by': 'hypervibe' }, { 'managed-by': 'hypervibe', 'hv-environment': 'another-environment' }])(
  'requires Hypervibe and exact environment ownership %#', async userLabels => {
    transport(Response.json({ ...f.instance, settings: { ...f.instance.settings, userLabels } }));
    expect(await readEngineDatabaseBackupPoint(f.project, f.destination, f.target)).toBeUndefined();
  });

it('refuses a shared server even when it also carries the destination environment label', async () => {
  const settings = f.instance.settings;
  const observed = transport(Response.json({ ...f.instance, settings: { ...settings,
    userLabels: { ...settings.userLabels, 'hv-shared-database': 'true' } } }));
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, f.target)).toBeUndefined();
  expect(observed).toEqual([{ path: instancePath, method: 'GET' }]);
});

it('requires the accepted destination project, provider, placement, region and unambiguous native binding before access', async () => {
  transport();
  const { project, destination, target } = f;
  const check = (binding: Record<string, unknown>) => readEngineDatabaseBackupPoint(project,
    { ...destination, platformBindings: { ...destination.platformBindings, ...binding } }, target);
  expect(await readEngineDatabaseBackupPoint({ ...project, id: 'other-project-id' }, destination, target)).toBeUndefined();
  for (const binding of [
    { provider: 'railway' }, { projectId: 'other-project' }, { environmentId: 'us-east1' }, { region: 'us-east1' },
    { engine: { database: { instanceName } } }, { engine: { kind: 'opentofu' } },
  ]) expect(await check(binding)).toBeUndefined();
  for (const saved of [
    { instanceName: '../other-db' }, { placement: 'app' }, { connectionName: `${projectId}:us-east1:${instanceName}` },
    { databaseName: 'other' }, { gcpProjectId: 'other-project' }, { databaseName: 17 },
  ]) expect(await check({ engine: { kind: 'opentofu', database: { instanceName, ...saved } } })).toBeUndefined();
  expect(await readEngineDatabaseBackupPoint(project, destination, { ...target, database: undefined })).toBeUndefined();
  expect(await readEngineDatabaseBackupPoint(project, destination,
    { ...target, database: { ...target.database!, placement: 'app' } })).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps unavailable connection and HTTP error details private', async () => {
  const { project, destination, target } = f;
  transport();
  expect(await readEngineDatabaseBackupPoint({ ...project, gitRemoteUrl: 'https://github.com/other/app.git' }, destination, target)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  const observed = transport(new Response('credential-shaped private text', { status: 403 }));
  expect(await readEngineDatabaseBackupPoint(project, destination, target)).toBeUndefined();
  expect(observed).toEqual([{ path: instancePath, method: 'GET' }]);
});

it('keeps explicitly selected Google projects separate from the repository default and rejects a misbound deployment key', async () => {
  transport();
  const otherRepo = 'example/other-app';
  const project = { ...f.project, gitRemoteUrl: `https://github.com/${otherRepo}.git` };
  connect(f.ctx, otherRepo);
  expect(await readEngineDatabaseBackupPoint(project, f.destination, f.target)).toBeUndefined();
  connect(f.ctx, otherRepo, 'different-google-project');
  const defaultTarget = { ...f.target, hosting: { provider: 'cloudrun', region } };
  expect(await readEngineDatabaseBackupPoint(project, f.destination, defaultTarget)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [recoveryTime, true], [{ ...recoveryTime, kind: 'unexpected' }, false], [{ earliestRecoveryTime: recoveryTime.latestRecoveryTime }, false],
  [{ ...recoveryTime, latestRecoveryTime: '2099-01-01T00:00:00Z' }, false], [{ ...recoveryTime, latestRecoveryTime: '2025-02-30T00:00:00Z' }, false],
  [{ ...recoveryTime, earliestRecoveryTime: '2025-06-02T00:00:00Z' }, false],
])('reads the dedicated server recovery point only from Google’s latest recovery time %#', async (body, valid) => {
  const requests = transport(Response.json(f.instance), Response.json(body));
  const point = await readEngineDatabaseBackupPoint(f.project, f.destination, f.target);
  expect(point).toEqual(valid ? { source: f.instance.connectionName, kind: 'point-in-time', latestAt: '2025-06-01T14:30:22.000Z' } : undefined);
  expect(requests).toEqual([instancePath, instancePath + '/getLatestRecoveryTime'].map(path => ({ path, method: 'GET' })));
});
it('does not attribute a shared server or a different environment to this dedicated database', async () => {
  const requests = transport(Response.json(instanceFor('another-environment')));
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, f.target)).toBeUndefined();
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, { ...f.target, database: { ...f.target.database!, placement: 'app' } })).toBeUndefined();
  expect(requests.map(r => r.path)).toEqual([instancePath]);
});

it.each(['EU', 'US-CENTRAL1', undefined, 'bad/metadata'])('checks automatic backup placement separately from a newer recovery time (%s)', async location => {
  const run = { instance: instanceName, id: '17', type: 'AUTOMATED', status: 'SUCCESSFUL', location,
    startTime: '2025-05-30T12:00:00Z', endTime: '2025-05-30T12:05:00Z' };
  const requests = transport(Response.json({ ...f.instance, createTime: '2024-01-01T00:00:00Z' }),
    Response.json(recoveryTime), Response.json({ items: [run] }));
  const target = { ...f.target, hosting: { ...f.target.hosting, allowedRegions: [region] },
    database: { ...f.target.database!, automatedBackups: true as const } };
  const status = await engineBackupStatus(f.project, f.destination, target);
  const endpoint = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/backupRuns'))![0];
  expect(new URL(String(endpoint)).searchParams.get('fields')).toContain('location');
  expect(status?.database).toMatchObject({ kind: 'point-in-time', latestRecoveryPoint: '2025-06-01T14:30:22.000Z',
    latestAutomaticBackup: location === 'EU' ? { location: 'eu', allowed: false } :
      location === 'US-CENTRAL1' ? { location: region, allowed: true } : { location: 'unknown' } });
  expect(requests).toHaveLength(3);
  const warnings = residencyWarnings({ project: 'app', environments: { green: target } }, 'green', f.destination,
    { backup: status?.database?.latestAutomaticBackup });
  expect(warnings[0]).toMatch(location === 'EU' ? /backup is in eu, outside us-central1/ :
    location === 'US-CENTRAL1' ? /backup is in us-central1/ : /backup location is unverified/);
});

it.each([undefined, '2025-05-30T00:00:00Z'])('reports a later automatic backup of the dedicated instance when the PITR time is %s', async latestRecoveryTime => {
  const run = { instance: instanceName, id: '1748760422000', type: 'AUTOMATED', status: 'SUCCESSFUL',
    startTime: '2025-06-01T14:30:22.000Z', endTime: '2025-06-01T14:40:22.000Z' };
  const requests = transport(Response.json({ ...f.instance, createTime: '2024-01-01T00:00:00Z' }),
    latestRecoveryTime ? Response.json({ ...recoveryTime, latestRecoveryTime }) : new Response(null, { status: 400 }), Response.json({ items: [run] }));
  expect(await readEngineDatabaseBackupPoint(f.project, f.destination, f.target)).toEqual({
    source: f.instance.connectionName, kind: 'automatic-backup', latestAt: run.startTime, backupRunId: run.id,
  });
  expect(requests.map(r => r.path)).toEqual([instancePath, instancePath + '/getLatestRecoveryTime', instancePath + '/backupRuns']);
});
