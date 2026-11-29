import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { SqliteAdapter, initializeDatabase } from '../sqlite.adapter.js';
import { SecretStore, getSecretStore } from '../../secrets/secret-store.js';
import { captureOwnerCheckpoint, openOwnerCheckpoint, restoreOwnerCheckpoint, sealOwnerCheckpoint } from '../owner-checkpoint.js';
import { databasePasswordDomain, deriveProjectSecret, managedSecretDomain, saveProjectDerivation } from '../../secrets/project-derivation.js';
import { ownerJournalSettings, type OwnerScope } from '../../engine/opentofu/owner-journal.js';
import { engineSegmentActionResult } from '../../../domain/plan/converge.executor.js';

const dirs: string[] = [];
const oldDir = process.env.HYPERVIBE_DATA_DIR;
const oldKey = process.env.HYPERVIBE_SECRET_KEY;
function device() {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-owner-device-')); dirs.push(home);
  process.env.HYPERVIBE_DATA_DIR = home;
  delete process.env.HYPERVIBE_SECRET_KEY;
  return { home, db: initializeDatabase().getDb(), cipher: getSecretStore() };
}
afterEach(() => {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance();
  if (oldDir === undefined) delete process.env.HYPERVIBE_DATA_DIR; else process.env.HYPERVIBE_DATA_DIR = oldDir;
  if (oldKey === undefined) delete process.env.HYPERVIBE_SECRET_KEY; else process.env.HYPERVIBE_SECRET_KEY = oldKey;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const scope: OwnerScope = { repository: 'example/site', project: 'site', cloud: 'aws', repositoryId: '123', account: '123456789012' };
const first = '1'.repeat(64);
it.each([
  {cloud:'aws' as const, hosting:'aws', account:'123456789012', key:'accountId', nested:'shared'},
  {cloud:'azure' as const, hosting:'azure', account:randomUUID(), key:'subscriptionId', nested:'build'},
  {cloud:'gcp' as const, hosting:'cloudrun', account:'fixture-cloud', key:'gcpProjectId', nested:'imageRepository'},
])('retains the recorded $cloud account and applied partition after a partial rollout', ({cloud, hosting, account, key, nested}) => {
  const {db, home, cipher} = device();
  const project = randomUUID(), env = randomUUID(), planRun = randomUUID(), applyRun = randomUUID(), planId = randomUUID();
  const target = {...scope, cloud, account};
  const capture = (owner = target) => captureOwnerCheckpoint(db, home, owner, project, cipher);
  db.prepare('INSERT INTO projects(id,name,git_remote_url) VALUES(?,?,?)').run(project, target.project, 'https://github.com/example/site');
  db.prepare('INSERT INTO project_specs(id,project_id,revision,document) VALUES(?,?,1,?)').run(randomUUID(), project,
    JSON.stringify({project:target.project, environments:{production:{hosting:{provider:hosting}}}}));
  const binding = cloud === 'gcp' ? {engine:{database:{[key]: account}}} : {[cloud]:{kind:'opentofu', database:{[key]:account}}};
  db.prepare('INSERT INTO environments(id,project_id,name,platform_bindings) VALUES(?,?,?,?)').run(env, project, 'production', JSON.stringify(binding));
  expect.soft(() => capture({...target, account:'different-account'})).toThrow(/account/);

  const state = {provider:cloud, projectId:project, environmentId:nested === 'build' ? env + '-build' : 'shared-testing',
    partition: nested === 'build' ? 'environment' : 'project-shared'};
  const segment = {engine:'opentofu' as const, id:'opentofu:' + planId, addresses:['example.resource'],
    planDigest:'a'.repeat(64), configurationDigest:'b'.repeat(64), engineVersion:'1', providerVersions:{}};
  const action = {id:'create-resource', type:'create' as const, resource:{kind:'storage' as const, name:'resource', provider:cloud},
    reason:'Create the recorded resource', verified:true, metadata:{engineSegment:segment}};
  const engine = {planId:randomUUID(), state:{provider:cloud,projectId:project,environmentId:env,partition:'environment'},
    ...(cloud === 'gcp' ? {[key]:account} : {[cloud]:{[key]:account}}), [nested]:{planId,state}};
  const saveRun = db.prepare('INSERT INTO runs(id,project_id,environment_id,type,status,plan,receipts) VALUES(?,?,?,?,?,?,?)');
  saveRun.run(planRun,project,env,'plan','succeeded',JSON.stringify({kind:'hv_plan',scope:'infrastructure-engine',actions:[action],engine}), '[]');
  saveRun.run(applyRun,project,env,'apply','failed',JSON.stringify({planRunId:planRun}), '[]');
  const recordOutcome = (outcome: 'not_started' | 'succeeded' | 'unknown' | 'failed') => {
    const result = engineSegmentActionResult(action, segment, {outcomes:{'example.resource':outcome},diagnostics:[]});
    db.prepare('UPDATE runs SET receipts=? WHERE id=?').run(JSON.stringify([{step:action.id, status:result.success ? 'success' : result.status === 'pending' ? 'pending' : result.status === 'blocked' ? 'blocked' : 'failure', result:result.data}]), applyRun);
  };
  expect(() => capture()).toThrow(/missing.*receipts/);
  recordOutcome('not_started');
  expect(capture().snapshot.files).toEqual([]);
  for (const outcome of ['unknown', 'failed', 'succeeded'] as const) {
    recordOutcome(outcome);
    expect.soft(() => capture()).toThrow(/missing.*state/);
  }
  db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify({kind:'hv_plan', scope:'infrastructure-engine',actions:[action],engine:{}}),planRun);
  expect(() => capture()).toThrow(/no verifiable.*partition/);
  db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify({kind:'hv_plan', scope:'infrastructure-engine',actions:[action],engine}),planRun);
  const directory = path.join(home,'engine',cloud,project,state.environmentId,state.partition);
  fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,'terraform.tfstate'),'fixture');
  fs.writeFileSync(path.join(directory,'passphrase.enc'),cipher.encrypt('fixture-key'));
  expect(capture().snapshot.files).toHaveLength(2);
  db.prepare("UPDATE environments SET platform_bindings='{}' WHERE id=?").run(env);
  expect(() => capture({...target, account:'different-account'})).toThrow(/account/);
});

it.each(['bucket-backups', 'dns-engine'] as const)('requires retained state from a completed %s segment and releases only its verified deleted address', planScope => {
  const {db, home, cipher} = device();
  const project = randomUUID(), env = randomUUID();
  db.prepare('INSERT INTO projects(id,name,git_remote_url) VALUES(?,?,?)').run(project,scope.project,'https://github.com/example/site');
  db.prepare('INSERT INTO project_specs(id,project_id,revision,document) VALUES(?,?,1,?)').run(randomUUID(),project,
    JSON.stringify({project:scope.project,environments:{production:{hosting:{provider:'aws'}}}}));
  db.prepare('INSERT INTO environments(id,project_id,name) VALUES(?,?,?)').run(env,project,'production');
  const dns = planScope === 'dns-engine';
  const state = {provider:dns ? 'dns-cloudflare' : 'aws',projectId:project,environmentId:dns ? env : env + '-bk-abc',partition:'environment'};
  const address = dns ? 'cloudflare_dns_record.web' : 'aws_s3_bucket.archive';
  const save = db.prepare('INSERT INTO runs(id,project_id,environment_id,type,status,created_at,started_at,completed_at,plan,receipts) VALUES(?,?,?,?,?,?,?,?,?,?)');
  function record(type:'create'|'destroy', at:string, resource = address) {
    const planId = randomUUID(), planRunId = randomUUID();
    const segment = {id:'opentofu:' + planId,engine:'opentofu' as const,addresses:[resource],planDigest:first,configurationDigest:first,engineVersion:'1',providerVersions:{}};
    const action = {id:dns ? 'dns:records' : 'bucket-backup:uploads:archive',type,resource:{kind:dns ? 'domain' as const : 'storage' as const,name:dns ? 'example.org' : 'archive',provider:state.provider},
      reason:'OpenTofu will ' + (type === 'destroy' ? 'delete' : 'create') + ' ' + resource + '.',verified:true,metadata:{engineSegment:segment}};
    const descriptor = {planId,state,configurationDigest:first};
    const document = {kind:'hv_plan',scope:planScope,actions:[action],...(dns ? {dns:{descriptor}} : {engine:{bucketBackup:{provider:'aws',programs:[descriptor]}}})};
    save.run(planRunId,project,env,'plan','succeeded',at,at,at,JSON.stringify(document),'[]');
    const result = engineSegmentActionResult(action,segment,{outcomes:{[resource]:'succeeded'},diagnostics:[]});
    save.run(randomUUID(),project,env,'apply','succeeded',at,at,at,JSON.stringify({planRunId}),JSON.stringify([{step:action.id,status:'success',result:result.data,timestamp:at}]));
  }
  const capture = () => captureOwnerCheckpoint(db,home,scope,project,cipher);
  record('create','2026-04-01T00:00:00.000Z');
  expect.soft(capture).toThrow(/missing.*state/);
  if (dns) {
    const other = 'cloudflare_dns_record.mail';
    record('create','2026-04-01T12:00:00.000Z',other);
    record('destroy','2026-04-02T00:00:00.000Z');
    expect(capture).toThrow(/missing.*state/);
    record('destroy','2026-04-03T00:00:00.000Z',other);
    expect(capture().snapshot.files).toEqual([]);
  }
});

it('keeps a project ID distinct from another project’s name when capturing and using derivation keys', () => {
  const { db, home, cipher } = device();
  const project = randomUUID();
  const other = randomUUID();
  const selected = { ...scope, project: other };
  const insert = db.prepare('INSERT INTO projects (id, name, git_remote_url) VALUES (?, ?, ?)');
  insert.run(project, selected.project, 'https://github.com/example/site');
  insert.run(other, project, 'https://github.com/example/other');
  db.prepare('INSERT INTO project_specs(id, project_id, revision, document) VALUES (?, ?, 1, ?)').run(randomUUID(), project,
    JSON.stringify({version: 1, project: selected.project, environments: {production: {hosting: {provider: 'aws'}}}}));
  const otherMaterial = {seed: first, legacy: {}};
  saveProjectDerivation(db, other, project, otherMaterial, cipher);

  const context = {project, environment: randomUUID(), component: randomUUID(), role: 'db', generation: '1'};
  const captured = captureOwnerCheckpoint(db, home, selected, project, cipher);
  expect(captured.snapshot.derivation.seed === otherMaterial.seed).toBe(false);
  expect(deriveProjectSecret(databasePasswordDomain, context).equals(cipher.deriveSecret(databasePasswordDomain, context))).toBe(true);
  const slot = {project: selected.project, environment: 'production', key: 'COOKIE_KEY', generation: '1'};
  expect(deriveProjectSecret(managedSecretDomain, slot).equals(cipher.deriveSecret(managedSecretDomain, slot))).toBe(true);
  saveProjectDerivation(db, project, selected.project, captured.snapshot.derivation, cipher);
  expect(db.prepare('SELECT project_id FROM project_owner_derivations WHERE project_name=?').get(selected.project)).toEqual({project_id: project});
});

it('recovers the same project, engine passphrase and partial-operation receipt without bringing over another project or a provider credential', () => {
  const { db, home, cipher } = device();
  const project = randomUUID(); const env = randomUUID(); const other = randomUUID();
  const insert = db.prepare('INSERT INTO projects (id, name, git_remote_url) VALUES (?, ?, ?)');
  insert.run(project, 'site', 'https://github.com/example/site'); insert.run(other, 'other', 'https://github.com/example/other');
  db.prepare('INSERT INTO project_specs(id, project_id, revision, document) VALUES (?, ?, 1, ?)').run(randomUUID(), project,
    JSON.stringify({ version: 1, project: 'site', secrets:{ COOKIE_KEY:{ownership:'hypervibe', environments:['production'], generation:1} }, environments: { production: { hosting: { provider: 'aws' } } } }));
  db.prepare("INSERT INTO environments(id, project_id, name, platform_bindings) VALUES (?, ?, 'production', ?)").run(env, project,
    JSON.stringify({ provider: 'aws', projectId: scope.account, services: { web: { serviceId: 'native-web' } }, pendingEncrypted: cipher.encrypt('private progress') }));
  db.prepare("INSERT INTO connections(id, provider, credentials_encrypted) VALUES (?, 'aws', ?)").run(randomUUID(), cipher.encrypt('never transfer this credential'));
  const partition = path.join('engine', 'aws', project, env, 'environment');
  fs.mkdirSync(path.join(home, partition), { recursive: true });
  fs.writeFileSync(path.join(home, partition, 'passphrase.enc'), cipher.encrypt('original-engine-passphrase'));
  fs.writeFileSync(path.join(home, partition, 'terraform.tfstate'), 'opaque engine state');
  const domain = { project:'site', environment:'production', key:'COOKIE_KEY', generation:'1' };
  const priorCookie = deriveProjectSecret(managedSecretDomain, domain);
  const source = captureOwnerCheckpoint(db, home, scope, project, cipher);
  const sealed = sealOwnerCheckpoint(source.snapshot, scope, first);
  const newDevice = device();
  fs.renameSync(home, home + '-offline'); dirs.push(home + '-offline');
  expect(() => openOwnerCheckpoint(sealed, { ...scope, account: 'other' }, first)).toThrow(/authenticated/);
  const recovered = openOwnerCheckpoint(sealed, scope, first);
  restoreOwnerCheckpoint(newDevice.db, newDevice.home, recovered, scope, newDevice.cipher);
  const verified = captureOwnerCheckpoint(newDevice.db, newDevice.home, scope, project, newDevice.cipher);
  expect(verified.digest).toBe(source.digest);
  expect(deriveProjectSecret(managedSecretDomain,domain)).toEqual(priorCookie);
  expect(newDevice.db.prepare('SELECT name FROM projects').all()).toEqual([{ name: 'site' }]);
  expect(newDevice.db.prepare('SELECT id FROM connections').all()).toEqual([]);
  expect(newDevice.cipher.decrypt(fs.readFileSync(path.join(newDevice.home, partition, 'passphrase.enc'), 'utf8'))).toBe('original-engine-passphrase');
  expect(() => restoreOwnerCheckpoint(newDevice.db, newDevice.home, recovered, scope, newDevice.cipher)).toThrow(/already contains/);
});
it('keeps each backend in its own cloud, enables S3 locking and rejects a cross-account key before opening the backend', () => {
  const key = 'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000000';
  const aws = { provider: 'aws', account: scope.account, region: 'us-east-1', bucket: 'private-state', key } as const;
  expect(ownerJournalSettings(aws)).toMatchObject({ backend: { s3: { use_lockfile: true, allowed_account_ids: [scope.account] } }, encryption: expect.stringContaining('aws_kms') });
  expect(() => ownerJournalSettings({ ...aws, account: '111111111111' })).toThrow(/different AWS account/);
  expect(ownerJournalSettings({ provider: 'gcp', project: 'operator-cloud', bucket: 'private-state', key: 'projects/operator-cloud/locations/global/keyRings/state/cryptoKeys/owner' }))
    .toMatchObject({ backend: { gcs: { bucket: 'private-state' } }, encryption: expect.stringContaining('gcp_kms') });

});
