import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectStateBindingSchema } from '../../domain/spec/project-engine-state.js';
import { domainHandoffBlocker } from '../../domain/services/domain-handoff-guard.js';
import * as google from '../../domain/services/cloud-prepare.execute.js';
import { handoffReviewSchema, type HandoffReview } from '../../domain/plan/domain-handoff.js';
import { mergeRepoPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import * as handoff from '../domain-handoff.js';
import { publishEdgeDomainDnsState } from '../dns-engine.js';
import { engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { describeMovedDomainRecord, movedDomainRecordDeps, publishMovedDomainRecord, sharedDnsStateAccess, syncMovedDomainRecord, type SharedRecordStore } from '../moved-domain-record.js';

const hostname = 'example.com';
const lineage = '0f0e0d0c-0b0a-0908-0706-050403020100';
const repository = 'acme/example';
const gcpProject = 'example-project-1';

function fakeStore() {
  const state = { value: undefined as unknown, generation: 0, unreadable: false };
  const store: SharedRecordStore = {
    read: async () => state.unreadable ? { status: 'unknown', reason: 'Google Cloud Storage answered 403.' }
      : state.value === undefined ? { status: 'absent' } : { status: 'present', value: structuredClone(state.value), generation: String(state.generation) },
    write: async (value, generation) => {
      if (state.unreadable || generation !== String(state.generation)) return { ok: false, reason: 'The shared copy changed.' };
      state.value = structuredClone(value);
      state.generation += 1;
      return { ok: true, generation: String(state.generation) };
    },
  };
  return { state, store };
}

describe('sharing the record of a moved address between computers', () => {
  let dir: string;
  let computers = 0;
  beforeEach(() => {
    SqliteAdapter.resetInstance();
    dir = mkdtempSync(path.join(tmpdir(), 'hv-moved-domain-record-'));
    SqliteAdapter.getInstance(path.join(dir, 'test.db')).migrate();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance(); rmSync(dir, { recursive: true, force: true }); });

  /** One computer. `managementState` chooses whether the target keeps its infrastructure records in the project's cloud storage. */
  function computer(mode: 'project' | 'local' | 'unset' = 'project', forwarding = true) {
    const managementState = mode === 'unset' ? undefined : mode;
    const ctx = createCommandContext();
    const projectId = randomUUID(), targetId = randomUUID(), name = `example-${++computers}`;
    const app = ctx.repos.projects.create({ name, defaultPlatform: 'cloudrun', gitRemoteUrl: `https://github.com/${repository}.git` }, projectId);
    const saved = new SpecStore().replace(app, { version: 1, project: name, environments: {
      next: { hosting: { provider: 'cloudrun', gcpProjectId: gcpProject, region: 'us-central1', ...(managementState && { managementState }) }, services: { web: {} },
        ...(forwarding && { edgeDomain: { hostname, service: 'web', fromEnvironment: 'production' } }) },
    } });
    const bucket = 'hv-state-' + canonicalJsonSha256([repository, name, gcpProject, 'us-central1']).slice(0, 24);
    const projectState = { version: 1, repository, project: projectId, environment: targetId, stage: 'active',
      store: { provider: 'gcp', project: gcpProject, region: 'us-central1', bucket }, partitions: [{ environmentId: targetId, partition: 'environment' }] };
    const target = ctx.repos.environments.create({ projectId, name: 'next',
      platformBindings: { provider: 'cloudrun', ...(managementState === 'project' && { projectState }) } });
    const source = ctx.repos.environments.create({ projectId, name: 'production', platformBindings: { provider: 'railway' } });
    const review: HandoffReview = handoffReviewSchema.parse({ hostname, projectId, sourceEnvironment: 'production', sourceId: 'publisher-source-id',
      targetEnvironment: 'next', targetId: target.id, targetService: 'web', sourceProvider: 'railway', providerProjectId: 'rail-project',
      providerEnvironmentId: 'rail-env', sourceService: 'web', sourceServiceId: 'web-id', attachmentId: 'attachment-id',
      zone: { provider: 'cloudflare', zoneId: 'zone', zoneName: hostname, scope: { accountId: 'account' } }, dnsConnectionId: 'publisher-connection',
      recordId: 'zone/record', recordAddress: 'cloudflare_dns_record.record_1', verification: [],
      edge: { hostname, accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'forwarder', contentHash: 'hash',
        origin: 'https://next-a1.run.app', targetFingerprint: '1'.repeat(64) } });
    const dnsBinding = (records: unknown[]) => ({ version: 1, zone: review.zone, domain: hostname, zoneNativeId: 'zone', zoneFingerprint: 'fingerprint',
      ownedOwners: records.length ? ['hosting-domain'] : [], ownerDomains: { 'hosting-domain': hostname },
      recordsEncrypted: ctx.secretStore.encryptObject(records), ownersEncrypted: ctx.secretStore.encryptObject({}),
      configurationEncrypted: ctx.secretStore.encryptObject({ files: {}, resources: {} }) });
    const params = { project: app, spec: saved.spec, environmentName: 'next', specRevision: saved.revision };
    const current = () => ctx.repos.environments.findById(target.id)!;
    const blocker = () => domainHandoffBlocker(params.spec, 'next', current());
    /** What the computer that moved the address holds after the move. */
    const holdRecord = (records: unknown[] = [{ owner: 'hosting-domain' }]) => {
      ctx.repos.environments.updatePlatformBindings(target.id, { edgeDomain: review, 'dnsEngine_edge-domain': dnsBinding(records) });
      ctx.repos.environments.updatePlatformBindings(source.id, { edgeDomainReleased: { hostname, targetId: target.id, sourceService: 'web' } });
    };
    return { ctx, app, params, target, source, review, current, blocker, holdRecord, bucket };
  }

  function share(store: SharedRecordStore) {
    vi.spyOn(movedDomainRecordDeps, 'store').mockResolvedValue(store);
    const publishDnsState = vi.spyOn(movedDomainRecordDeps, 'publishDnsState').mockResolvedValue({ lineage });
    vi.spyOn(movedDomainRecordDeps, 'localConnectionId').mockResolvedValue('this-computer-connection');
    vi.spyOn(movedDomainRecordDeps, 'token').mockResolvedValue('operator-token');
    return { publishDnsState };
  }

  /** The owner's computer publishes, so the shared store holds what a real publish writes. */
  async function published(records?: unknown[]) {
    const shared = fakeStore();
    const mocks = share(shared.store);
    const owner = computer();
    owner.holdRecord(records);
    const first = await syncMovedDomainRecord(owner.ctx, owner.params);
    return { shared, owner, first, ...mocks };
  }

  it('reads the shared record with the repository key for the same Google project', async () => {
    const { ctx, params, target } = computer();
    const admin = vi.spyOn(google, 'getDefaultAdminAccessToken').mockRejectedValue(new Error('No administrator sign-in'));
    const projectState = projectStateBindingSchema.parse(target.platformBindings.projectState);
    if (projectState.store.provider !== 'gcp') throw new Error('Expected a Google project state store');
    const deployment = `deployer@${gcpProject}.iam.gserviceaccount.com`;
    ctx.repos.environments.updatePlatformBindings(target.id, { projectState: { ...projectState, googleOperator: {
      deployment: { email: deployment, id: '123456' },
      runtime: { email: `runtime@${gcpProject}.iam.gserviceaccount.com`, id: '654321' },
    } } });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const connection = ctx.repos.connections.upsert({ provider: 'cloudrun', scope: repository,
      credentialsEncrypted: ctx.secretStore.encryptObject({ projectId: gcpProject, credentials: JSON.stringify({
        type: 'service_account', project_id: gcpProject, client_email: deployment, private_key: privateKey,
      }) }) });
    ctx.repos.connections.updateStatus(connection.id, 'verified');
    const name = encodeURIComponent(`hypervibe/v1/records/${params.project.id}/${target.id}/moved-domain.json`);
    const recordUrl = `https://storage.googleapis.com/storage/v1/b/${projectState.store.bucket}/o/${name}?alt=media`;
    const provider = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'project-token', expires_in: 3600 });
      if (url === recordUrl && new Headers(init?.headers).get('Authorization') === 'Bearer project-token') return new Response(null, { status: 404 });
      throw new Error('Unexpected provider request');
    });
    vi.stubGlobal('fetch', provider);

    expect(await syncMovedDomainRecord(ctx, params)).toEqual({ notes: [] });
    expect(provider.mock.calls.map(([url]) => url)).toEqual(['https://oauth2.googleapis.com/token', recordUrl]);
    expect(admin).not.toHaveBeenCalled();
  });

  it('blocks a shared store in a different Google project before reading it', async () => {
    const { ctx, params } = computer();
    params.spec.environments.next!.hosting.gcpProjectId = 'other-google-project';
    const token = vi.spyOn(movedDomainRecordDeps, 'token').mockResolvedValue('project-token');
    const provider = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', provider);

    expect(await syncMovedDomainRecord(ctx, params)).toMatchObject({ blocked: expect.stringContaining('does not match this repository and cloud project') });
    expect(token).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('publishes a record that exists only on this computer the next time the environment is planned (upgrade)', async () => {
    const { shared, owner, first, publishDnsState } = await published();
    expect(first.blocked).toBeUndefined();
    expect(first.notes.join(' ')).toMatch(/now saved in the project's shared cloud storage/);
    expect(shared.state.value).toMatchObject({ version: 1, environment: owner.target.id,
      record: { edgeDomain: { hostname, targetId: owner.target.id }, released: { hostname }, dns: { records: [{ owner: 'hosting-domain' }] }, dnsLineage: lineage } });
    expect(JSON.stringify(shared.state.value)).not.toMatch(/Encrypted/);
    expect(publishDnsState).toHaveBeenCalledOnce();
    expect(owner.current().platformBindings.edgeDomainShared).toEqual({ generation: '1', dnsLineage: lineage });
    expect(owner.current().platformBindings.edgeDomain).toEqual(owner.review);
    // Nothing more to say or write once both copies agree.
    expect(await syncMovedDomainRecord(owner.ctx, owner.params)).toEqual({ notes: [] });
    expect(shared.state.generation).toBe(1);
    expect(owner.blocker()).toBeUndefined();
  });

  it('keeps working from this computer when the first publish fails', async () => {
    const shared = fakeStore();
    const { publishDnsState } = share(shared.store);
    publishDnsState.mockResolvedValue({ failed: 'Google Cloud Storage could not be reached.' });
    const owner = computer();
    owner.holdRecord();
    const result = await syncMovedDomainRecord(owner.ctx, owner.params);
    expect(result.blocked).toBeUndefined();
    expect(result.notes.join(' ')).toMatch(/still kept only on this computer/);
    expect(shared.state.value).toBeUndefined();
    expect(owner.current().platformBindings.edgeDomain).toEqual(owner.review);
    expect(owner.blocker()).toBeUndefined();
  });

  it.each([false, true])('restores a switched hostname on a teammate’s computer across Worker withdrawal (%s)', async withdrawn => {
    const { shared, owner } = await published();
    const env = owner.params.spec.environments.next!;
    delete env.edgeDomain;
    env.domain = hostname;
    env.dns = { provider: 'cloudflare', zone: { id: owner.review.zone.zoneId, accountId: owner.review.zone.scope.accountId!, name: owner.review.zone.zoneName } };
    const rollback = { hostname, googleHost: 'hv-origin.example.com' };
    owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, withdrawn
      ? { edgeDomain: undefined, directDomain: owner.review } : { directDomainSwitch: rollback });
    await publishMovedDomainRecord(owner.ctx, owner.params);
    expect(shared.state.value).toMatchObject({ record: withdrawn ? { serving: 'google' } : { directSwitch: rollback } });
    owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, { edgeDomain: undefined, directDomain: undefined, directDomainSwitch: undefined,
      'dnsEngine_edge-domain': undefined, edgeDomainShared: undefined });
    expect((await syncMovedDomainRecord(owner.ctx, owner.params)).blocked).toBeUndefined();
    const restored = owner.current().platformBindings;
    expect(restored[withdrawn ? 'directDomain' : 'edgeDomain']).toMatchObject({ hostname });
    expect(restored[withdrawn ? 'edgeDomain' : 'directDomain']).toBeUndefined();
    expect(restored.directDomainSwitch).toEqual(withdrawn ? undefined : rollback);
    expect(restored['dnsEngine_edge-domain']).toBeDefined();
  });

  it('lets a teammate with no local record use the shared one, and says so', async () => {
    const { shared, owner: teammate } = await published();
    // A clone on another computer: the same project and environment, but none of the records kept outside the repository.
    teammate.ctx.repos.environments.updatePlatformBindings(teammate.target.id, { edgeDomain: undefined, 'dnsEngine_edge-domain': undefined, edgeDomainShared: undefined });
    teammate.ctx.repos.environments.updatePlatformBindings(teammate.source.id, { edgeDomainReleased: undefined });
    expect(teammate.blocker()).toMatch(/Review the hostname transfer/);
    const result = await syncMovedDomainRecord(teammate.ctx, teammate.params);
    expect(result.blocked).toBeUndefined();
    expect(result.notes.join(' ')).toMatch(/Using the shared record a teammate saved/);
    expect(teammate.blocker()).toBeUndefined();
    const bindings = teammate.current().platformBindings as Record<string, any>;
    expect(bindings.edgeDomain).toMatchObject({ hostname, targetId: teammate.target.id, dnsConnectionId: 'this-computer-connection', sourceId: 'publisher-source-id' });
    expect(teammate.ctx.secretStore.decryptObject(bindings['dnsEngine_edge-domain'].recordsEncrypted)).toEqual([{ owner: 'hosting-domain' }]);
    expect(bindings.edgeDomainShared).toEqual({ generation: '1', dnsLineage: lineage });
    expect(teammate.ctx.repos.environments.findById(teammate.source.id)!.platformBindings.edgeDomainReleased).toMatchObject({ hostname, targetId: teammate.target.id });
    expect(shared.state.generation).toBe(1);
    expect(await syncMovedDomainRecord(teammate.ctx, teammate.params)).toEqual({ notes: [] });
  });

  it('asks one question when the two copies differ, and does what each answer says', async () => {
    const { shared, owner } = await published();
    // A teammate removed the DNS record from another computer: the shared copy moved on.
    const moved = structuredClone(shared.state.value) as { record: { dns: { records: unknown[]; ownedOwners: string[] } } };
    moved.record.dns.records = [];
    moved.record.dns.ownedOwners = [];
    shared.state.value = moved;
    shared.state.generation = 2;
    const local = structuredClone(owner.current().platformBindings);
    const asked = await syncMovedDomainRecord(owner.ctx, owner.params);
    expect(asked.blocked).toBe(`This computer's record of the moved address ${hostname} differs from the copy in the project's shared cloud storage. Hypervibe does not guess which one is right. Run hv_plan scope="domain-handoff" for next with sharedRecord="use-shared" to replace this computer's copy with the shared one, or sharedRecord="keep-local" to make this computer's copy the shared one. Check with whoever last changed this address if you are unsure.`);
    expect(owner.current().platformBindings).toEqual(local);
    expect(shared.state.generation).toBe(2);

    const kept = await syncMovedDomainRecord(owner.ctx, owner.params, 'keep-local');
    expect(kept.blocked).toBeUndefined();
    expect(kept.notes.join(' ')).toMatch(/You chose to keep this computer's copy/);
    expect(shared.state.value).toMatchObject({ record: { dns: { records: [{ owner: 'hosting-domain' }] } } });
    expect(shared.state.generation).toBe(3);

    shared.state.value = moved;
    shared.state.generation = 4;
    const used = await syncMovedDomainRecord(owner.ctx, owner.params, 'use-shared');
    expect(used.blocked).toBeUndefined();
    expect(used.notes.join(' ')).toMatch(/You chose the shared copy/);
    const bindings = owner.current().platformBindings as Record<string, any>;
    expect(owner.ctx.secretStore.decryptObject(bindings['dnsEngine_edge-domain'].recordsEncrypted)).toEqual([]);
    expect(bindings.edgeDomainShared).toEqual({ generation: '4', dnsLineage: lineage });
    expect(shared.state.generation).toBe(4);
    expect(await syncMovedDomainRecord(owner.ctx, owner.params)).toEqual({ notes: [] });
  });

  it('stops when the shared copy cannot be read, and never treats that as no record', async () => {
    const shared = fakeStore();
    const { publishDnsState } = share(shared.store);
    shared.state.unreadable = true;
    for (const machine of [computer(), computer()]) {
      const local = structuredClone(machine.current().platformBindings);
      const result = await syncMovedDomainRecord(machine.ctx, machine.params);
      expect(result.blocked).toMatch(/could not read the shared record of the moved address for next/);
      expect(result.blocked).toMatch(/Google Cloud Storage answered 403\./);
      expect(machine.current().platformBindings).toEqual(local);
      machine.holdRecord();
      expect((await syncMovedDomainRecord(machine.ctx, machine.params)).blocked).toMatch(/could not read the shared record/);
    }
    expect(publishDnsState).not.toHaveBeenCalled();
    expect(shared.state.value).toBeUndefined();
  });

  it('refuses a shared copy written for another environment or in a shape it does not know', async () => {
    const { shared } = await published();
    const teammate = computer();
    for (const value of [shared.state.value, { version: 2 }, 'text']) {
      shared.state.value = value;
      const result = await syncMovedDomainRecord(teammate.ctx, teammate.params);
      expect(result.blocked).toMatch(/could not read the shared record/);
      expect(teammate.current().platformBindings.edgeDomain).toBeUndefined();
    }
  });

  it('clears the shared copy when forwarding is stopped, so no other computer brings it back', async () => {
    const { shared, owner } = await published();
    const stale = structuredClone(owner.current().platformBindings);
    // What the release step leaves behind on the computer that ran it.
    owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, { edgeDomain: undefined, 'dnsEngine_edge-domain': undefined });
    expect(await publishMovedDomainRecord(owner.ctx, owner.params)).toBeUndefined();
    expect(shared.state.value).toEqual({ version: 1, environment: owner.target.id, record: null });
    expect(owner.current().platformBindings.edgeDomainShared).toBeUndefined();
    expect(await syncMovedDomainRecord(owner.ctx, owner.params)).toEqual({ notes: [] });
    expect(owner.current().platformBindings.edgeDomain).toBeUndefined();

    // Another computer still holding the old record is asked; it is never published again on its own.
    owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, stale);
    expect((await syncMovedDomainRecord(owner.ctx, owner.params)).blocked).toMatch(/differs from the copy in the project's shared cloud storage/);
    expect(shared.state.value).toMatchObject({ record: null });
    const used = await syncMovedDomainRecord(owner.ctx, owner.params, 'use-shared');
    expect(used.notes.join(' ')).toMatch(/You chose the shared copy/);
    expect(owner.current().platformBindings).not.toHaveProperty('edgeDomain');
    expect(owner.current().platformBindings).not.toHaveProperty('dnsEngine_edge-domain');
    expect(owner.ctx.repos.environments.findById(owner.source.id)!.platformBindings.edgeDomainReleased).toBeUndefined();
  });

  it('asks before bringing back a record this computer released but could not clear from the shared store', async () => {
    const { shared, owner } = await published();
    owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, { edgeDomain: undefined, 'dnsEngine_edge-domain': undefined });
    shared.state.unreadable = true;
    expect(await publishMovedDomainRecord(owner.ctx, owner.params)).toMatch(/could not be updated/);
    shared.state.unreadable = false;
    expect((await syncMovedDomainRecord(owner.ctx, owner.params)).blocked).toMatch(/differs from the copy/);
    expect(owner.current().platformBindings.edgeDomain).toBeUndefined();
    await syncMovedDomainRecord(owner.ctx, owner.params, 'keep-local');
    expect(shared.state.value).toMatchObject({ record: null });
  });

  it('publishes after a step changes the record, and refuses to overwrite a copy someone else changed meanwhile', async () => {
    const { shared, owner } = await published();
    owner.holdRecord([]);
    expect(await publishMovedDomainRecord(owner.ctx, owner.params)).toBeUndefined();
    expect(shared.state.value).toMatchObject({ record: { dns: { records: [] } } });
    expect(owner.current().platformBindings.edgeDomainShared).toMatchObject({ generation: '2' });
    shared.state.generation = 7;
    owner.holdRecord([{ owner: 'hosting-domain' }]);
    expect(await publishMovedDomainRecord(owner.ctx, owner.params)).toMatch(/could not be updated/);
    expect(shared.state.value).toMatchObject({ record: { dns: { records: [] } } });
  });

  it('lets status say how the two copies compare without changing either, or moving any DNS state', async () => {
    const { shared, owner, publishDnsState } = await published();
    const write = vi.spyOn(shared.store, 'write');
    publishDnsState.mockClear();
    const snapshot = () => JSON.stringify([owner.current().platformBindings, owner.ctx.repos.environments.findById(owner.source.id)!.platformBindings, shared.state.value, shared.state.generation]);
    const sharedCopy = structuredClone(shared.state.value) as { record: { dns: { records: unknown[] } } };
    const local = structuredClone(owner.current().platformBindings);
    const cases: Array<[string, () => void, RegExp | undefined]> = [
      ['same', () => undefined, undefined],
      ['shared copy different', () => { shared.state.value = { ...sharedCopy, record: { ...sharedCopy.record, dns: { ...sharedCopy.record.dns, records: [] } } }; shared.state.generation = 2; },
        /differs from the copy in the project's shared cloud storage\. Status changed nothing\. The next hv_plan for next will ask which one to keep/],
      ['stopped elsewhere', () => { shared.state.value = { version: 1, environment: owner.target.id, record: null }; }, /differs from the copy.*will ask which one to keep/],
      ['only on this computer', () => { shared.state.value = undefined; shared.state.generation = 0;
        owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, { edgeDomainShared: undefined }); }, /only on this computer.*will save it there for your teammates/],
      ['only in the shared store', () => { shared.state.value = sharedCopy; shared.state.generation = 1;
        owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, { edgeDomain: undefined, 'dnsEngine_edge-domain': undefined, edgeDomainShared: undefined }); },
        /A teammate saved a record.*not on this computer yet.*will bring it here/],
      ['could not be read', () => { owner.ctx.repos.environments.updatePlatformBindings(owner.target.id, local); shared.state.unreadable = true; },
        /could not read the shared record.*this computer's copy only.*plans for next will stop/],
    ];
    const commands = new CommandRegistry();
    registerCoreTools(commands, owner.ctx);
    for (const [label, arrange, expected] of cases) {
      arrange();
      const before = snapshot();
      const notes = await describeMovedDomainRecord(owner.ctx, owner.params);
      if (expected) expect(notes.join(' '), label).toMatch(expected); else expect(notes, label).toEqual([]);
      // The same through the real command: whatever else status reports, it carries the note and writes nothing.
      const status = await commands.execute('hv_status', { project: owner.app.id, env: 'next' });
      if (expected) expect((status.warnings ?? []).join(' '), label).toMatch(expected);
      expect(snapshot(), label).toBe(before);
    }
    expect(write).not.toHaveBeenCalled();
    expect(publishDnsState).not.toHaveBeenCalled();
    expect(movedDomainRecordDeps.localConnectionId).not.toHaveBeenCalled();
  });

  it('leaves an environment that keeps its records on one computer exactly as before', async () => {
    const read = vi.fn(async () => { throw new Error('no network in this test'); });
    vi.stubGlobal('fetch', read);
    for (const mode of ['local', 'unset'] as const) {
      const machine = computer(mode);
      machine.holdRecord();
      const local = structuredClone(machine.current().platformBindings);
      expect(await syncMovedDomainRecord(machine.ctx, machine.params)).toEqual({ notes: [], singleComputer: expect.stringMatching(/kept only on this computer/) });
      expect(await publishMovedDomainRecord(machine.ctx, machine.params)).toBeUndefined();
      expect(machine.current().platformBindings).toEqual(local);
      expect(await sharedDnsStateAccess(machine.ctx, machine.app, machine.current())).toBeUndefined();
      expect(machine.blocker()).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('does not look at the shared store for an environment with no moved address', async () => {
    const shared = fakeStore();
    share(shared.store);
    shared.state.unreadable = true;
    const machine = computer('project', false);
    expect(await syncMovedDomainRecord(machine.ctx, machine.params)).toEqual({ notes: [] });
    expect(movedDomainRecordDeps.store).not.toHaveBeenCalled();
  });

  it('reads and writes one object in the project state bucket, replacing only the copy it read', async () => {
    const machine = computer();
    vi.spyOn(movedDomainRecordDeps, 'token').mockResolvedValue('operator-token');
    const object = `hypervibe/v1/records/${machine.app.id}/${machine.target.id}/moved-domain.json`;
    const calls: Array<{ url: string; method: string }> = [];
    let status = 404;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer operator-token');
      if (init?.method === 'POST') return new Response(JSON.stringify({ generation: '42' }), { status: 200 });
      return status === 200 ? new Response(JSON.stringify({ version: 1 }), { status, headers: { 'x-goog-generation': '41' } }) : new Response('{}', { status });
    }));
    const store = await movedDomainRecordDeps.store(machine.ctx, machine.app, machine.params.spec, machine.current());
    if (!store || 'unknown' in store) throw new Error('expected the project store');
    expect(await store.read()).toEqual({ status: 'absent' });
    status = 200;
    expect(await store.read()).toEqual({ status: 'present', value: { version: 1 }, generation: '41' });
    status = 403;
    expect(await store.read()).toMatchObject({ status: 'unknown' });
    expect(await store.write({ version: 1 }, '41')).toEqual({ ok: true, generation: '42' });
    expect(calls[0]!.url).toBe(`https://storage.googleapis.com/storage/v1/b/${machine.bucket}/o/${encodeURIComponent(object)}?alt=media`);
    expect(calls.at(-1)).toEqual({ method: 'POST',
      url: `https://storage.googleapis.com/upload/storage/v1/b/${machine.bucket}/o?uploadType=media&name=${encodeURIComponent(object)}&ifGenerationMatch=41` });
  });

  it('refuses a state bucket the repository file names but this project does not own', async () => {
    const machine = computer();
    const binding = machine.current().platformBindings.projectState as { store: { bucket: string } };
    machine.ctx.repos.environments.updatePlatformBindings(machine.target.id, { projectState: { ...binding, store: { ...binding.store, bucket: 'hv-state-' + 'a'.repeat(24) } } });
    expect(await movedDomainRecordDeps.store(machine.ctx, machine.app, machine.params.spec, machine.current())).toMatchObject({ unknown: expect.any(String) });
  });

  it('points the DNS engine at the project store once the record is shared', async () => {
    const { owner } = await published();
    vi.spyOn(movedDomainRecordDeps, 'token').mockResolvedValue('operator-token');
    const access = await sharedDnsStateAccess(owner.ctx, owner.app, owner.current());
    expect(access).toMatchObject({ env: { GOOGLE_OAUTH_ACCESS_TOKEN: 'operator-token' }, redact: ['operator-token'] });
    const state = access!.projectState({ provider: 'dns-cloudflare', projectId: owner.app.id, environmentId: 'publisher-source-id', partition: 'environment' });
    expect(state).toMatchObject({ lineage, backend: { gcs: { bucket: owner.bucket, prefix: `hypervibe/v1/dns-cloudflare/${owner.app.id}/publisher-source-id/environment` } } });
    expect(state.encryption).toContain(`projects/${gcpProject}/locations/us-central1/keyRings/${owner.bucket}/cryptoKeys/engine`);
    expect(() => access!.projectState({ provider: 'gcp', projectId: owner.app.id, environmentId: owner.target.id, partition: 'environment' })).toThrow();
  });

  it('copies the DNS state behind the record into the project store without touching the local file', async () => {
    const { owner } = await published();
    const access = { env: { GOOGLE_OAUTH_ACCESS_TOKEN: 'operator-token' }, redact: ['operator-token'], projectState: vi.fn() };
    const migrateProjectState = vi.fn(async (_: { state: unknown; sourceDigest: string; auth: { env: unknown; projectState: unknown } }) => ({ ok: true as const, lineage }));
    const deps = { engine: async () => ({ migrateProjectState }) as never };
    const state = { provider: 'dns-cloudflare', projectId: owner.app.id, environmentId: 'publisher-source-id', partition: 'environment' as const };
    // Engine state lives under Hypervibe's data folder. Point that at this test's own folder.
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    try {
      expect(await publishEdgeDomainDnsState(owner.ctx, owner.app, owner.current(), access, deps)).toEqual({ failed: 'the DNS state for the address is not on this computer' });
      const { root, statePath } = engineStatePaths(state);
      expect(root.startsWith(dir)).toBe(true);
      mkdirSync(root, { recursive: true });
      writeFileSync(statePath, 'encrypted-state');
      expect(await publishEdgeDomainDnsState(owner.ctx, owner.app, owner.current(), access, deps)).toEqual({ lineage });
      expect(migrateProjectState.mock.calls[0]![0]).toMatchObject({ state, sourceDigest: createHash('sha256').update('encrypted-state').digest('hex'),
        auth: { env: access.env, projectState: access.projectState } });
      expect(readFileSync(statePath, 'utf8')).toBe('encrypted-state');
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps the shared-copy marker out of the committed bindings file, and refuses one that arrives in it', () => {
    expect(mergeRepoPlatformBindings({ edgeDomainShared: { generation: '3' }, provider: 'cloudrun' }, { provider: 'cloudrun' }))
      .toMatchObject({ edgeDomainShared: { generation: '3' } });
    expect(() => mergeRepoPlatformBindings({ provider: 'cloudrun' }, { provider: 'cloudrun', edgeDomainShared: { generation: '3' } })).toThrow(/cannot be imported/);
  });

  it('takes the answer through hv_plan scope="domain-handoff" on the shared CLI and MCP command', async () => {
    const { owner, shared } = await published();
    shared.state.value = { version: 1, environment: owner.target.id, record: null };
    shared.state.generation = 2;
    const commands = new CommandRegistry();
    registerCoreTools(commands, owner.ctx);
    const schema = commands.get('hv_plan')!.inputSchema;
    expect(schema.safeParse({ env: 'next', scope: 'domain-handoff', sharedRecord: 'use-shared' }).success).toBe(true);
    expect(schema.safeParse({ env: 'next', scope: 'domain-handoff', sharedRecord: 'newest' }).success).toBe(false);
    const plan = vi.spyOn(handoff, 'planDomainHandoff').mockResolvedValue({ blocked: ['reached the handoff plan'] });
    const asked = await commands.execute('hv_plan', { project: owner.app.id, env: 'next', scope: 'domain-handoff' });
    expect(asked).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/sharedRecord="use-shared"/)] } } });
    const other = await commands.execute('hv_plan', { project: owner.app.id, env: 'next', scope: 'infrastructure' });
    expect(other).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/differs from the copy/)] } } });
    expect(await commands.execute('hv_plan', { project: owner.app.id, env: 'next', scope: 'infrastructure', sharedRecord: 'use-shared' }))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/sharedRecord applies to scope="domain-handoff" only/) } });
    expect(plan).not.toHaveBeenCalled();
    await commands.execute('hv_plan', { project: owner.app.id, env: 'next', scope: 'domain-handoff', sharedRecord: 'use-shared' });
    expect(plan).toHaveBeenCalledOnce();
    expect(owner.current().platformBindings.edgeDomain).toBeUndefined();
  });
});
