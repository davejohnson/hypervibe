import { operatorScope } from '../../lib/operator-login.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';

const environments: Array<{ name: string; platformBindings: Record<string, unknown> }> = [];
const connections: Array<{ id: string; provider: string; scope: string; credentialsEncrypted: string }> = [];
const policies: { value: Record<string, unknown> } = { value: {} };
const audits: Array<{ action: string }> = [];
vi.mock('../../adapters/db/repositories/environment.repository.js', () => ({ EnvironmentRepository: class { findByProjectId() { return environments; } } }));
vi.mock('../../adapters/db/repositories/project.repository.js', () => ({ ProjectRepository: class {
  findAll() { return [{ id: 'p1', name: 'demo', policies: policies.value }]; }
  updatePolicies(_id: string, change: (project: { policies: Record<string, unknown> }) => Record<string, unknown>) { policies.value = change({ policies: policies.value }); }
} }));
vi.mock('../../adapters/db/repositories/connection.repository.js', () => ({ ConnectionRepository: class {
  findAllByProvider(provider: string) { return connections.filter((entry) => entry.provider === provider); }
  delete(id: string) { const index = connections.findIndex((entry) => entry.id === id); if (index < 0) return false; connections.splice(index, 1); return true; }
} }));
vi.mock('../../adapters/db/repositories/audit.repository.js', () => ({ AuditRepository: class { create(entry: { action: string }) { audits.push(entry); } } }));
vi.mock('../../adapters/secrets/secret-store.js', () => ({ getSecretStore: () => ({ decryptObject: (value: string) => JSON.parse(value) }) }));
vi.mock('../../domain/services/cloud-prepare.execute.js', () => ({ buildSourceBucketName: (id: string) => `${id}-hv-build-source`, getDefaultAdminAccessToken: vi.fn() }));

const { runGcpProjectRemoval } = await import('../gcp-project-removal.js');
const { engineStatePaths } = await import('../../adapters/engine/opentofu/workspace.js');

const GCP = 'hv-demo-12345678';
const project = { id: 'p1', name: 'demo', gitRemoteUrl: 'https://github.com/o/r', policies: {} } as never;
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
// Google's own answer for an API that was never switched on in the project.
const disabled = () => json(403, { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let dataDir: string;
let now: number;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-removal-')); now = 1_000_000;
  environments.length = 0; connections.length = 0; audits.length = 0;
  connections.push({ id: 'c1', provider: 'cloudrun', scope: 'o/r', credentialsEncrypted: JSON.stringify({ projectId: GCP }) },
    { id: 'c2', provider: 'cloudsql', scope: 'o/r', credentialsEncrypted: JSON.stringify({ projectId: GCP }) },
    { id: 'c4', provider: 'cloudrun', scope: 'o/second-app', credentialsEncrypted: JSON.stringify({ projectId: GCP }) },
    { id: 'c3', provider: 'cloudrun', scope: 'o/other', credentialsEncrypted: JSON.stringify({ projectId: 'someone-elses' }) });
  policies.value = { cloudPreparation: { cloudrun: { gcpProjectId: GCP } }, gcpProjectPreparations: { [GCP]: { gcpProjectId: GCP }, 'another-project': { gcpProjectId: 'another-project' } } };
  const root = engineStatePaths({ provider: 'gcp', projectId: 'p1', environmentId: GCP, partition: 'project-shared' }, dataDir).root;
  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'terraform.tfstate'), '{}');
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

interface Cloud { displayName?: string; labels?: Record<string, string>; identities?: Record<string, string | number>; state: string; number: string; lists: Record<string, Response | (() => Response)>; deleteAnswer?: () => Response | Promise<Response>; calls: string[]; waits?: number; onWait?: () => void }
function google(overrides: Partial<Cloud> = {}): Cloud {
  const cloud: Cloud = { state: 'ACTIVE', number: '4242', lists: {}, calls: [], ...overrides };
  return cloud;
}
function run(cloud: Cloud, input: { previewId?: string; confirm?: boolean } = {}, created: unknown = { ok: true, created: true, projectNumber: '4242' }) {
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'; cloud.calls.push(`${method} ${new URL(url).host}`);
    if (url.includes('cloudresourcemanager')) {
      if (method === 'DELETE') { const answer = (cloud.deleteAnswer ?? (() => { cloud.state = 'DELETE_REQUESTED'; return json(200, {}); }))(); return answer; }
      return json(200, { name: `projects/${cloud.number}`, projectId: GCP, state: cloud.state, ...(cloud.displayName ? { displayName: cloud.displayName } : {}), ...(cloud.labels ? { labels: cloud.labels } : {}) });
    }
    if (url.includes('iam.googleapis.com')) {
      const email = decodeURIComponent(url.split('/serviceAccounts/')[1]!), found = cloud.identities?.[email.split('@')[0]!];
      return typeof found === 'string' ? json(200, { email, displayName: found }) : json(found ?? 404);
    }
    const match = Object.entries(cloud.lists).find(([part]) => url.includes(part));
    if (match) return typeof match[1] === 'function' ? match[1]() : match[1].clone();
    if (url.includes('dns.googleapis.com')) return json(200, { kind: 'dns#managedZonesListResponse' });
    return url.includes('recaptcha') || url.includes('apikeys') || url.includes('redis') ? disabled() : json(200, {});
  });
  return runGcpProjectRemoval({ project, gcpProjectId: GCP, ...input }, {
    getDefaultAdminAccessToken: async () => 'token', fetch: fetchImpl as never, readCreatedProject: (async () => created) as never, now: () => now, sleep: async () => { cloud.waits = (cloud.waits ?? 0) + 1; cloud.onWait?.(); }, dataDir });
}
const untouched = (cloud: Cloud) => { expect(cloud.calls.filter((call) => call.startsWith('DELETE'))).toEqual([]); expect(connections).toHaveLength(4); };

describe('removing a Google project Hypervibe created', () => {
  it('keeps a recorded DNS zone when the project API is off', async () => {
    const root = engineStatePaths({ provider: 'gcp', projectId: 'p1', environmentId: GCP, partition: 'project-shared' }, dataDir).root;
    fs.writeFileSync(path.join(root, 'setup-manifest.json'), JSON.stringify({ contributions: { 'dns-zone-hv-123': {} } }));
    const cloud = google({ lists: { 'dns.googleapis.com': disabled } });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked' });
    untouched(cloud);
  });

  it('retains a DNS zone even after the app has gone and the project removal was previewed', async () => {
    const cloud = google({ labels: { 'managed-by': 'hypervibe', 'hv-created-by': 'bootstrap' } });
    const noLocalRecord = { ok: true, created: false };
    const preview = await run(cloud, {}, noLocalRecord);
    expect(preview.success).toBe(true);
    cloud.lists['dns.googleapis.com'] = json(200, { kind: 'dns#managedZonesListResponse', managedZones: [{ name: 'example', dnsName: 'example.org.' }] });
    expect(await run(cloud, {}, noLocalRecord)).toMatchObject({ status: 'blocked' });
    expect(await run(cloud, { previewId: preview.previewId, confirm: true }, noLocalRecord)).toMatchObject({ status: 'blocked' });
    untouched(cloud);
  });
  it('refuses a removal preview after changing the project login', async () => {
    const cloud = google();
    const preview = await operatorScope.run(() => ({ project: 'demo', key: 'alice' }), () => run(cloud));
    expect(preview.success).toBe(true);
    const confirm = await operatorScope.run(() => ({ project: 'demo', key: 'bob' }), () =>
      run(cloud, { previewId: preview.previewId, confirm: true }));
    expect(confirm.status).toBe('blocked');
    untouched(cloud);
  });

  it('refuses an older preview saved without operator identity and recovers after a fresh preview', async () => {
    const cloud = google();
    const preview = await run(cloud);
    expect(preview.success).toBe(true);
    const file = path.join(engineStatePaths({ provider: 'gcp', projectId: 'p1', environmentId: GCP, partition: 'project-shared' }, dataDir).plans, 'project-removal-preview.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete saved.operator;
    fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({
      status: 'blocked', error: expect.stringContaining('Preview the removal again'),
    });
    untouched(cloud);
    const fresh = await run(cloud);
    expect((await run(cloud, { previewId: fresh.previewId, confirm: true })).success).toBe(true);
  });

  it('previews an empty project without changing anything, then deletes it and forgets its access on confirm', async () => {
    const cloud = google({ lists: { 'storage.googleapis.com': json(200, { items: [{ name: `${GCP}-hv-build-source` }] }) } });
    const preview = await run(cloud);
    expect(preview).toMatchObject({ success: true, mode: 'preview', projectNumber: '4242', previewId: expect.any(String),
      notChecked: ['Redis caches', 'reCAPTCHA keys', 'API keys'], warnings: expect.arrayContaining([expect.stringContaining('Not checked')]) });
    untouched(cloud);

    const done = await run(cloud, { previewId: preview.previewId, confirm: true });
    expect(done).toMatchObject({ success: true, mode: 'confirm', removedConnections: ['cloudrun (o/r)', 'cloudrun (o/second-app)', 'cloudsql (o/r)'] });
    expect(cloud.calls.filter((call) => call.startsWith('DELETE'))).toEqual(['DELETE cloudresourcemanager.googleapis.com']);
    expect(connections.map((entry) => entry.id)).toEqual(['c3']);
    expect(policies.value).toEqual({ cloudPreparation: {}, gcpProjectPreparations: { 'another-project': { gcpProjectId: 'another-project' } },
      gcpProjectRemovals: { [GCP]: { stage: 'removed', projectNumber: '4242', requestId: preview.previewId } } });
    const parent = path.dirname(engineStatePaths({ provider: 'gcp', projectId: 'p1', environmentId: GCP, partition: 'project-shared' }, dataDir).root);
    expect(fs.readdirSync(parent)).toEqual([`project-shared.removed-${now}`]);
    expect(audits.map((entry) => entry.action)).toContain('gcp.project.removed');
  });

  it('refuses a project Hypervibe did not create, without deleting anything in it', async () => {
    const cloud = google({ displayName: 'My own project' });
    expect(await run(cloud, {}, { ok: true, created: false })).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('did not create') });
    untouched(cloud);
    // A project Hypervibe was only connected to has its identities but not the name its own setup gives.
    const connected = google({ displayName: 'Shop', identities: { 'hypervibe-deploy': 'Hypervibe deploy', 'hypervibe-runtime': 'Hypervibe runtime' } });
    expect(await run(connected, {}, { ok: true, created: false })).toMatchObject({ status: 'blocked', error: expect.stringContaining('did not create') });
    // The name alone proves nothing.
    const named = google({ displayName: 'Hypervibe', identities: { 'hypervibe-deploy': 'Hypervibe deploy' } });
    expect(await run(named, {}, { ok: true, created: false })).toMatchObject({ status: 'blocked', error: expect.stringContaining('did not create') });
    untouched(named);
  });

  // Observed live on 2026-12-01: the setup record lived on the computer that created the project, so no other
  // computer could ever remove it.
  it('removes a project from a computer with no record of creating it, when Google shows Hypervibe created it', async () => {
    for (const cloud of [google({ labels: { 'managed-by': 'hypervibe', 'hv-created-by': 'bootstrap' } }),
      google({ displayName: 'Hypervibe', identities: { 'hypervibe-deploy': 'Hypervibe deploy', 'hypervibe-runtime': 'Hypervibe runtime' } })]) {
      const preview = await run(cloud, {}, { ok: true, created: false });
      expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, mode: 'preview', projectNumber: '4242', warnings: expect.arrayContaining([expect.stringContaining('no record of creating this project')]) });
      untouched(cloud);
      expect(await run(cloud, { previewId: preview.previewId, confirm: true }, { ok: true, created: false })).toMatchObject({ success: true, mode: 'confirm' });
      expect(cloud.calls.filter((call) => call.startsWith('DELETE'))).toEqual(['DELETE cloudresourcemanager.googleapis.com']);
      connections.push({ id: 'c1', provider: 'cloudrun', scope: 'o/r', credentialsEncrypted: JSON.stringify({ projectId: GCP }) }, { id: 'c2', provider: 'cloudsql', scope: 'o/r', credentialsEncrypted: JSON.stringify({ projectId: GCP }) },
        { id: 'c4', provider: 'cloudrun', scope: 'o/second-app', credentialsEncrypted: JSON.stringify({ projectId: GCP }) });
      now += 1;
    }
  });

  it('deletes nothing when Google cannot say who created the project', async () => {
    const cloud = google({ displayName: 'Hypervibe', identities: { 'hypervibe-deploy': 500 } });
    expect(await run(cloud, {}, { ok: true, created: false })).toMatchObject({ status: 'blocked', error: expect.stringContaining('Whether Hypervibe created the project is unknown') });
    untouched(cloud);
  });

  it('refuses when the project with that id is not the one it created', async () => {
    const cloud = google({ number: '9999' });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('project number differs') });
    untouched(cloud);
  });

  it('refuses while Hypervibe still records an environment there', async () => {
    environments.push({ name: 'staging', platformBindings: { projectId: GCP, services: { web: {} } } });
    // An environment emptied before teardown existed keeps empty lists; it must not block for ever.
    environments.push({ name: 'old', platformBindings: { projectId: GCP, services: {}, engine: { kind: 'opentofu', storage: [], secrets: [], secretMetadata: {} } } });
    const cloud = google();
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', found: ['environment demo/staging'] });
    untouched(cloud);
  });

  it.each(['consumer', 'owner'])('keeps the %s project until the final database host connection is forgotten', async side => {
    const cloud = google();
    const preview = await run(cloud);
    expect(preview.success).toBe(true);
    const consumer = side === 'consumer' ? GCP : 'another-project';
    const host = side === 'owner' ? GCP : 'owner-project';
    const engine: Record<string, unknown> = {
      kind: 'opentofu', databaseHost: { consumerProjectId: consumer, identity: { id: 'owner-id', name: 'production', gcpProjectId: host } },
    };
    environments.push({ name: 'staging', platformBindings: { projectId: consumer, engine } });
    const blocked = { success: false, status: 'blocked', found: ['environment demo/staging'] };
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject(blocked);
    expect(await run(cloud)).toMatchObject(blocked);
    // Outside deletion still needs the retained account and state for recovery.
    cloud.state = 'DELETE_REQUESTED';
    expect(await run(cloud)).toMatchObject(blocked);
    untouched(cloud);
    cloud.state = 'ACTIVE';
    delete engine.databaseHost;
    expect(await run(cloud)).toMatchObject({ success: true, mode: 'preview' });
  });

  it.each(['inventory', 'confirmation'])('preserves attachments that appear during removal %s', async stage => {
    const cloud = google();
    const preview = await run(cloud);
    const attach = () => environments.push({ name: 'staging', platformBindings: { projectId: GCP, engine: {
      databaseHost: { consumerProjectId: GCP, identity: { gcpProjectId: 'owner-project' } },
    } } });
    if (stage === 'inventory') cloud.lists['storage.googleapis.com'] = () => { attach(); return json(200, {}); };
    else {
      cloud.deleteAnswer = () => json(200, {});
      cloud.onWait = () => { attach(); cloud.state = 'DELETE_REQUESTED'; };
    }
    const result = await run(cloud, { previewId: preview.previewId, confirm: true });
    expect(result).toMatchObject({ success: false, found: ['environment demo/staging'] });
    expect(cloud.calls.filter(call => call.startsWith('DELETE'))).toHaveLength(stage === 'inventory' ? 0 : 1);
    expect(connections).toHaveLength(4);
    if (stage === 'confirmation') expect(result.error).toMatch(/scheduled.*retained/i);
  });

  it('preserves a retained backup when the Storage API is off after the app was torn down', async () => {
    environments.push({ name: 'old', platformBindings: { projectId: GCP, engine: {}, gcpBucketBackups: { files: { archive: 'original-archive' } } } });
    const cloud = google({ lists: { 'storage.googleapis.com': disabled } });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('retained bucket backups') });
    untouched(cloud);
  });

  it.each([
    ['a service', 'serving.knative.dev', { items: [{ metadata: { name: 'web-1' } }] }, 'Cloud Run services: web-1'],
    ['a database', 'sqladmin', { items: [{ name: 'hv-db' }] }, 'databases: hv-db'],
    ['a bucket of its own', 'storage.googleapis.com', { items: [{ name: 'backups' }, { name: `${GCP}-hv-build-source` }] }, 'storage buckets: backups'],
    ['a secret', 'secretmanager', { secrets: [{ name: `projects/1/secrets/api-key` }] }, 'secrets: api-key'],
    ['a reCAPTCHA key a website may use', 'recaptcha', { keys: [{ name: 'projects/1/keys/k', displayName: 'example.com' }] }, 'reCAPTCHA keys: example.com'],
  ])('refuses while the project holds %s', async (_what, part, body, found) => {
    const cloud = google({ lists: { [part]: json(200, body) } });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', found: [found] });
    untouched(cloud);
  });

  it('names the call that removes a leftover shared database server, and only when a database is what is left', async () => {
    const database = await run(google({ lists: { sqladmin: json(200, { items: [{ name: 'hv-demo-shared-a1b2c3' }] }) } }));
    expect(database.error).toMatch(/shared database server, it is still running and billed; remove it with hv_plan project="[^"]+" scope="shared-database" intent="remove"\.$/);
    const service = await run(google({ lists: { 'serving.knative.dev': json(200, { items: [{ metadata: { name: 'web-1' } }] }) } }));
    expect(service.error).not.toMatch(/shared database server/);
  });

  it.each([
    ['a refused read', json(403, { error: { status: 'PERMISSION_DENIED' } })],
    ['a server error', json(500)],
    ['regions Google could not reach', json(200, { items: [], unreachable: ['us-east7'] })],
    ['an empty first page with more to come', json(200, { items: [], nextPageToken: 'x' })],
    ['a list Google marks as partial', json(200, { items: [], warnings: [{ code: 'REGION_UNREACHABLE' }] })],
  ])('treats %s as unknown, never as empty', async (_what, answer) => {
    const cloud = google({ lists: { sqladmin: answer } });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('unknown') });
    untouched(cloud);
  });

  it.each(['serving.knative.dev', '/jobs', '/workerpools', 'sqladmin', 'storage.googleapis.com', 'secretmanager', 'redis', '/topics', '/subscriptions', 'recaptcha', 'apikeys'])(
    'blocks when the list from %s fails', async (part) => {
      const cloud = google({ lists: { [part]: json(500) } });
      expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('unknown') });
      untouched(cloud);
    });

  it('does not take a first page holding only its own build bucket as the whole list', async () => {
    const cloud = google({ lists: { 'storage.googleapis.com': json(200, { items: [{ name: `${GCP}-hv-build-source` }], nextPageToken: 'more' }) } });
    expect(await run(cloud)).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('incomplete') });
    untouched(cloud);
  });

  it('keeps the administrator token out of what it returns', async () => {
    const cloud = google();
    const result = await run(cloud, {}, { ok: false, error: 'tofu failed with Bearer token in its output' });
    expect(JSON.stringify(result)).not.toContain('token in');
    expect(result).toMatchObject({ success: false, status: 'blocked' });
  });

  it('needs the reviewed preview even when the project is already being deleted', async () => {
    const cloud = google({ state: 'DELETE_REQUESTED' });
    const preview = await run(cloud);
    expect(preview).toMatchObject({ success: true, warnings: [expect.stringContaining('connections')] });
    expect(await run(cloud, { previewId: '00000000-0000-4000-8000-000000000000', confirm: true })).toMatchObject({ success: false, status: 'blocked' });
    expect(connections).toHaveLength(4);
    const again = await run(cloud);
    expect(await run(cloud, { previewId: again.previewId, confirm: true })).toMatchObject({ success: true });
    expect(connections.map((entry) => entry.id)).toEqual(['c3']);
  });

  it('checks everything again on confirm and refuses a project that gained a database after the preview', async () => {
    const cloud = google();
    const preview = await run(cloud);
    cloud.lists.sqladmin = json(200, { items: [{ name: 'new-db' }] });
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'blocked', found: ['databases: new-db'] });
    untouched(cloud);
  });

  it('refuses a wrong, reused or expired preview', async () => {
    const cloud = google();
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: '00000000-0000-4000-8000-000000000000', confirm: true })).toMatchObject({ success: false, status: 'blocked' });
    now += 11 * 60_000;
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'blocked', error: expect.stringContaining('expired') });
    expect(await run(cloud, { confirm: true })).toMatchObject({ success: false, status: 'blocked' });
    untouched(cloud);
  });

  it('waits for the project to show as deleting, because Google answers the delete first', async () => {
    // Observed live on 2026-11-21: DELETE returned 200 and the next read still said ACTIVE.
    const cloud = google({ deleteAnswer: () => json(200, { name: 'operations/x' }) });
    cloud.onWait = () => { if (cloud.waits === 3) cloud.state = 'DELETE_REQUESTED'; };
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: true });
    expect(cloud.waits).toBe(3);
  });

  it('says the outcome is unconfirmed when an accepted delete never shows', async () => {
    const cloud = google({ deleteAnswer: () => json(200, {}) });
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'pending' });
    expect(connections).toHaveLength(4);
    expect(policies.value.gcpProjectRemovals).toEqual({ [GCP]: { stage: 'requested', requestId: preview.previewId, projectNumber: '4242' } });
    // A rejected retry cannot establish the outcome of the first accepted call.
    cloud.deleteAnswer = () => json(403);
    const retry = await run(cloud);
    expect(await run(cloud, { previewId: retry.previewId, confirm: true })).toMatchObject({ success: false, status: 'pending' });
    expect(policies.value.gcpProjectRemovals).toEqual({ [GCP]: { stage: 'requested', requestId: preview.previewId, projectNumber: '4242' } });
  });

  it.each([403, 200])('serializes overlapping confirmations when the first DELETE returns HTTP %s', async firstStatus => {
    const cloud = google();
    const original = await run(cloud);
    const reachedDelete = deferred<void>();
    const originalAnswer = deferred<Response>();
    cloud.deleteAnswer = () => { reachedDelete.resolve(); return originalAnswer.promise; };
    const inFlight = run(cloud, { previewId: original.previewId, confirm: true });
    await reachedDelete.promise;
    const again = await run(cloud);
    cloud.deleteAnswer = () => json(200, {});
    const overlapping = await run(cloud, { previewId: again.previewId, confirm: true });
    expect(overlapping.status).toBe('pending');
    expect(cloud.calls.filter(call => call.startsWith('DELETE'))).toHaveLength(1);
    expect(policies.value.gcpProjectRemovals).toMatchObject({ [GCP]: { stage: 'requested', requestId: original.previewId } });
    originalAnswer.resolve(json(firstStatus));
    await inFlight;
    if (firstStatus === 403) {
      expect(policies.value.gcpProjectRemovals).toEqual({});
      cloud.deleteAnswer = undefined;
      const fresh = await run(cloud);
      expect(await run(cloud, { previewId: fresh.previewId, confirm: true })).toMatchObject({ success: true });
      expect(cloud.calls.filter(call => call.startsWith('DELETE'))).toHaveLength(2);
    } else {
      expect(policies.value.gcpProjectRemovals).toMatchObject({ [GCP]: { stage: 'requested', requestId: original.previewId } });
      cloud.state = 'DELETE_REQUESTED';
      const settled = await run(cloud);
      expect(await run(cloud, { previewId: settled.previewId, confirm: true })).toMatchObject({ success: true });
      expect(cloud.calls.filter(call => call.startsWith('DELETE'))).toHaveLength(1);
    }
  });

  it('requires a fresh deletion preview after the request a pending-status preview observed has been refused', async () => {
    const cloud = google();
    const original = await run(cloud);
    const started = deferred<void>();
    const answer = deferred<Response>();
    cloud.deleteAnswer = () => { started.resolve(); return answer.promise; };
    const inFlight = run(cloud, { previewId: original.previewId, confirm: true });
    await started.promise;
    const observation = await run(cloud);
    expect(observation.status).toBe('pending');
    answer.resolve(json(403));
    await inFlight;
    cloud.deleteAnswer = undefined;
    expect(await run(cloud, { previewId: observation.previewId, confirm: true })).toMatchObject({ success: false, status: 'blocked' });
    expect(cloud.calls.filter(call => call.startsWith('DELETE'))).toHaveLength(1);
  });

  it('keeps the removal claim after a server error and a still-active lifecycle read', async () => {
    const cloud = google({ deleteAnswer: () => json(500) });
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'pending' });
    expect(policies.value.gcpProjectRemovals).toMatchObject({ [GCP]: { stage: 'requested', requestId: preview.previewId } });
  });

  it('reports a refused deletion as unchanged and keeps its access', async () => {
    const cloud = google({ deleteAnswer: () => json(403) });
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, error: expect.stringContaining('unchanged') });
    expect(connections).toHaveLength(4);
    expect(policies.value.gcpProjectRemovals).toEqual({});
    // A preview is used once.
    cloud.deleteAnswer = undefined;
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'blocked' });
    untouched({ ...cloud, calls: cloud.calls.slice(cloud.calls.lastIndexOf('DELETE cloudresourcemanager.googleapis.com') + 1) });
  });

  it('says the outcome is unknown, and keeps its access, when neither the delete nor the read after it answers', async () => {
    const cloud = google();
    const preview = await run(cloud);
    cloud.deleteAnswer = () => { cloud.state = 'GONE'; throw new Error('socket hang up'); };
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: false, status: 'pending' });
    expect(connections).toHaveLength(4);
  });

  it('after a lost answer, finds the project already deleting and finishes without a second delete', async () => {
    const cloud = google({ deleteAnswer: () => { cloud.state = 'DELETE_REQUESTED'; throw new Error('socket hang up'); } });
    const preview = await run(cloud);
    expect(await run(cloud, { previewId: preview.previewId, confirm: true })).toMatchObject({ success: true });
    expect(connections.map((entry) => entry.id)).toEqual(['c3']);
  });

  it('ignores this project’s deterministic shared state bucket by GCS location or recorded binding', async () => {
    const ownStateBucket = 'hv-state-' + canonicalJsonSha256(['o/r', 'demo', GCP, 'us-central1']).slice(0, 24);

    // Works via GCS bucket location even when no torn-down environment records remain locally.
    const byLocation = google({ lists: { 'storage.googleapis.com': json(200, { items: [
      { name: `${GCP}-hv-build-source`, location: 'US-CENTRAL1' },
      { name: ownStateBucket, location: 'US-CENTRAL1' },
    ] }) } });
    const preview = await run(byLocation);
    expect(preview).toMatchObject({ success: true, mode: 'preview', previewId: expect.any(String) });
    untouched(byLocation);

    // Works via the torn-down environment's recorded projectState binding even if location is omitted.
    environments.push({ name: 'production', platformBindings: {
      provider: 'cloudrun', projectId: GCP, environmentId: 'us-central1',
      projectState: {
        version: 1, project: 'p1', environment: 'env-1', repository: 'o/r', stage: 'active',
        store: { provider: 'gcp', project: GCP, region: 'us-central1', bucket: ownStateBucket },
        partitions: [{ environmentId: 'env-1', partition: 'environment' }],
      },
    } });
    const byBinding = google({ lists: { 'storage.googleapis.com': json(200, { items: [{ name: ownStateBucket }] }) } });
    const bindingPreview = await run(byBinding);
    expect(bindingPreview).toMatchObject({ success: true, mode: 'preview', previewId: expect.any(String) });
    untouched(byBinding);

    // Confirming the preview deletes the project and forgets its access.
    expect(await run(byBinding, { previewId: bindingPreview.previewId, confirm: true })).toMatchObject({ success: true, mode: 'confirm' });
  });

  it('still blocks foreign hv-state buckets and forged projectState bucket bindings', async () => {
    const otherAppStateBucket = 'hv-state-' + canonicalJsonSha256(['o/other', 'other', GCP, 'us-central1']).slice(0, 24);

    // Another app's hv-state bucket must still block deletion.
    const foreignState = google({ lists: { 'storage.googleapis.com': json(200, { items: [{ name: otherAppStateBucket, location: 'US-CENTRAL1' }] }) } });
    expect(await run(foreignState)).toMatchObject({ success: false, status: 'blocked', found: [`storage buckets: ${otherAppStateBucket}`] });
    untouched(foreignState);

    // A forged projectState binding pointing at a user data bucket cannot cause it to be ignored.
    environments.push({ name: 'forged', platformBindings: {
      provider: 'cloudrun', projectId: GCP, environmentId: 'us-central1',
      projectState: {
        version: 1, project: 'p1', environment: 'env-2', repository: 'o/r', stage: 'active',
        store: { provider: 'gcp', project: GCP, region: 'us-central1', bucket: 'demo-user-uploads' },
        partitions: [{ environmentId: 'env-2', partition: 'environment' }],
      },
    } });
    const userBucket = google({ lists: { 'storage.googleapis.com': json(200, { items: [{ name: 'demo-user-uploads', location: 'US-CENTRAL1' }] }) } });
    expect(await run(userBucket)).toMatchObject({ success: false, status: 'blocked', found: ['storage buckets: demo-user-uploads'] });
    untouched(userBucket);
  });
});
