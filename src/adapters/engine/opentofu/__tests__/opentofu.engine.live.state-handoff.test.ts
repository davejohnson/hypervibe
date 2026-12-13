/**
 * Runs the managed pinned OpenTofu binary in ordinary acceptance. Uses only
 * the built-in terraform_data resource, so it
 * needs no cloud account; the Cloud Run validation step downloads the pinned
 * Google provider and verifies its checksum.
 */
import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EngineStateIdentity } from '../../../../domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../engine.js';
import { configurationDigest, encryptionEnvironment, engineStatePaths, fileDigest } from '../workspace.js';
import { cipher, builtinBackend, config, auth, useLiveEngine } from './live-engine.fixture.js';

describe('OpenTofu engine (real binary, no cloud writes): moving state between installations', () => {
  const live = useLiveEngine();
  const { dataDir, state } = live;
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(() => { engine = live.engine; binary = live.binary; });

  it.concurrent('plans and applies from a second installation while keeping the other project resource', async () => {
    // A private local backend stands in for the project-owned backend. Each operator
    // has independent keys and plan files. The built-in resource needs no cloud access.
    const projectDir = fs.mkdtempSync(path.join(dataDir, 'project-'));
    const projectFile = path.join(projectDir, 'state');
    const projectKey = 'project-owned-example-passphrase-123456789';
    const firstDir = fs.mkdtempSync(path.join(dataDir, 'first-'));
    const secondDir = fs.mkdtempSync(path.join(dataDir, 'second-'));
    const operator = (home: string, prefix: string) => new OpenTofuEngine({ binary, dataDir: home, cipher: {
      encrypt: plain => prefix + ':' + plain,
      decrypt: value => { if (!value.startsWith(prefix + ':')) throw new Error('Wrong operator'); return value.slice(prefix.length + 1); },
    } });
    const projectAuth = { ...auth, projectState: () => ({
      backend: { local: { path: projectFile } }, encryption: encryptionEnvironment(projectKey, 'project').TF_ENCRYPTION!,
    }) };
    const identity: EngineStateIdentity = { ...state, environmentId: 'team' };
    const target = { backend: builtinBackend, auth: projectAuth, state: identity };
    const first = operator(firstDir, 'alice');
    const both = config({ retired: { input: 'first' }, retained: { input: 'second' } });
    const initial = await first.plan({ ...target, configuration: both, planId: 'create' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = Object.keys(both.resources);
    expect((await first.apply({ ...target, planId: 'create', segment: { ...initial.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual(Object.fromEntries(addresses.map(address => [address, 'succeeded'])));
    const inspect = (engine: OpenTofuEngine) => engine.inspectState({ ...target, configuration: both,
      project: raw => Object.fromEntries((raw as { values: { root_module: { resources: Array<{ address: string; values: { id: string } }> } } })
        .values.root_module.resources.map(r => [r.address, r.values.id])) });
    const original = await inspect(first);
    if (!original.ok || !original.present) throw new Error('First operator has no applied state');
    const earlier = await first.plan({ ...target, configuration: { ...config({ retained: { input: 'changed by Alice' } }), resources: both.resources }, planId: 'outdated' });
    if (!earlier.ok) throw new Error(earlier.error);
    const offline = firstDir + '-offline';
    fs.renameSync(firstDir, offline);
    const second = operator(secondDir, 'bob');
    const expanded = config({ retired: { input: 'first' }, retained: { input: 'second' }, added: { input: 'third' } });
    const addition = await second.plan({ ...target, configuration: expanded, planId: 'add' });
    if (!addition.ok) throw new Error(addition.error);
    expect(addition.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:added', 'create']]);
    const adding = ['terraform_data.added'];
    expect((await second.apply({ ...target, planId: 'add', segment: { ...addition.segment, addresses: adding }, approvedAddresses: adding })).outcomes)
      .toEqual({ 'terraform_data.added': 'succeeded' });
    const expandedState = await inspect(second);
    if (!expandedState.ok || !expandedState.present) throw new Error('Teammate could not read the expanded state');
    expect(expandedState.value).toMatchObject(original.value);
    const remaining = config({ retained: { input: 'second' }, added: { input: 'third' } });
    const preview = await second.plan({ ...target, configuration: remaining, planId: 'remove' });
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:retired', 'destroy']]);
    const deletion = ['terraform_data.retired'];
    const result = await second.apply({ ...target, planId: 'remove', segment: { ...preview.segment, addresses: deletion }, approvedAddresses: deletion });
    expect(result.outcomes).toEqual({ 'terraform_data.retired': 'succeeded' });
    expect(await inspect(second)).toEqual({ ok: true, present: true, value: { 'terraform_data.retained': original.value['terraform_data.retained'], 'terraform_data.added': expandedState.value['terraform_data.added'] } });
    fs.renameSync(offline, firstDir);
    const stale = await first.apply({ ...target, planId: 'outdated', segment: { ...earlier.segment, addresses }, approvedAddresses: addresses });
    expect(stale.outcomes).toEqual(Object.fromEntries(addresses.map(address => [address, 'not_started'])));
    expect(stale.diagnostics.join(' ')).toMatch(/stale/i);
    const again = await second.plan({ ...target, configuration: remaining, planId: 'verify' });
    expect(again.ok && again.actions.map(a => a.type)).toEqual(['noop', 'noop']);
    const missingLineage = { ...target.auth, projectState: () => ({ ...projectAuth.projectState(), lineage: 'b7c5e265-f9e6-4b75-afcc-600c8b6102ac' }) };
    expect(await second.plan({ ...target, auth: missingLineage, configuration: expanded, planId: 'wrong-state' })).toMatchObject({ ok: false, stage: 'project state' });
  }, 300_000);

  it.concurrent('prevents legacy plans and saved applies from writing a partition after another environment claims it', async () => {
    const shared = { ...state, environmentId: 'shared-testing', partition: 'project-shared' } as const;
    let enrolled = false;
    const legacy = new OpenTofuEngine({ binary, cipher, dataDir, projectOwnsSharedPartition: (s: EngineStateIdentity) => enrolled && s.environmentId === shared.environmentId });
    const target = { backend: builtinBackend, state: shared, auth, configuration: config({shared: {input: 'original'}}) };
    const reviewed = await legacy.plan({ ...target, planId: 'before-enrollment' });
    if (!reviewed.ok) throw new Error(reviewed.error);
    enrolled = true;
    const addresses = ['terraform_data.shared'];
    const stale = await legacy.apply({ ...target, planId: 'before-enrollment', segment: {...reviewed.segment, addresses}, approvedAddresses: addresses });
    expect(stale.outcomes).toEqual({ 'terraform_data.shared': 'not_started' });
    expect(await legacy.plan({ ...target, planId: 'after-enrollment' })).toMatchObject({ok:false, stage:'project state'});
    expect(fs.existsSync(engineStatePaths(shared, dataDir).statePath)).toBe(false);
  }, 300_000);

  it.concurrent('moves an existing reviewed local partition without the original operator key on the new installation', async () => {
    const identity: EngineStateIdentity = { ...state, environmentId: 'existing-team' };
    const target = { backend: builtinBackend, state: identity };
    const configuration = config({ retained: { input: 'original' }, retired: { input: '${terraform_data.retained.id}' } });
    configuration.files['outputs.tf.json'] = { output: { retained_value: {value: '${toset([var.secret])}', sensitive: true} } };
    const created = await engine.plan({ ...target, auth, configuration, planId: 'legacy' });
    if (!created.ok) throw new Error(created.error);
    const addresses = Object.keys(configuration.resources);
    expect((await engine.apply({ ...target, auth, planId: 'legacy', segment: { ...created.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual({ 'terraform_data.retained': 'succeeded', 'terraform_data.retired': 'succeeded' });
    const originalPath = engineStatePaths(identity, dataDir).statePath;
    const destination = path.join(dataDir, 'project-migrated');
    const projectAuth = { ...auth, projectState: () => ({ backend: { local: { path: destination } },
      encryption: encryptionEnvironment('only-the-project-can-read-this-new-key-0000', 'project').TF_ENCRYPTION! }) };
    const sourceDigest = fileDigest(originalPath);
    const migration = new OpenTofuEngine({ binary, cipher, dataDir, appliedDeclarations: () => addresses.map(address => ({ address,
      kind: 'service', name: configuration.resources[address]!.name, actionId: configuration.resources[address]!.actionId,
      planId: 'legacy', configurationDigest: configurationDigest(configuration) })) });
    const scope = { provider: 'aws' as const, prefix: 'legacy', accountId: '111122223333', region: 'us-east-1' };
    const reviewed = await migration.reviewMigrationOwnership({ ...target, auth: projectAuth, scope });
    if (!reviewed.ok || !reviewed.digest) throw new Error('No verified previous service declaration');
    const migrated = await migration.migrateProjectState({ ...target, auth: projectAuth, sourceDigest, scope, ownershipDigest: reviewed.digest });
    expect(migrated, JSON.stringify(migrated)).toMatchObject({ ok: true, lineage: expect.any(String) });
    expect(fileDigest(originalPath)).toBe(sourceDigest);
    const other = new OpenTofuEngine({ binary, cipher: { encrypt: () => { throw new Error('private key used'); }, decrypt: () => { throw new Error('private key used'); } },
      dataDir: fs.mkdtempSync(path.join(dataDir, 'new-installation-')) });
    const planned = await other.plan({ ...target, auth: projectAuth, configuration, planId: 'verify-migration' });
    expect(planned.ok && planned.actions.map(action => action.type)).toEqual(['noop', 'noop']);
    const trimmed = config({ retained: { input: 'original' } });
    trimmed.files['outputs.tf.json'] = configuration.files['outputs.tf.json'];
    const removal = await other.plan({ ...target, auth: projectAuth, configuration: trimmed, planId: 'first-clone-change' });
    if (!removal.ok) throw new Error(removal.error);
    expect(removal.blockers).toEqual([]);
    expect(removal.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:retired', 'destroy']]);
    const retired = ['terraform_data.retired'];
    expect((await other.apply({ ...target, auth: projectAuth, planId: 'first-clone-change', segment: { ...removal.segment, addresses: retired }, approvedAddresses: retired })).outcomes)
      .toEqual({ 'terraform_data.retired': 'succeeded' });
  }, 300_000);
});
