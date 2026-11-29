import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { saveProjectDerivation } from '../adapters/secrets/project-derivation.js';
import { AzureOwnerJournal } from '../adapters/providers/azure/azure-owner-journal.js';
import { verifyOwnerEngineState } from '../adapters/engine/opentofu/owner-state-evidence.js';
import { ensureEngineBinary } from '../adapters/engine/opentofu/install.js';
import { OwnerJournal, ownerJournalSettings, type OwnerRecord } from '../adapters/engine/opentofu/owner-journal.js';
import { captureOwnerCheckpoint, openOwnerCheckpoint, restoreOwnerCheckpoint, sealOwnerCheckpoint } from '../adapters/db/owner-checkpoint.js';
import { activatedOwner, ownerLocator, registrations, reserveMutation, reserveOwner, reserveRefresh, type OwnerLocator } from '../adapters/db/owner-registration.js';
import Database from 'better-sqlite3';
import { ensurePrivateDirectory } from '../adapters/storage/paths.js';
import { SqliteAdapter, getDb } from '../adapters/db/sqlite.adapter.js';
import { getDataDir } from '../adapters/storage/paths.js';
import { findRepoRoot, readRepoSpecFile, repositoryMatchesProjectIdentity } from '../domain/spec/repo-spec-file.js';
import { detectGitRemoteUrl, parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { currentWorkspaceDirectories, withReadOnlyWorkspace } from '../lib/workspace-context.js';
import type { Project } from '../domain/entities/project.entity.js';
import { discoverOwnerVault } from './owner-vault-discovery.js';
import type { OwnerTarget, OwnerVault } from '../domain/plan/owner-state.contract.js';
import type { CommandContext } from './context.js';
import { commandError, commandSuccess, type CommandEnvelope } from './results.js';
import { withPortableCiCheckout } from './portable-ci.js';
import { verifyOwnerVault } from './owner-vault-access.js';

const locatorFile = '.hypervibe/owner.json';
const preserved = 'The original private records and the cloud journal must be reconciled before another mutation.';

export function checkoutOwnerLocator(start?: string): OwnerLocator | undefined {
  const root = findRepoRoot(start);
  if (!root) return undefined;
  const file = path.join(root, locatorFile);
  const exists = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!exists) return undefined;
  if (!exists.isFile() || exists.size > 8192 || !fs.lstatSync(path.dirname(file)).isDirectory()) throw new Error('The repository owner locator cannot be verified.');
  return ownerLocator.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}
function declaredPortableProject(directory: string): string | undefined {
  // The command that owns a malformed spec reports its existing redacted validation result.
  try { const spec = readRepoSpecFile(directory)?.spec; return spec?.ownerState?.enabled ? spec.project : undefined; }
  catch { return undefined; }
}

function saveLocator(project: Project, locator: OwnerLocator): void {
  const roots = (currentWorkspaceDirectories() ?? [process.cwd()]).map(dir => findRepoRoot(dir)).filter((root): root is string =>
    !!root && repositoryMatchesProjectIdentity(root, project.name, project.gitRemoteUrl));
  const root = roots[0];
  if (!root) return;
  const existing = checkoutOwnerLocator(root);
  if (existing) {
    if (!isDeepStrictEqual(existing, locator)) throw new Error('The checkout already points to a different owner journal.');
    return;
  }
  const parent = path.dirname(path.join(root, locatorFile));
  fs.mkdirSync(parent, {recursive:true});
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('The repository owner-locator directory is unverified.');
  fs.writeFileSync(path.join(root, locatorFile), JSON.stringify(locator, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
}
async function authorizedJournal(ctx: CommandContext, locator: OwnerLocator, requireRecord: boolean) {
  const verified = await verifyOwnerVault(ctx, { project: locator.scope.project, repository: locator.scope.repository, vault: locator.vault, requireRecord });
  if ('blocked' in verified) throw new Error(verified.blocked);
  if (verified.nativeId !== locator.nativeId || !isDeepStrictEqual(verified.scope, locator.scope)) throw new Error('The native owner vault or repository identity changed.');
  if (locator.vault.provider === 'azure') {
    if (!verified.azureCredential) throw new Error('Sign in to Azure to open the owner checkpoint.');
    return new AzureOwnerJournal(locator.scope, locator.vault, verified.azureCredential);
  }
  const binary = await ensureEngineBinary();
  if (!binary.ok) throw new Error(binary.error);
  return new OwnerJournal({ binary: binary.binary, auth: verified.auth, ...ownerJournalSettings(locator.vault) }, locator.scope);
}
function checkpoint(ctx: CommandContext, locator: OwnerLocator, projectId: string, skipRun?: string) {
  return captureOwnerCheckpoint(getDb(), getDataDir(), locator.scope, projectId, ctx.secretStore, skipRun);
}
export async function reviewEnrollment(ctx: CommandContext, project: Project, vault: OwnerVault) {
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repository) throw new Error('Select the GitHub repository that owns the project before enrolling it.');
  const verified = await verifyOwnerVault(ctx, { project: project.name, repository, vault });
  if ('blocked' in verified) throw new Error(verified.blocked);
  const locator: OwnerLocator = { version: 1, scope: verified.scope, nativeId: verified.nativeId, vault };
  const { snapshot, digest } = checkpoint(ctx, locator, project.id);
  const engineEvidence = await verifyOwnerEngineState(snapshot.files);
  return { locator, digest, engineEvidence, environments: snapshot.rows.environments!.map(row => row.name), engineFiles: snapshot.files.length, runs: snapshot.rows.runs!.length };
}

export async function enrollOwner(ctx: CommandContext, project: Project, locator: OwnerLocator, digest: string, skipRun: string) {
  const source = checkpoint(ctx, locator, project.id, skipRun);
  if (source.digest !== digest) throw new Error('The private project records changed after review. Review a fresh owner-state plan.');
  const journal = await authorizedJournal(ctx, locator, false);
  const existing = registrations(getDb()).find(row => row.project === project.name);
  if (existing && (existing.status !== 'enrolling' || existing.projectId !== project.id || !isDeepStrictEqual(existing.vault, locator.vault))) throw new Error('This installation has another owner registration.');
  if (!existing) reserveOwner(getDb(), project.id, locator, 'enrolling');
  // Enrolling blocks ordinary operations before the original machine publishes its first record.
  const archiveKey = randomBytes(32).toString('hex');
  const archive = sealOwnerCheckpoint(source.snapshot, locator.scope, archiveKey);
  let current = await journal.read();
  if (!current) current = await journal.initialize(archive, archiveKey);
  if (current.lease || !isDeepStrictEqual(openOwnerCheckpoint(current.archive, locator.scope, current.archiveKey), source.snapshot))
    throw new Error('The cloud already contains a different or active owner checkpoint. ' + preserved);
  saveProjectDerivation(getDb(), project.id, project.name, source.snapshot.derivation, ctx.secretStore);
  saveLocator(project, locator);
  activatedOwner(getDb(), project.id, current.revision, digest, 'enrolling');
  return { revision: current.revision, locator };
}

/** The SQLite transaction is an OS-backed per-project mutex. Exiting the process releases it. */
async function withDeviceLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  const root = path.join(getDataDir(), 'owner-operations');
  ensurePrivateDirectory(root);
  const db = new Database(path.join(root, z.uuid().parse(projectId) + '.sqlite'), {timeout:0});
  try {
    try { db.exec('BEGIN EXCLUSIVE'); } catch { throw new Error('Another operation is active on this device.'); }
    return await operation();
  } finally { db.close(); }
}

export async function inspectOwner(ctx: CommandContext, locator: OwnerLocator, confirmedRevision?: string): Promise<CommandEnvelope> {
  const journal = await authorizedJournal(ctx, locator, true);
  let record = await journal.read();
  if (!record) throw new Error('The cloud returned no owner checkpoint.');
  const snapshot = openOwnerCheckpoint(record.archive, locator.scope, record.archiveKey);
  const engineEvidence = await verifyOwnerEngineState(snapshot.files);
  const summary = { engineEvidence, project: locator.scope.project, repository: locator.scope.repository, cloud: locator.scope.cloud, account: locator.scope.account,
    revision: record.revision, activeOperation: record.lease?.operation ?? null, operationPhase: record.lease?.phase ?? null, activePlanId:record.lease?.planId ?? null, environments: snapshot.rows.environments!.map(row => {
      const bindings = JSON.parse(String(row.platform_bindings));
      const services = Object.entries(bindings.services ?? {}).flatMap(([name, service]) => {
        const id = z.object({ serviceId: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,768}$/) }).safeParse(service);
        return id.success && /^[a-z0-9_-]{1,128}$/.test(name) ? [{ name, resource: id.data.serviceId }] : [];
      });
      const resources = snapshot.rows.components!.filter(c => c.environment_id === row.id && typeof c.external_id === 'string' &&
        /^[a-zA-Z0-9_.:/-]{1,768}$/.test(c.external_id) && /^[a-z0-9_-]{1,64}$/.test(String(c.type)))
        .map(c => ({kind:c.type,id:c.external_id}));
      const releases = snapshot.rows.runs!.filter(r => r.environment_id === row.id && r.type === 'apply' && r.status === 'succeeded')
        .sort((a,b) => String(b.completed_at).localeCompare(String(a.completed_at)));
      for (const release of releases) {
        const planId = JSON.parse(String(release.plan)).planRunId;
        const matched = snapshot.rows.runs!.find(p => p.id === planId && p.type === 'plan');
        if (!matched) continue;
        const doc = JSON.parse(String(matched.plan));
        if (!doc.engine?.release) continue;
        const receipts = JSON.parse(String(release.receipts ?? '[]'));
        const workloads = Array.isArray(receipts) ? receipts.filter(receipt => receipt.status === 'success' && typeof receipt.step === 'string' &&
          receipt.step.startsWith('release:') && doc.actions?.some((action: {id:string}) => action.id === receipt.step)).map(receipt => ({
            service: receipt.step.slice(8), imageDigest: /@(sha256:[a-f0-9]{64})$/.exec(String(receipt.result?.imageUri))?.[1] ?? null,
          })) : [];
        if (workloads.length) return {name:row.name, services, resources, recordedRelease:{runId:release.id, completedAt:release.completed_at, workloads,
          commit: /^[a-f0-9]{40,64}$/i.test(doc.engine.sourceCommit ?? '') ? doc.engine.sourceCommit : null}};
      }
      return {name:row.name, services, resources, recordedRelease:null};
    }), enginePartitions: snapshot.files.filter(file => file.path.endsWith('/terraform.tfstate')).length };
  if (!confirmedRevision) return commandSuccess(summary, { hint: 'To restore these records on an empty installation, review hv_plan scope="owner-state" intent="restore" and confirm the resulting hv_apply. Then review a fresh plan before changing infrastructure.' });
  if (confirmedRevision !== record.revision || record.lease?.phase === 'started') throw new Error('The inspected revision changed or an operation is active. Inspect the owner checkpoint again.');
  return withDeviceLock(snapshot.projectId, async () => {
    const db = getDb();
    const existing = registrations(db).find(row => row.project === locator.scope.project);
    if (existing && (existing.projectId !== snapshot.projectId || !isDeepStrictEqual(existing.vault, locator.vault) ||
      existing.nativeId !== locator.nativeId || !isDeepStrictEqual(existing.scope, locator.scope) || existing.status === 'enrolling'))
      throw new Error('The destination has a different or incomplete owner enrollment.');
    const local = db.prepare('SELECT id FROM projects WHERE name=? OR id=?').all(locator.scope.project, snapshot.projectId) as Array<{id:string}>;
    if (!existing && local.length) throw new Error('The destination already contains this project. Preserve its records.');
    if (local.length && (local.length !== 1 || local[0]!.id !== snapshot.projectId)) throw new Error('The destination has a different project identity.');
    const before = local.length ? checkpoint(ctx, locator, snapshot.projectId) : undefined;
    const same = before && isDeepStrictEqual(before.snapshot, snapshot);
    if (before && !same && before.digest !== existing?.digest) throw new Error('The device has local changes outside its last checkpoint. ' + preserved);
    if (!existing) reserveOwner(db, snapshot.projectId, locator, 'restoring');
    else if (existing.status !== 'restoring') reserveRefresh(db, existing);
    if (record!.lease) record = await journal.releaseUnstarted(record!);
    if (!same) restoreOwnerCheckpoint(db, getDataDir(), snapshot, locator.scope, ctx.secretStore, before?.digest);
    const restored = checkpoint(ctx, locator, snapshot.projectId);
    if (!isDeepStrictEqual(restored.snapshot, snapshot) || !isDeepStrictEqual(engineEvidence, await verifyOwnerEngineState(restored.snapshot.files))) throw new Error('The restored private records differ from the cloud checkpoint. ' + preserved);
    const latest = await journal.read();
    if (!latest || latest.revision !== record!.revision || latest.lease) throw new Error('The owner checkpoint changed during restoration. Inspect and review the latest checkpoint.');
    db.prepare("INSERT OR IGNORE INTO restored_owner_plans(project_id,plan_id) SELECT project_id,id FROM runs WHERE project_id=? AND type='plan'").run(snapshot.projectId);
    activatedOwner(db, snapshot.projectId, record!.revision, restored.digest, 'restoring');
    return commandSuccess({ ...summary, revision:record!.revision, activeOperation:null, operationPhase:null, activePlanId:null, restored: true },
      { next: ['hv_health', 'hv_plan'], hint: 'Verify this device’s cloud and repository access, check health, then review a fresh plan.' });
  });
}

const independent = new Set(['hv_capabilities']);
/** Hold one remote writer across the whole command, including non-engine stages. A lost process leaves
 * its lease in the journal. A different machine cannot take over an uncertain provider mutation. */
export async function withOwnerOperation(ctx: CommandContext, name: string, input: Record<string, unknown>, readOnly: boolean,
  execute: () => Promise<CommandEnvelope>): Promise<CommandEnvelope> {
  if (independent.has(name) || name === 'hv_connections' && (['describe','verify'].includes(String(input.action)) || input.action === 'connect' && input.provider === 'aws' && !!input.awsOwnerAccount) ||
    ['hv_plan', 'hv_status'].includes(name) && input.scope === 'owner-state' || name === 'hv_apply' && typeof input.planId === 'string' && input.planId.startsWith('owner-restore-')) return execute();
  const db = SqliteAdapter.currentDatabase();
  const workspaces = currentWorkspaceDirectories() ?? [process.cwd()];
  const checkoutLocators = workspaces.map(directory => checkoutOwnerLocator(directory));
  const hints = checkoutLocators.filter((v): v is OwnerLocator => !!v);
  const locations = db ? registrations(db) : [];
  if (name === 'hv_connections' && input.provider === 'github' && (input.action ?? 'add') === 'add' && typeof input.scope === 'string') {
    const repository = input.scope.trim();
    const matchesOwner = [...hints, ...locations].some(owner => owner.scope.repository === repository);
    // A device needs its own verified GitHub connection before it can open the journal.
    if (matchesOwner || /^[\w.-]+\/[\w.-]+$/.test(repository) && workspaces.some((directory, index) =>
      !checkoutLocators[index] && declaredPortableProject(directory) && parseGitHubRepoFromRemote(detectGitRemoteUrl(directory) ?? undefined) === repository)) {
      return withReadOnlyWorkspace(execute);
    }
  }
  if (!db && !hints.length && !workspaces.some(dir => declaredPortableProject(dir))) return execute();
  if (!db) return commandError('VALIDATION','Inspect and restore this checkout’s owner state before accessing the project.');
  const specRef = name === 'hv_spec' && input.spec && typeof input.spec === 'object' ? (input.spec as {project?:unknown}).project : undefined;
  const byName = name === 'hv_import' && (!input.mode || input.mode === 'adopt') && typeof input.name === 'string' ? input.name : undefined;
  const selector = (typeof input.project === 'string' && input.project.trim()) || (typeof specRef === 'string' && specRef.trim()) || byName?.trim();
  const selected = selector || undefined;
  if (name === 'hv_connections' && input.action === 'remove-project' && locations.some(row => row.scope.account === (input.awsAccountId ?? input.gcpProjectId ?? input.azureSubscriptionId)))
    return commandError('VALIDATION','This cloud account holds a portable owner vault. Preserve its access until the owner records are retired.');
  const enrolledCi = (name === 'hv_ci_status' || name === 'hv_ci_trigger') && (hints.length > 0 || locations.length > 0);
  const selectedCiProject = enrolledCi && selected ? ctx.repos.projects.findById(selected) ?? ctx.repos.projects.findByName(selected) : null;
  const relevantHints = hints.filter(hint => !selected || hint.scope.project === (selectedCiProject?.name ?? selected));
  const plan = typeof input.planId === 'string' ? ctx.repos.runs.findById(input.planId) : null;
  if (name === 'hv_apply' && plan?.plan && ['owner-enroll','owner-vault'].includes(String((plan.plan as {scope?: string}).scope))) return execute();
  if (name === 'hv_import' && input.force && (!input.mode || input.mode === 'adopt') && (locations.length || hints.length))
    return commandError('VALIDATION','Forced project adoption could replace enrolled private records. Preserve the existing project identity.');
  const resolved = !plan && !selected && !relevantHints.length && locations.length ? ctx.resolveProject({readOnly:true}) : null;
  const candidates = locations.filter(location => plan ? location.projectId === plan.projectId : selected ? location.project === selected || location.projectId === selected
    : relevantHints.length ? relevantHints.some(hint => hint.scope.project === location.project) : resolved?.id === location.projectId);
  if (enrolledCi) {
    const recorded = selectedCiProject ?? resolved;
    const project = recorded?.name ?? selected;
    const override = typeof input.repo === 'string' ? input.repo.trim().toLowerCase() : undefined;
    const recordedRemote = recorded?.gitRemoteUrl;
    const recordedRepository = parseGitHubRepoFromRemote(recordedRemote)?.toLowerCase();
    if ([...hints, ...locations].some(({ scope }) => {
      const repository = scope.repository.toLowerCase();
      if (project === scope.project) return (override && override !== repository) || (recordedRemote && recordedRepository !== repository);
      return project && (override === repository || recordedRepository === repository);
    }))
      return commandError('VALIDATION', 'Select the enrolled project and its matching GitHub repository to use CI.');
  }
  if (!candidates.length) {
    if (!plan && !selected && !relevantHints.length && !resolved && locations.length && !readOnly) return commandError('VALIDATION', 'Select the project before changing a device with portable state.');
    if (relevantHints.length && name === 'hv_ci_trigger') {
      return commandError('VALIDATION', 'This checkout cannot verify pending credential updates and the current owner operation before dispatching a release.', {
        hint: 'Inspect runs here with hv_ci_status. Use an enrolled device for hv_ci_trigger so Hypervibe can check the current private records before dispatch.',
        next: ['hv_ci_status'],
      });
    }
    if (relevantHints.length && name === 'hv_ci_status') {
      const roots = new Set(workspaces.map(directory => findRepoRoot(directory)));
      const [root] = roots;
      if (!root || roots.size !== 1)
        return commandError('VALIDATION', 'Select the single checkout of the enrolled repository to inspect CI.');
      const locator = relevantHints[0]!;
      return withPortableCiCheckout({ root, locator }, () => withReadOnlyWorkspace(execute));
    }
    const localOptIn = db.prepare("SELECT p.name, p.id FROM projects p JOIN project_specs s ON s.project_id=p.id WHERE s.revision=(SELECT MAX(revision) FROM project_specs WHERE project_id=p.id) AND json_extract(s.document,'$.ownerState.enabled')=1")
      .all() as Array<{name:string;id:string}>;
    const optedIn = localOptIn.some(row => selected ? row.name === selected || row.id === selected : plan ? row.id === plan.projectId :
      ctx.resolveProject({readOnly:true})?.id === row.id) || workspaces.some(dir => {
        const project = declaredPortableProject(dir);
        return project && (!selected || selected === project);
      });
    if (optedIn || relevantHints.length) return commandError('VALIDATION', 'This checkout identifies a portable project. Inspect and restore its owner checkpoint with hv_status scope="owner-state" before making changes.');
    return execute();
  }
  if (candidates.length !== 1) return commandError('VALIDATION', 'Select one enrolled project before using its owner journal.');
  const registration = candidates[0]!;
  const locator: OwnerLocator = { version: 1, scope: registration.scope, vault: registration.vault, nativeId: registration.nativeId };
  if (relevantHints.some(hint => !isDeepStrictEqual(hint, locator))) return commandError('VALIDATION', 'The checkout and local owner journal differ. Inspect the intended owner vault.');
  if (name === 'hv_destroy' && input.scope === 'project') return commandError('VALIDATION', 'This project holds enrolled owner records. Project removal requires a separate owner-vault retirement workflow.');
  if (name === 'hv_import' && (!input.mode || input.mode === 'adopt')) return commandError('VALIDATION', 'Project adoption cannot replace an enrolled owner identity.');
  if (name === 'hv_apply' && input.planId && db.prepare('SELECT 1 FROM restored_owner_plans WHERE project_id=? AND plan_id=?').get(registration.projectId, input.planId))
    return commandError('VALIDATION', 'This plan originated in a different private workspace. Review a fresh plan before applying it.');
  if (registration.status !== 'active') return commandError('VALIDATION', 'The portable project has unfinished state work. ' + preserved);
  const journal = await authorizedJournal(ctx, locator, true);
  const prior = await journal.read();
  if (!prior || prior.revision !== registration.revision || prior.lease) return commandError('VALIDATION', 'This machine has a stale checkpoint or another operation holds the project. Inspect it with hv_status scope="owner-state".');
  if (readOnly) return withReadOnlyWorkspace(execute);
  return withDeviceLock(registration.projectId, async () => {
    const before = checkpoint(ctx, locator, registration.projectId);
    if (before.digest !== registration.digest) return commandError('VALIDATION', 'The local project records changed outside their owner lease. ' + preserved);
    let held: OwnerRecord;
    const proof = randomBytes(32).toString('hex');
    reserveMutation(db, registration, ctx.secretStore.encrypt(proof));
    try {
      const {held: reserved} = await journal.acquire(prior, name, proof, typeof input.planId === 'string' && z.uuid().safeParse(input.planId).success ? input.planId : undefined);
      held = await journal.start(reserved, proof);
    }
    catch { return commandError('VALIDATION', 'The owner lease could not be verified. ' + preserved); }
    const result = await execute();
    const after = checkpoint(ctx, locator, registration.projectId);
    const archive = after.digest === before.digest ? prior.archive : sealOwnerCheckpoint(after.snapshot, locator.scope, prior.archiveKey);
    const settled = await journal.checkpoint(held, proof, archive);
    activatedOwner(db, registration.projectId, settled.revision, after.digest, 'writing');
    return result;
  });
}

type OwnerSelection = { project?: string; repository?: string; ownerVault?: OwnerVault; ownerTarget?: OwnerTarget };
async function selectOwner(ctx: CommandContext, input: OwnerSelection): Promise<OwnerLocator> {
  let locator: OwnerLocator | undefined;
  if (input.ownerTarget) {
    if (input.ownerVault || !input.project || !input.repository) throw new Error('Select the project, repository and one cloud account target for owner recovery.');
    const located = await discoverOwnerVault(ctx, {project: input.project, repository: input.repository, target: input.ownerTarget});
    if ('blocked' in located) throw new Error(located.blocked);
    input = {...input, ownerVault:located.vault};
  }
  if (input.ownerVault) {
    if (!input.repository || !input.project) throw new Error('Supply the project and GitHub repository when selecting a cloud owner vault.');
    const checked = await verifyOwnerVault(ctx, {project: input.project, repository: input.repository, vault: input.ownerVault, requireRecord: true});
    if ('blocked' in checked) throw new Error(checked.blocked);
    locator = {version: 1, scope: checked.scope, nativeId: checked.nativeId, vault: input.ownerVault};
  } else {
    const hints = (currentWorkspaceDirectories() ?? [process.cwd()]).map(root => checkoutOwnerLocator(root)).filter((v): v is OwnerLocator => !!v);
    const candidates = hints.length ? hints : registrations(getDb()).map(row => ({version: 1 as const, scope: row.scope, nativeId: row.nativeId, vault: row.vault}));
    const matching = candidates.filter(c => (!input.project || c.scope.project === input.project) && (!input.repository || c.scope.repository === input.repository.toLowerCase()));
    if (matching.length && matching.every(c => isDeepStrictEqual(c, matching[0]))) locator = matching[0];
  }
  if (!locator) throw new Error('Use the project checkout containing .hypervibe/owner.json or select the project, GitHub repository and vault together.');
  return locator;
}

export async function inspectSelectedOwner(ctx: CommandContext, input: OwnerSelection, review: boolean): Promise<CommandEnvelope> {
  const locator = await selectOwner(ctx, input);
  const inspected = await inspectOwner(ctx, locator);
  if (!review || !inspected.ok) return inspected;
  const data = inspected.data as { revision: string; activeOperation: unknown; operationPhase: string | null };
  if (data.operationPhase === 'started') return commandError('VALIDATION', 'The owner checkpoint has an active writer. Finish that operation before restoring it.');
  const id = 'owner-restore-' + randomUUID();
  const action = 'owner-state:restore:' + locator.scope.project;
  getDb().prepare('INSERT INTO owner_restore_reviews (id, locator, revision, expires_at) VALUES (?, ?, ?, ?)').run(
    id, JSON.stringify(locator), data.revision, Date.now() + 30 * 60_000);
  return commandSuccess({...data, planId: id, confirmActions: [action], actions: [{id: action, type: 'restore',
    reason: (data.operationPhase === 'reserved' ? 'Release the inspected reservation before its command can start. ' : '') + 'Restore the recorded cloud resource identities and encrypted management records for ' + locator.scope.project + ' into this device.'}]},
    { next: ['hv_apply'], hint: 'Review the cloud, repository and recorded resources. Confirm this one restore action to import its private state locally.' });
}

export async function applyOwnerRestore(ctx: CommandContext, planId: string, project: string | undefined, actions: string[] | undefined): Promise<CommandEnvelope> {
  const db = getDb();
  const review = db.prepare('SELECT * FROM owner_restore_reviews WHERE id=?').get(planId) as { locator: string; revision: string; expires_at: number } | undefined;
  if (!review || review.expires_at <= Date.now()) return commandError('VALIDATION', 'The owner restore review is missing or expired. Review the current cloud revision again.');
  const locator = ownerLocator.parse(JSON.parse(review.locator));
  if (project && project !== locator.scope.project || !isDeepStrictEqual(actions, ['owner-state:restore:' + locator.scope.project]))
    return commandError('CONFIRM_REQUIRED', 'Confirm the exact project and restore action from this device’s saved review.');
  const restored = await inspectOwner(ctx, locator, review.revision);
  if (restored.ok) db.prepare('DELETE FROM owner_restore_reviews WHERE id=?').run(planId);
  return restored;
}
