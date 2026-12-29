import { removalOperator } from '../lib/operator-login.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AuditRepository } from '../adapters/db/repositories/audit.repository.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../adapters/db/repositories/project.repository.js';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { getDataDir } from '../adapters/storage/paths.js';
import { GCP_PROJECT_REMOVAL_CHECKED, readGcpCreationProof, readGcpProjectContents, readGcpProjectLifecycle, requestGcpProjectDeletion } from '../adapters/providers/gcp/gcp-project-removal.client.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import type { Project } from '../domain/entities/project.entity.js';
import { gcpDatabaseLocation, type GcpDatabaseBinding } from './gcp-database-location.js';
import { sharedServerRemovalCall } from './shared-database/index.js';
import { buildSourceBucketName, getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { GCP_PROJECT_ID_PATTERN } from '../domain/services/gcp-environment-target.js';
import { getGcpProjectSetupContributions, readGcpBootstrappedProject } from '../domain/services/gcp-project-setup.service.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { isSignInWaitingError } from '../lib/operator-login.js';

export interface GcpProjectRemovalDependencies {
  getDefaultAdminAccessToken: () => Promise<string>;
  fetch: typeof fetch;
  readCreatedProject: typeof readGcpBootstrappedProject;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  dataDir?: string;
}

export interface GcpProjectRemovalResult {
  success: boolean;
  mode: 'preview' | 'confirm';
  /** `blocked`: nothing was deleted. `pending`: a deletion was sent and its outcome could not be read. */
  status?: 'blocked' | 'pending';
  error?: string;
  message?: string;
  gcpProjectId?: string;
  projectNumber?: string;
  previewId?: string;
  /** What the check looked for in the project. Anything else in the project is not checked. */
  checked?: string[];
  /** Kinds that could not be listed because their Google API is switched off in the project. Something may still exist there. */
  notChecked?: string[];
  /** What still exists in the project and stops the removal. */
  found?: string[];
  warnings?: string[];
  removedConnections?: string[];
}

const PREVIEW_MINUTES = 10;

const environmentRepo = new EnvironmentRepository();
const projectRepo = new ProjectRepository();
const connectionRepo = new ConnectionRepository();
const auditRepo = new AuditRepository();
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Environments Hypervibe still records as running in the Google project, in any Hypervibe project. */
function recordedEnvironments(gcpProjectId: string, onlyOutstandingHostAccess: boolean): string[] {
  return projectRepo.findAll().flatMap((project) => environmentRepo.findByProjectId(project.id)
    .filter((environment) => {
      const bindings = asRecord(environment.platformBindings);
      const engine = asRecord(bindings.engine);
      // Empty lists and settings left behind by an environment that was emptied do not count; Google's own answer below is the proof.
      const holds = (value: unknown) => Array.isArray(value) ? value.length > 0 : Boolean(value && typeof value === 'object' && Object.keys(value).length);
      // Both projects are still needed to revoke the hosted database's logins and grants,
      // including after the database is released and before its final detach.
      const receipt = asRecord(engine.databaseHost);
      if (holds(receipt) && (receipt.consumerProjectId === gcpProjectId || asRecord(receipt.identity).gcpProjectId === gcpProjectId
        || bindings.projectId === gcpProjectId)) return true;
      if (onlyOutstandingHostAccess) return false;
      // A database may be recorded on an instance in another project than its environment's.
      const database = typeof bindings.projectId === 'string' ? gcpDatabaseLocation(bindings.projectId, engine as GcpDatabaseBinding) : undefined;
      return database?.gcpProjectId === gcpProjectId || bindings.projectId === gcpProjectId
        && (holds(bindings.services) || ['database', 'cache', 'storage', 'queues', 'secrets', 'releaseJob'].some((key) => typeof engine[key] === 'string' ? Boolean(engine[key]) : holds(engine[key])));
    }).map((environment) => `${project.name}/${environment.name}`));
}

/** Hypervibe's own setup buckets in this Google project: the Cloud Build bucket and this app's deterministic project-state bucket. */
function ownProjectBucketMatcher(project: Project, gcpProjectId: string): (name: string, entry: Record<string, unknown>) => boolean {
  const known = new Set<string>([buildSourceBucketName(gcpProjectId)]);
  const stateBucket = (repository: string, region: string) =>
    'hv-state-' + canonicalJsonSha256([repository.toLowerCase(), project.name, gcpProjectId, region]).slice(0, 24);
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl)?.toLowerCase();
  for (const environment of environmentRepo.findByProjectId(project.id)) {
    const bindings = asRecord(environment.platformBindings);
    const state = projectStateBindingSchema.safeParse(bindings.projectState);
    if (state.success && state.data.project === project.id && state.data.store.provider === 'gcp'
      && state.data.store.project === gcpProjectId
      && state.data.store.bucket === stateBucket(state.data.repository, state.data.store.region)) {
      known.add(state.data.store.bucket);
    }
    const region = typeof bindings.environmentId === 'string' && bindings.environmentId
      ? bindings.environmentId : typeof bindings.region === 'string' ? bindings.region : undefined;
    if (repository && region && bindings.provider === 'cloudrun' && bindings.projectId === gcpProjectId) {
      known.add(stateBucket(repository, region));
    }
  }
  return (name, entry) => {
    if (known.has(name)) return true;
    return Boolean(repository && typeof entry.location === 'string' && entry.location.trim()
      && name === stateBucket(repository, entry.location.trim().toLowerCase()));
  };
}

/** After Google accepts the deletion: the keys, the setup record and the saved state for the project are of no further use. */
function forgetProject(project: Project, gcpProjectId: string, dataDir: string, now: number): string[] {
  const removed: string[] = [];
  for (const provider of ['cloudrun', 'cloudsql']) {
    for (const connection of connectionRepo.findAllByProvider(provider)) {
      let target: unknown;
      try { target = getSecretStore().decryptObject<{ projectId?: string }>(connection.credentialsEncrypted).projectId; } catch { continue; }
      if (target !== gcpProjectId || !connectionRepo.delete(connection.id)) continue;
      removed.push(`${provider} (${connection.scope ?? 'global'})`);
      auditRepo.create({ action: 'connection.deleted', resourceType: 'connection', resourceId: connection.id, details: { provider, scope: connection.scope ?? null, reason: 'gcp-project-removed' } });
    }
  }
  for (const other of projectRepo.findAll()) {
    const policies = asRecord(other.policies);
    const legacy = asRecord(policies.cloudPreparation); const perProject = asRecord(policies.gcpProjectPreparations);
    if (asRecord(legacy.cloudrun).gcpProjectId !== gcpProjectId && !(gcpProjectId in perProject)) continue;
    projectRepo.updatePolicies(other.id, (current) => {
      const next = { ...asRecord(current.policies) };
      const currentLegacy = { ...asRecord(next.cloudPreparation) };
      if (asRecord(currentLegacy.cloudrun).gcpProjectId === gcpProjectId) { delete currentLegacy.cloudrun; next.cloudPreparation = currentLegacy; }
      const currentPerProject = { ...asRecord(next.gcpProjectPreparations) };
      if (gcpProjectId in currentPerProject) { delete currentPerProject[gcpProjectId]; next.gcpProjectPreparations = currentPerProject; }
      return next as Project['policies'];
    });
  }
  // Kept, not deleted: Google can restore the project for 30 days, and the state is what would manage it again.
  const root = engineStatePaths({ provider: 'gcp', projectId: project.id, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir).root;
  if (fs.existsSync(root)) fs.renameSync(root, `${root}.removed-${now}`);
  return removed;
}

const defaultDependencies: GcpProjectRemovalDependencies = {
  getDefaultAdminAccessToken, fetch: (...args) => globalThis.fetch(...args), readCreatedProject: readGcpBootstrappedProject, now: () => Date.now(),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

/**
 * Deletes a Google project that this Hypervibe project's own setup created, once
 * nothing is left in it. Preview first; confirming needs that preview's id, and
 * every check is made again against Google before the one delete call.
 */
export async function runGcpProjectRemoval(
  params: { project: Project; gcpProjectId?: string; previewId?: string; confirm?: boolean },
  overrides: Partial<GcpProjectRemovalDependencies> = {},
): Promise<GcpProjectRemovalResult> {
  const deps = { ...defaultDependencies, ...overrides };
  const dataDir = deps.dataDir ?? getDataDir();
  const mode = params.confirm === true ? 'confirm' : 'preview';
  const gcpProjectId = params.gcpProjectId?.trim() ?? '';
  const blocked = (error: string, extra: Partial<GcpProjectRemovalResult> = {}): GcpProjectRemovalResult =>
    ({ success: false, mode, status: 'blocked', error, ...(gcpProjectId ? { gcpProjectId } : {}), ...extra });
  if (!GCP_PROJECT_ID_PATTERN.test(gcpProjectId)) return blocked('Give the exact Google project id to remove as gcpProjectId.');
  if (mode === 'confirm' && !params.previewId) return blocked('Preview the removal first, then confirm with that preview\'s previewId.');
  if (mode === 'preview' && params.previewId) return blocked('previewId is only used when confirming.');

  const paths = engineStatePaths({ provider: 'gcp', projectId: params.project.id, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir);
  const previewFile = path.join(paths.plans, 'project-removal-preview.json');
  let token: string;
  try { token = await deps.getDefaultAdminAccessToken(); } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    return blocked('Hypervibe could not sign in to Google with your administrator account.');
  }

  let created: Awaited<ReturnType<typeof readGcpBootstrappedProject>>;
  try {
    created = await deps.readCreatedProject({ projectId: params.project.id, gcpProjectId, auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: gcpProjectId }, redact: [token] }, dataDir });
  } catch { return blocked('Hypervibe could not read its saved setup for this Google project.'); }
  if (!created.ok) return blocked(`Hypervibe could not read its saved setup for this Google project (${redactExactValues(created.error, [token])}).`);
  // The record of the creation is kept on the computer that ran the setup. Every other computer asks Google instead.
  let provedByGoogle = false;
  if (!created.created) {
    const proof = await readGcpCreationProof(deps.fetch, token, gcpProjectId);
    if ('unknown' in proof) return blocked(`${proof.unknown} Whether Hypervibe created the project is unknown, so nothing was deleted.`);
    if (!proof.created) return blocked(`Hypervibe project ${params.project.name} did not create Google project ${gcpProjectId}, so it will not delete it. Hypervibe only removes Google projects it created itself.`);
    provedByGoogle = true;
  }

  const observed = await readGcpProjectLifecycle(deps.fetch, token, gcpProjectId);
  if (observed.state === 'unknown') return blocked(observed.reason);
  if (created.created && observed.projectNumber !== created.projectNumber) return blocked(`Google project ${gcpProjectId} is not the one Hypervibe created (its project number differs).`);
  const projectNumber = observed.projectNumber;
  const dependencyBlocker = (names: string[], deleting: boolean) => blocked(deleting
    ? `Google has already scheduled project ${gcpProjectId} for deletion. Hypervibe retained its credentials because ${names.join(', ')} still depend on it. Restore the project before completing their teardown.`
    : `These environments still depend on ${gcpProjectId}: ${names.join(', ')}. Finish their teardown first (hv_plan scope="teardown").`,
    { found: names.map(name => `environment ${name}`) });
  const pendingOwners = () => projectRepo.findAll().filter(project => {
    const saved = asRecord(asRecord(project.policies.gcpProjectRemovals)[gcpProjectId]);
    return saved.stage === 'requested';
  });
  const pending = (): GcpProjectRemovalResult => ({ success: false, mode, status: 'pending', gcpProjectId, projectNumber,
    error: `Hypervibe is waiting for Google to confirm the existing deletion request for ${gcpProjectId}. Preview the removal again to check its status.` });
  const recordDecision = (stage: 'requested' | 'removed') => {
    let dependants: string[] = [];
    let submitted = false;
    const mark = (current: Project) => ({ ...current.policies, gcpProjectRemovals: { ...asRecord(current.policies.gcpProjectRemovals),
      [gcpProjectId]: { projectNumber, requestId: params.previewId, stage },
    } });
    projectRepo.updatePolicies(params.project.id, current => {
      dependants = recordedEnvironments(gcpProjectId, stage === 'removed');
      if (dependants.length) return current.policies;
      const owners = pendingOwners();
      // Exactly one confirmed request may dispatch DELETE. Other confirmations only check Google's lifecycle.
      if (stage === 'requested' && owners.length) return current.policies;
      if (stage === 'removed') for (const owner of owners) {
        if (owner.id !== params.project.id) projectRepo.updatePolicies(owner.id, mark);
      }
      submitted = true;
      return mark(current);
    });
    return { dependants, submitted };
  };
  const finish = (): GcpProjectRemovalResult => {
    const { dependants: dependencies } = recordDecision('removed');
    if (dependencies.length) return dependencyBlocker(dependencies, true);
    const removedConnections = forgetProject(params.project, gcpProjectId, dataDir, deps.now());
    auditRepo.create({ action: 'gcp.project.removed', resourceType: 'project', resourceId: params.project.id, details: { gcpProjectId, projectNumber, removedConnections } });
    return { success: true, mode, gcpProjectId, projectNumber, removedConnections,
      message: `Google project ${gcpProjectId} is scheduled for deletion and its resources are shut down. Google keeps it for 30 days, during which it can be restored in the Google Cloud console. Hypervibe removed its saved access to the project.` };
  };
  const stale = 'That preview is missing, expired or for a different project or account. Preview the removal again.';
  const reviewed = (authorizesDelete = false): boolean => {
    // Claim this one preview atomically, including across processes. A concurrent preview keeps its own file.
    const claimed = previewFile + '.' + randomUUID();
    try { fs.renameSync(previewFile, claimed); } catch { return false; }
    try {
      const saved = readPreview(claimed);
      return Boolean(saved && saved.previewId === params.previewId && saved.operator === removalOperator(params.project, 'cloudrun')
        && saved.gcpProjectId === gcpProjectId && saved.projectNumber === projectNumber
        && saved.expiresAt >= deps.now() && !(authorizesDelete && saved.finishOnly));
    } finally { fs.rmSync(claimed, { force: true }); }
  };
  const environments = recordedEnvironments(gcpProjectId, observed.state === 'deleting');
  if (environments.length) return dependencyBlocker(environments, observed.state === 'deleting');
  // A deletion that Google already accepted (an earlier confirm whose answer was lost, or one made in the console) only needs the local records cleared.
  if (observed.state === 'deleting') {
    if (mode === 'confirm') return reviewed() ? finish() : blocked(stale);
    return { success: true, mode, gcpProjectId, projectNumber, ...savePreview(true),
      message: `Google project ${gcpProjectId} is already scheduled for deletion. Confirming removes Hypervibe's saved access to it.`,
      warnings: ['Hypervibe will remove its saved Cloud Run and Cloud SQL connections for this project. If you restore the project in the Google Cloud console later, Hypervibe will no longer be able to manage it.'] };
  }

  if (pendingOwners().length) {
    if (mode === 'confirm') return reviewed() ? pending() : blocked(stale);
    return { ...pending(), ...savePreview(true) };
  }
  const contents = await readGcpProjectContents(deps.fetch, token, gcpProjectId, ownProjectBucketMatcher(params.project, gcpProjectId));
  if (contents.state === 'unknown') return blocked(`${contents.reason} Whether the project is empty is unknown, so nothing was deleted.`);
  if (contents.notChecked.includes('DNS zones') && Object.keys(getGcpProjectSetupContributions(params.project.id, gcpProjectId, dataDir))
    .some(id => id.startsWith('dns-zone-'))) {
    return blocked('This project has a saved DNS zone. Turn on Cloud DNS so Google can check whether it still serves a domain.');
  }
  if (contents.notChecked.includes('storage buckets') && projectRepo.findAll().some(project => environmentRepo.findByProjectId(project.id)
    .some(env => env.platformBindings.projectId === gcpProjectId && env.platformBindings.gcpBucketBackups))) {
    return blocked(`Hypervibe recorded retained bucket backups in ${gcpProjectId}. Google could not list the project's storage buckets to verify whether the archives still exist.`);
  }
  if (contents.found.length) {
    // A database left behind after every environment is torn down is usually the app's shared database server, which has its own removal.
    const serverHint = contents.found.some((entry) => entry.startsWith('databases:'))
      ? ` If a database listed is ${params.project.name}'s shared database server, it is still running and billed; remove it with ${sharedServerRemovalCall(params.project.name)}.` : '';
    return blocked(`Google project ${gcpProjectId} still holds resources, so it was not deleted. Remove them first, or delete the project yourself in the Google Cloud console if you are sure nothing depends on them.${serverHint}`,
      { found: contents.found, checked: GCP_PROJECT_REMOVAL_CHECKED.filter((label) => !contents.notChecked.includes(label)), notChecked: contents.notChecked, projectNumber });
  }

  if (mode === 'preview') {
    return { success: true, mode, gcpProjectId, projectNumber, checked: GCP_PROJECT_REMOVAL_CHECKED.filter((label) => !contents.notChecked.includes(label)), notChecked: contents.notChecked, ...savePreview(),
      message: `Google project ${gcpProjectId} (${projectNumber}) holds none of the resources Hypervibe could check for. Confirming deletes the whole project and everything in it.`,
      warnings: [
        ...(provedByGoogle ? ['This computer has no record of creating this project. Google shows that Hypervibe\'s setup created it, which is what this removal relies on.'] : []),
        ...(contents.notChecked.length ? [`Not checked, because their Google API is switched off in this project: ${contents.notChecked.join(', ')}. If any were ever created here they may still exist and will be deleted.`] : []),
        'Everything in the project is deleted, including things Hypervibe did not check for, such as Google sign-in clients, container images and Hypervibe project state storage.',
        'Google keeps a deleted project for 30 days, during which it can be restored in the Google Cloud console. After that it is gone for good and its id cannot be reused.',
        'Hypervibe will also remove its saved Cloud Run and Cloud SQL connections for this project.',
      ] };
  }

  if (!reviewed(true)) return blocked(stale);
  const { dependants, submitted } = recordDecision('requested');
  if (dependants.length) return dependencyBlocker(dependants, false);
  if (!submitted) {
    const fresh = await readGcpProjectLifecycle(deps.fetch, token, gcpProjectId);
    return fresh.state === 'deleting' && fresh.projectNumber === projectNumber ? finish() : pending();
  }
  const status = await requestGcpProjectDeletion(deps.fetch, token, gcpProjectId);
  // Google answers the delete before the project shows as deleting, so an accepted or lost request is read again for a minute.
  const refused = status !== undefined && [400, 401, 403, 412].includes(status);
  let after = await readGcpProjectLifecycle(deps.fetch, token, gcpProjectId);
  for (let attempt = 0; !refused && after.state !== 'deleting' && attempt < 30; attempt++) {
    await deps.sleep(2000);
    after = await readGcpProjectLifecycle(deps.fetch, token, gcpProjectId);
  }
  if (after.state === 'deleting' && after.projectNumber === projectNumber) return finish();
  if (after.state === 'active' && after.projectNumber === projectNumber && refused) {
    // Only a confirmed refusal on this same request permits new attachments again.
    let released = false;
    projectRepo.updatePolicies(params.project.id, current => {
      const removals = { ...asRecord(current.policies.gcpProjectRemovals) };
      const held = asRecord(removals[gcpProjectId]);
      if (held.stage !== 'requested' || held.requestId !== params.previewId || held.projectNumber !== projectNumber) return current.policies;
      delete removals[gcpProjectId];
      released = true;
      return { ...current.policies, gcpProjectRemovals: removals };
    });
    if (released) return { success: false, mode, gcpProjectId, projectNumber, error: `Google did not delete project ${gcpProjectId}${status ? ` (HTTP ${status})` : ''}. It is unchanged. Preview the removal again.` };
  }
  return pending();

  function savePreview(finishOnly = false): { previewId: string } {
    const previewId = randomUUID();
    fs.mkdirSync(paths.plans, { recursive: true, mode: 0o700 });
    fs.writeFileSync(previewFile, JSON.stringify({ previewId, operator: removalOperator(params.project, 'cloudrun'),
      gcpProjectId, projectNumber, ...(finishOnly && { finishOnly }), expiresAt: deps.now() + PREVIEW_MINUTES * 60_000 }), { mode: 0o600 });
    return { previewId };
  }
  function readPreview(file: string): { previewId?: string; operator?: string; gcpProjectId?: string; projectNumber?: string; expiresAt: number; finishOnly?: boolean } | undefined {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      return typeof value.expiresAt === 'number' ? value as never : undefined;
    } catch { return undefined; }
  }
}
