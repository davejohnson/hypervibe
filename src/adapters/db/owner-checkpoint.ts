import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { z } from 'zod';
import type { SecretStore } from '../secrets/secret-store.js';
import { captureProjectDerivation, projectDerivationSchema, saveProjectDerivation } from '../secrets/project-derivation.js';
type EngineSecretCipher = Pick<SecretStore,'encrypt'|'decrypt'|'deriveSecret'>;
import type { OwnerScope } from '../engine/opentofu/owner-journal.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from '../storage/paths.js';
import { engineSegmentOf, type EngineActionSegment, type EngineStateIdentity } from '../../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import type { RunReceipt } from '../../domain/entities/run.entity.js';

const projectTables = {
  projects: ['id', 'name', 'default_platform', 'git_remote_url', 'policies', 'created_at', 'updated_at'],
  project_specs: ['id', 'project_id', 'revision', 'document', 'created_at', 'writer_version', 'writer_schema'],
  environments: ['id', 'project_id', 'name', 'platform_bindings', 'created_at', 'updated_at'],
  services: ['id', 'project_id', 'name', 'build_config', 'env_var_spec', 'created_at', 'updated_at'],
  components: ['id', 'environment_id', 'type', 'bindings', 'external_id', 'created_at', 'updated_at'],
  secret_mappings: ['id', 'project_id', 'env_var', 'secret_ref', 'environments', 'service_name', 'created_at', 'updated_at'],
  runs: ['id', 'project_id', 'environment_id', 'type', 'status', 'plan', 'receipts', 'error', 'started_at', 'completed_at', 'created_at'],
} as const;
type Table = keyof typeof projectTables;
type Row = Record<string, string | number | null>;
const tables = Object.keys(projectTables) as Table[];
const sizeLimit = 96 * 1024 * 1024;
const segment = /^[a-zA-Z0-9_-]{1,128}$/;
const stack = /^(?:gcp|aws|azure|dns-[a-z0-9-]+)$/;
const jsonColumns: ReadonlySet<string> = new Set(['bindings', 'platform_bindings', 'plan', 'receipts']);
const fileSchema = z.object({ path: z.string(), bytes: z.string() }).strict();
const snapshotSchema = z.object({ version: z.literal(1), projectId: z.uuid(), derivation: projectDerivationSchema, rows: z.record(z.string(), z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))), files: z.array(fileSchema) }).strict();
type Snapshot = z.infer<typeof snapshotSchema>;

function sourceSelector(table: Table): string {
  if (table === 'projects') return 'id = ?';
  if (table === 'components') return 'environment_id IN (SELECT id FROM environments WHERE project_id = ?)';
  return 'project_id = ?';
}

/** The archive carries only this project's protected fields. Existing machine keys and connection rows never leave the device. */
function convertPrivateFields(value: unknown, cipher: EngineSecretCipher, restore: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => convertPrivateFields(item, cipher, restore));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (typeof item !== 'string' || (key !== '__encrypted' && !key.endsWith('Encrypted'))) return [key, convertPrivateFields(item, cipher, restore)];
    let text = restore ? item : cipher.decrypt(item);
    // Component bindings can encrypt the entire JSON document, including additional encrypted fields.
    if (key === '__encrypted') text = JSON.stringify(convertPrivateFields(JSON.parse(text), cipher, restore));
    return [key, restore ? cipher.encrypt(text) : text];
  }));
}

function convertRow(row: Row, cipher: EngineSecretCipher, restore: boolean): Row {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [column, jsonColumns.has(column) && typeof value === 'string'
    ? JSON.stringify(convertPrivateFields(JSON.parse(value), cipher, restore)) : value]));
}

/** Frozen plans embed the source machine's backend path and local approvals. Retain the applied configurations
 * for resource history. A replacement previews again before changing resources. */
function allowedFile(file: string, cloud: string): boolean {
  const [provider, environment, partition, name, nested, ...extra] = file.split('/');
  if (!stack.test(provider!) || !segment.test(environment!) || (provider !== cloud && !provider?.startsWith('dns-'))
    || !['environment', 'project-shared'].includes(partition!) || !name || extra.length) return false;
  if (name === 'plans') return !!nested && /^[a-zA-Z0-9_-]+\.config\.json$/.test(nested);
  return !nested && ['terraform.tfstate', 'passphrase.enc', 'setup-manifest.json', 'secret-scope-workloads.json',
    'secret-scope-verified.json', 'bootstrap-billing-recovery.json'].includes(name);
}

function collectFiles(dataDir: string, projectId: string, scope: OwnerScope, cipher: EngineSecretCipher) {
  const files: Snapshot['files'] = [];
  let bytes = 0;
  const engine = path.join(dataDir, 'engine');
  const visit = (base: string, rel: string, depth: number) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = rel + '/' + entry.name;
      const disk = path.join(base, entry.name);
      if (entry.isSymbolicLink()) throw new Error('The owned engine directory contains a symbolic link.');
      if (entry.isDirectory() && (depth < 2 || depth === 2 && entry.name === 'plans')) { visit(disk, next, depth + 1); continue; }
      if (!allowedFile(next, scope.cloud)) {
        if (entry.name === 'setup-lock.sqlite' && entry.isFile()) {
          const lock = new Database(disk, {fileMustExist:true, timeout:0});
          try { lock.exec('BEGIN EXCLUSIVE'); } finally { lock.close(); }
          continue;
        }
        if (entry.name === 'backups' || entry.name === 'terraform.tfstate.backup'
          || depth === 3 && (entry.name.endsWith('.tfplan') || entry.name.endsWith('.json'))) continue;
        throw new Error('An engine partition contains an unrecognized private file or active lock. Preserve the original workspace.');
      }
      if (!entry.isFile() || (bytes += fs.statSync(disk).size) > sizeLimit) throw new Error('The private engine checkpoint exceeds its size limit or contains an unsupported file.');
      const raw = fs.readFileSync(disk);
      files.push({ path: next, bytes: (entry.name === 'passphrase.enc' ? Buffer.from(cipher.decrypt(raw.toString('utf8').trim())) : raw).toString('base64') });
    }
  };
  if (!fs.existsSync(engine)) return files;
  if (!fs.lstatSync(engine).isDirectory()) throw new Error('The engine directory cannot be verified.');
  for (const provider of fs.readdirSync(engine).sort()) {
    if (!stack.test(provider)) continue;
    const dir = path.join(engine, provider, projectId);
    if (!fs.existsSync(dir)) continue;
    if (!fs.lstatSync(path.join(engine, provider)).isDirectory() || !fs.lstatSync(dir).isDirectory()) throw new Error('The project engine directory cannot be verified.');
    if (provider !== scope.cloud && !provider.startsWith('dns-')) throw new Error('This project has private engine state in another cloud. Keep its records with that cloud.');
    visit(dir, provider, 0);
  }
  return files;
}

function checkRecordedAccount(scope: OwnerScope, cloud: string, account: unknown) {
  if (account !== undefined && (cloud !== scope.cloud || typeof account !== 'string' || account.toLowerCase() !== scope.account.toLowerCase()))
    throw new Error('A retained environment belongs to another cloud or account.');
}

type StateReference = { planId?: string; state?: EngineStateIdentity };
type AppliedPlan = {
  actions?: PlanAction[];
  engine?: StateReference & { build?: StateReference; shared?: StateReference; imageRepository?: StateReference;
    sharedDatabase?: { server?: StateReference }; bucketBackup?: { programs?: StateReference[] }; ownerVault?: StateReference;
    aws?: { accountId?: string }; azure?: { subscriptionId?: string }; gcpProjectId?: string };
  dns?: { descriptor?: StateReference };
};
const unidentifiedPartition = 'An executed OpenTofu segment has no verifiable original state partition. Recover the reviewed plan before transferring the project.';

function recordedPartition(document: AppliedPlan, segment: EngineActionSegment, projectId: string, scope: OwnerScope): string {
  const engine = document.engine;
  const references = [engine, engine?.build, engine?.shared, engine?.imageRepository, engine?.sharedDatabase?.server,
    engine?.ownerVault, document.dns?.descriptor, ...(engine?.bucketBackup?.programs ?? [])];
  const paths = new Set<string>();
  for (const ref of references) {
    if (!ref?.state || segment.id !== 'opentofu:' + ref.planId) continue;
    const state = ref.state;
    const file = [state.provider, state.environmentId, state.partition, 'terraform.tfstate'].join('/');
    if (state.projectId !== projectId || !allowedFile(file, scope.cloud) ||
      (ref === document.dns?.descriptor ? !state.provider.startsWith('dns-') : state.provider !== scope.cloud)) throw new Error(unidentifiedPartition);
    paths.add(file);
  }
  if (paths.size !== 1) throw new Error(unidentifiedPartition);
  return [...paths][0]!;
}

function verifyAppliedPartitions(snapshot: Snapshot, scope: OwnerScope, files: Set<string>) {
  const runs = snapshot.rows.runs!;
  const plans = new Map(runs.filter(row => row.type === 'plan').map(row => [row.id, row]));
  const addresses = new Map<string, { file: string; engine: AppliedPlan['engine']; requiredUntil: number; removedAfter: number }>();
  for (const run of runs) {
    if (run.type !== 'apply') continue;
    const plan = plans.get(JSON.parse(String(run.plan))?.planRunId);
    const receipts = JSON.parse(String(run.receipts ?? '[]')) as RunReceipt[];
    if (!plan || plan.environment_id !== run.environment_id) {
      if (receipts.some(receipt => receipt.result?.engineSegment)) throw new Error(unidentifiedPartition);
      continue;
    }
    const document: AppliedPlan = JSON.parse(String(plan.plan));
    const actions = document.actions ?? [];
    const engine = document.engine;
    for (const receipt of receipts) {
      const action = actions.find(candidate => candidate.id === receipt.step);
      const segment = action && engineSegmentOf(action);
      if (receipt.result?.engineSegment && (!segment || receipt.result.engineSegment !== segment.id)) throw new Error(unidentifiedPartition);
      if (!action || !segment || action.type === 'noop') continue;
      if (!receipt.result?.engineSegment && ['skipped', 'blocked'].includes(receipt.status)) continue;
      const outcomes = receipt.result?.engineSegment === segment.id ? receipt.result.outcomes as Record<string, unknown> | undefined : undefined;
      const attempted = segment.addresses.filter(address => outcomes?.[address] !== 'not_started');
      if (!attempted.length) continue;
      const file = recordedPartition(document, segment, snapshot.projectId, scope);
      for (const address of attempted) {
        const key = JSON.stringify([file, address, engine?.aws?.accountId, engine?.azure?.subscriptionId, engine?.gcpProjectId]);
        const history = addresses.get(key) ?? { file, engine, requiredUntil: -Infinity, removedAfter: -Infinity };
        const deletion = segment.operations?.[address] === 'delete' ||
          (!segment.operations && action.type === 'destroy' && segment.addresses.length === 1);
        if (outcomes?.[address] === 'succeeded' && deletion) {
          const start = Date.parse(String(run.started_at ?? run.created_at));
          if (Number.isFinite(start)) history.removedAfter = Math.max(history.removedAfter, start);
        } else {
          const end = Date.parse(String(receipt.timestamp ?? run.completed_at));
          history.requiredUntil = Math.max(history.requiredUntil, Number.isFinite(end) ? end : Infinity);
        }
        addresses.set(key, history);
      }
    }
    // A completed native apply with no per-action receipts cannot establish which effects were retained.
    if (!receipts.length && ['succeeded', 'pending', 'failed'].includes(String(run.status)) && actions.some(action => action.type !== 'noop' && engineSegmentOf(action))) {
      throw new Error('An OpenTofu apply is missing its execution receipts. Recover its original record before transferring the project.');
    }
  }
  // A confirmed deletion supersedes earlier effects only when its apply started after they were recorded.
  for (const { file, engine, requiredUntil, removedAfter } of addresses.values()) {
    if (requiredUntil === -Infinity || removedAfter > requiredUntil) continue;
    if (!files.has(file)) throw new Error('A recorded OpenTofu operation is missing its original state partition. Restore that state before enrolling it.');
    checkRecordedAccount(scope, 'aws', engine?.aws?.accountId);
    checkRecordedAccount(scope, 'azure', engine?.azure?.subscriptionId);
    checkRecordedAccount(scope, 'gcp', engine?.gcpProjectId);
  }
}

function verifyScope(snapshot: Snapshot, scope: OwnerScope) {
  if (Object.keys(snapshot.rows).length !== tables.length || tables.some(table => !Array.isArray(snapshot.rows[table]))) throw new Error('The owner checkpoint table set is incomplete.');
  const project = snapshot.rows.projects![0];
  if (snapshot.rows.projects!.length !== 1 || project?.id !== snapshot.projectId || project.name !== scope.project ||
    parseGitHubRepoFromRemote(String(project.git_remote_url))?.toLowerCase() !== scope.repository.toLowerCase()) throw new Error('Owner checkpoint project or repository identity differs.');
  const environments = new Set(snapshot.rows.environments!.map(row => row.id));
  const spec = snapshot.rows.project_specs!.at(-1);
  if (!spec) throw new Error('The project has no recorded desired state.');
  const document = JSON.parse(String(spec.document));
  const hosting = scope.cloud === 'gcp' ? 'cloudrun' : scope.cloud;
  if (document.project !== scope.project || !Object.values(document.environments ?? {}).length ||
    Object.values(document.environments as Record<string, {hosting?: { provider?: string; gcpProjectId?: string }}>).some(env =>
      env.hosting?.provider !== hosting || env.hosting.gcpProjectId && env.hosting.gcpProjectId !== scope.account)) throw new Error('The checkpoint must belong to one hosting cloud and account.');
  for (const table of tables) for (const row of snapshot.rows[table]!) {
    const columns = projectTables[table] as readonly string[];
    if (Object.keys(row).length !== columns.length || columns.some(column => !Object.hasOwn(row, column)) || !z.uuid().safeParse(row.id).success
      || 'project_id' in row && row.project_id !== snapshot.projectId || 'environment_id' in row && !environments.has(row.environment_id)) throw new Error('An owner checkpoint record falls outside its project.');
    if (table === 'runs' && row.type === 'apply' && row.status === 'running') throw new Error('An apply is still in progress. Preserve its recovery record before moving the project.');
  }
  const files = new Set<string>();
  for (const entry of snapshot.files) {
    if (!allowedFile(entry.path, scope.cloud) || files.has(entry.path)) throw new Error('The checkpoint has an invalid or duplicated private engine path.');
    files.add(entry.path);
  }
  for (const row of snapshot.rows.environments!) {
    const bindings = JSON.parse(String(row.platform_bindings));
    if (bindings.provider && bindings.provider !== hosting) throw new Error('A retained environment belongs to another cloud or account.');
    if (bindings.provider) checkRecordedAccount(scope, scope.cloud, bindings.projectId);
    checkRecordedAccount(scope, 'aws', bindings.aws?.database?.accountId);
    checkRecordedAccount(scope, 'azure', bindings.azure?.database?.subscriptionId);
    checkRecordedAccount(scope, 'gcp', bindings.engine?.database?.gcpProjectId);
    const prefix = scope.cloud + '/' + row.id + '/environment/';
    if ((bindings.provider === hosting && bindings.services && Object.keys(bindings.services).length ||
      bindings.openTofu || bindings.engine?.kind === 'opentofu' || bindings.engine?.provider === scope.cloud) && !bindings.tornDownAt && !files.has(prefix + 'terraform.tfstate'))
      throw new Error('A managed environment is missing its original engine state. Restore that state before enrolling it.');
  }
  verifyAppliedPartitions(snapshot, scope, files);
  for (const file of files) if (file.endsWith('/terraform.tfstate') && !files.has(file.replace(/terraform\.tfstate$/, 'passphrase.enc'))) throw new Error('An engine state is missing its own encryption key.');
}

export function captureOwnerCheckpoint(db: Database.Database, dataDir: string, scope: OwnerScope, projectId: string, cipher: EngineSecretCipher, skipRun?: string) {
  z.uuid().parse(projectId);
  const snapshot = db.transaction((): Snapshot => {
    const rows: Record<string, Row[]> = {};
    for (const table of tables) {
      const selected = db.prepare('SELECT ' + projectTables[table].join(',') + ' FROM ' + table + ' WHERE ' + sourceSelector(table)
        + ' ORDER BY ' + (table === 'project_specs' ? 'revision' : 'id')).all(projectId) as Row[];
      const own = new Set(table === 'runs' ? selected.filter(row => JSON.parse(String(row.plan))?.scope === 'owner-enroll' || row.id === skipRun).map(row => row.id) : []);
      rows[table] = selected.filter(row => table !== 'runs' || (!own.has(row.id) && !own.has(JSON.parse(String(row.plan))?.planRunId))).map(row => convertRow(row, cipher, false));
    }
    return { version: 1, projectId, derivation: captureProjectDerivation(db, projectId, scope.project, rows, cipher), rows, files: collectFiles(dataDir, projectId, scope, cipher) };
  }).deferred();
  verifyScope(snapshot, scope);
  const bytes = Buffer.from(JSON.stringify(snapshot));
  if (bytes.length > sizeLimit) throw new Error('The private project checkpoint is too large.');
  return { snapshot, digest: createHash('sha256').update(bytes).digest('hex') };
}

function associatedData(scope: OwnerScope) {
  return Buffer.from(JSON.stringify([1, scope.cloud, scope.account, scope.project, scope.repositoryId, scope.repository.toLowerCase()]));
}

export function sealOwnerCheckpoint(snapshot: Snapshot, scope: OwnerScope, archiveKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(archiveKey)) throw new Error('Invalid owner archive key.');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(archiveKey, 'hex'), nonce);
  cipher.setAAD(associatedData(scope));
  const encrypted = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(snapshot)))), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function openOwnerCheckpoint(archive: string, scope: OwnerScope, archiveKey: string): Snapshot {
  try {
    const bytes = Buffer.from(archive, 'base64');
    if (bytes.length < 29 || bytes.length > sizeLimit) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(archiveKey, 'hex'), bytes.subarray(0, 12));
    decipher.setAAD(associatedData(scope)); decipher.setAuthTag(bytes.subarray(12, 28));
    const compressed = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    const snapshot = snapshotSchema.parse(JSON.parse(gunzipSync(compressed, { maxOutputLength: sizeLimit }).toString('utf8')));
    verifyScope(snapshot, scope);
    return snapshot;
  } catch { throw new Error('The owner checkpoint could not be authenticated for this project and cloud.'); }
}

/** Restore into an empty destination only. Files are staged before any row is visible. A crash leaves
 * an identifiable orphan directory, never a usable partial environment or an overwritten local record. */
export function restoreOwnerCheckpoint(db: Database.Database, dataDir: string, snapshot: Snapshot, scope: OwnerScope, cipher: EngineSecretCipher, replaceDigest?: string): void {
  verifyScope(snapshot, scope);
  const staging = path.join(dataDir, 'owner-restore-' + randomUUID());
  ensurePrivateDirectory(staging);
  const placed: string[] = [];
  const previousRoot = path.join(dataDir, 'owner-previous-' + randomUUID());
  const previous: Array<[string,string]> = [];
  let success = false;
  try {
    for (const entry of snapshot.files) {
      const file = path.join(staging, entry.path);
      ensurePrivateDirectory(path.dirname(file));
      const bytes = Buffer.from(entry.bytes, 'base64');
      fs.writeFileSync(file, entry.path.endsWith('/passphrase.enc') ? cipher.encrypt(bytes.toString()) : bytes, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    }
    db.transaction(() => {
      const local = db.prepare('SELECT id FROM projects WHERE name = ? OR id = ?').all(scope.project, snapshot.projectId) as Array<{id:string}>;
      if (local.length) {
        if (!replaceDigest || local.length !== 1 || local[0]!.id !== snapshot.projectId) throw new Error('The destination already contains this project. Preserve the local record.');
        const captured = captureOwnerCheckpoint(db, dataDir, scope, snapshot.projectId, cipher);
        if (captured.digest !== replaceDigest) throw new Error('The destination changed after the checkpoint was reviewed.');
        ensurePrivateDirectory(previousRoot);
        const providers = new Set(captured.snapshot.files.map(f => f.path.split('/')[0]!));
        for (const provider of providers) {
          const from = path.join(dataDir, 'engine', provider, snapshot.projectId);
          const to = path.join(previousRoot, provider);
          fs.renameSync(from, to); previous.push([from,to]);
        }
        // Keep local audit and approval rows attached to the stable project ID.
        for (const table of tables.slice(1).reverse()) db.prepare('DELETE FROM ' + table + ' WHERE ' + sourceSelector(table)).run(snapshot.projectId);
      }
      for (const provider of fs.readdirSync(staging)) {
        const parent = path.join(dataDir, 'engine', provider);
        ensurePrivateDirectory(path.join(dataDir, 'engine')); ensurePrivateDirectory(parent);
        const destination = path.join(parent, snapshot.projectId);
        if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('A destination engine partition already exists.');
        fs.renameSync(path.join(staging, provider), destination); placed.push(destination);
      }
      saveProjectDerivation(db, snapshot.projectId, scope.project, snapshot.derivation, cipher);
      for (const table of tables) {
        const columns = projectTables[table];
        if (table === 'projects' && local.length) {
          const changed = columns.filter(col => col !== 'id');
          db.prepare('UPDATE projects SET ' + changed.map(col => col + '=?').join(',') + ' WHERE id=?')
            .run(...changed.map(col => snapshot.rows.projects![0]![col]), snapshot.projectId);
          continue;
        }
        const insert = db.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')');
        for (const row of snapshot.rows[table]!) {
          const converted = convertRow(row, cipher, true);
          insert.run(...columns.map(key => converted[key]));
        }
      }
    }).immediate();
    success = true;
  } catch (error) {
    // Undo only directories installed by this attempt, while preserving the full encrypted cloud checkpoint.
    for (const directory of placed.reverse()) fs.renameSync(directory, path.join(staging, path.basename(path.dirname(directory))));
    for (const [from,to] of previous.reverse()) fs.renameSync(to, from);
    throw error;
  } finally {
    fs.rmSync(staging, { recursive:true, force:true });
    // Preserve prior encrypted state after a process interruption for investigation.
    if (success && previous.length) fs.rmSync(previousRoot, {recursive:true, force:true});
  }
}
