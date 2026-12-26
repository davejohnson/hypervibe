import { recaptchaInputGuidance, type RecaptchaSpec } from '../domain/spec/recaptcha.js';
import { turnstileInputGuidance, type TurnstileSpec } from '../domain/spec/turnstile.js';
import { isOnDemandWorker } from '../domain/spec/worker-mode.js';
import {
  buildCloudKeylessCredentialGuidance,
  federatedConflictingRuntimeSecretKeys,
  supportsCloudRuntimeKeylessProvider,
  WORKLOAD_IDENTITY_PROVIDERS,
  workloadIdentityProviderForKey,
  type CloudRuntimeHostingProvider,
} from '../domain/services/workload-identity-federation.js';
import { projectOwnsSharedPartition } from './project-state-partitions.js';
import { retainInstalledRepositoryOwner } from '../domain/services/spec.service.js';
import type { EnginePlanParams } from './cloud-engines.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { RunRepository } from '../adapters/db/repositories/run.repository.js';
import fs from 'node:fs';
import path from 'node:path';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import type { EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import { ensureEngineBinary, enginePluginCacheDir } from '../adapters/engine/opentofu/install.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { storageEngineKey } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { awsKey } from '../adapters/providers/aws/tofu/aws-engine.config.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
import type { Project } from '../domain/entities/project.entity.js';
import { currentProjectSpecSchema, type EnvironmentSpec, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { deepMergeSpec, SpecStore } from '../domain/spec/spec.store.js';
import { removeReleaseWorkflow } from './infrastructure-engine-ci.js';
import { repoEnvFileRemovalWarning } from '../domain/spec/repo-env-file.js';
import { localRepositoryFor } from './local-repository.js';
import type { InfrastructurePlanResult } from './infrastructure-engine.js';

/** Helpers every cloud engine uses. Add shared engine behavior here, not to one cloud's module. */

export function retainedFileBackupWarning(state: EngineStateIdentity, spec: EnvironmentSpec): string[] {
  const projectRoot = path.dirname(path.dirname(engineStatePaths(state).root));
  const statePrefix = state.environmentId + '-bk-';
  const retained = fs.existsSync(projectRoot) && fs.readdirSync(projectRoot, { withFileTypes: true }).some(entry =>
    entry.isDirectory() && entry.name.startsWith(statePrefix) && fs.existsSync(path.join(projectRoot, entry.name, 'environment', 'terraform.tfstate')));
  if (!retained && !Object.values(spec.storage ?? {}).some(bucket => bucket.automatedBackups)) return [];
  return ['This teardown keeps any daily file backup archive and its separate scheduled job. Archive storage and daily job attempts can continue to incur charges after the source is removed.'];
}

/** Check the same edit teardown will save, before removing DNS or cloud resources. */
export function teardownSpecBlocker({ project, spec, environmentName: name }: EnginePlanParams): string | undefined {
  if (!spec.environments[name]) return; // A retained AWS snapshot can outlive the environment.
  const remaining = currentProjectSpecSchema.safeParse(deepMergeSpec(spec, specWithoutEnvironment(spec, name)));
  if (remaining.success) return retainInstalledRepositoryOwner(project.id, remaining.data, spec);
  const fields = [...remaining.error.issues[0]!.path];
  const target = environmentName(spec.environmentNames, name);
  if (fields[0] === 'environments' && typeof fields[1] === 'string') {
    const owner = environmentName(spec.environmentNames, fields[1]);
    if (fields[2] === 'domainTarget') {
      return `${owner} still has a public traffic rule pointing to ${target}. Update the target and maintenance page together with hv_spec, then apply and verify the route before removing ${target}.`;
    }
    if (fields[2] === 'dataMigration') {
      return `${owner} still names ${target} as its migration source. Finish or cancel the migration, then clear dataMigration on ${owner} with hv_spec before removing ${target}.`;
    }
    fields[1] = owner;
  }
  return `Removing ${target} would leave invalid project settings. Update ${fields.join('.') || 'the project'} with hv_spec and review teardown again.`;
}

/** A spec patch removing an environment, including from the secrets that target it (a secret targeting only it goes too). */
export function specWithoutEnvironment(spec: ProjectSpec, environmentName: string): Record<string, unknown> {
  const secrets = Object.fromEntries(Object.entries(spec.secrets)
    .filter(([, secret]) => (secret.environments as string[] | undefined)?.includes(environmentName))
    .map(([key, secret]) => {
      const remaining = (secret.environments as string[]).filter((name) => name !== environmentName);
      return [key, remaining.length ? { environments: remaining } : null];
    }));
  // A setting that names the removed environment as the project's main one would fail validation; without it the default applies.
  const main = (['devops', 'github'] as const).filter((key) => spec[key]?.canonicalEnvironment === environmentName)
    .map((key) => [key, { canonicalEnvironment: null }]);
  return { environments: { [environmentName]: null }, ...(spec.environmentNames?.[environmentName] && { environmentNames: { [environmentName]: null } }), ...(spec.primaryEnvironment === environmentName && { primaryEnvironment: null }),
    ...(Object.keys(secrets).length ? { secrets } : {}), ...Object.fromEntries(main) };
}

/** Removing the environment from the spec prevents the next plan from recreating it. */
export function forgetTornDownEnvironment(project: Project, spec: ProjectSpec, environmentName: string): string {
  const saved = new SpecStore().merge(project, specWithoutEnvironment(spec, environmentName));
  let root: string | undefined;
  // The same check launch makes before writing the workflow: this checkout must be the project's own repository.
  try { root = localRepositoryFor(project, saved?.source); } catch {
    return ` Hypervibe could not confirm this folder is the project's repository, so it did not look for ${environmentName}'s release workflow. Delete .github/workflows/hypervibe-release-${environmentName}.yml from the project's repository if it exists.`;
  }
  if (!root) return '';
  // The spec writer already removes empty slots. Local values may exist nowhere else.
  const file = saved.removedEnvironmentEnvFiles?.find(item => path.basename(item.path) === `.env.${environmentName}`);
  return removeReleaseWorkflow(root, environmentName) + (file && !file.removed ? ' ' + repoEnvFileRemovalWarning(file) : '');
}

export type CloudProjectRemovalTarget =
  | { provider: 'cloudrun'; projectName: string; gcpProjectId: string }
  | { provider: 'aws'; projectName: string; awsAccountId: string }
  | { provider: 'azure'; projectName: string };

/** The exact `hv_connections` call that removes Hypervibe's cloud project or account setup once no environments remain. */
export function removeProjectCall(target: CloudProjectRemovalTarget): string {
  if (target.provider === 'cloudrun') {
    return `hv_connections provider="cloudrun" action="remove-project" project="${target.projectName}" gcpProjectId="${target.gcpProjectId}" adminAuth="default"`;
  }
  if (target.provider === 'aws') {
    return `hv_connections provider="aws" action="remove-project" project="${target.projectName}" awsAccountId="${target.awsAccountId}"`;
  }
  return `hv_connections provider="azure" action="remove-project" project="${target.projectName}"`;
}

/** One-sentence follow-up appended when the last environment on a cloud provider leaves the spec. */
export function lastEnvironmentRemovalHint(spec: ProjectSpec, removedEnvironmentName: string, target: CloudProjectRemovalTarget): string {
  const otherSameCloud = Object.entries(spec.environments).some(([name, env]) =>
    name !== removedEnvironmentName && env.hosting?.provider === target.provider);
  if (otherSameCloud) return '';
  if (target.provider === 'cloudrun') {
    return ` No other Google Cloud environment remains in the spec. If no shared database server remains in ${target.gcpProjectId}, remove a Hypervibe-created Google project and its setup (image repository, build storage, logs) with ${removeProjectCall(target)}.`;
  }
  if (target.provider === 'aws') {
    return ` No other AWS environment remains in the spec. To remove Hypervibe's setup from AWS account ${target.awsAccountId}, run ${removeProjectCall(target)}.`;
  }
  return ` No other Azure environment remains in the spec. To remove Hypervibe's Azure setup (resource group, Key Vault, deploy identity), run ${removeProjectCall(target)}.`;
}

export function describeFixedWorkerCountChanges(actions: PlanAction[], environment: EnvironmentSpec, countField: string): void {
  for (const action of actions) {
    const worker = environment.services[action.resource.name];
    if (action.type === 'update' && worker?.workloadKind === 'worker' && !isOnDemandWorker(worker)
      && action.diff?.some(change => change.field === countField)) {
      const count = worker.minInstances ?? 1;
      const effect = worker.workerPaused
        ? 'pause this worker by setting its instance count to zero'
        : count === 1
          ? 'run one instance of this worker'
          : `run ${count} instances of this worker`;
      action.reason = `Hypervibe will ${effect}. ${action.reason}`;
    }
  }
}

/** Plain-language review text for storage auto-tiering. Costs are described, never quoted: the clouds change their rates. */
export const storageAutoTieringNotes = {
  gcp: {
    onExisting: 'Hypervibe will turn on automatic storage tiering (Google Cloud Storage Autoclass) for this existing bucket in place: the bucket and its files are not recreated, moved or deleted.',
    onNew: 'This bucket uses automatic storage tiering (Google Cloud Storage Autoclass).',
    effect: 'Files of 128 KiB or more that are not read for 30 days move to cheaper Nearline storage and return to Standard storage when read; smaller files stay in Standard. '
      + 'Files stay instantly readable, and Google charges no retrieval or early-deletion fees while tiering is on. '
      + 'In exchange Google charges a monthly Autoclass management fee, and a one-time enablement charge when tiering is turned on for a bucket that already holds files. '
      + 'Versioning and the 30-day cleanup of replaced files are unchanged.',
    off: 'Hypervibe will turn off automatic storage tiering (Autoclass) for this bucket. Nothing is deleted or moved: each file stays in the storage class it has now. '
      + 'Files left in Nearline are then billed at Google\'s ordinary Nearline rates, which add a fee for reading them and for deleting them within 30 days. '
      + 'The management fee stops, and tiering cannot be turned back on for one day.',
  },
  aws: {
    on: 'Automatic storage tiering: files of 128 KB or more in this bucket move to S3 Intelligent-Tiering, which shifts each file to cheaper tiers after 30 and 90 days without being read, and back when it is read. '
      + 'Files stay instantly readable and AWS charges no retrieval fee. In exchange AWS charges a small monthly monitoring fee for each file, and a one-time request charge to move existing files. '
      + 'Smaller files stay as they are. The bucket and its files are not recreated or deleted.',
    off: 'Hypervibe will stop moving files to S3 Intelligent-Tiering. Files already moved stay there, instantly readable and still charged the monitoring fee, until they are replaced or deleted. Nothing is deleted or moved back.',
  },
} as const;

/**
 * Explains, on the storage action that changes it, what turning auto-tiering on or off does and costs, and
 * makes that action need its own approval. Plans that leave tiering alone are untouched, and a replacement
 * is never described as a tiering change.
 */
export function describeStorageAutoTieringChanges(actions: PlanAction[], environment: EnvironmentSpec, cloud: 'gcp' | 'aws'): void {
  for (const action of actions) {
    const storage = action.resource.kind === 'storage' ? environment.storage?.[action.resource.name] : undefined;
    if (!storage || action.type === 'noop' || action.type === 'replace') continue;
    const changing: string[] = (action.metadata?.engineSegment as { addresses?: string[] } | undefined)?.addresses ?? [];
    const fields = (action.diff ?? []).map(change => change.field);
    let note: string | undefined;
    if (cloud === 'gcp') {
      const address = `google_storage_bucket.${storageEngineKey(action.resource.name)}`;
      if (fields.some(field => field.startsWith('google_storage_bucket.autoclass'))) {
        note = storage.autoTiering ? `${storageAutoTieringNotes.gcp.onExisting} ${storageAutoTieringNotes.gcp.effect}` : storageAutoTieringNotes.gcp.off;
      } else if (storage.autoTiering && changing.includes(address) && !fields.some(field => field.startsWith('google_storage_bucket.'))) {
        // The bucket itself is created or adopted with the setting.
        note = `${storageAutoTieringNotes.gcp.onNew} ${storageAutoTieringNotes.gcp.effect}`;
      }
    } else {
      const key = awsKey(action.resource.name);
      const lifecycle = `aws_s3_bucket_lifecycle_configuration.${key}`;
      const ruleChanged = fields.some(field => field.startsWith('aws_s3_bucket_lifecycle_configuration.rule.0.transition'));
      // Without a field list the bucket's one lifecycle configuration is itself created or deleted.
      const whole = changing.includes(lifecycle) && !fields.some(field => field.startsWith('aws_s3_bucket_lifecycle_configuration.'));
      if (storage.autoTiering && (ruleChanged || (whole && action.type !== 'destroy'))) note = storageAutoTieringNotes.aws.on;
      // A configuration deleted while versioning stays as it was existed only for tiering.
      else if (!storage.autoTiering && (ruleChanged || (whole && action.type === 'destroy' && !storage.versioning
        && !changing.includes(`aws_s3_bucket_versioning.${key}`) && !changing.includes(`aws_s3_bucket.${key}`)))) note = storageAutoTieringNotes.aws.off;
    }
    if (!note) continue;
    action.reason = `${note} ${action.reason}`;
    // Tiering changes what the cloud bills for these files, so turning it on or off is approved by itself.
    action.requiresConfirm = true;
    if (storage.autoTiering) action.billable = true;
  }
}

/** Plan scope shared by every engine's infrastructure and release plans. */
export const ENGINE_PLAN_SCOPE = 'infrastructure-engine';

/** The pinned OpenTofu engine with Hypervibe's state cipher and private plugin cache. */
export async function openTofuEngine(options: { timeoutMs?: number } = {}): Promise<OpenTofuEngine | { blocked: string }> {
  const binary = await ensureEngineBinary();
  if (!binary.ok) return { blocked: binary.error };
  return new OpenTofuEngine({ projectOwnsSharedPartition: state => projectOwnsSharedPartition(state, new EnvironmentRepository().findByProjectId(state.projectId)),
    appliedDeclarations: (state, scope, addresses) => new RunRepository().appliedEngineDeclarations(state, scope, addresses),
    binary: binary.binary, cipher: getSecretStore(), pluginCacheDir: enginePluginCacheDir(), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
}

export interface CloudKeylessGuidanceContext {
  hostingProvider: CloudRuntimeHostingProvider;
  gcpServiceAccountEmail?: string;
  gcpChooseService?: boolean;
  awsRoleArn?: string;
  azureTenantId?: string;
  azureIssuer?: string;
}

/** A plan stops on missing outside keys with keyless OIDC first (when applicable) or the one command that collects them all. */
export function missingOutsideKeysMessage(
  environmentName: string,
  keys: string[],
  recaptcha?: RecaptchaSpec,
  turnstile?: TurnstileSpec,
  cloudContext?: CloudKeylessGuidanceContext
): string {
  const issuedKeys = recaptchaInputGuidance(recaptcha, keys, environmentName) ?? turnstileInputGuidance(turnstile, keys, environmentName);
  if (issuedKeys) return issuedKeys;
  const keylessHints: string[] = [];
  if (cloudContext) {
    const seenProviders = new Set<string>();
    for (const key of keys) {
      const provider = workloadIdentityProviderForKey(key);
      if (!provider || seenProviders.has(provider) || !supportsCloudRuntimeKeylessProvider(provider, cloudContext.hostingProvider)) continue;
      seenProviders.add(provider);
      if (cloudContext.hostingProvider === 'cloudrun' && cloudContext.gcpChooseService && provider !== 'gemini') {
        keylessHints.push(`For keyless ${WORKLOAD_IDENTITY_PROVIDERS[provider].serviceName} access, choose a service with a dedicated Google identity. Run hv_connections action="describe" provider="${provider}" environment=${JSON.stringify(environmentName)} service="<service-name>" for that service.`);
        continue;
      }
      keylessHints.push(buildCloudKeylessCredentialGuidance({
        provider,
        hostingProvider: cloudContext.hostingProvider,
        environmentName,
        ...(cloudContext.gcpServiceAccountEmail ? { gcpServiceAccountEmail: cloudContext.gcpServiceAccountEmail } : {}),
        ...(cloudContext.awsRoleArn ? { awsRoleArn: cloudContext.awsRoleArn } : {}),
        ...(cloudContext.azureTenantId ? { azureTenantId: cloudContext.azureTenantId } : {}),
        ...(cloudContext.azureIssuer ? { azureIssuer: cloudContext.azureIssuer } : {}),
      }).summary);
    }
  }
  const collectFallback = `${environmentName} needs ${keys.length === 1 ? 'a key' : `${keys.length} keys`} Hypervibe cannot create: ${keys.join(', ')}. `
    + `Run hv_secrets action="collect" env="${environmentName}" to add ${keys.length === 1 ? 'it' : 'them all'} on one local page (hv_launch does this itself), then plan again.`;
  return keylessHints.length ? `${keylessHints.join(' ')} Fallback: ${collectFallback}` : collectFallback;
}

/**
 * Checks that no conflicting static OpenAI/Anthropic secret remains in the cloud
 * secret store (or migration imports) when a federated runtime credential targets
 * this environment. Static ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN values override
 * federation in Anthropic SDKs, so an unknown read blocks honestly rather than assuming absence.
 */
export async function checkFederatedSecretConflicts(params: {
  spec: ProjectSpec;
  environmentName: string;
  storeName: string;
  importedSecrets?: readonly string[];
  observe: (key: string) => Promise<'present' | 'absent' | { unknown: string }>;
}): Promise<{ blocked: string[] } | undefined> {
  const conflicts = federatedConflictingRuntimeSecretKeys(params.spec, params.environmentName);
  if (!conflicts.length) return undefined;
  const blockers: string[] = [];
  const imported = new Set(params.importedSecrets ?? []);
  for (const conflict of conflicts) {
    const serviceName = WORKLOAD_IDENTITY_PROVIDERS[conflict.provider].serviceName;
    if (imported.has(conflict.secretKey)) {
      blockers.push(
        `Conflicting static secret ${conflict.secretKey} is still imported for ${params.environmentName} alongside keyless ${serviceName} federation (${conflict.slotKey}). `
        + `${conflict.provider === 'anthropic' ? 'Static Anthropic keys override workload identity federation. ' : conflict.provider === 'gemini' ? 'Static Gemini/Google API keys conflict with Vertex AI ADC. ' : ''}`
        + `Remove ${conflict.secretKey} from ${params.storeName} and clear the old import before using keyless federation.`
      );
      continue;
    }
    const observed = await params.observe(conflict.secretKey);
    if (typeof observed === 'object') {
      return { blocked: [`Could not verify whether conflicting static ${serviceName} secret ${conflict.secretKey} exists in ${params.storeName}: ${observed.unknown}`] };
    }
    if (observed === 'present') {
      blockers.push(
        `Conflicting static secret ${conflict.secretKey} is still present in ${params.storeName} for ${params.environmentName} alongside keyless ${serviceName} federation (${conflict.slotKey}). `
        + `${conflict.provider === 'anthropic' ? 'Static Anthropic keys override workload identity federation and must be removed first.' : conflict.provider === 'gemini' ? 'Static Gemini/Google API keys conflict with Vertex AI ADC and must be removed first.' : 'Remove the old static key from the secret store before running keyless.'}`
      );
    }
  }
  return blockers.length ? { blocked: blockers } : undefined;
}

/**
 * Plans an environment's secrets the same way on every cloud. Outside keys must
 * already have a value, because Hypervibe never invents them; generated keys get a
 * create action when absent. An unknown read blocks the plan: it is never treated
 * as absence.
 */
export async function planEngineSecrets(params: {
  environmentName: string;
  generated: string[];
  outside: string[];
  recaptcha?: RecaptchaSpec;
  turnstile?: TurnstileSpec;
  spec?: ProjectSpec;
  storeName?: string;
  importedSecrets?: readonly string[];
  cloudContext?: CloudKeylessGuidanceContext;
  /** Outside keys the spec declares required: false. Without a value they never block; they are returned in unset so workloads leave them out. */
  optional?: string[];
  observe: (key: string) => Promise<'present' | 'absent' | { unknown: string }>;
  action: (key: string, stored: boolean) => PlanAction;
}): Promise<{ actions: PlanAction[]; unset?: string[] } | { blocked: string[]; missingOutsideKeys?: string[] }> {
  if (params.spec && params.storeName) {
    const conflict = await checkFederatedSecretConflicts({
      spec: params.spec,
      environmentName: params.environmentName,
      storeName: params.storeName,
      ...(params.importedSecrets ? { importedSecrets: params.importedSecrets } : {}),
      observe: params.observe,
    });
    if (conflict) return conflict;
  }
  const missing: string[] = [];
  const unset: string[] = [];
  for (const key of params.outside) {
    const observed = await params.observe(key);
    if (typeof observed === 'object') return { blocked: [observed.unknown] };
    if (observed === 'absent') (params.optional?.includes(key) ? unset : missing).push(key);
  }
  if (missing.length) {
    return {
      blocked: [missingOutsideKeysMessage(params.environmentName, missing, params.recaptcha, params.turnstile, params.cloudContext)],
      missingOutsideKeys: missing,
    };
  }
  const actions: PlanAction[] = [];
  for (const key of params.generated) {
    const observed = await params.observe(key);
    if (typeof observed === 'object') return { blocked: [observed.unknown] };
    actions.push(params.action(key, observed === 'present'));
  }
  return { actions, ...(unset.length ? { unset } : {}) };
}

/**
 * Saves a reviewed engine plan and returns what the caller shows. Actions that
 * are billable, data-bearing or flagged need exact confirmation; a teardown
 * confirms every action.
 */
export function recordEnginePlan(params: {
  projectId: string; environmentId: string; environmentName: string; specRevision: number;
  actions: PlanAction[]; warnings: string[];
  /** Engine-specific plan identity: plan id, state, and the cloud's own target. */
  engine: Record<string, unknown>;
  scope?: 'bucket-backups' | 'project-engine-state';
  confirm?: 'consequential' | 'all';
  lockEnvironmentIds?: string[];
}): InfrastructurePlanResult {
  const { environmentName, specRevision, actions, warnings } = params;
  const confirmActions = (params.confirm === 'all' ? actions : actions.filter(requiresActionConfirmation)).map(action => action.id);
  const runRepo = new RunRepository();
  const run = runRepo.create({ projectId: params.projectId, environmentId: params.environmentId, type: 'plan', plan: {
    kind: 'hv_plan', scope: params.scope ?? ENGINE_PLAN_SCOPE, environmentName, specRevision,
    observedFingerprint: null, actions, unmanaged: [], warnings, engine: params.engine, reviewConfirmActions: confirmActions, ...(params.lockEnvironmentIds && { lockEnvironmentIds: params.lockEnvironmentIds }),
  } as unknown as Record<string, unknown> });
  runRepo.updateStatus(run.id, 'succeeded');
  return {
    planRunId: run.id, environmentName, specRevision, actions, warnings,
    confirmActions,
  };
}
