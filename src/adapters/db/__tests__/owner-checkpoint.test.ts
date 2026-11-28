import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { SqliteAdapter, initializeDatabase } from '../sqlite.adapter.js';
import { SecretStore, getSecretStore } from '../../secrets/secret-store.js';
import { captureOwnerCheckpoint, openOwnerCheckpoint, restoreOwnerCheckpoint, sealOwnerCheckpoint } from '../owner-checkpoint.js';
import { deriveProjectSecret, managedSecretDomain } from '../../secrets/project-derivation.js';
import { ownerJournalSettings, type OwnerScope } from '../../engine/opentofu/owner-journal.js';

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
