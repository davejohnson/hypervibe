import { findPinnedGcpConnection } from '../domain/services/gcp-environment-target.js';
import { HvError } from './results.js';
import { hasCreateAttempt } from '../adapters/engine/opentofu/create-attempt.js';
import { reviewSharedDatabasePlacements } from './new-database-settings.js';
import { currentBinding, samePartition, sharedProjectPartitions, type Partition } from './project-state-partitions.js';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hardenPrivateFile } from '../adapters/storage/paths.js';
import { azureDomainBackend } from '../adapters/providers/azure/tofu/azure-domain.config.js';
import { withBackupEnrollmentProvider } from '../adapters/providers/backup-enrollment-witness.js';
import { isAzureDomainPartition, isDedicatedAwsDatabasePartition, isEnvironmentBackupPartition, projectStateConfiguration, withProjectState } from '../adapters/providers/project-engine-state.js';
import { engineStatePaths, fileDigest, configurationDigest } from '../adapters/engine/opentofu/workspace.js';
import { engineSegmentOf, engineStateKey, type EngineAuthentication, type EngineConfiguration, type EngineStateIdentity, type EngineRetirementScope, type InfrastructureEngineBackend } from '../domain/ports/infrastructure-engine.port.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { projectStateBindingSchema, projectStateReviewSchema, type ProjectStateReview as Review, type ProjectStateBinding, type ProjectStore } from '../domain/spec/project-engine-state.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams, EngineApplyParams, EnginePlanOutcome, EngineApplyOutcome } from './cloud-engines.js';
import { openTofuEngine, recordEnginePlan } from './engine-shared.js';

export interface ProjectStateSetup {
  environment: Environment; backend: InfrastructureEngineBackend; auth: EngineAuthentication;
  partitions: EngineStateIdentity[]; configuration: EngineConfiguration;
  label: string;
  retirementScope?: EngineRetirementScope;
  googleOperator?: import('../domain/spec/project-engine-state.js').GoogleProjectOperator;
  prerequisiteId?: string;
  setupConsequences?: string;
  /** A lasting limitation of this store that every review of it must show. */
  notice?: string;
  /** Probe exact names and scope before their first creation. */
  available: (auth: EngineAuthentication, creates: string[]) => Promise<'absent' | 'present' | 'unknown'>;
  /** Admin is used only for setup. Subsequent plans always use the project connection. */
  administrator: () => Promise<EngineAuthentication | { blocked: string }>;
  storeFromState: (raw: unknown) => ProjectStore;
  accepts: (store: ProjectStore) => boolean;
  /** When present, prepare only a missing cloud prerequisite and plan storage on the next invocation. */
  prerequisite?: string;
}
export type PrepareProjectState = (ctx: CommandContext, params: EnginePlanParams, repository: string) => Promise<ProjectStateSetup | { blocked: string }>;
/** On retry, OpenTofu must retain each existing address unchanged. At apply,
 * compare against the exact creates in the saved and approved segment. */
/**
 * A provider moves a resource's own last-updated time when a tag or grant is attached to it,
 * and hashicorp/google normalizes an omitted deny-policy exception_permissions list from null to [] on refresh.
 * Nothing else may differ.
 */
function normalizeDenyRules(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return rule;
    const entry = rule as Record<string, unknown>;
    if (!Array.isArray(entry.deny_rule)) return rule;
    return {
      ...entry,
      deny_rule: entry.deny_rule.map(deny => {
        if (!deny || typeof deny !== 'object' || Array.isArray(deny)) return deny;
        const item = deny as Record<string, unknown>;
        return item.exception_permissions === null ? { ...item, exception_permissions: [] } : deny;
      }),
    };
  });
}
function onlyTimestampMoved(row: unknown): boolean {
  const entry = row as { type?: string; address?: string; change?: { actions?: string[]; before?: Record<string, unknown>; after?: Record<string, unknown> } };
  const change = entry.change;
  if (!change?.before || !change.after || change.actions?.length !== 1 || change.actions[0] !== 'update') return false;
  const denyPolicy = entry.type === 'google_iam_deny_policy' || entry.address?.startsWith('google_iam_deny_policy.');
  const normalize = (key: string, value: unknown) => denyPolicy && key === 'rules' ? normalizeDenyRules(value) : value;
  const keys = new Set([...Object.keys(change.before), ...Object.keys(change.after)]);
  return [...keys].every(key => key === 'updated'
    || canonicalJsonSha256([normalize(key, change.before![key] ?? null)]) === canonicalJsonSha256([normalize(key, change.after![key] ?? null)]));
}
function setupChanges(configuration: EngineConfiguration, creates?: ReadonlySet<string>) {
  return (raw: unknown) => {
    const remaining = new Set(Object.keys(configuration.resources));
    const plan = raw as {resource_drift?: unknown[]; resource_changes?: Array<{mode: string; address: string; change: {actions: string[]; importing?: unknown}}>};
    if (plan.resource_drift?.some(row => !onlyTimestampMoved(row)) || !Array.isArray(plan.resource_changes)) return false;
    const reviewed = plan.resource_changes.every(row => {
      if (row.mode === 'data') return true;
      const [action] = row.change.actions;
      return row.mode === 'managed' && remaining.delete(row.address) && !row.change.importing && row.change.actions.length === 1 &&
        (action === 'create' || action === 'no-op') && (!creates || (action === 'create') === creates.has(row.address));
    });
    return reviewed && !remaining.size;
  };
}
const setupState = (target: ProjectStateSetup): EngineStateIdentity => ({ ...target.partitions[0]!, environmentId:
  'project-store-' + canonicalJsonSha256([target.backend.provider, target.label, target.prerequisite ? (target.prerequisiteId ?? 'api') : 'store']).slice(0, 20), partition: 'project-shared' });
const localFile = (state: EngineStateIdentity) => engineStatePaths(state).statePath;
function sourcesFor(target: ProjectStateSetup, inherited: Partition[]): Review['sources'] {
  const binding = currentBinding(target.environment);
  return target.partitions.filter(state => !inherited.some(p => samePartition(p, state)) &&
    (!binding || binding.partitions.some(p => p.transfer && samePartition(p, state)))).flatMap(state =>
    hardenPrivateFile(localFile(state)) ? [{ environmentId: state.environmentId, partition: state.partition, digest: fileDigest(localFile(state)) }] : []);
}
const bindingDigest = (target: ProjectStateSetup) => canonicalJsonSha256(currentBinding(target.environment) ?? null);

/** Match deployment's choice between a saved Cloud Run key and the selected environment's portable operator. */
export function selectedWorkerOperator(ctx: CommandContext, project: Project, selected: Environment, declaredProjectId: string | undefined, region: string) {
  if (selected.platformBindings.projectState === undefined) return;
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (declaredProjectId) {
    if (findPinnedGcpConnection(ctx.repos.connections, ctx.secretStore, ['cloudrun'], project.gitRemoteUrl, declaredProjectId, false)) return;
  } else if (repository && ctx.repos.connections.findByProviderAndScope('cloudrun', repository)?.status === 'verified') {
    return;
  }
  const state = projectStateBindingSchema.safeParse(selected.platformBindings.projectState);
  if (!state.success) throw new HvError('VALIDATION', 'The project state for the selected environment could not be verified.');
  if (!state.data.googleOperator || state.data.store.provider !== 'gcp') return;
  if (state.data.stage !== 'active') throw new HvError('VALIDATION', 'The selected environment’s Google operator is not active.');
  const environmentProjectId = declaredProjectId ?? state.data.store.project;
  withProjectState({ env: {}, redact: [] }, selected, repository, { provider: 'gcp', project: environmentProjectId, region }, project.name);
  return { environmentProjectId, workerOperator: state.data.googleOperator, allowRepositoryDefault: false };
}

export function recordProjectStateLineage(ctx: CommandContext, envId: string) {
  return (state: EngineStateIdentity, lineage: string) => {
    const current = ctx.repos.environments.findById(envId);
    if (!current) throw new Error('The recorded environment is missing.');
    const binding = currentBinding(current);
    if (!binding || binding.project !== state.projectId || binding.store.provider !== state.provider) throw new Error('The recorded state scope changed.');
    let partition = binding.partitions.find(p => p.environmentId === state.environmentId && p.partition === state.partition);
    if (!partition && (isEnvironmentBackupPartition(state, binding) || isAzureDomainPartition(state, binding) || isDedicatedAwsDatabasePartition(state, binding))) {
      partition = { environmentId: state.environmentId, partition: state.partition };
      binding.partitions.push(partition);
    }
    if (!partition || partition.lineage && partition.lineage !== lineage) throw new Error('The project state lineage changed.');
    const records = [{ id: envId, binding, partition }];
    if (state.partition === 'project-shared') {
      for (const peer of ctx.repos.environments.findByProjectId(state.projectId)) {
        if (peer.id === envId) continue;
        const sibling = currentBinding(peer);
        if (!sibling || sibling.repository !== binding.repository || canonicalJsonSha256(sibling.store) !== canonicalJsonSha256(binding.store)) continue;
        const shared = sibling.partitions.find(p => samePartition(p, state));
        if (!shared) continue;
        if (shared.lineage && shared.lineage !== lineage) throw new Error('The environments record different shared state histories.');
        records.push({id: peer.id, binding: sibling, partition: shared});
      }
    }
    for (const record of records) {
      if (record.partition.lineage) continue;
      record.partition.lineage = lineage;
      ctx.repos.environments.updatePlatformBindings(record.id, {projectState: record.binding});
    }
  };
}

function nextBinding(target: ProjectStateSetup, store: ProjectStore, repository: string, sources: Review['sources'], inherited: Partition[] = []): ProjectStateBinding {
  return projectStateBindingSchema.parse({ version: 1, project: target.environment.projectId, environment: target.environment.id, repository, store,
    stage: sources.length ? 'transfer' : 'active', ...(target.googleOperator && {googleOperator: target.googleOperator}), partitions: target.partitions.map(({ environmentId, partition }) => inherited.find(p => samePartition(p, {environmentId, partition})) ?? ({ environmentId, partition,
      ...(sources.some(s => s.environmentId === environmentId && s.partition === partition) ? { transfer: true } : {}) })) });
}

function unverifiedSharedSource(target: ProjectStateSetup, inherited: Partition[]) {
  return target.partitions.some(state => inherited.some(p => samePartition(p, state) && !p.lineage) && existsSync(localFile(state)));
}
const missingSharedHistory = 'The shared infrastructure has an existing private state file and no verified project state history. Finish its transfer from the original environment before continuing.';

function originalMissing(target: ProjectStateSetup, sources: Review['sources'], inherited: Partition[]): boolean {
  const binding = currentBinding(target.environment);
  if (binding) return binding.partitions.some(p => p.transfer && ![...sources, ...inherited].some(s => samePartition(s, p)));
  const core = target.partitions[0]!;
  const local = target.environment.platformBindings;
  // A migration records the settings it will copy before anything is created. That alone is not infrastructure.
  const engine = (local.engine ?? {}) as Record<string, unknown>;
  const created = Boolean(engine.kind) && Object.keys(engine).some(key => key !== 'kind' && key !== 'pendingImportedSecrets');
  return Boolean(created || Object.keys((local.services ?? {}) as object).length
    || local.aws || local.azure)
    && !sources.some(s => s.partition === core.partition && s.environmentId === core.environmentId);
}

/** Provider-accurate cost description for billable shared-state store creation (undefined for free API, bind, reuse, or transfer steps). */
export function projectStateCostEstimate(
  provider: string,
  action: Pick<PlanAction, 'id' | 'type' | 'billable'>
): { item: string; estimate: string; sentence: string } | undefined {
  if (action.id !== 'project-state:setup' || action.billable !== true) return undefined;
  if (provider === 'aws') {
    return {
      item: 'Shared infrastructure state storage and KMS key',
      estimate: 'Starts around $1/month for the AWS KMS key (plus rotation and minimal S3 storage)',
      sentence: 'AWS S3 and KMS key charges apply (starts around $1/month for the KMS key plus rotation).',
    };
  }
  return {
    item: 'Shared infrastructure state storage and encryption key',
    estimate: 'Negligible (typically pennies per month)',
    sentence: 'Negligible cloud storage and encryption-key charges apply (typically pennies per month).',
  };
}

export async function planProjectManagement(ctx: CommandContext, params: EnginePlanParams, prepare: PrepareProjectState): Promise<EnginePlanOutcome | undefined> {
  const existing = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const binding = existing && currentBinding(existing);
  if (params.spec.environments[params.environmentName]?.hosting.managementState !== 'project') {
    return binding ? { blocked: ['This environment uses project-managed state. Keep hosting.managementState set to project.'] } : undefined;
  }
  if (binding?.stage === 'active') return;
  const placement = reviewSharedDatabasePlacements(ctx, params);
  if (placement.blocked.length) return { blocked: placement.blocked };
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl)?.toLowerCase();
  if (!repository) return { blocked: ['The project needs its Git repository identity before sharing management state.'] };
  const target = await prepare(ctx, params, repository);
  if ('blocked' in target) return { blocked: [target.blocked] };
  const shared = sharedProjectPartitions(target, ctx.repos.environments.findByProjectId(target.environment.projectId), repository);
  if (shared.blocked) return { blocked: [shared.blocked] };
  const { existing: projectStore, inherited } = shared;
  if (unverifiedSharedSource(target, inherited)) return { blocked: [missingSharedHistory] };
  const sources = sourcesFor(target, inherited);
  if (originalMissing(target, sources, inherited)) return { blocked: ['The original engine state for this existing environment is missing here. Run this one-time transfer from the installation that still has its infrastructure state, then commit the generated bindings.'] };
  const descriptor = { configuration: configurationDigest(target.configuration), repository, sources, ...(inherited.length > 0 && { sharedDigest: canonicalJsonSha256(inherited) }), bindingDigest: bindingDigest(target), ...(target.googleOperator && { googleOperatorDigest: canonicalJsonSha256(target.googleOperator) }), label: target.label };
  const base = { scope: 'project-engine-state' as const, projectId: params.project.id, environmentId: target.environment.id,
    environmentName: params.environmentName, specRevision: params.specRevision, warnings: [...placement.warnings, ...(target.notice ? [target.notice] : [])] };
  if (binding) {
    if (!target.accepts(binding.store)) return { blocked: ['The project store does not match the connected cloud account.'] };
    const core = target.partitions[0]!;
    const source = sources.find(s => s.environmentId === core.environmentId && s.partition === core.partition);
    if (source && target.retirementScope) {
      const engine = await openTofuEngine();
      if ('blocked' in engine) return { blocked: [engine.blocked] };
      const ownership = await engine.reviewMigrationOwnership({ backend: target.backend, state: core, auth: target.auth, scope: target.retirementScope });
      if (!ownership.ok) return { blocked: [ownership.error] };
      if (ownership.digest) source.ownershipDigest = ownership.digest;
    }
    return recordEnginePlan({ ...base, actions: [{ id: 'project-state:transfer', type: 'update', verified: true, requiresConfirm: true,
      resource: { kind: 'storage', provider: target.backend.provider, name: target.label },
      reason: sources.length ? `Move the reviewed encrypted infrastructure state for ${sources.map(s => s.environmentId).join(', ')} to ${target.label}. This includes verified workload ownership for later removal. The original files stay on this computer. Application data and personal credentials remain in place.` : `Verify the shared infrastructure already in ${target.label} and finish connecting this environment.` }],
      engine: { projectManagement: { ...descriptor, step: 'transfer' } satisfies Review } });
  }
  if (projectStore) {
    if (!projectStore.partitions.some(p => p.lineage)) return { blocked: ['Finish the first infrastructure apply for the existing project store before connecting another environment.'] };
    return recordEnginePlan({ ...base, actions: [{ id: 'project-state:reuse', type: 'update', verified: true, requiresConfirm: true,
      resource: { kind: 'storage', provider: target.backend.provider, name: target.label },
      reason: `Use the project's existing ${target.label} for ${params.environmentName}'s infrastructure state.` }],
      engine: { projectManagement: { ...descriptor, step: 'reuse', existingStore: canonicalJsonSha256(projectStore.store) } satisfies Review } });
  }
  const privateSetup = setupState(target);
  const stateExists = hardenPrivateFile(localFile(privateSetup));
  const admin = await target.administrator();
  if ('blocked' in admin) return { blocked: [admin.blocked] };
  const engine = await openTofuEngine();
  if ('blocked' in engine) return { blocked: [engine.blocked] };
  const setupPlanId = randomUUID();
  const plan = await engine.plan({ backend: target.backend, configuration: target.configuration, state: privateSetup, auth: admin, planId: setupPlanId,
    verifyPlannedChanges: setupChanges(target.configuration, stateExists ? undefined : new Set(Object.keys(target.configuration.resources))) });
  if (!plan.ok) return { blocked: [plan.error] };
  if (plan.blockers.length || plan.actions.some(a => !['create', 'noop'].includes(a.type))) return { blocked: [...plan.blockers, 'Project state setup must preserve existing storage and keys.'] };
  const creates = plan.actions.flatMap(a => engineSegmentOf(a)?.addresses ?? []);
  if (target.backend.provider === 'aws' && creates.includes('aws_kms_key.state') && hasCreateAttempt(engineStatePaths(privateSetup).root, 'aws_kms_key.state')) {
    return { blocked: ['An earlier AWS KMS create may have allocated a key. Recover its native key and setup state before another creation.'] };
  }
  if (creates.length && !target.prerequisite && await target.available(admin, creates) !== 'absent') {
    return { blocked: ['The cloud could not confirm that every remaining project state resource is absent. Check cloud access and the saved setup before retrying.'] };
  }
  const actions = plan.actions.filter(a => a.type !== 'noop').map(a => {
    const costNote = projectStateCostEstimate(target.backend.provider, a)?.sentence ?? '';
    return {
      ...a,
      requiresConfirm: true,
      reason: target.prerequisite ?? (stateExists
        ? `Finish the setup for ${target.label}. Preserve existing resources and create only the following missing resources: ${creates.join(', ')}.${costNote ? ' ' + costNote : ''}${target.setupConsequences ? ' ' + target.setupConsequences : ''}`
        : `Create ${target.label} for the project's reviewed infrastructure state, with version history, encryption and access for authorized infrastructure operators.${costNote ? ' ' + costNote : ''}${target.setupConsequences ? ' ' + target.setupConsequences : ''}`),
    };
  });
  if (!actions.length) actions.push({ id: 'project-state:bind', type: 'update', verified: true, requiresConfirm: true,
    resource: { kind: 'storage', provider: target.backend.provider, name: target.label }, reason: 'Verify the saved setup and record the project state location in this repository.' + (target.notice ? ' ' + target.notice : '') });
  return recordEnginePlan({ ...base, actions, engine: { projectManagement: { ...descriptor, step: 'setup', setupPlanId } satisfies Review } });
}

export async function applyProjectManagement(ctx: CommandContext, params: EngineApplyParams, envName: string, input: unknown,
  prepare: PrepareProjectState): Promise<EngineApplyOutcome> {
  const review = projectStateReviewSchema.parse(input);
  const blocked = (reason: string) => ({ kind: 'blocked' as const, reason });
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl)?.toLowerCase();
  if (repository !== review.repository || params.spec.environments[envName]?.hosting.managementState !== 'project') return blocked('The reviewed repository or state setting changed. Preview again.');
  const target = await prepare(ctx, { ...params, environmentName: envName }, repository!);
  if ('blocked' in target) return blocked(target.blocked);
  const binding = currentBinding(target.environment);
  const shared = sharedProjectPartitions(target, ctx.repos.environments.findByProjectId(target.environment.projectId), repository!);
  if (shared.blocked) return blocked(shared.blocked);
  const { existing: projectStore, inherited } = shared;
  if (unverifiedSharedSource(target, inherited)) return blocked(missingSharedHistory);
  if ((inherited.length ? canonicalJsonSha256(inherited) : undefined) !== review.sharedDigest) return blocked('The shared infrastructure binding changed. Review a fresh plan.');
  if ((target.googleOperator && canonicalJsonSha256(target.googleOperator)) !== review.googleOperatorDigest || bindingDigest(target) !== review.bindingDigest || target.label !== review.label || configurationDigest(target.configuration) !== review.configuration
    || canonicalJsonSha256(sourcesFor(target, inherited)) !== canonicalJsonSha256(review.sources.map(({ownershipDigest: _ownership, ...source}) => source))) return blocked('The cloud target or private state changed. Review a fresh transfer plan.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) return blocked(engine.blocked);
  const state = setupState(target);
  const verifyPartition = async (store: ProjectStore, partition: Partition) => {
    const identity = { provider: store.provider, projectId: target.environment.projectId, environmentId: partition.environmentId, partition: partition.partition };
    const checked = await engine.inspectState({ backend: target.backend, configuration: { files: {}, resources: {} }, state: identity,
      auth: { ...target.auth, projectState: s => ({ ...projectStateConfiguration(store, s), lineage: partition.lineage }) },
      project: raw => {
        if (partition.lineage) return true;
        const values = (raw as {values?: {root_module?: {resources?: unknown[]; child_modules?: unknown[]}; outputs?: Record<string, unknown>}}).values;
        return !values?.root_module?.resources?.length && !values?.root_module?.child_modules?.length && !Object.keys(values?.outputs ?? {}).length;
      } });
    return checked.ok && (checked.present ? checked.value : !partition.lineage);
  };
  const verifyInherited = async (store: ProjectStore) => {
    for (const partition of inherited) {
      if (!await verifyPartition(store, partition)) return false;
    }
    return true;
  };
  const projected = async (auth: EngineAuthentication) => {
    const refreshed = await engine.plan({ backend: target.backend, configuration: target.configuration, auth, state, planId: randomUUID(),
      verifyPlannedChanges: setupChanges(target.configuration, new Set()) });
    if (!refreshed.ok || refreshed.blockers.length || refreshed.actions.some(a => a.type !== 'noop')) {
      return { success: false, message: 'The cloud has not confirmed the exact state storage, encryption and access configuration. Keep its setup state and retry.' };
    }
    const checked = await engine.inspectState({ backend: target.backend, configuration: target.configuration, auth, state, project: target.storeFromState });
    if (!checked.ok || !checked.present || !target.accepts(checked.value)) return { success: false, message: 'The project state storage and encryption key could not be verified. Keep the saved state and retry.' };
    ctx.repos.environments.updatePlatformBindings(target.environment.id, { projectState: nextBinding(target, checked.value, repository!, review.sources) });
    return { success: true, message: 'Verified the project state storage. Commit the generated bindings after finishing any pending state transfer.' };
  };
  const stopped = (addresses: string[], reason: string) => ({ outcomes: Object.fromEntries(addresses.map(a => [a, 'not_started' as const])), diagnostics: [reason] });
  const executor = new ConvergeExecutor();
  const result = await executor.execute({ planRunId: params.planId, confirmActions: params.confirmActions, currentSpecRevision: params.specRevision,
    handler: async action => {
      if (review.step === 'reuse' && action.id === 'project-state:reuse' && !binding) {
        if (!projectStore || canonicalJsonSha256(projectStore.store) !== review.existingStore) return { success: false, message: 'The existing project store changed.' };
        const witness = projectStore.partitions.find(p => p.lineage);
        if (!witness) return { success: false, message: 'The existing store has no applied infrastructure state to verify yet.' };
        const inheritedWitness = inherited.some(p => p.lineage && samePartition(p, witness));
        if (!await verifyInherited(projectStore.store) || (!inheritedWitness && !await verifyPartition(projectStore.store, witness))) {
          return { success: false, message: 'Your cloud connection could not verify the existing project state.' };
        }
        const next = nextBinding(target, projectStore.store, repository!, review.sources, inherited);
        ctx.repos.environments.updatePlatformBindings(target.environment.id, { projectState: next });
        return { success: true, message: 'Verified and recorded the existing project state store for this environment.' };
      }
      if (review.step === 'setup' && action.id === 'project-state:bind') {
        const admin = await target.administrator();
        return 'blocked' in admin ? { success: false, message: admin.blocked } : projected(admin);
      }
      if (review.step !== 'transfer' || action.id !== 'project-state:transfer' || !binding || binding.stage !== 'transfer' || !target.accepts(binding.store))
        return { success: false, message: 'The approved transfer no longer matches the project store.' };
      if (!await verifyInherited(binding.store)) return { success: false, message: 'The shared project infrastructure could not be verified. Check its cloud state and access before retrying.' };
      binding.partitions = binding.partitions.map(p => inherited.find(shared => samePartition(shared, p)) ?? p);
      for (const source of review.sources) {
        const identity = { provider: binding.store.provider, projectId: params.project.id, environmentId: source.environmentId, partition: source.partition };
        if (!target.partitions.some(s => engineStateKey(s) === engineStateKey(identity))) return { success: false, message: 'The source partition does not belong to this environment.' };
        const partitionBackend = isEnvironmentBackupPartition(identity, binding) ? withBackupEnrollmentProvider(target.backend)
          : isAzureDomainPartition(identity, binding) ? azureDomainBackend : target.backend;
        const moved = await engine.migrateProjectState({ backend: partitionBackend, state: identity, sourceDigest: source.digest,
          ...(identity.environmentId === target.environment.id && target.retirementScope && { scope: target.retirementScope, ownershipDigest: source.ownershipDigest }),
          auth: { ...target.auth, projectState: s => projectStateConfiguration(binding.store, s) } });
        if (!moved.ok) return { success: false, message: moved.error };
        binding.partitions.find(p => p.partition === source.partition && p.environmentId === source.environmentId)!.lineage = moved.lineage;
      }
      ctx.repos.environments.updatePlatformBindings(target.environment.id, { projectState: { ...binding, stage: 'active', partitions: binding.partitions.map(({transfer: _transfer, ...p}) => p) } });
      return { success: true, message: 'Verified the transferred state. Commit the generated bindings so teammates can use it.' };
    },
    segmentHandler: async (segment, members) => {
      const addresses = [...new Set(members.flatMap(m => (m.metadata?.engineSegment as { addresses: string[] }).addresses))];
      if (review.step !== 'setup' || !review.setupPlanId || segment.id !== 'opentofu:' + review.setupPlanId || binding) return stopped(addresses, 'The saved project setup plan differs from the reviewed one.');
      const admin = await target.administrator();
      if ('blocked' in admin) return stopped(addresses, admin.blocked);
      if (!target.prerequisite && await target.available(admin, addresses) !== 'absent') return stopped(addresses, 'Some of this storage already exists, from an earlier attempt at this setup or because its names were taken after review. Review a new plan. It keeps what exists and creates only what is missing.');
      const applied = await engine.apply({ backend: target.backend, state, auth: admin, planId: review.setupPlanId, segment: { ...segment, addresses }, approvedAddresses: addresses,
        ...(target.backend.provider === 'aws' && addresses.includes('aws_kms_key.state') && { guardCreateAddress: 'aws_kms_key.state' }),
        verifySavedPlan: setupChanges(target.configuration, new Set(addresses)) });
      if (target.prerequisite || addresses.some(a => applied.outcomes[a] !== 'succeeded')) return applied;
      const saved = await projected(admin);
      return saved.success ? applied : { outcomes: Object.fromEntries(addresses.map(a => [a, 'unknown' as const])), diagnostics: [saved.message] };
    } });
  return { kind: 'executed', envName, result, warnings: [] };
}
