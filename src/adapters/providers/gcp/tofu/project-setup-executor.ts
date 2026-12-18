import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { ensureEngineBinary, enginePluginCacheDir } from '../../../engine/opentofu/install.js';
import { redactEngineOutput } from '../../../engine/opentofu/runner.js';
import { OpenTofuEngine, type EnginePlanResult, type EngineStepFailure } from '../../../engine/opentofu/engine.js';
import { configurationDigest, engineStatePaths, ensureEngineStateDirectories, fileDigest, type EngineStatePaths } from '../../../engine/opentofu/workspace.js';
import { getSecretStore } from '../../../secrets/secret-store.js';
import { preserveSetupReport, saveSetupReport, setupPlansDirectory } from '../../../storage/gcp-setup-report.js';
import { readReviewApproval, readReviewHistory, recordSetupReviewExecution, reviewDigest, setupDataDigest as digest } from '../../../storage/review-authorization.js';
import type { PlanReport } from '../../../../domain/plan/plan-report.js';
import { getDataDir, hardenPrivateFile } from '../../../storage/paths.js';
import type { EngineAuthentication, EngineConfiguration, EngineStateIdentity, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { engineSegmentOf } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../../../../domain/plan/plan.types.js';
import { verifyProjectRenamePlan, withGcpProjectDisplayName, type ProjectRenameReview } from './project-display-name.js';
import { verifyCiTransferPlan, type CiReleaseTransfer } from '../gcp-ci-identity-adoption.js';
import {
  billingRetryConfiguration, bootstrapProjectAddress, bootstrappedProjectNumber, configuredBootstrapProject, isInPlaceBillingUpdate, matchesProjectInstance, matchesRecoveryObservation, selectedProjectBilling, soleProjectAction, verifyBootstrapBillingPlan,
  type GcpProjectRecovery, type ObservedLinkedProject, type ObservedUnlinkedProject, type RecoveryBinding,
} from './project-state-recovery.js';

import { assertIsolationReview, assertOriginalIsolationOwners, hasDeposedIsolationGrant, isolationGrants, isolationRecoveryRequired, isIsolationContribution, matchesIsolationState, retainedIsolations,
  verifyIsolationPlan, type TransferIsolationEvidence } from './transfer-isolation.js';
import { bucketJobRecovery } from './bucket-copy-recovery.js';
import { matchesBucketCopyActions, reviewedBucketJob, type TransferBucketJobReview } from './bucket-copy-review.js';
import { matchesTransferBucketJobState, verifyTransferBucketJobPlan, type TransferBucketJobEvidence } from './transfer-bucket-job.js';
import type { TransferSlotEvidence } from '../gcp-transfer-slot-evidence.js';
import { transferSlot, verifyTransferSlotPlan, matchesTransferState, type TransferSlotReview } from './transfer-slot.js';
import { backupAccessAddress, backupAccessContribution, backupAccessScopes, composeBackupArchiveAccess, isBackupAccessContribution,
  googleBackupPlanMismatch, matchesBackupAccessState, preservesBackupAccess, projectStorageDefinition, storageDefinitionCondition, verifyBackupAccessPlan, type BackupAccessReview } from './backup-archive-access.js';

/**
 * Google keeps refusing calls to a service for up to a minute after it is turned on, and reports that as a missing
 * permission (observed live on 2026-12-01 creating the image store in a new project). The setup resumes from where
 * it stopped, so the message says what happened and what to do instead of leaving a permission error to chase.
 */
export function serviceStillTurningOn(diagnostics: string, appliedAddresses: string[]): string {
  if (!/IAM_PERMISSION_DENIED|Permission '[^']+' denied/.test(diagnostics) || !appliedAddresses.some(address => address.startsWith('google_project_service.'))) return '';
  return ' This setup also turned on Google services, and Google can refuse calls to a service for about a minute after that, reporting it as a missing permission. Your access is not the problem. Wait a minute, preview the setup again and confirm it: it continues from where it stopped.';
}

export interface GcpProjectSetupContribution { id: string; configuration: EngineConfiguration }
export interface GcpProjectSetupParams {
  projectId: string;
  projectName?: string;
  gcpProjectId: string;
  auth: EngineAuthentication;
  /** Stable, non-secret identity of the account granting this access. */
  authenticationScope?: string;
  contribution: GcpProjectSetupContribution;
  /** Additional named add-on contributions bundled alongside initial bootstrap, each saved under its own ID. */
  extraContributions?: GcpProjectSetupContribution[];
  confirm?: boolean;
  /** Current Google metadata and the exact transfer pair selected for empty-slot setup. */
  transferSlotReview?: TransferSlotReview;
  /** Re-read the empty secret, its policy and the enabled account after native apply. */
  observeTransferAfterApply?: () => Promise<TransferSlotEvidence>;
  transferBucketJobReview?: TransferBucketJobReview;
  observeBucketJobAfterApply?: () => Promise<TransferBucketJobEvidence>;
  transferIsolationReview?: TransferIsolationEvidence;
  observeIsolationAfterApply?: () => Promise<TransferIsolationEvidence>;
  backupAccessReview?: BackupAccessReview;
  observeBackupAccessAfterApply?: () => Promise<boolean>;
  dataDir?: string;
  /** Explicitly reviewed removals/imports; never inferred from engine output. */
  allowDestroyAddresses?: string[];
  /** Grants whose access condition this contribution owns: a changed condition replaces the grant. */
  allowReplaceAddresses?: string[];
  allowImportAddresses?: string[];
  /** Fresh provider observations proved these resources exist; creation cannot repair missing state. */
  existingResourceAddresses?: string[];
  /** Fresh Resource Manager ACTIVE and Billing API unlinked observations for this exact project. */
  observedUnlinkedProject?: ObservedUnlinkedProject;
  observedLinkedProject?: ObservedLinkedProject;
  projectRename?: ProjectRenameReview;
  /** Authorizes only the reviewed local state repair during a new preview. */
  recoverProjectState?: string;
  /** Exact saved setup plan approved for cloud changes. */
  gcpSetupPlanId?: string;
  requireBrowserApproval?: boolean;
  /** Read back the selected project's reCAPTCHA API at confirmation and after apply. */
  observeRecaptchaApiEnabled?: () => Promise<boolean>;
  reviewAfterVerification?: boolean;
  bootstrapConnection?: PlanReport['bootstrapConnection'];
  bootstrapCapabilityAccess?: PlanReport['bootstrapCapabilityAccess'];
  ciReleaseAccess?: PlanReport['ciReleaseAccess'];
  ciReleaseAdoptionDigest?: string;
  ciReleaseTransfer?: CiReleaseTransfer;
  runtimeObservationAccess?: PlanReport['runtimeObservationAccess'];
}
export interface GcpProjectSetupResult {
  success: boolean;
  mode: 'preview' | 'confirm';
  planId?: string;
  htmlPath?: string;
  /** The owning workflow records its terminal state after verifying connections. */
  finishReview?: (outcome: 'applied' | 'failed') => boolean;
  actions?: PlanAction[];
  ciReleaseAlreadyCurrent?: true;
  error?: string;
  projectRecovery?: GcpProjectRecovery;
  requiresPlanId?: true;
}
export interface SetupManifest {
  contributions: Record<string, EngineConfiguration>;
  /** Set only after the shared CI configuration converges. Older executors drop this receipt when recording approved CI intent. */
  verifiedCiRelease?: string;
  verifiedScopedCiReleases?: Record<string, string>;
}
export interface SetupPreview {
  planId: string; baseline: string; intent: string; planned: EnginePlanResult;
  reviewContributionId?: string;
  setupPurpose?: PlanReport['setupPurpose'];
  bucketCopy?: PlanReport['bucketCopy'];
  manifest: SetupManifest; configuration: EngineConfiguration;
  createdAt?: string; projectName?: string;
  bootstrapConnection?: PlanReport['bootstrapConnection'];
  bootstrapCapabilityAccess?: PlanReport['bootstrapCapabilityAccess'];
  ciReleaseAccess?: PlanReport['ciReleaseAccess'];
  runtimeObservationAccess?: PlanReport['runtimeObservationAccess'];
  requiresPlanId?: true;
  observedUnlinkedProject?: ObservedUnlinkedProject;
  observedLinkedProject?: ObservedLinkedProject;
}
export interface GcpProjectSetupDependencies {
  engine: Pick<OpenTofuEngine, 'plan' | 'apply'> & Partial<Pick<OpenTofuEngine, 'inspectState' | 'recoverTaintedResource'>>;
}
function reviewedAllCiResources(configurations: EngineConfiguration[], actions: PlanAction[]) {
  const reviewed = new Set(actions.filter(action => action.verified).map(action => action.id));
  return configurations.every(configuration =>
    Object.values(configuration.resources).every(resource => reviewed.has(resource.actionId)));
}

export function hasGcpProjectSetup(projectId: string, gcpProjectId: string, dataDir?: string): boolean {
  const paths = engineStatePaths({ provider: 'gcp', projectId, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir);
  return fs.existsSync(path.join(paths.root, 'setup-manifest.json'));
}
export function getVerifiedGcpCiRelease(projectId: string, gcpProjectId: string, dataDir?: string, contribution = 'ci-release'): string | undefined {
  const paths = engineStatePaths({ provider: 'gcp', projectId, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir);
  const manifest = readJson<SetupManifest>(path.join(paths.root, 'setup-manifest.json'), { contributions: {} });
  return contribution === 'ci-release' ? manifest.verifiedCiRelease : manifest.verifiedScopedCiReleases?.[contribution];
}

function verifiedCiManifest(manifest: SetupManifest, contribution: GcpProjectSetupContribution): SetupManifest {
  const verified = configurationDigest(contribution.configuration);
  return contribution.id === 'ci-release' ? { ...manifest, verifiedCiRelease: verified }
    : { ...manifest, verifiedScopedCiReleases: { ...manifest.verifiedScopedCiReleases, [contribution.id]: verified } };
}
export function getGcpProjectSetupContribution(projectId: string, gcpProjectId: string, id: string, dataDir?: string): EngineConfiguration | undefined {
  const paths = engineStatePaths({ provider: 'gcp', projectId, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir);
  return readJson<SetupManifest>(path.join(paths.root, 'setup-manifest.json'), { contributions: {} }).contributions[id];
}
export function getGcpProjectSetupContributions(projectId: string, gcpProjectId: string, dataDir?: string): Record<string, EngineConfiguration> {
  const paths = engineStatePaths({ provider: 'gcp', projectId, environmentId: gcpProjectId, partition: 'project-shared' }, dataDir);
  return readJson<SetupManifest>(path.join(paths.root, 'setup-manifest.json'), { contributions: {} }).contributions;
}
export function getGcpRuntimeIsolation(projectId: string, gcpProjectId: string, runtimeEmail: string, dataDir?: string) {
  return retainedIsolations(getGcpProjectSetupContributions(projectId, gcpProjectId, dataDir), gcpProjectId)
    .find(scope => scope.runtimeEmail === runtimeEmail);
}
function readJson<T>(file: string, fallback: T): T {
  if (!hardenPrivateFile(file)) return fallback;
  const content = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(content) as T; }
  catch { throw new Error('The saved Google Cloud setup data could not be read.'); }
}
function writeJson(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

function boundBaseline(manifest: SetupManifest): string { return 'project-recovery-v1:' + digest(manifest); }

/** An existing preview may carry the original recovery identity on its intent.
 * Find it even when a subsequent request selects a different billing account. */
function recoveryBinding(paths: EngineStatePaths, marker: string, projectId: string): RecoveryBinding | undefined {
  const stored = readJson<RecoveryBinding | undefined>(marker, undefined);
  if (stored !== undefined) {
    if (!stored || stored.projectId !== projectId || typeof stored.projectNumber !== 'string' || !/^[1-9]\d*$/.test(stored.projectNumber)
      || typeof stored.scope !== 'string' || !stored.scope.trim() || typeof stored.selectedAccount !== 'string' || !stored.selectedAccount
      || typeof stored.intent !== 'string' || !/^[a-f0-9]{64}$/.test(stored.intent)) {
      throw new Error('The saved billing recovery identity is invalid. Restore the project setup record before continuing.');
    }
    return stored;
  }
  let binding: RecoveryBinding | undefined;
  for (const name of fs.readdirSync(paths.plans).filter(name => /^setup-[a-f0-9]{64}\.json$/.test(name))) {
    const saved = readJson<SetupPreview | undefined>(path.join(paths.plans, name), undefined);
    if (!saved?.requiresPlanId) continue;
    const observed = saved.observedUnlinkedProject ?? saved.observedLinkedProject;
    const selectedAccount = selectedProjectBilling(saved.configuration, projectId);
    if (!observed || observed.projectId !== projectId || !selectedAccount || name !== `setup-${saved.intent}.json`) {
      throw new Error('The saved billing recovery evidence is incomplete. Restore the reviewed Google project setup before continuing.');
    }
    const candidate = { projectId, projectNumber: observed.projectNumber, scope: observed.scope, intent: saved.intent, selectedAccount };
    if (binding && digest(binding) !== digest(candidate)) throw new Error('Multiple billing recovery records disagree on this project. Review its saved setup before continuing.');
    binding = candidate;
  }
  return binding;
}

function withBootstrapPayer(configuration: EngineConfiguration, account: string): EngineConfiguration {
  const copy = structuredClone(configuration);
  configuredBootstrapProject(copy).billing_account = account;
  return copy;
}

/** A preview alone leaves no manifest. The failed initial confirmation wrote the
 * approved manifest and retained the original create preview and encrypted plan. */
function previousBootstrapCreate(
  paths: EngineStatePaths, intent: string, existing: SetupManifest, configuration: EngineConfiguration,
): SetupPreview | undefined {
  const prior = readJson<SetupPreview | undefined>(path.join(paths.plans, `setup-${intent}.json`), undefined);
  if (!prior || prior.intent !== intent || !/^setup-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(prior.planId)
    || !prior.planned?.ok || prior.planned.blockers.length || prior.planned.unmanagedDeletes.length
    || !existing.contributions.bootstrap || digest(prior.manifest) !== digest(existing)
    || digest(prior.configuration) !== digest(configuration)) return;
  const { bootstrap: _initialBootstrap, ...previousContributions } = existing.contributions;
  if (prior.baseline !== digest({ contributions: previousContributions })) return;
  const action = soleProjectAction(prior.planned.actions);
  if (action?.type !== 'create') return;
  const segment = engineSegmentOf(action)!;
  const id = 'opentofu:' + prior.planId;
  const priorConfig = readJson<EngineConfiguration | undefined>(path.join(paths.plans, prior.planId + '.config.json'), undefined);
  const planFile = path.join(paths.plans, prior.planId + '.tfplan');
  if (prior.planned.segmentId === id && prior.planned.segment.id === id && segment.id === id
    && priorConfig && digest(priorConfig) === digest(configuration) && configurationDigest(configuration) === segment.configurationDigest
    && segment.planDigest === prior.planned.segment.planDigest && hardenPrivateFile(planFile) && fileDigest(planFile) === segment.planDigest) return prior;
}

async function reviewFailedProjectPreview(
  failure: EngineStepFailure, engine: GcpProjectSetupDependencies['engine'], params: GcpProjectSetupParams,
  planInput: Parameters<OpenTofuEngine['plan']>[0], paths: EngineStatePaths, intent: string, existing: SetupManifest,
  intentForBootstrap: (configuration: EngineConfiguration) => string,
) {
  // prevent_destroy can also indicate an unrelated configuration mistake. Only
  // a checked live identity and the retained, previously approved create prove ownership.
  const observed = params.observedUnlinkedProject;
  if (failure.stage !== 'plan' || !/Resource instance google_project\.hypervibe has prevent_destroy set, but the\s+plan calls for it to be destroyed\./.test(failure.error)
    || !observed || observed.projectId !== params.gcpProjectId || typeof observed.projectNumber !== 'string' || !/^[1-9]\d*$/.test(observed.projectNumber)
    || typeof observed.scope !== 'string' || !observed.scope.trim() || params.contribution.id !== 'bootstrap'
    || !selectedProjectBilling(planInput.configuration, params.gcpProjectId) || !engine.inspectState || !engine.recoverTaintedResource) return;
  const original = existing.contributions.bootstrap;
  const originalAccount = original && selectedProjectBilling(original, observed.projectId);
  if (!originalAccount) return;
  // Prove the original create under its original payer. Only the billing field
  // may differ in the new request. The recovery token below still binds the new payer.
  const createIntent = intentForBootstrap(withBootstrapPayer(params.contribution.configuration, originalAccount));
  const prior = previousBootstrapCreate(paths, createIntent, existing, withBootstrapPayer(planInput.configuration, originalAccount));
  if (!prior || !hardenPrivateFile(paths.statePath)) return;
  const stateDigest = fileDigest(paths.statePath);
  const verifyResource = (document: unknown, tainted: boolean) => matchesProjectInstance(document, observed, tainted);
  const evidence = await engine.inspectState({ ...planInput, project: document => verifyResource(document, true) });
  if (!evidence.ok || !evidence.present || !evidence.value || fileDigest(paths.statePath) !== stateDigest) return;
  const token = digest({ operation: 'recover-google-bootstrap-project', state: planInput.state, stateDigest, observed, intent,
    configuration: digest(planInput.configuration), priorPlan: prior.planId, priorDigest: prior.planned.segment.planDigest });
  return {
    offer: { token, projectId: observed.projectId, projectNumber: observed.projectNumber, previousPlanId: prior.planId },
    command: { ...planInput, address: bootstrapProjectAddress, stateDigest, verifyResource },
  };
}
function mergeValue(left: unknown, right: unknown, location: string): unknown {
  if (left === undefined || digest(left) === digest(right)) return right;
  if (location.endsWith('.depends_on') && Array.isArray(left) && Array.isArray(right)) return [...new Set([...left, ...right])].sort();
  if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    const result = { ...left } as Record<string, unknown>;
    for (const [key, value] of Object.entries(right)) result[key] = mergeValue(result[key], value, `${location}.${key}`);
    return result;
  }
  throw new Error(`Project setup contributions disagree at ${location}; preview an explicit shared configuration change.`);
}
/** Compose all retained project ownership before planning any new access. */
/**
 * The number of the Google project this setup created, read from its own saved
 * OpenTofu state. `created: false` means the setup was pointed at a project that
 * already existed, or never finished creating one.
 */
export async function readBootstrappedProject(backend: InfrastructureEngineBackend,
  params: { projectId: string; gcpProjectId: string; auth: EngineAuthentication; dataDir?: string },
  overrides?: { engine: Partial<Pick<OpenTofuEngine, 'inspectState'>> },
): Promise<{ ok: true; created: false } | { ok: true; created: true; projectNumber: string } | { ok: false; error: string }> {
  const state: EngineStateIdentity = { provider: 'gcp', projectId: params.projectId, environmentId: params.gcpProjectId, partition: 'project-shared' };
  const paths = engineStatePaths(state, params.dataDir);
  const manifest = readJson<SetupManifest>(path.join(paths.root, 'setup-manifest.json'), { contributions: {} });
  if (!manifest.contributions.bootstrap?.resources['google_project.hypervibe'] || !fs.existsSync(paths.statePath)) return { ok: true, created: false };
  let engine = overrides?.engine;
  if (!engine) {
    const binary = await ensureEngineBinary();
    if (!binary.ok) return { ok: false, error: binary.error };
    engine = new OpenTofuEngine({ binary: binary.binary, cipher: getSecretStore(), pluginCacheDir: enginePluginCacheDir(), dataDir: params.dataDir });
  }
  if (!engine.inspectState) return { ok: false, error: 'The saved setup state cannot be read.' };
  const read = await engine.inspectState({ backend, configuration: composeGcpProjectConfiguration(manifest.contributions), auth: params.auth, state,
    project: (document) => bootstrappedProjectNumber(document, params.gcpProjectId) });
  if (!read.ok) return { ok: false, error: read.error };
  return read.present && read.value ? { ok: true, created: true, projectNumber: read.value } : { ok: true, created: false };
}
export function composeGcpProjectConfiguration(contributions: Record<string, EngineConfiguration>, purpose?: string): EngineConfiguration {
  const merged: EngineConfiguration = { files: {}, resources: {}, imports: {} };
  for (const configuration of Object.values(contributions)) {
    for (const [file, document] of Object.entries(configuration.files)) {
      merged.files[file] = mergeValue(merged.files[file], document, file);
    }
    for (const [address, mapping] of Object.entries(configuration.resources)) {
      merged.resources[address] = mergeValue(merged.resources[address], mapping, address) as typeof mapping;
    }
    Object.assign(merged.imports!, configuration.imports ?? {});
  }
  if (Object.keys(merged.imports!).length) merged.files['setup-imports.tf.json'] = {
    import: Object.entries(merged.imports!).map(([to, id]) => ({ to, id })),
  };
  // These access reviews own only their APIs and IAM members. Preserve the current payer
  // in the one saved engine plan, without editing the durable bootstrap contribution.
  if ((purpose === 'prepare-https-frontend' || purpose === 'prepare-recaptcha-assessments') && merged.files['bootstrap.tf.json']) {
    merged.files['bootstrap.tf.json'] = structuredClone(merged.files['bootstrap.tf.json']);
    const project = configuredBootstrapProject(merged);
    const lifecycle = project.lifecycle as { prevent_destroy?: boolean; ignore_changes?: string[] | 'all' } | undefined;
    if (lifecycle?.prevent_destroy && lifecycle.ignore_changes !== 'all') {
      lifecycle.ignore_changes = [...new Set([...(lifecycle.ignore_changes ?? []), 'billing_account'])];
    }
  }
  // When secret-scope and ci-release compose together, grant actAs on per-service identities only after ci_release exists.
  // Done during composition so saved secret-scope contributions keep their exact schema across upgrades.
  const ciAccount = (merged.files['ci-release.tf.json'] as {
    resource?: { google_service_account?: { ci_release?: { account_id?: unknown; project?: unknown } } };
  } | undefined)?.resource?.google_service_account?.ci_release;
  if (typeof ciAccount?.account_id === 'string' && typeof ciAccount.project === 'string' && merged.files['project-setup.tf.json']) {
    const ciMember = `serviceAccount:${ciAccount.account_id}@${ciAccount.project}.iam.gserviceaccount.com`;
    const setupDoc = merged.files['project-setup.tf.json'] as {
      resource?: { google_service_account_iam_member?: Record<string, { member?: unknown; depends_on?: string[] }> };
    };
    const needsOrder = Object.values(setupDoc.resource?.google_service_account_iam_member ?? {})
      .some(entry => entry.member === ciMember && !(entry.depends_on ?? []).includes('google_service_account.ci_release'));
    if (needsOrder) {
      const cloned = structuredClone(setupDoc);
      for (const entry of Object.values(cloned.resource?.google_service_account_iam_member ?? {})) {
        if (entry.member === ciMember && !(entry.depends_on ?? []).includes('google_service_account.ci_release')) {
          entry.depends_on = [...new Set([...(entry.depends_on ?? []), 'google_service_account.ci_release'])].sort();
        }
      }
      merged.files['project-setup.tf.json'] = cloned;
    }
  }
  composeBackupArchiveAccess(merged, backupAccessScopes(contributions));
  return merged;
}

function describeSetupChange(action: PlanAction, address: string | undefined, configuration: EngineConfiguration): string {
  const segment = engineSegmentOf(action);
  // A grouped action has one dominant operation, even when its members change in different ways.
  const operation = (address && segment?.operations?.[address])
    || (segment && segment.addresses.length > 1 ? 'change' : action.metadata?.engineAdopt === true ? 'import' : action.type);
  if (!address || !/^[a-z][a-z0-9_]*\.[a-zA-Z0-9_-]+$/.test(address)) return operation + ' a project resource';

  // Grant labels can contain user emails. Only the generated address and predefined role are safe to display.
  const role = address.includes('_iam_member.') && configuration.resources[address]?.name.match(/\broles\/[a-zA-Z0-9_.]+\b/)?.[0];
  const resource = address + (role ? ' (' + role + ')' : '');
  // Diffs identify the resource type, not the address. Avoid attributing fields to the wrong member of a group.
  const prefix = address.split('.')[0] + '.';
  if (segment?.addresses.some(other => other !== address && other.startsWith(prefix))) return operation + ' ' + resource;
  const fields = new Set<string>();
  for (const { field } of action.diff ?? []) {
    const key = field.split('.')[1];
    if (field.startsWith(prefix) && !field.startsWith(address + '.') && key && /^[a-z][a-z0-9_]*$/.test(key)) fields.add(key);
  }
  const changes = fields.size ? ' (changed fields include ' + [...fields].slice(0, 5).join(', ') + ')' : '';
  return operation + ' ' + resource + changes;
}

/**
 * One durable, encrypted OpenTofu state owns all setup for a Google project.
 * Preview persists the complete saved plan. Confirmation never re-plans or
 * extends approval to drift in a previously approved contribution.
 */
export async function executeGcpProjectSetup(backend: InfrastructureEngineBackend, params: GcpProjectSetupParams, overrides?: GcpProjectSetupDependencies): Promise<GcpProjectSetupResult> {
  const mode = params.confirm ? 'confirm' : 'preview';
  let executing: { planId: string; digest: string } | undefined;
  const dataDir = params.dataDir ?? getDataDir();
  const fail = (error: string): GcpProjectSetupResult => {
    if (executing) {
      try { recordSetupReviewExecution(dataDir, params.projectId, params.gcpProjectId, executing.planId, executing.digest, 'failed'); }
      catch { error += ' The saved review could not record the setup failure.'; }
    }
    return { success: false, mode, error, ...(executing && { planId: executing.planId }) };
  };
  const recoveryRequested = params.recoverProjectState !== undefined;
  const staleRecovery = 'The local project-state recovery authorization does not match the current evidence. Preview the existing project again.';
  if (recoveryRequested && (params.confirm || !/^[a-f0-9]{64}$/.test(params.recoverProjectState!))) return fail(staleRecovery);
  if (!params.confirm && params.gcpSetupPlanId !== undefined) return fail('Supply gcpSetupPlanId when confirming the reviewed Google Cloud setup plan.');
  // API enablement can be reviewed even when the app's unrelated project setup has drifted.
  const provider = params.contribution.id === 'recaptcha-api' ? 'google-recaptcha' : 'gcp';
  const observeRecaptcha = params.observeRecaptchaApiEnabled;
  const reportScope = { ...params, provider } as const;
  const state: EngineStateIdentity = { provider, projectId: params.projectId, environmentId: params.gcpProjectId, partition: 'project-shared' };
  const paths = engineStatePaths(state, params.dataDir);
  try {
    setupPlansDirectory(reportScope);
    ensureEngineStateDirectories(paths);
  } catch {
    return fail('The private Google Cloud setup state directory could not be opened.');
  }
  // SQLite's OS-backed exclusive lock is released if this process exits. An
  // abandoned marker file can never permanently block setup. The engine still
  // takes its own native state lock while planning/applying.
  const lockFile = path.join(paths.root, 'setup-lock.sqlite');
  let lock: Database.Database | undefined;
  try {
    fs.closeSync(fs.openSync(lockFile, 'a', 0o600));
    lock = new Database(lockFile, { timeout: 0 });
    lock.exec('BEGIN EXCLUSIVE');
    lock.exec('CREATE TABLE IF NOT EXISTS setup_mutex (id INTEGER PRIMARY KEY)');
  } catch (error) {
    lock?.close();
    const busy = (error as { code?: string }).code === 'SQLITE_BUSY';
    return fail(busy ? 'Another project setup is running. Wait for it to finish, then preview again.'
      : 'The project setup lock could not be verified. Restore the local setup-lock.sqlite file before retrying.');
  }
  try {
    const manifestFile = path.join(paths.root, 'setup-manifest.json');
    const existing = readJson<SetupManifest>(manifestFile, { contributions: {} });
    const originalAddresses = new Set(Object.values(existing.contributions).flatMap(configuration => Object.keys(configuration.resources)));
    const bucketReview = params.transferBucketJobReview;
    const bucketJob = reviewedBucketJob(params, existing.contributions);
    const isolation = params.transferIsolationReview;
    const backupAccess = params.backupAccessReview;
    if (!!backupAccess !== isBackupAccessContribution(params.contribution.id)) return fail('Use the daily file backup plan to review this application storage restriction.');
    if (backupAccess && (isolation || bucketReview || params.transferSlotReview || params.allowDestroyAddresses?.length || params.allowReplaceAddresses?.length ||
        params.allowImportAddresses?.length || params.existingResourceAddresses?.length || recoveryRequested || params.observedUnlinkedProject || params.observedLinkedProject ||
        params.gcpProjectId !== backupAccess.scope.projectId || digest(params.contribution) !== digest(backupAccessContribution(backupAccess.scope)) ||
        params.confirm && (!params.gcpSetupPlanId || !params.observeBackupAccessAfterApply))) return fail('Review only the exact original application storage grant for this backup.');
    if (!!isolation !== isIsolationContribution(params.contribution.id)) return fail('Use a dedicated transfer isolation review for these runtime grants.');
    if (isolation) {
      if (params.transferSlotReview || params.allowDestroyAddresses?.length || params.allowReplaceAddresses?.length || params.allowImportAddresses?.length ||
          params.existingResourceAddresses?.length || recoveryRequested || params.observedUnlinkedProject || params.observedLinkedProject) {
        return fail('Review the two application permission changes separately from other project setup.');
      }
      if (params.confirm && (!params.gcpSetupPlanId || !params.observeIsolationAfterApply)) {
        return fail('Confirm the application permission changes using the exact saved isolation plan ID and current Google metadata.');
      }
      assertIsolationReview(existing.contributions, params.contribution, params.gcpProjectId, isolation);
    }
    const review = params.transferSlotReview;
    const slot = review && transferSlot(review.target);
    const previousSlot = slot && existing.contributions[slot.id];
    if (review && slot) {
      if (params.gcpProjectId !== review.target.projectId || params.contribution.id !== slot.id ||
        digest(params.contribution.configuration) !== digest(slot.configuration) ||
        previousSlot && digest(previousSlot) !== digest(slot.configuration) ||
        Object.entries(existing.contributions).some(([owner, config]) => owner !== slot.id && Object.values(slot.addresses).some(address => config.resources[address]))) {
        return fail('The transfer setup belongs to a different project or owner.');
      }
      if (!previousSlot && (review.evidence.account || review.evidence.secret || review.evidence.directAccessor)) {
        return fail('A transfer resource already exists without a matching approved setup. Hypervibe cannot adopt it.');
      }
      if (params.confirm && !params.gcpSetupPlanId) return fail('Supply the exact saved plan ID for this empty migration slot.');
    }
    const rename = params.projectRename;
    const transfer = params.ciReleaseTransfer;
    const transferMismatch = 'The Google plan must change only the GitHub deployment rule. Review other setup changes separately.';
    if (transfer && (params.contribution.id !== 'ci-release' || !params.ciReleaseAdoptionDigest || !params.ciReleaseAccess?.length ||
      params.extraContributions?.length || params.allowReplaceAddresses?.length || params.allowDestroyAddresses?.length ||
      rename || review || bucketReview || isolation || backupAccess || recoveryRequested || params.observedLinkedProject || params.observedUnlinkedProject))
      return fail(transferMismatch);
    const verifyTransfer = (raw: unknown) => !transfer || verifyCiTransferPlan(raw, transfer, params.contribution.configuration.imports);
    const intentFor = (jobReview?: TransferBucketJobReview, configuration = params.contribution.configuration) => digest({
      gcpProjectId: params.gcpProjectId, contribution: { ...params.contribution, configuration },
      ...(params.extraContributions?.length ? { extraContributions: params.extraContributions } : {}),
      ...(params.ciReleaseAdoptionDigest && { ciReleaseAdoptionDigest: params.ciReleaseAdoptionDigest }),
      ...(transfer && { ciReleaseTransfer: transfer }),
      ...(rename && { projectRename: rename }),
      ...(review ? { transferSlotReview: review } : {}),
      ...(jobReview ? { transferBucketJobReview: jobReview } : {}),
      ...(isolation ? { transferIsolationReview: isolation } : {}),
      ...(backupAccess ? { backupAccess } : {}),
      authenticationScope: params.authenticationScope ?? 'google-project-admin',
      destroy: params.allowDestroyAddresses ?? [], imports: params.allowImportAddresses ?? [], existing: params.existingResourceAddresses ?? [],
      ...(params.allowReplaceAddresses?.length ? { replace: params.allowReplaceAddresses } : {}) });
    const bootstrap = params.contribution.id === 'bootstrap';
    const observed = bootstrap ? params.observedUnlinkedProject : undefined;
    const marker = path.join(paths.root, 'bootstrap-billing-recovery.json');
    const binding = bootstrap ? recoveryBinding(paths, marker, params.gcpProjectId) : undefined;
    const recorded = existing.contributions.bootstrap;
    // Keep a previously published plan confirmable under its original template.
    // A new billing recovery can retain the old create exactly, including its labels.
    if (recorded && (binding ? binding.intent !== intentFor(bucketReview) : observed && !params.confirm)) {
      const configuration = billingRetryConfiguration(params.contribution.configuration, recorded, params.gcpProjectId);
      params = { ...params, contribution: { ...params.contribution, configuration } };
    }
    const legacyCi = params.contribution.id === 'ci-release';
    const scopedCi = /^ci-release-hv-ci-[a-f0-9]{18}$/.test(params.contribution.id);
    const ciRelease = legacyCi || scopedCi;
    const verifiedScopedCiReleases = { ...existing.verifiedScopedCiReleases };
    if (scopedCi) delete verifiedScopedCiReleases[params.contribution.id];
    const extraContributionMap = Object.fromEntries((params.extraContributions ?? []).map(item => [item.id, item.configuration]));
    const manifest = { contributions: { ...existing.contributions, [params.contribution.id]: params.contribution.configuration, ...extraContributionMap },
      ...(!legacyCi && existing.verifiedCiRelease && { verifiedCiRelease: existing.verifiedCiRelease }),
      ...(Object.keys(verifiedScopedCiReleases).length && { verifiedScopedCiReleases }) };
    const scopes = retainedIsolations(manifest.contributions, params.gcpProjectId);
    for (const scope of scopes) assertOriginalIsolationOwners(manifest.contributions, scope);
    const protectedAddresses = new Set(scopes.flatMap(scope => isolationGrants(scope).map(grant => grant.address)));
    const archiveGuards = backupAccessScopes(manifest.contributions);
    for (const guard of archiveGuards) protectedAddresses.add(backupAccessAddress(guard.runtimeEmail));
    const configuration = composeGcpProjectConfiguration(manifest.contributions, params.contribution.id);
    if (backupAccess) {
      const runtime = backupAccess.scope.runtimeEmail;
      const beforeContributions = { ...existing.contributions };
      const previousAttempt = beforeContributions[params.contribution.id];
      delete beforeContributions[params.contribution.id];
      const before = storageDefinitionCondition(projectStorageDefinition(composeGcpProjectConfiguration(beforeContributions), runtime));
      const after = storageDefinitionCondition(projectStorageDefinition(configuration, runtime));
      if (digest([before,after]) !== digest([backupAccess.before,backupAccess.after]) || previousAttempt && digest(previousAttempt) !== digest(params.contribution.configuration)) {
        return fail('The previously managed application storage grant changed. Review the daily file backup access again.');
      }
      const address = backupAccessAddress(runtime);
      configuration.resources[address] = { ...configuration.resources[address]!, name: 'Exclude gs://' + backupAccess.scope.archive + ' from ' + runtime + ' project storage access', requiresConfirm: true };
    }
    // Retain deleted address mappings, so a specifically approved removal is representable.
    const previous = existing.contributions[params.contribution.id];
    Object.assign(configuration.resources, previous?.resources, params.contribution.configuration.resources);
    for (const extra of params.extraContributions ?? []) {
      Object.assign(configuration.resources, existing.contributions[extra.id]?.resources, extra.configuration.resources);
    }
    if (isolation) {
      for (const grant of isolationGrants(isolation.scope)) {
        configuration.resources[grant.address] = { ...configuration.resources[grant.address]!, name: grant.name, requiresConfirm: true };
      }
    }
    if (rename) {
      const retained = existing.contributions.bootstrap;
      if (params.contribution.id !== 'bootstrap' || !retained || rename.projectId !== params.gcpProjectId || (params.confirm && !params.gcpSetupPlanId)) {
        return fail('Review the exact saved display name plan for the existing Google project.');
      }
      const expected = withGcpProjectDisplayName(retained, rename.projectId, rename.billingAccountName, rename.after);
      if (!expected || digest(expected) !== digest(params.contribution.configuration)) return fail('The saved project setup changed. Preview the Google project name again.');
    }
    const intent = intentFor(bucketReview);
    const verification = params.confirm && bucketReview && bucketJob
      ? bucketJobRecovery(params, dataDir, paths, existing, configuration, bucketJob, bucketReview, intentFor) : undefined;
    const previewFile = path.join(paths.plans, `setup-${intent}.json`);
    const selectedAccount = bootstrap ? selectedProjectBilling(configuration, params.gcpProjectId) : undefined;
    const linked = binding ? params.observedLinkedProject : undefined;
    const changingPayer = binding && binding.selectedAccount !== selectedAccount;
    if (binding) {
      const expectedIntent = changingPayer
        ? intentFor(bucketReview, withBootstrapPayer(params.contribution.configuration, binding.selectedAccount)) : intent;
      if (binding.intent !== expectedIntent || !matchesRecoveryObservation(binding, observed ?? linked)
        || (linked && (observed || linked.billingAccountName !== 'billingAccounts/' + selectedAccount))
        || (changingPayer && (!selectedAccount || !observed || params.confirm))) {
        return fail('Preview the same Google project again. Choosing a different billing account requires Google to verify the project still has no billing account.');
      }
    }
    let saved: SetupPreview;
    let originalReviewDigest: string | undefined;
    if (verification) saved = verification.saved;
    else if (params.confirm) {
      const preview = readJson<SetupPreview | undefined>(previewFile, undefined);
      if (!preview) return fail('Preview this exact Google Cloud setup before confirming it. No infrastructure was changed.');
      originalReviewDigest = reviewDigest('setup', params.projectId, params.gcpProjectId, preview.planId, preview);
      if (params.contribution.id.startsWith('observer_') && (!params.gcpSetupPlanId || !params.runtimeObservationAccess?.length
        || !preview.runtimeObservationAccess?.length || digest(params.runtimeObservationAccess) !== digest(preview.runtimeObservationAccess))) {
        return fail('Review this exact runtime observer identity, grants and monitoring resources before applying them.');
      }
      if (params.requireBrowserApproval || bucketReview) {
        if (ciRelease && (!params.ciReleaseAccess?.length || !preview.ciReleaseAccess?.length
          || digest(params.ciReleaseAccess) !== digest(preview.ciReleaseAccess))) {
          return fail('Preview GitHub release access again to review the workflows, branches, environments and triggers before approving.');
        }
        if (preview.planId !== params.gcpSetupPlanId || !readReviewApproval(dataDir, preview.planId, originalReviewDigest)
          || (bootstrap && !rename && (!preview.bootstrapConnection || !params.bootstrapConnection
            || digest(preview.bootstrapConnection) !== digest(params.bootstrapConnection)
            || digest(preview.bootstrapCapabilityAccess ?? []) !== digest(params.bootstrapCapabilityAccess ?? [])))) {
          return { ...fail('This exact setup and its connection scope still need approval. Share the link and ask the owner to open the saved review. Wait for their approval.'),
            ...(preview.planId === params.gcpSetupPlanId && { planId: preview.planId }) };
        }
      }
      if (!preview.requiresPlanId && (binding || preview.observedUnlinkedProject || preview.observedLinkedProject
        || (params.contribution.id === 'bootstrap' && params.observedUnlinkedProject && isInPlaceBillingUpdate(preview.planned.actions)))) {
        return fail('Preview the current project and billing account again to obtain a plan-bound Google Cloud setup confirmation.');
      }
      if (bootstrap && (params.extraContributions?.length || preview.bootstrapCapabilityAccess?.length)) {
        if (!params.gcpSetupPlanId || params.gcpSetupPlanId !== preview.planId
          || digest(preview.bootstrapCapabilityAccess ?? []) !== digest(params.bootstrapCapabilityAccess ?? [])) {
          return { ...fail('Preview and confirm this exact Google Cloud setup and its bundled capabilities using the saved gcpSetupPlanId.'),
            ...(preview.planId === params.gcpSetupPlanId && { planId: preview.planId }) };
        }
      }
      if ((preview.requiresPlanId || params.gcpSetupPlanId !== undefined) && params.gcpSetupPlanId !== preview.planId) {
        if (isolation) return fail('Confirm with the exact saved application permission plan ID.');
        return fail(slot ? 'Confirm with the exact saved plan ID for this empty migration slot.' : 'Preview the current Google Cloud setup, review its billing change, and confirm with the gcpSetupPlanId from that preview.');
      }
      if (preview.requiresPlanId && (!binding || !(preview.observedUnlinkedProject && observed && digest(preview.observedUnlinkedProject) === digest(observed))
        && !(preview.observedLinkedProject && linked && digest(preview.observedLinkedProject) === digest(linked)))) {
        return fail('The active project and its billing status could not be verified against this plan. Preview Google Cloud setup again.');
      }
      // Accept first-generation bound previews with their exact ID. New envelopes
      // deliberately fail the manifest-only baseline check in older clients.
      const baseline = preview.requiresPlanId && preview.baseline.startsWith('project-recovery-v1:') ? boundBaseline(existing) : digest(existing);
      if (preview.intent !== intent || digest(preview.configuration) !== digest(configuration)
        || scopes.length && digest(preview.manifest) !== digest(manifest)) {
        return fail('Google Cloud setup changed since preview. Preview the current setup again before confirming.');
      }
      if (observeRecaptcha) {
        const attempt = readReviewHistory(dataDir).setups.find(run => run.projectId === params.projectId &&
          run.targetId === params.gcpProjectId && run.planId === preview.planId && run.digest === originalReviewDigest);
        if (await observeRecaptcha()) {
          if (attempt?.status !== 'applied') recordSetupReviewExecution(dataDir, params.projectId, params.gcpProjectId, preview.planId, originalReviewDigest, 'applied');
          return { success: true, mode, planId: preview.planId };
        }
        if (attempt) return fail('The reCAPTCHA API is still off. Preview a new setup review before trying to enable it again.');
      }
      if (preview.baseline !== baseline) return fail('Google Cloud setup changed since preview. Preview the current setup again before confirming.');
      saved = { ...preview, createdAt: preview.createdAt ?? fs.statSync(previewFile).mtime.toISOString() };
    } else {
      saved = { planId: `setup-${randomUUID()}`, reviewContributionId: params.contribution.id, createdAt: new Date().toISOString(), projectName: params.projectName,
        ...(bootstrap && params.bootstrapConnection && { bootstrapConnection: params.bootstrapConnection }),
        ...(bootstrap && params.bootstrapCapabilityAccess?.length && { bootstrapCapabilityAccess: params.bootstrapCapabilityAccess }),
        ...(params.contribution.id.startsWith('observer_') && params.runtimeObservationAccess && { runtimeObservationAccess: params.runtimeObservationAccess }),
        ...(ciRelease && params.ciReleaseAccess && { ciReleaseAccess: params.ciReleaseAccess }),
        intent, baseline: digest(existing), manifest, configuration, planned: undefined as unknown as EnginePlanResult };
    }
    if (isolation) saved.setupPurpose = 'railway-transfer-isolation';
    if (slot) saved.setupPurpose = 'railway-transfer';
    if (bucketJob && bucketReview) {
      saved.setupPurpose = 'railway-bucket-copy';
      const { storageName, sourceBucketName, targetBucket } = bucketReview.scope;
      saved.bucketCopy = { storageName, sourceBucket: sourceBucketName, targetBucket, copyAccount: bucketJob.accountEmail };
    }
    let engine = overrides?.engine;
    if (!engine) {
      const binary = await ensureEngineBinary();
      if (!binary.ok) return fail(binary.error);
      engine = new OpenTofuEngine({ binary: binary.binary, cipher: getSecretStore(), pluginCacheDir: enginePluginCacheDir(), dataDir: params.dataDir });
    }
    if (rename) saved.setupPurpose = 'google-project-rename';
    const interruptedGrant = 'OpenTofu still tracks the previous version of a reviewed app grant. ' + isolationRecoveryRequired;
    const inspectIsolation = async (evidence: TransferIsolationEvidence) => {
      const observed = await engine.inspectState?.({ backend, configuration, auth: params.auth, state,
        project: raw => hasDeposedIsolationGrant(raw, evidence.scope) ? 'deposed' : matchesIsolationState(raw, evidence) });
      if (observed?.ok && observed.present && observed.value === 'deposed') throw new Error(interruptedGrant);
      return observed?.ok && observed.present && observed.value === true;
    };
    const inspectBucketJob = async (evidence: TransferBucketJobEvidence) => {
      if (!bucketJob) return false;
      const observed = await engine.inspectState?.({ backend, configuration, auth: params.auth, state,
        project: raw => matchesTransferBucketJobState(raw, bucketJob, evidence) });
      return observed?.ok === true && observed.present && observed.value === true;
    };
    if (verification) return await verification.verify(inspectBucketJob);
    const inspectBackupAccess = async (when: 'before' | 'after') => {
      const checked = await engine.inspectState?.({ backend, configuration, state, auth: params.auth,
        project: raw => matchesBackupAccessState(raw, backupAccess!, when) });
      return checked?.ok && checked.present && checked.value === true;
    };
    if (backupAccess && !await inspectBackupAccess('before')) return fail('The original application storage grant differs from its private Google Cloud project state.');
    if (bucketReview && !await inspectBucketJob(bucketReview.evidence)) {
      return fail('The observed copy job and bucket permissions do not match the original private project state.');
    }
    if (isolation && !await inspectIsolation(isolation)) {
      return fail('The existing transfer slot, build bucket, runtime account or app grants could not be matched to their original private engine state.');
    }
    if (slot && params.confirm && (!params.observeTransferAfterApply || !engine.inspectState)) {
      return fail('Confirming the migration slot requires fresh Google metadata and access to its private engine state.');
    }
    if (slot && review && previousSlot) {
      const current = await engine.inspectState?.({ backend, configuration, auth: params.auth, state,
        project: raw => matchesTransferState(raw, slot, review.evidence) });
      if (!current?.ok || !current.present || !current.value) return fail('The original transfer resources could not be matched to private engine state. No changes are authorized.');
    }
    if (!params.confirm) {
      let verifiedTransfer = false;
      let verifiedBucketJob = false;
      let verifiedIsolation = false;
      let verifiedBackupAccess = false;
      let backupMismatch: string | undefined;
      let interruptedIsolation = false;
      let verifiedBilling = false;
      let verifiedRename = false;
      let verifiedCiTransfer = false;
      const planInput = { backend, configuration, auth: params.auth, state, planId: saved.planId,
        ...(transfer && { verifyPlannedChanges: (raw: unknown) => verifiedCiTransfer = verifyTransfer(raw) }),
        ...(backupAccess ? { verifyPlannedChanges: (raw: unknown) => verifiedBackupAccess = verifyBackupAccessPlan(raw, backupAccess, originalAddresses) } : {}),
        ...(isolation ? { verifyPlannedChanges: (document: unknown) => {
          interruptedIsolation = hasDeposedIsolationGrant(document, isolation.scope);
          if (interruptedIsolation) return false;
          verifiedIsolation = verifyIsolationPlan(document, isolation);
          return verifiedIsolation;
        } } : {}),
        ...(bucketJob && bucketReview ? { verifyPlannedChanges: (document: unknown) => {
          const owned = new Set(Object.values(existing.contributions).flatMap(contribution => Object.keys(contribution.resources)));
          verifiedBucketJob = verifyTransferBucketJobPlan(document, bucketJob, bucketReview.evidence, owned);
          return verifiedBucketJob;
        } } : {}),
        ...(slot && review ? { verifyPlannedChanges: (document: unknown) => {
          verifiedTransfer = verifyTransferSlotPlan(document, slot, review.evidence);
          return verifiedTransfer;
        } } : {}),
        ...(bootstrap ? { verifyPlannedChanges: (document: unknown) => {
          if (rename) {
            verifiedRename = verifyProjectRenamePlan(document, rename);
            return verifiedRename;
          }
          const valid = verifyBootstrapBillingPlan(document, params.gcpProjectId, selectedAccount, observed ?? linked, !!linked);
          verifiedBilling = valid && !!(observed ?? linked);
          return valid;
        } } : {}) };
      if (archiveGuards.length) {
        const reviewOriginalPurpose = planInput.verifyPlannedChanges;
        planInput.verifyPlannedChanges = raw => {
          const allowed = (!reviewOriginalPurpose || reviewOriginalPurpose(raw)) && preservesBackupAccess(raw, configuration, archiveGuards);
          if (!allowed && backupAccess) backupMismatch = googleBackupPlanMismatch(raw, 'application storage permission');
          return allowed;
        };
      }
      let planned = await engine.plan(planInput);
      if (interruptedIsolation) return fail(interruptedGrant);
      if (!planned.ok) {
        if (transfer && planned.stage === 'plan review') return fail(transferMismatch);
        if (rename && planned.stage === 'plan review') return fail('The Google plan differs from the reviewed project name change. Check the existing project, payer and other setup changes before retrying.');
        if (backupMismatch && planned.stage === 'plan review') return fail(backupMismatch);
        const review = await reviewFailedProjectPreview(planned, engine, params, planInput, paths, intent, existing,
          config => intentFor(bucketReview, config));
        if (!review) return fail(recoveryRequested ? staleRecovery : planned.error);
        if (!recoveryRequested) return { ...fail('The existing Google project can be retained. Review the local state recovery before previewing billing setup.'),
          projectRecovery: review.offer };
        if (review.offer.token !== params.recoverProjectState || !engine.recoverTaintedResource) return fail(staleRecovery);
        // Persist recovery across a process exit between normalization and publication,
        // or a later partial apply that links billing before another setup action fails.
        if (!binding) writeJson(marker, { ...observed!, selectedAccount, intent });
        const repaired = await engine.recoverTaintedResource(review.command);
        if (!repaired.ok) return fail(repaired.error);
        planned = await engine.plan(planInput);
        if (!planned.ok) return fail(`The local project state was repaired. The new setup preview failed. ${planned.error}`);
      } else if (recoveryRequested) return fail(staleRecovery);
      if (rename && (!verifiedRename || planned.unmanagedDeletes.length)) return fail('The native plan must change only the verified Google project display name.');
      if (transfer && (!verifiedCiTransfer || planned.unmanagedDeletes.length)) return fail(transferMismatch);
      if (observed || linked) {
        if (!verifiedBilling || (observed && !isInPlaceBillingUpdate(planned.actions))) {
          return fail('The setup plan did not retain the existing project with an in-place billing update. Review the project and its saved setup before continuing.');
        }
        if (observed) soleProjectAction(planned.actions)!.billable = true;
        saved.requiresPlanId = true;
        saved.baseline = boundBaseline(existing);
        if (observed) saved.observedUnlinkedProject = observed;
        if (linked) saved.observedLinkedProject = linked;
      }
      if (slot && (!verifiedTransfer || planned.unmanagedDeletes.length)) return fail('The native plan did not match the empty transfer resources reviewed.');
      if (isolation && (!verifiedIsolation || planned.unmanagedDeletes.length)) return fail('The native plan must contain only the two reviewed application grant conditions or their verified no-ops.');
      if (backupAccess) {
        const changing = planned.actions.filter(action => action.type !== 'noop');
        if (!verifiedBackupAccess || planned.unmanagedDeletes.length || changing.length !== 1 || changing[0]!.type !== 'replace' ||
            digest(engineSegmentOf(changing[0]!)?.addresses) !== digest([backupAccessAddress(backupAccess.scope.runtimeEmail)])) {
          return fail('The Google project plan must change only the reviewed condition on the original application storage grant.');
        }
      }
      if (bucketJob && bucketReview && (!verifiedBucketJob || planned.unmanagedDeletes.length ||
          !matchesBucketCopyActions(planned.actions, bucketJob, bucketReview.evidence))) {
        return fail('The plan must contain only the reviewed copy job and its two bucket permissions, or their verified no-ops.');
      }
      // Add-ons bundled into this setup are reviewed and approved with it, so their resources are expected too.
      const allowed = new Set([params.contribution, ...(params.extraContributions ?? [])].flatMap(item =>
        [...Object.keys(item.configuration.resources), ...Object.keys(existing.contributions[item.id]?.resources ?? {})]));
      const destroy = new Set(params.allowDestroyAddresses ?? []);
      const replace = new Set(params.allowReplaceAddresses ?? []);
      const imports = new Set(params.allowImportAddresses ?? []);
      const observedPresent = new Set(params.existingResourceAddresses ?? []);
      if (isolation) {
        const expected = isolationGrants(isolation.scope).filter(grant => isolation.grants[grant.role] === 'broad').map(grant => grant.address).sort();
        const actual = planned.actions.filter(action => action.type !== 'noop').flatMap(action => engineSegmentOf(action)?.addresses ?? []).sort();
        if (digest(actual) !== digest(expected)) return fail('The displayed actions do not exactly cover the reviewed application permission changes.');
      }
      if (planned.blockers.length) return fail(planned.blockers.join(' '));
      for (const action of planned.actions) {
        if (action.type === 'noop') continue;
        const addresses = engineSegmentOf(action)?.addresses ?? [];
        const outside = (address: string | undefined, reason: string) => {
          const change = describeSetupChange(action, address, configuration);
          return fail(redactEngineOutput(`The plan would ${change}. This falls outside this approval because ${reason}. Review the affected project setup separately.`, params.auth.redact));
        };
        const protectedGrant = addresses.find(address => protectedAddresses.has(address));
        if (protectedGrant !== undefined) {
          const reviewed = backupAccess ? protectedGrant === backupAccessAddress(backupAccess.scope.runtimeEmail)
            : isolation && isolationGrants(isolation.scope).some(grant => grant.address === protectedGrant && isolation.grants[grant.role] === 'broad');
          if (!reviewed || action.type !== 'replace' || addresses.length !== 1) return outside(protectedGrant, 'this protected grant needs its own access review');
          continue;
        }
        if (isolation || backupAccess) return outside(addresses[0], 'this review covers only the selected access grants');
        const unrelated = addresses.find(address => !allowed.has(address));
        if (unrelated !== undefined) return outside(unrelated, 'the resource belongs to a different setup');
        for (const address of addresses) {
          if (action.type === 'replace' && !replace.has(address)) return outside(address, 'replacement was not approved');
          if (action.type === 'create' && observedPresent.has(address)) return outside(address, 'the resource already exists');
          if (action.type === 'destroy' && !destroy.has(address)) return outside(address, 'removal was not approved');
          if (action.metadata?.engineAdopt === true && !imports.has(address)) return outside(address, 'adoption was not approved');
        }
      }
      if (provider === 'google-recaptcha') {
        for (const action of planned.actions.filter(action => action.type !== 'noop')) {
          action.reason = 'Allows this Google project to create and manage reCAPTCHA keys for its websites. Assessments may incur usage charges.';
        }
      } else if (rename) {
        const projectAction = planned.actions.find(action => action.id === 'project-setup:' + bootstrapProjectAddress);
        if (projectAction) projectAction.resource.name = rename.before === rename.after ? `Google project “${rename.after}”`
          : `Rename Google project ${rename.projectNumber} from “${rename.before}” to “${rename.after}”`;
      } else if (bootstrap) {
        const projectAction = soleProjectAction(planned.actions);
        const project = configuredBootstrapProject(configuration);
        if (projectAction?.type === 'create' && typeof project.name === 'string') {
          const orgDetail = typeof project.org_id === 'string' && project.org_id ? `, organization ${project.org_id}` : '';
          projectAction.resource.name += ` (display name “${project.name}”${orgDetail})`;
        }
      }
      saved.planned = planned;
      const prior = readJson<SetupPreview | undefined>(previewFile, undefined);
      if (prior) {
        if (prior.intent !== intent) return fail('The prior Google Cloud setup preview has an unexpected identity.');
        preserveSetupReport(reportScope, { ...prior, createdAt: prior.createdAt ?? fs.statSync(previewFile).mtime.toISOString() }, params.auth.redact);
      }
      const report = saveSetupReport(reportScope, saved, params.auth.redact);
      if (saved.requiresPlanId && (changingPayer || !hardenPrivateFile(marker))) {
        if (changingPayer) {
          // Retire the old confirmable preview before publishing its replacement.
          // Older clients stored the binding only in that preview. Keep it through a crash.
          const oldFile = path.join(paths.plans, `setup-${binding.intent}.json`);
          if (readJson<SetupPreview | undefined>(oldFile, undefined)?.requiresPlanId) {
            if (!hardenPrivateFile(marker)) writeJson(marker, binding);
            fs.unlinkSync(oldFile);
          }
        }
        const identity = observed ?? linked!;
        writeJson(marker, { projectId: identity.projectId, projectNumber: identity.projectNumber, scope: identity.scope, selectedAccount, intent });
      }
      writeJson(previewFile, saved);
      const ciConfigurations = [params.contribution.configuration, ...(params.extraContributions ?? []).map(item => item.configuration)];
      // The refreshed plan must account for every CI resource before a launch can skip the approval step.
      if (ciRelease && !planned.unmanagedDeletes.length && planned.actions.every(action => action.verified && action.type === 'noop')
        && reviewedAllCiResources(ciConfigurations, planned.actions)) {
        writeJson(manifestFile, verifiedCiManifest(manifest, params.contribution));
        return { success: true, mode, planId: saved.planId, actions: planned.actions, ciReleaseAlreadyCurrent: true, ...report };
      }
      return { success: true, mode, planId: saved.planId, actions: planned.actions, ...(saved.requiresPlanId ? { requiresPlanId: true } : {}), ...report };
    }
    const report = saveSetupReport(reportScope, saved, params.auth.redact);
    // Older preview files gain display defaults when rendered. Keep the receipt bound to the original saved document.
    const executionDigest = originalReviewDigest!;
    recordSetupReviewExecution(dataDir, params.projectId, params.gcpProjectId, saved.planId, executionDigest, 'running');
    executing = { planId: saved.planId, digest: executionDigest };
    const addresses = saved.planned.actions.filter((action) => action.type !== 'noop').flatMap((action) => engineSegmentOf(action)?.addresses ?? []);
    if (addresses.length > 0) {
      // Keep approved intent after a partial apply so retry cannot orphan completed resources.
      writeJson(manifestFile, saved.manifest);
      const applied = await engine.apply({ backend, auth: params.auth, state, planId: saved.planId,
        ...(bucketJob && { recordPriorStateDigest: true }),
        segment: { ...saved.planned.segment, addresses }, approvedAddresses: addresses,
        ...((archiveGuards.length || transfer) && { verifySavedPlan: (raw: unknown) => verifyTransfer(raw)
          && (!backupAccess || verifyBackupAccessPlan(raw, backupAccess, originalAddresses))
          && (!archiveGuards.length || preservesBackupAccess(raw, configuration, archiveGuards)) }) });
      if (addresses.some((address) => applied.outcomes[address] !== 'succeeded')) {
        const diagnostics = applied.diagnostics.join(' ');
        const propagation = provider === 'gcp' ? serviceStillTurningOn(diagnostics, addresses) : '';
        return fail((diagnostics || 'Project setup has not converged. Preview again to inspect the remaining work.') + propagation);
      }
    } else writeJson(manifestFile, saved.manifest);
    if (backupAccess && (!await params.observeBackupAccessAfterApply!() || !await inspectBackupAccess('after'))) {
      return fail('The Google project did not confirm the original app account is excluded from the archive. Run the daily backup plan again.');
    }
    if (isolation) {
      const unverified = 'The two narrowed application grants and original transfer resources could not be verified after apply. Keep the transfer secret empty and preview again.';
      try {
        const after = await params.observeIsolationAfterApply!();
        assertIsolationReview(saved.manifest.contributions, params.contribution, params.gcpProjectId, after);
        if (digest(after.scope) !== digest(isolation.scope) || after.evidenceDigest !== isolation.evidenceDigest ||
            !isolationGrants(isolation.scope).every(grant => after.grants[grant.role] === 'restricted') ||
            !await inspectIsolation(after)) return fail(unverified);
      } catch { return fail(unverified); }
    }
    if (slot && review) {
      // A new provider object can reuse exactly the name and labels just created.
      // Read back the live identity and compare it to the stored result of this apply.
      const unverified = 'The empty migration slot could not be matched to its private engine state after apply. Preview its current setup again.';
      try {
        const after = await params.observeTransferAfterApply!();
        const { account, secret } = after;
        if (after.projectNumber !== review.evidence.projectNumber || after.directAccessor !== true
          || !account || !/^[1-9][0-9]*$/.test(account.uniqueId) || account.description !== slot.description
          || account.email !== slot.accountEmail || account.name !== 'projects/' + params.gcpProjectId + '/serviceAccounts/' + slot.accountEmail
          || !secret?.createTime || secret.name !== 'projects/' + after.projectNumber + '/secrets/' + slot.secretId
          || !Object.entries(slot.labels).every(([key, value]) => secret.labels[key] === value)
          || review.evidence.account && review.evidence.account.uniqueId !== account.uniqueId
          || review.evidence.secret && review.evidence.secret.createTime !== secret.createTime) return fail(unverified);
        const observed = await engine.inspectState!({ backend, configuration, auth: params.auth, state,
          project: raw => matchesTransferState(raw, slot, after) });
        if (!observed.ok || !observed.present || observed.value !== true) return fail(unverified);
      } catch { return fail(unverified); }
    }
    if (bucketJob && bucketReview) {
      const before = bucketReview.evidence;
      const after = await params.observeBucketJobAfterApply!();
      if (!after.jobUid || !after.creator || !after.viewer || (before.jobUid && before.jobUid !== after.jobUid) ||
          before.projectNumber !== after.projectNumber || before.copyUniqueId !== after.copyUniqueId ||
          before.bucketTimeCreated !== after.bucketTimeCreated || !await inspectBucketJob(after)) {
        return fail('Google could not verify the reviewed job, its bucket permissions and their original identities. Preview the setup again.');
      }
    }
    if (observeRecaptcha && !await observeRecaptcha()) {
      return fail('Google has not confirmed the reCAPTCHA API is enabled. Check this same review again.');
    }
    const finishReview = (outcome: 'applied' | 'failed') => {
      try { recordSetupReviewExecution(dataDir, params.projectId, params.gcpProjectId, saved.planId, executionDigest, outcome); return true; }
      catch { return false; }
    };
    // Keep approved plans that can verify a retry from live state.
    if (!bucketJob && !observeRecaptcha) fs.unlinkSync(previewFile);
    if (saved.requiresPlanId && hardenPrivateFile(marker)) fs.unlinkSync(marker);
    if (!params.reviewAfterVerification) recordSetupReviewExecution(dataDir, params.projectId, params.gcpProjectId, saved.planId, executionDigest, 'applied');
    if (ciRelease && reviewedAllCiResources([params.contribution.configuration, ...(params.extraContributions ?? []).map(item => item.configuration)], saved.planned.actions)) {
      writeJson(manifestFile, verifiedCiManifest(saved.manifest, params.contribution));
    }
    executing = undefined;
    if (bucketJob) fs.unlinkSync(previewFile);
    return { success: true, mode, planId: saved.planId, actions: saved.planned.actions, ...report,
      ...(params.reviewAfterVerification && { finishReview }) };
  } catch (error) {
    // Engine errors are already sanitized. Do not echo arbitrary admin input/configuration.
    let message = error instanceof Error ? error.message : 'Project setup failed.';
    for (const secret of params.auth.redact) if (secret) message = message.split(secret).join('[REDACTED]');
    return fail(message);
  } finally { lock.exec('ROLLBACK'); lock.close(); }
}
