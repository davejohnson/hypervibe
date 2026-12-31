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
import type { FailureDiagnostic } from '../domain/errors/failure-diagnostic.js';
import type { EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import { ensureEngineBinary, enginePluginCacheDir } from '../adapters/engine/opentofu/install.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { storageEngineKey } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { awsKey } from '../adapters/providers/aws/tofu/aws-engine.config.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
import type { PlanNotice } from '../domain/plan/plan-notices.js';
import type { Project } from '../domain/entities/project.entity.js';
import { currentProjectSpecSchema, type EnvironmentSpec, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { deepMergeSpec, SpecStore } from '../domain/spec/spec.store.js';
import { removeReleaseWorkflow } from './infrastructure-engine-ci.js';
import { repoEnvFileRemovalWarning } from '../domain/spec/repo-env-file.js';
import { localRepositoryFor } from './local-repository.js';
import type { EngineBinding, InfrastructurePlanResult } from './infrastructure-engine.js';
import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import { federatedReplacement } from './engine-secrets.js';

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

export function describeCronSchedulePauseChanges(actions: PlanAction[], environment: EnvironmentSpec, scheduleField: string): void {
  for (const action of actions) {
    if (action.resource.kind !== 'service') continue;
    const job = environment.services[action.resource.name];
    if (action.type === 'update' && job?.workloadKind === 'cron'
      && action.diff?.some(change => change.field === scheduleField)) {
      const effect = job.cronPaused
        ? 'pause this scheduled job so it stops running on its schedule'
        : 'resume this scheduled job so it runs on its schedule again';
      action.reason = `Hypervibe will ${effect}. ${action.reason}`;
      action.requiresConfirm = true;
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
export async function openTofuEngine(options: { timeoutMs?: number } = {}): Promise<OpenTofuEngine | { blocked: string; diagnostic?: FailureDiagnostic }> {
  const binary = await ensureEngineBinary();
  if (!binary.ok) return { blocked: binary.error, ...(binary.diagnostic ? { diagnostic: binary.diagnostic } : {}) };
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

/** Parameter Store and Key Vault hold values outside OpenTofu's workload graph. */
export interface KeyRetirement {
  scope: { accountId: string } | { subscriptionId: string };
  owned: ReadonlySet<string>;
  destination(key: string): string;
  inspect(key: string): Promise<{ version: string } | 'absent' | { unknown: string }>;
}

type RuntimeTarget = { accountId: string; region: string; prefix: string }
  | { subscriptionId: string; resourceGroup: string; prefix: string };

export function managedRuntimeKeys(ctx: CommandContext, environment: Environment, spec: ProjectSpec, target: RuntimeTarget): Set<string> {
  const binding = environment.platformBindings.engine as EngineBinding | undefined;
  const name = environment.name;
  const candidates = Object.keys(spec.secrets ?? {}).filter(key => federatedReplacement(spec, name, key)
    && !binding?.pendingImportedSecrets?.includes(key) && !binding?.retainedDatabaseAliasImports?.includes(key));
  const keys = new Set(candidates.filter(key => binding?.importedSecrets?.includes(key)));
  if (keys.size === candidates.length) return keys;
  // Only a successful full apply on this target proves a required outside key was present.
  const previous = ctx.repos.runs.infrastructureAccessHistory(environment.projectId, environment.id, name).successful;
  const planId = (previous?.plan as { planRunId?: string } | undefined)?.planRunId;
  if (!planId) return keys;
  const plan = ctx.repos.runs.findById(planId)?.plan as { specRevision: number; engine?: {
    build?: unknown; teardown?: boolean; aws?: Record<string, string>; azure?: Record<string, string>;
  } } | undefined;
  const provider = 'accountId' in target ? 'aws' : 'azure';
  if (!plan || !plan.engine?.build || plan.engine.teardown
    || Object.entries(target).some(([key, value]) => plan.engine?.[provider]?.[key] !== value)) return keys;
  const saved = new SpecStore().getHistoricalRevision(environment.projectId, plan.specRevision);
  if (saved.status === 'parsed' && saved.spec.environments[name]?.hosting.provider === provider) {
    for (const key of candidates) {
      const secret = saved.spec.secrets[key];
      if (secret?.ownership === 'delegated' && secret.required && secret.environments.includes(name)) keys.add(key);
    }
  }
  return keys;
}

export function afterWorkloads(actions: PlanAction[], retirements?: PlanAction[]): PlanAction[] {
  if (!retirements?.length) return actions;
  const dependsOn = actions.filter(action => action.type !== 'noop').map(action => action.id);
  return [...actions, ...retirements.map(action => ({ ...action, dependsOn }))];
}

async function checkRetirement(environment: Environment, spec: ProjectSpec, action: PlanAction, store: KeyRetirement) {
  const key = action.resource.name;
  const review = action.metadata;
  if (!review || action.id !== 'retire-key:' + key || !action.requiresConfirm || action.type !== 'destroy'
    || !federatedReplacement(spec, environment.name, key) || !store.owned.has(key)
    || Object.entries(store.scope).some(([name, value]) => review[name] !== value)
    || review.destination !== store.destination(key)) {
    return { blocked: 'The stored key or its destination changed. Review a new plan.' };
  }
  const observed = await store.inspect(key);
  if (observed === 'absent') return observed;
  if ('unknown' in observed) return { blocked: observed.unknown };
  if (observed.version !== review.version) return { blocked: `The stored ${key} changed after review. Review a new plan.` };
  return 'ready' as const;
}

export async function preflightKeyRetirements(actions: PlanAction[], environment: Environment, spec: ProjectSpec, store: () => KeyRetirement) {
  for (const action of actions) {
    if (action.metadata?.operation !== 'retireRuntimeKey') continue;
    const check = await checkRetirement(environment, spec, action, store());
    if (typeof check === 'object') return check.blocked;
  }
  return undefined;
}

export async function retireRuntimeKey(ctx: CommandContext, environment: Environment, spec: ProjectSpec, action: PlanAction,
  store: KeyRetirement & { remove(key: string): Promise<void> }): Promise<ActionResult> {
  const key = action.resource.name;
  const stop = (message: string): ActionResult => ({ success: false, status: 'blocked', message });
  const check = await checkRetirement(environment, spec, action, store);
  if (typeof check === 'object') return stop(check.blocked);
  if (check === 'ready') {
    await store.remove(key);
    const observed = await store.inspect(key);
    if (observed !== 'absent') return stop(`Removal of ${key} is unconfirmed. Check the next plan before continuing.`);
  }
  const current = ctx.repos.environments.findById(environment.id);
  const binding = current?.platformBindings.engine as EngineBinding | undefined;
  if (current && binding?.importedSecrets?.includes(key)) {
    const engine = { ...binding, importedSecrets: binding.importedSecrets.filter(item => item !== key) };
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, engine })) {
      return stop('The import list changed while removing the key. Review a new plan.');
    }
    ctx.repos.environments.syncRepoBindingsForId(current.id);
  }
  return { success: true, message: `Removed the stored ${key} from ${environment.name}.` };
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
  /** These exact slots have a provider-owned retirement in the same reviewed plan. */
  retiring?: ReadonlySet<string>;
  observe: (key: string) => Promise<'present' | 'absent' | { unknown: string }>;
}): Promise<{ blocked: string[] } | undefined> {
  const conflicts = federatedConflictingRuntimeSecretKeys(params.spec, params.environmentName);
  if (!conflicts.length) return undefined;
  const blockers: string[] = [];
  const imported = new Set(params.importedSecrets ?? []);
  for (const conflict of conflicts) {
    if (conflict.secretKey === conflict.slotKey && params.retiring?.has(conflict.secretKey)) continue;
    const serviceName = WORKLOAD_IDENTITY_PROVIDERS[conflict.provider].serviceName;
    if (imported.has(conflict.secretKey)) {
      blockers.push(
        `Conflicting static secret ${conflict.secretKey} is still imported for ${params.environmentName} alongside keyless ${serviceName} federation (${conflict.slotKey}). `
        + `${conflict.provider === 'anthropic' ? 'Static Anthropic keys override workload identity federation. ' : conflict.provider === 'gemini' ? 'Static Gemini/Google API keys conflict with Vertex AI ADC. ' : ''}`
        + `Hypervibe could not match this import to a managed replacement. Verify the original import and target in ${params.storeName} before switching.`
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
        + `${conflict.provider === 'anthropic' ? 'Static Anthropic keys override workload identity federation. ' : conflict.provider === 'gemini' ? 'Static Gemini/Google API keys conflict with Vertex AI ADC. ' : ''}`
        + 'Verify who owns this key and which services still use it. Hypervibe cannot safely remove it in this plan.'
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
  retirement?: KeyRetirement;
  cloudContext?: CloudKeylessGuidanceContext;
  /** Outside keys the spec declares required: false. Without a value they never block; they are returned in unset so workloads leave them out. */
  optional?: string[];
  observe: (key: string) => Promise<'present' | 'absent' | { unknown: string }>;
  action: (key: string, stored: boolean) => PlanAction;
}): Promise<{ actions: PlanAction[]; unset?: string[]; retirements?: PlanAction[] } | { blocked: string[]; missingOutsideKeys?: string[] }> {
  const retirements: PlanAction[] = [];
  if (params.spec && params.storeName) {
    const store = params.retirement;
    if (store) {
      const provider = 'accountId' in store.scope ? 'aws' : 'azure';
      for (const key of store.owned) {
        if (!federatedReplacement(params.spec, params.environmentName, key)) continue;
        const destination = store.destination(key);
        if ([...params.generated, ...params.outside].some(other => store.destination(other) === destination)) {
          return { blocked: [`A current setting still uses the destination of ${key}.`] };
        }
        const observed = await store.inspect(key);
        if (observed !== 'absent' && 'unknown' in observed) return { blocked: [observed.unknown] };
        if (observed === 'absent' && !params.importedSecrets?.includes(key)) continue;
        const effect = provider === 'azure' ? 'Key Vault recovery policies still apply.' : 'This cannot be undone.';
        retirements.push({
          id: 'retire-key:' + key, type: 'destroy', verified: true, requiresConfirm: true,
          resource: { kind: 'secret', name: key, provider },
          reason: observed === 'absent' ? `Remove the import record for ${key}. ${params.storeName} already reports it absent.`
            : `Switch to workload identity and delete ${key} from ${params.storeName}. ${effect} This does not revoke the key at its issuer.`,
          metadata: { operation: 'retireRuntimeKey', ...store.scope, destination,
            version: observed === 'absent' ? null : observed.version },
        });
      }
    }
    const conflict = await checkFederatedSecretConflicts({
      spec: params.spec,
      environmentName: params.environmentName,
      storeName: params.storeName,
      ...(params.importedSecrets ? { importedSecrets: params.importedSecrets } : {}),
      retiring: new Set(retirements.map(action => action.resource.name)),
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
  return { actions, ...(unset.length ? { unset } : {}), ...(retirements.length ? { retirements } : {}) };
}

/**
 * Saves a reviewed engine plan and returns what the caller shows. Actions that
 * are billable, data-bearing or flagged need exact confirmation; a teardown
 * confirms every action.
 */
export function recordEnginePlan(params: {
  projectId: string; environmentId: string; environmentName: string; specRevision: number;
  actions: PlanAction[]; warnings: string[];
  reviewNotices?: PlanNotice[];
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
    observedFingerprint: null, actions, unmanaged: [], warnings,
    ...(params.reviewNotices?.length ? { reviewNotices: params.reviewNotices } : {}),
    engine: params.engine, reviewConfirmActions: confirmActions, ...(params.lockEnvironmentIds && { lockEnvironmentIds: params.lockEnvironmentIds }),
  } as unknown as Record<string, unknown> });
  runRepo.updateStatus(run.id, 'succeeded');
  return {
    planRunId: run.id, environmentName, specRevision, actions, warnings,
    confirmActions,
  };
}
