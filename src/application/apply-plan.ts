import { issuedPairLabel, issuedPairSlots } from '../domain/spec/turnstile.js';
import { applyTestInbound } from './test-inbound-email.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import { repositoryOwnershipIssue, repositoryEnvironment } from '../domain/spec/repository-environment.js';
import { billingReadAction } from '../domain/plan/billing-read.contract.js';
import { browserApprovedRunActions } from './browser-approved-run.js';
import { isDeepStrictEqual } from 'node:util';
import { isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import { applyCredentialLifecycle, pendingCredentialUpdate } from '../domain/services/credential-lifecycle.service.js';
import { applyServiceInstanceAction } from '../domain/services/service-instance.service.js';
import { applyRepositoryVariable, isRepositoryVariableAction, pendingRepositoryVariableEnvironment, repositoryVariablesEnvironment } from '../domain/services/repository-variables.service.js';
import { applyDatabaseCredentialAliases, verifyDatabaseCredentialAliases } from '../domain/services/database-credential-aliases.service.js';
import { applyDatabaseFreshInitialization } from '../domain/services/database-fresh-initialization.service.js';
import { hasPendingDatabaseInitialization } from '../domain/plan/database-initialization.contract.js';
import { databaseSeedGeneration } from '../domain/services/database-seed-generation.js';
import { migrationVersionActionSchema } from '../domain/plan/migration-version.contract.js';
import { applyMigrationSourceVersion } from './migration-version-inspection.js';
import { databaseBootstrapActionSchema, hasPendingDatabaseBootstrap, matchesDatabaseBootstrapObservationOrCleanup } from '../domain/plan/database-bootstrap.contract.js';
import { applyDatabaseBootstrap } from '../domain/services/database-bootstrap.service.js';
import { applyScheduleActivation } from '../domain/services/schedule-activation.service.js';
import { classifyPlanBlocks, type PlanBlock } from '../domain/plan/plan-block.js';
import { applyApiPolicy, planApiPolicy } from '../domain/services/api-policy.js';
import { applyDatabaseScopeBinding } from './apply-database-scope-binding.js';
import { HOSTING_ENVIRONMENT_ENSURE_OPERATION, PlanService } from '../domain/plan/plan.service.js';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { isScopedSecretAction, scopedSecretObservation } from '../domain/plan/scoped-secrets.js';
import { deploymentPrerequisitePhase, isManagedCiCredentialAction } from '../domain/plan/plan-stage.js';
import { compileManagedBackupFiles } from '../domain/services/managed-backup-workflows.service.js';
import { withBackupStorageDefaults } from '../domain/services/backup-strategy.service.js';
import { environmentResourceName } from '../domain/services/resource-names.js';
import {
  ConvergeExecutor,
  fingerprintObservedState,
  type ActionExecutionContext,
  type ActionResult,
  type ConvergeResult,
} from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { ProjectSpec, EnvironmentSpec } from '../domain/spec/spec.schema.js';
import {
  applyEnvFileVarsToBootstrapParams,
  applyOverridesToBootstrapParams,
  scopeBootstrapParamsToService,
  specToBootstrapParams,
} from '../domain/spec/spec-bootstrap.js';
import { executeBootstrap } from '../domain/services/bootstrap.service.js';
import { isManualNativeDeploy } from '../domain/services/deploy-source.js';
import { adapterFactory } from '../domain/services/adapter.factory.js';
import { applyInfrastructureEngine } from './infrastructure-engine.js';
import { cloudEngineFor } from './cloud-engines.js';
import { anyBucketBackupDescriptorSchema } from '../domain/plan/bucket-backup-plan.contract.js';
import { applyDnsPlan } from './dns-hosting.js';
import { applyDomainHandoff } from './domain-handoff.js';
import { publishMovedDomainRecord, syncMovedDomainRecord } from './moved-domain-record.js';
import { handoffReviewSchema } from '../domain/plan/domain-handoff.js';
import { domainHandoffBlocker } from '../domain/services/domain-handoff-guard.js';
import { getDnsBindingIdentity, hasOwnedDnsRecords } from './dns-engine.js';
import { verifyDnsTrafficAbsent } from './dns-absence.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import {
  applyCloudflareDomainRegistration,
  isCloudflareDomainRegistrationAction,
} from '../domain/services/domain-registration.service.js';
import { applyIosAction } from '../domain/services/appstore-plan.service.js';
import { applyQueueAction } from '../domain/services/queue-plan.service.js';
import { resolveQueueEnvVars } from '../domain/services/queue-env.js';
import { applyStorageAction, resolveStorageServiceEnvVars } from '../domain/services/storage-plan.service.js';
import { applyServiceVolumeAction, hasRetainedServiceVolumes, observeServiceVolumes, planServiceVolumes, retainedVolumeHostingBlock } from '../domain/services/service-volume.service.js';
import {
  generatedSecretBindingEvidence,
  immutableSecretConflict,
  liveHashesForSecret,
  recordDelegatedSecretBinding,
  recordAcceptedLiveSecretBinding,
  type DelegatedSecretInputRequirement,
} from '../domain/services/delegated-secret.service.js';
import { recordRuntimeRolloutRequirements } from '../domain/services/runtime-rollout.service.js';
import {
  applyGitHubActionsRelease,
  isGitHubActionsDeployAction,
  missingProviderSecretsMessage,
} from '../domain/services/ci-deploy.service.js';
import { applyManagedCiAction } from '../domain/services/managed-ci.service.js';
import { resolveDevOpsSelection, resolveGitHubActionsSelection } from '../domain/spec/devops-selection.js';
import { devOpsProviderRegistry } from '../domain/registry/devops.registry.js';
import {
  applyGitHubCollaboration,
  isGitHubCollaborationAction,
  shouldPlanGitHubCollaboration,
  resolveCollaborationRepository,
} from '../domain/services/repo-collaboration.service.js';
import {
  applyGitHubInfrastructure,
  applyGitHubDelegatedSecret,
  applyGitHubNativeSetting,
  resolveGitHubInfrastructureRepository,
  shouldPlanGitHubDelegatedSecrets,
  shouldPlanGitHubInfrastructure,
} from '../domain/services/github-infrastructure.service.js';
import { setupCustomDomain, teardownCustomDomain } from '../domain/services/domain.service.js';
import {
  DOMAIN_ADOPT_OPERATION,
  completeHostingDomainInventory,
  DOMAIN_DETACH_OPERATION,
  DOMAIN_RETARGET_OPERATION,
  desiredDomainServiceName,
  domainRetargetBindingSchema,
  observedDomainService,
} from '../domain/services/domain-attach-policy.js';
import {
  credentialFieldsFromSchema,
  connectionSetupDetails,
  type ConnectionGuidanceContext,
} from '../domain/services/connection-guidance.js';
import { githubPackagePullSetup } from '../adapters/providers/github/package-pull.js';
import { removeServiceBinding, serviceBindingFor } from '../domain/services/spec.service.js';
import { removeHostingEnvVars, syncHostingEnvVars } from '../domain/services/hosting-env.service.js';
import {
  applyStripeCatalogAction,
  applyStripeHostingEnvSync,
  applyStripeWebhookAction,
  resolveStripeIntegrationState,
  stripeIntegrationFingerprint,
} from '../domain/services/stripe-env.service.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Component } from '../domain/entities/component.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { hashEnvValue, type ObservedState } from '../domain/ports/observe.port.js';
import {
  parseHostingBindings,
  parseHostingServiceCreateRecovery,
} from '../domain/ports/hosting.port.js';
import type {
  HostingServiceDeleteOptions,
  HostingServiceDeleteScope,
  IProviderAdapter,
} from '../domain/ports/provider.port.js';
import { databaseTeardownVolumeProvider, providerRegistry } from '../domain/registry/provider.registry.js';
import { runEnvironmentTask } from '../domain/services/environment-task.service.js';
import {
  buildDatabaseAliasEnvVars,
  buildDatabaseEnvVarsFromComponent,
} from '../domain/services/database-env.js';
import { buildCacheEnvVarsFromComponent } from '../domain/services/cache-env.js';
import {
  parseUnresolvedCacheNetworkMutation,
  type CacheEngine,
} from '../domain/ports/cache.port.js';
import {
  parseUnresolvedDatabaseMutation,
  parseUnresolvedDatastoreMutation,
  type DatabaseType,
} from '../domain/ports/database.port.js';
import { applyEmailAction } from '../domain/services/email-apply.service.js';
import {
  emailIntegrationFingerprint,
  resolveEmailIntegrationState,
} from '../domain/services/email-plan.service.js';
import {
  applyNativeAutoDeploy,
  applyProviderNativeDeploySourceAction,
  currentNativeAutoDeployTarget,
  desiredNativeAutoDeploy,
  isNativeAutoDeployAction,
} from '../domain/services/provider-native-deploy-source.service.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { CommandContext } from './context.js';
import {
  hasExactPlanActionConfirmationAuthority,
  resolvePlanActionAuthority,
} from '../domain/plan/action-authority.js';
import { applyDatabaseResilienceAction } from './apply-database-resilience.js';
import { applyBackupPolicyAction } from './apply-backup-policy.js';
import { applyDataMigrationAction } from './apply-data-migration.js';
import { applyMaintenanceAction } from './apply-maintenance.js';
import { bindingIdentityFingerprint } from '../domain/services/binding-identity.js';
import { firstProviderSpecValidationFailure } from '../domain/services/provider-spec-validation.js';
import { findActiveDatastoreBindingConflict } from './active-datastore-binding.js';
import { findLocalProviderBoundaryUse } from './local-provider-boundary.js';
import { prepareHostingBindingTransition } from '../domain/services/hosting-binding-transition.js';

/**
 * The shared plan-apply pipeline: connection gating, TOCTOU re-observe,
 * the per-action handler chain, and the memoized one-pass bootstrap
 * converge. hv_apply, hv_deploy, and hv_rollback all execute plans
 * through here so converge semantics and audit shape stay identical.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function serviceDeleteTarget(action: PlanAction): { serviceId: string; scope: HostingServiceDeleteScope } | null {
  const metadata = asRecord(action.metadata);
  const providerScope = asRecord(metadata?.providerScope);
  const scope = stringField(metadata, 'deleteScope');
  const serviceId = stringField(metadata, 'externalId');
  const projectId = stringField(providerScope, 'projectId');
  const environmentId = stringField(providerScope, 'environmentId');
  if (!serviceId || !projectId) return null;
  if (scope === 'project') {
    return { serviceId, scope: { scope, projectId } };
  }
  if (scope === 'environment' && environmentId) {
    return { serviceId, scope: { scope, projectId, environmentId } };
  }
  return null;
}

function providerServiceDeleteScope(provider: string): 'environment' | 'project' | null {
  const boundary = providerRegistry.getMetadata(provider)?.lifecycle?.hosting?.teardownBoundary;
  if (!boundary) return null;
  return boundary === 'environment' ? 'environment' : 'project';
}

function stringArrayField(record: Record<string, unknown> | null, key: string): string[] {
  const value = record?.[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Preserve the exact identity returned after an uncertain provider mutation.
 * A failed provision normally needs both a concrete provider id and complete
 * durable scope. The sole exception is a strictly shaped unresolved-create
 * marker: it is retained without an external id only to block another create,
 * and can never authorize deletion.
 */
function retainFailedProvisionIdentity(params: {
  ctx: CommandContext;
  environment: Environment;
  provider: string;
  capability: 'database' | 'cache';
  component: Component;
  existing: Component | null;
}): boolean {
  const { ctx, environment, provider, capability, component, existing } = params;
  const externalId = typeof component.externalId === 'string'
    && component.externalId.trim().length > 0
    ? component.externalId
    : undefined;
  const newBindings = asRecord(component.bindings);
  const providerScope = asRecord(newBindings?.providerScope);
  const unresolvedCreate = !externalId
    ? parseUnresolvedDatastoreMutation(newBindings, capability)
    : null;
  const unresolvedNetworkCreate = capability === 'cache' && !externalId
    ? parseUnresolvedCacheNetworkMutation(newBindings)
    : null;
  if (unresolvedCreate && unresolvedNetworkCreate) {
    return false;
  }
  const unresolvedMutation = unresolvedCreate ?? unresolvedNetworkCreate;
  const requiredScopeKeys = providerRegistry.get(provider)
    ?.inspection?.selectors[capability]?.scopeKeys ?? [];
  const completeProviderScope = requiredScopeKeys.length > 0
    && providerScope
    && Object.entries(providerScope).every(([key, value]) => (
      key.trim().length > 0
      && typeof value === 'string'
      && value.trim().length > 0
    ))
    && requiredScopeKeys.every((key) => Boolean(stringField(providerScope, key)));
  const unresolvedScopeMatches = unresolvedMutation !== null
    && providerScope !== null
    && sortedRecordJson(providerScope) === sortedRecordJson(unresolvedMutation.providerScope);
  if (
    (!externalId && !unresolvedScopeMatches)
    || component.environmentId !== environment.id
    || stringField(newBindings, 'provider') !== provider
    || (externalId ? !completeProviderScope : !unresolvedScopeMatches)
  ) {
    return false;
  }

  const existingBindings = asRecord(existing?.bindings);
  const existingProvider = stringField(existingBindings, 'provider');
  const existingExternalId = existing?.externalId
    ?? stringField(existingBindings, 'instanceId')
    ?? stringField(existingBindings, 'serviceId');
  const existingProviderScope = asRecord(existingBindings?.providerScope);
  const isUncertainInPlaceCacheReconcile = capability === 'cache'
    && existingProvider === provider
    && Boolean(externalId)
    && existingExternalId === externalId
    && existingProviderScope !== null
    && providerScope !== null
    && sortedRecordJson(existingProviderScope) === sortedRecordJson(providerScope);
  const existingUnresolvedMutation = capability === 'cache' && !existingExternalId
    ? parseUnresolvedDatastoreMutation(existingBindings, 'cache')
      ?? parseUnresolvedCacheNetworkMutation(existingBindings)
    : null;
  const isUnresolvedInPlaceCacheRecovery = capability === 'cache'
    && existingProvider === provider
    && !existingExternalId
    && !externalId
    && existingUnresolvedMutation !== null
    && unresolvedMutation !== null
    && JSON.stringify(existingUnresolvedMutation) === JSON.stringify(unresolvedMutation)
    && existingProviderScope !== null
    && providerScope !== null
    && sortedRecordJson(existingProviderScope) === sortedRecordJson(providerScope);
  // A cache update is authorized only for the exact durable identity already
  // bound when the plan was created. Never let an adapter's failed response
  // retarget local state (and a future deletion) to another same-provider
  // cache or scope.
  if (capability === 'cache'
    && existingProvider === provider
    && !isUncertainInPlaceCacheReconcile
    && !isUnresolvedInPlaceCacheRecovery) {
    return false;
  }
  if (unresolvedMutation && existingProvider === provider && Boolean(existingExternalId)) {
    return false;
  }
  const bindingsToStore: Record<string, unknown> = existing && existingProvider && existingProvider !== provider
    ? {
        ...newBindings,
        providerScope: { ...providerScope },
        previousProvider: existingProvider,
        previousExternalId: existing.externalId ?? undefined,
        previousBindings: existing.bindings,
      }
    : {
        ...(existing?.bindings ?? {}),
        ...newBindings,
        providerScope: { ...providerScope },
      };
  delete bindingsToStore.provisioningIncomplete;
  delete bindingsToStore.reconciliationIncomplete;
  bindingsToStore[
    isUncertainInPlaceCacheReconcile
      ? 'reconciliationIncomplete'
      : 'provisioningIncomplete'
  ] = true;

  if (existing) {
    ctx.repos.components.update(existing.id, {
      bindings: bindingsToStore,
      externalId: externalId ?? null,
    });
  } else {
    ctx.repos.components.create({
      environmentId: environment.id,
      type: component.type,
      bindings: bindingsToStore,
      externalId: externalId ?? null,
    });
  }
  return true;
}

function blockedActionIdentity(
  action: PlanAction,
  expected: string
): ActionResult {
  return {
    success: false,
    status: 'blocked',
    message: `Action ${action.id} does not match its current mutation target`,
    error: `${expected} Re-run hv_plan to review one current action with an exact resource identity.`,
  };
}

/** Compatibility name for callers that supply only connection blockers. */
export type ConnectionBlock = PlanBlock;

function uniqueConnectionBlocks(blocks: ConnectionBlock[]): ConnectionBlock[] {
  const seen = new Set<string>();
  const output: ConnectionBlock[] = [];
  for (const block of classifyPlanBlocks(blocks).connections) {
    const key = `${block.provider}:${block.scope ?? ''}:${block.reason ?? ''}:${[...(block.requiredCredentialKeys ?? [])].sort().join(',')}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(block);
  }
  return output;
}

export function connectionProviders(blocks: ConnectionBlock[]): string[] {
  return Array.from(new Set(blocks.map((block) => block.provider))).sort();
}

export interface ConnectionLocalEnvInput {
  envKey: string;
  credentialKeys: string[];
  comment: string;
}

function requiredCredentialKeys(block: ConnectionBlock): string[] {
  if (block.requiredCredentialKeys) return block.requiredCredentialKeys;
  const metadata = providerRegistry.getMetadata(block.provider);
  return metadata
    ? credentialFieldsFromSchema(metadata.credentialsSchema, {
      exclude: metadata.credentials?.agentManagedKeys,
    })
      ?.filter((field) => field.required)
      .map((field) => field.name) ?? []
    : [];
}

/**
 * Select only dotenv inputs relevant to the exact missing credential roles.
 * A key Hypervibe takes on its local page gets no slot, unless the same
 * connection also needs a value only a file can supply: one file reference
 * then reads them all.
 */
export function connectionLocalEnvInputs(
  blocks: ConnectionBlock[]
): ConnectionLocalEnvInput[] {
  const byKey = new Map<string, ConnectionLocalEnvInput>();
  for (const block of uniqueConnectionBlocks(blocks)) {
    const required = new Set(requiredCredentialKeys(block));
    if (required.size === 0) continue;
    for (const provider of providerRegistry.connectionProviders(block.provider)) {
      const inputs = (providerRegistry.getMetadata(provider)?.credentials?.localEnvInputs ?? [])
        .filter((input) => input.credentialKeys.some((key) => required.has(key)));
      if (inputs.every((input) => input.connectPage)) continue;
      for (const input of inputs) {
        if (!byKey.has(input.envKey)) {
          byKey.set(input.envKey, {
            envKey: input.envKey,
            credentialKeys: [...input.credentialKeys],
            comment: input.comment,
          });
        }
      }
    }
  }
  return [...byKey.values()].sort((left, right) => left.envKey.localeCompare(right.envKey));
}

/** Every connection key Hypervibe takes on its local page instead of a `.env` slot. */
export function connectPageEnvKeys(): string[] {
  return [...new Set(providerRegistry.all().flatMap((provider) =>
    (provider.metadata.credentials?.localEnvInputs ?? []).filter((input) => input.connectPage).map((input) => input.envKey)))].sort();
}

function providerConnectionSetup(
  block: ConnectionBlock,
  options: { project?: string; gitRemoteUrl?: string } = {}
) {
  const keys = requiredCredentialKeys(block);
  const repository = block.scope
    ?? (block.provider === 'github' ? parseGitHubRepoFromRemote(options.gitRemoteUrl) ?? undefined : undefined);
  // With only GitHub's package key missing, the command names the saved connection that receives it.
  const scope = block.provider === 'github' && keys.length === 1 && keys[0] === 'packageReadToken'
    ? githubPackagePullSetup(repository).scope : repository;
  const details = connectionSetupDetails(block.provider, {
    scope,
    project: options.project,
    requiredCredentialKeys: keys,
  });
  const localEnvInputs = connectionLocalEnvInputs([block]);
  return {
    ...details,
    ...(localEnvInputs.length > 0 ? { localEnvInputs } : {}),
  };
}

export function connectionRecoveryHint(
  blocks: ConnectionBlock[],
  options: { after?: string; project?: string; gitRemoteUrl?: string } = {}
): string {
  const uniqueBlocks = uniqueConnectionBlocks(blocks);
  const providers = connectionProviders(uniqueBlocks).join(', ');
  const setup = uniqueBlocks.map((block) => providerConnectionSetup(block, options));
  const setupPages = setup
    .filter((entry) => entry.recommendedSetupUrl)
    .map((entry) => `${entry.provider}: ${entry.recommendedSetupUrl}`)
    .join('; ');
  const commands = setup.map((entry) => entry.credentialExample).join('; ');
  const packageRoles = uniqueBlocks.filter(block => block.provider === 'github')
    .map(requiredCredentialKeys).find(keys => keys.includes('packageReadToken'));
  const packageReadHint = !packageRoles ? '' : packageRoles.includes('apiToken')
    ? ' After the GitHub sign-in, Railway also needs one pasted GitHub key (read:packages) to pull the app\'s private image; connectionSetup shows how.'
    : ' Railway needs one pasted GitHub key (read:packages) to pull the app\'s private image; add it to the saved GitHub connection.';
  const after = options.after ? ` ${options.after}` : '';
  // A browser sign-in has nothing to save or paste.
  const pasted = commands.includes('credentialsRef=');
  return `This task needs provider access that is not connected on this Mac (${providers}).${setupPages ? ` Recommended credential page(s): ${setupPages}.` : ''} ${pasted ? 'Save the credential outside chat in an exported environment variable, a gitignored dotenv file, or a local JSON file, then use' : 'Use'} the exact connection command shown in connectionSetup: ${commands}.${packageReadHint}${pasted ? ' Replace /absolute/path with the real local path.' : ''} Do not call this an abstract "Hypervibe credential flow"; show these concrete links and commands. If the credential is not controlled by this user, prepare a value-free handoff naming the provider, scope, and blocked task. Do not bypass Hypervibe with provider CLIs or rerun plan/apply/deploy before the connection verifies.${after}`;
}

export function connectionRecoveryDetails(
  blocks: ConnectionBlock[],
  options: { project?: string; gitRemoteUrl?: string } = {}
): {
  connectionSetup: ReturnType<typeof providerConnectionSetup>[];
} {
  return {
    connectionSetup: uniqueConnectionBlocks(blocks)
      .map((block) => providerConnectionSetup(block, options)),
  };
}


export function planBlockRecovery(
  blocked: PlanBlock[],
  options: { project?: string; gitRemoteUrl?: string; connectionAfter: string; connectionNext: string[] }
) {
  const { connections, prerequisites } = classifyPlanBlocks(blocked);
  const reasons = prerequisites.map(block => block.reason).filter(Boolean).join(' ');
  const prerequisiteHint = prerequisites.length
    ? `Prerequisites are incomplete. ${reasons} Resolve the reported gaps, then run hv_plan to review a fresh plan before applying or deploying.`
    : '';
  const connectionHint = connections.length
    ? connectionRecoveryHint(connections, { ...options, after: prerequisites.length ? undefined : options.connectionAfter })
    : '';
  return {
    code: prerequisites.length ? 'VALIDATION' as const : 'MISSING_CONNECTION' as const,
    message: prerequisites.length
      ? `Prerequisites block this operation. ${reasons}`
      : `Missing verified connections: ${connectionProviders(connections).join(', ')}.`,
    details: {
      blocked,
      ...(connections.length ? connectionRecoveryDetails(connections, options) : {}),
    },
    hint: [prerequisiteHint, connectionHint].filter(Boolean).join(' '),
    ...(prerequisites.length ? { agentInstruction: { action: 'stop_and_report' as const,
      message: 'Stop here. Report the prerequisite blockers and resolve them before reviewing a fresh plan. Do not apply or deploy this blocked plan.' } } : {}),
    next: prerequisites.length
      ? [...(connections.length ? ['hv_connections'] : []), 'hv_plan']
      : options.connectionNext,
  };
}

export function syncProjectGitRemoteUrl(ctx: CommandContext, project: Project, spec: ProjectSpec): Project {
  const gitRemoteUrl = spec.gitRemoteUrl?.trim();
  if (!gitRemoteUrl || gitRemoteUrl === project.gitRemoteUrl) {
    return project;
  }
  return ctx.repos.projects.update(project.id, { gitRemoteUrl }) ?? { ...project, gitRemoteUrl };
}

function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function bootstrapGeneralError(summary: Record<string, unknown>): string {
  const messages = [
    stringField(summary, 'error'),
    stringField(summary, 'sendgridApiKeySyncError'),
    stringField(summary, 'sendgridDnsError'),
    stringField(summary, 'customDomainError'),
    stringField(summary, 'domainDnsError'),
  ].filter((message): message is string => Boolean(message));

  return Array.from(new Set(messages)).join('; ') || 'bootstrap failed';
}

function bootstrapDomainError(summary: Record<string, unknown>): string | undefined {
  const messages: string[] = [];
  if (booleanField(summary, 'customDomainAttached') === false || stringField(summary, 'customDomainError')) {
    messages.push(stringField(summary, 'customDomainError') ?? 'Custom domain was not attached by the hosting provider.');
  }
  if (booleanField(summary, 'domainDnsConfigured') === false || stringField(summary, 'domainDnsError')) {
    messages.push(stringField(summary, 'domainDnsError') ?? 'Domain DNS was not configured.');
  }
  return messages.length > 0 ? Array.from(new Set(messages)).join('; ') : undefined;
}

function bootstrapSuccessData(summary: Record<string, unknown>): Record<string, unknown> | undefined {
  if (booleanField(summary, 'appDeploymentPending') !== true) {
    return undefined;
  }
  const data: Record<string, unknown> = {
    appDeploymentPending: true,
    ...(booleanField(summary, 'deploymentDeferralRequested') === true
      ? { deploymentDeferred: true }
      : {}),
    ...(booleanField(summary, 'runtimeRolloutRequired') === true
      ? { runtimeRolloutRequired: true }
      : {}),
  };
  for (const key of ['deploymentMode', 'appDeployment', 'deploySource', 'rolloutBaselines'] as const) {
    if (summary[key] !== undefined) {
      data[key] = summary[key];
    }
  }
  return data;
}

export function splitActionScopedConnectionBlocks(
  blocked: ConnectionBlock[],
  actions: PlanAction[],
  context: ConnectionGuidanceContext = {}
): {
  hardBlocked: ConnectionBlock[];
  actionScopedBlocked: ConnectionBlock[];
} {
  const hasIndependentPendingAction = actions.some((action) =>
    action.type !== 'noop'
    && action.resource.kind !== 'domain'
    && !isCloudflareDomainRegistrationAction(action)
  );
  const actionScopedBlocked = blocked.filter((entry) =>
    entry.category !== 'prerequisite' && entry.policy === 'action-scoped-if-independent-actions'
    && (entry.actionIds?.some((id) => actions.some((action) => action.id === id && action.type !== 'noop')) ?? hasIndependentPendingAction)
  );
  const ciCredentialBlocks = actions.flatMap((action) => {
    const missing = Array.isArray(action.metadata?.missingProviderSecrets)
      ? action.metadata.missingProviderSecrets.filter((value): value is string => typeof value === 'string')
      : [];
    if (
      missing.length === 0
      || !isGitHubActionsDeployAction(action)
      || action.metadata?.workflowPublicationRequired === true
    ) {
      return [];
    }
    const registry = missing.filter(name => name.startsWith('IMAGE_REGISTRY_'));
    const providerSecrets = missing.filter(name => !name.startsWith('IMAGE_REGISTRY_'));
    const provider = String(action.metadata?.provider ?? action.resource.provider);
    const repository = typeof action.metadata?.repository === 'string'
      ? action.metadata.repository : parseGitHubRepoFromRemote(context.repositoryUrl) ?? context.scope;
    const blocks: ConnectionBlock[] = [];
    if (registry.length) blocks.push({
      provider: 'github', ...(repository ? { scope: repository } : {}),
      requiredCredentialKeys: githubPackagePullSetup(repository).requiredCredentialKeys,
      reason: missingProviderSecretsMessage(provider, registry, { project: context.project, scope: repository }),
    });
    if (providerSecrets.length) blocks.push({
      provider,
      reason: `GitHub Actions deploy ${action.resource.name} is missing provider secrets (${providerSecrets.join(', ')}). Connect and verify ${provider} before relying on push-to-deploy.`,
    });
    return blocks;
  });
  return {
    hardBlocked: blocked.filter((entry) => entry.category === 'prerequisite' || entry.policy !== 'action-scoped-if-independent-actions'),
    actionScopedBlocked: [...actionScopedBlocked, ...ciCredentialBlocks],
  };
}

export function actionScopedBlocksRequiringConnectBeforeApply(
  actionScopedBlocked: ConnectionBlock[]
): ConnectionBlock[] {
  return actionScopedBlocked.filter((entry) => entry.policy !== 'action-scoped-if-independent-actions');
}

export function actionScopedBlocksAllowedDuringApply(
  actionScopedBlocked: ConnectionBlock[]
): ConnectionBlock[] {
  return actionScopedBlocked.filter((entry) => entry.policy === 'action-scoped-if-independent-actions');
}

export function bootstrapActionResultFromSummary(
  action: Pick<PlanAction, 'id' | 'resource'>,
  result: { success: boolean; summary: Record<string, unknown> }
): ActionResult {
  const actionError = action.resource.kind === 'domain'
    ? bootstrapDomainError(result.summary)
    : undefined;

  if (!actionError && result.success) {
    const data = bootstrapSuccessData(result.summary);
    return {
      success: true,
      message: `Converged (${action.id})`,
      ...(data ? { data } : {}),
    };
  }

  const error = actionError ?? bootstrapGeneralError(result.summary);
  return {
    success: false,
    message: `Apply failed while converging ${action.id}`,
    error,
    data: result.summary,
  };
}


export type PlanApplyOutcome =
  | {
    kind: 'invalid_spec';
    message: string;
    hint: string;
    details: Record<string, unknown>;
  }
  | { kind: 'plan_not_found'; error: string }
  | { kind: 'env_missing'; envName: string }
  | { kind: 'input_required'; envName: string; requirements: DelegatedSecretInputRequirement[] }
  | { kind: 'blocked'; applyBlocked: ConnectionBlock[]; reviewPlanId?: string }
  | {
    kind: 'executed';
    envName: string;
    result: ConvergeResult;
    bootstrapSummary?: Record<string, unknown>;
    actionScopedWarnings: string[];
  };

async function executeRepositoryPlanApply(
  ctx: CommandContext,
  params: {
    project: Project;
    spec: ProjectSpec;
    specRevision: number;
    planId: string;
    confirmActions: string[];
    envName: string;
    actions: PlanAction[];
    delegatedSecretValues?: Record<string, string>;
  }
): Promise<PlanApplyOutcome> {
  const projectForApply = syncProjectGitRemoteUrl(ctx, params.project, params.spec);
  const planService = new PlanService();
  const blocked = planService.projectPreflight(projectForApply, params.spec, params.envName);
  const { hardBlocked, actionScopedBlocked } = splitActionScopedConnectionBlocks(blocked, params.actions, {
    project: projectForApply.name, repositoryUrl: projectForApply.gitRemoteUrl,
  });
  const applyBlocked = [
    ...hardBlocked,
    ...actionScopedBlocksRequiringConnectBeforeApply(actionScopedBlocked),
  ];
  if (applyBlocked.length > 0) return { kind: 'blocked', applyBlocked };

  const expectedRepository = resolveGitHubInfrastructureRepository(projectForApply, params.spec);
  const handler = async (action: PlanAction): Promise<ActionResult> => {
    const authority = resolvePlanActionAuthority(action);
    if (!authority) {
      return {
        success: false,
        status: 'blocked',
        message: `Action ${action.id} has no valid mutation authority`,
        error: 'Re-run hv_plan.',
      };
    }
    const actionRepository = authority.capability === 'github.collaboration.sync'
      ? resolveCollaborationRepository(projectForApply, params.spec) : expectedRepository;
    if (
      action.resource.name !== actionRepository
      && authority.capability !== 'github.delegated-secret.sync'
    ) {
      return blockedActionIdentity(
        action,
        `Reviewed repository is ${action.resource.name}; desired state currently targets ${actionRepository ?? 'no repository'}.`
      );
    }
    switch (authority.capability) {
      case 'github.infrastructure.sync':
        return applyGitHubInfrastructure({ action });
      case 'github.collaboration.sync':
        return applyGitHubCollaboration({
          project: projectForApply,
          spec: params.spec,
          environmentName: params.envName,
          action,
        });
      case 'github.setting.sync':
        return applyGitHubNativeSetting({ action });
      case 'github.delegated-secret.sync':
        if (stringField(asRecord(action.metadata), 'repository') !== expectedRepository) {
          return blockedActionIdentity(
            action,
            `The reviewed secret destination must be ${expectedRepository ?? 'a configured GitHub repository'}.`
          );
        }
        return applyGitHubDelegatedSecret({
          project: projectForApply,
          spec: params.spec,
          environmentName: params.envName,
          action,
          value: params.delegatedSecretValues?.[action.resource.name],
        });
      default:
        return {
          success: false,
          status: 'blocked',
          message: `Action ${action.id} is not valid for a repository-only plan`,
          error: 'Re-run hv_plan.',
        };
    }
  };

  const result = await new ConvergeExecutor().execute({
    planRunId: params.planId,
    confirmActions: params.confirmActions,
    currentSpecRevision: params.specRevision,
    handler,
  });
  return {
    kind: 'executed',
    envName: params.envName,
    result,
    actionScopedWarnings: actionScopedBlocksAllowedDuringApply(actionScopedBlocked).map((entry) => entry.reason ?? ''),
  };
}

export async function executePlanApply(ctx: CommandContext, params: {
  project: Project;
  spec: ProjectSpec;
  specRevision: number;
  planId: string;
  confirmActions: string[];
  useBrowserApproval?: boolean;
  /** Poll web services' healthCheckPath over HTTP during the bootstrap pass (hv_deploy). */
  verifyHttpHealth?: boolean;
  /**
   * Run the bootstrap converge pass even when every action is a noop —
   * hv_deploy's contract is "deploy current code now", not "converge drift".
   */
  alwaysRunBootstrap?: boolean;
}): Promise<PlanApplyOutcome> {
  const { project, spec, planId } = params;
  // Loading a plan is read-only. Inspect its scope before admitting isolated
  // operations on existing credentials or retained execution recovery.
  const planService = new PlanService();

  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(planId);
  // Validate only the plan's environment; credential plans span environments.
  const validationEnvironment = 'error' in loaded || (loaded.document.scope ?? 'full') === 'credentials'
    ? undefined : loaded.document.environmentName;
  const providerValidation = firstProviderSpecValidationFailure(spec, validationEnvironment);
  const invalidSpec = providerValidation ? { kind: 'invalid_spec' as const, message: providerValidation.message,
    hint: providerValidation.hint, details: providerValidation.details } : undefined;
  if ('error' in loaded) {
    return invalidSpec ?? { kind: 'plan_not_found', error: loaded.error };
  }
  if (params.useBrowserApproval) {
    const confirmed = browserApprovedRunActions(loaded.run, project.id);
    if (!confirmed) return { kind: 'blocked', ...(loaded.run.projectId === project.id && { reviewPlanId: planId }), applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'This exact saved plan still needs browser approval. Open the review before applying it.' }] };
    params = { ...params, confirmActions: confirmed };
  }
  // Older persisted plans may put GitHub secret writes before reviewed file
  // publication. Require the prerequisite before any effects, including when
  // publication was moved to the end for confirmation.
  const githubPublication = loaded.document.actions.find(action =>
    action.type !== 'noop' && resolvePlanActionAuthority(action)?.capability === 'github.infrastructure.sync');
  if (githubPublication && loaded.document.actions.some(action =>
    action.type !== 'noop'
    && resolvePlanActionAuthority(action)?.capability === 'github.delegated-secret.sync'
    && !action.dependsOn?.includes(githubPublication.id))) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'github',
      reason: 'This plan must publish and verify the reviewed GitHub workflows before changing their keys. Run hv_plan again.' }] };
  }
  const envName = loaded.document.environmentName;
  const planScope = loaded.document.scope ?? 'full';
  if (planScope === 'native-commit-release') {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'Use hv_deploy for this release. It verifies the current branch and observes any earlier deployment before starting another.' }] };
  }
  const repositoryChanges = loaded.document.actions.some(action => action.type !== 'noop' && !action.metadata?.backupEnvironment && !isGitHubCollaborationAction(action)
    && (action.resource.kind === 'repo' || action.resource.kind === 'secret' && action.resource.provider === 'github' || isRepositoryVariableAction(action)));
  if (repositoryChanges) {
    const canonical = repositoryEnvironment(spec);
    const issue = repositoryOwnershipIssue(spec, ctx.repos.environments.findByProjectId(project.id), planScope === 'credentials' ? canonical : envName);
    if (issue || planScope !== 'credentials' && envName !== canonical) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: issue ?? 'This plan targets a different repository owner. Review the repository settings and plan again.' }] };
    }
  }
  if (planScope === 'recaptcha' || planScope === 'recaptcha-install') {
    if (invalidSpec) return invalidSpec;
    if (params.alwaysRunBootstrap) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'google-recaptcha',
      reason: 'Use hv_apply to apply the exact Google reCAPTCHA review.' }] };
    const { applyRecaptcha } = await import('./recaptcha.js');
    const result = await applyRecaptcha(ctx, { project, spec, specRevision: params.specRevision, environmentName: envName }, planId, params.confirmActions);
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'turnstile' || planScope === 'turnstile-install') {
    if (invalidSpec) return invalidSpec;
    if (params.alwaysRunBootstrap) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'cloudflare-turnstile',
      reason: 'Use hv_apply to apply the exact Cloudflare Turnstile review.' }] };
    const { applyTurnstile } = await import('./turnstile.js');
    const result = await applyTurnstile(ctx, { project, spec, specRevision: params.specRevision, environmentName: envName }, planId, params.confirmActions);
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'spend') {
    const action = billingReadAction.safeParse(loaded.document.actions[0]);
    const cloud = cloudEngineFor(spec, envName);
    if (!cloud?.applySpend || !action.success || cloud.id !== action.data.resource.provider || loaded.run.projectId !== project.id || loaded.run.environmentId !== action.data.metadata.environmentId
      || envName !== action.data.resource.name) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: cloud?.id ?? 'cloud', reason: 'The billing query does not belong to this project and environment.' }] };
    return cloud.applySpend(ctx, { project, spec, specRevision: params.specRevision, environmentName: envName, planId, confirmActions: params.confirmActions ?? [] }, action.data.metadata);
  }
  if (planScope === 'test-inbound-retirement') {
    if (invalidSpec) return invalidSpec;
    const { applyTestInboundRetirement } = await import('./test-inbound-retirement.js');
    const result = await applyTestInboundRetirement(ctx, { ...params, environmentName: envName, confirmActions: params.confirmActions ?? [] });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'test-inbound-email') {
    if (invalidSpec) return invalidSpec;
    const result = await applyTestInbound(ctx, { ...params, environmentName: envName, confirmActions: params.confirmActions ?? [] });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  // A moved address is decided from the copy teammates share. Bring this computer's copy up to date before any step reads it.
  const movedDnsSource = planScope === 'dns-engine' && loaded.document.dns?.source?.kind === 'domain-handoff'
    ? handoffReviewSchema.safeParse(loaded.document.dns.source.review).data?.targetEnvironment : undefined;
  const movedTarget = movedDnsSource ?? envName;
  for (const environmentName of new Set([envName, movedTarget])) {
    const shared = await syncMovedDomainRecord(ctx, { project, spec, environmentName });
    if (shared.blocked) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: shared.blocked }] };
  }
  if (planScope === 'domain-handoff') {
    if (invalidSpec) return invalidSpec;
    const result = await applyDomainHandoff(ctx, { ...params, environmentName: envName });
    const unpublished = await publishMovedDomainRecord(ctx, { project, spec, environmentName: envName });
    return { kind: 'executed', envName, result, actionScopedWarnings: unpublished ? [unpublished] : [] };
  }
  if (planScope !== 'dns-engine' || loaded.document.dns?.source?.kind !== 'domain-handoff') {
    const handoff = domainHandoffBlocker(spec, envName, ctx.repos.environments.findByProjectAndName(project.id, envName),
      (loaded.document.engine as { teardown?: boolean } | undefined)?.teardown);
    if (handoff) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: handoff }] };
  }
  if (planScope === 'bucket-backups') {
    if (invalidSpec) return invalidSpec;
    const engine = cloudEngineFor(spec, envName);
    const descriptor = anyBucketBackupDescriptorSchema.safeParse((loaded.document.engine as { bucketBackup?: unknown })?.bucketBackup);
    if (!engine || !descriptor.success || descriptor.data.provider !== engine.id || loaded.run.projectId !== project.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'The saved bucket backup plan belongs to a different project or cloud. Plan the selected environment’s backups again.' }] };
    }
    const result = await engine.applyBucketBackups(ctx, { project, spec, specRevision: params.specRevision, planId,
      confirmActions: params.confirmActions ?? [] });
    return result.kind === 'blocked'
      ? { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: engine.id, reason: result.reason }] }
      : { kind: result.kind, envName: result.envName, result: result.result, actionScopedWarnings: result.warnings ?? [] };
  }
  if (planScope === 'dns-engine') {
    if (invalidSpec) return invalidSpec;
    const outcome = await applyDnsPlan(ctx, { project, spec, specRevision: params.specRevision,
      planId, confirmActions: params.confirmActions ?? [] });
    if (outcome.kind === 'blocked') return { kind: 'blocked', reviewPlanId: outcome.reviewPlanId,
      applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: outcome.reason }] };
    const unpublished = movedDnsSource ? await publishMovedDomainRecord(ctx, { project, spec, environmentName: movedDnsSource }) : undefined;
    return { ...outcome, actionScopedWarnings: unpublished ? [unpublished] : [] };
  }
  if (planScope === 'infrastructure-engine' || planScope === 'domain-registration' || planScope === 'project-engine-state') {
    if (invalidSpec) return invalidSpec;
    const engineOutcome = await applyInfrastructureEngine(ctx, { project, spec, specRevision: params.specRevision,
      planId, confirmActions: params.confirmActions });
    return engineOutcome.kind === 'blocked'
      ? { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'gcp', reason: engineOutcome.reason }] }
      : { kind: engineOutcome.kind, envName: engineOutcome.envName, result: engineOutcome.result, actionScopedWarnings: engineOutcome.warnings ?? [] };
  }
  const secretsOnly = planScope === 'secrets';
  const retainedCleanupOnly = planScope === 'retained-cleanup';
  const backupProvisioningOnly = planScope === 'backup-provisioning';
  const ciCredentialsOnly = planScope === 'managed-ci-credentials';
  const managedCiBindingsOnly = planScope === 'managed-ci-bindings' || planScope === 'hosting-bindings';
  const workflowPublicationOnly = planScope === 'managed-ci-publication' || planScope === 'backup-program-publication';
  const projectForPreflight = spec.gitRemoteUrl
    ? { ...project, gitRemoteUrl: spec.gitRemoteUrl }
    : project;
  const recordedEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  const pauseAutoDeploy = planScope === 'pause-autodeploy';
  if (pauseAutoDeploy || loaded.document.actions.some(isNativeAutoDeployAction)) {
    const desired = spec.environments[envName];
    const block = (reason: string): PlanApplyOutcome => ({ kind: 'blocked',
      applyBlocked: [{ category: 'prerequisite', provider: desired?.hosting.provider ?? 'hypervibe', reason }] });
    if (!recordedEnvironment || !desired || !Object.keys(desired.services).length || params.alwaysRunBootstrap
      || loaded.run.projectId !== project.id || loaded.run.environmentId !== recordedEnvironment.id
      || desiredNativeAutoDeploy(desired, pauseAutoDeploy) === undefined
      || !providerRegistry.getMetadata(desired.hosting.provider)?.orchestration?.nativeBranchDeploy?.environmentAutoDeploy) {
      return block('Automatic deployment changes require the reviewed project, environment and provider-native branch source.');
    }
    const expectedSource = planService.expectedDeploySource(projectForPreflight, envName, desired);
    if (!expectedSource || (Array.isArray(loaded.document.reviewBlockers) && loaded.document.reviewBlockers.length)
      || loaded.document.actions.some(action => resolvePlanActionAuthority(action)?.capability !== 'hosting.auto-deploy.set'
        || !currentNativeAutoDeployTarget(action, recordedEnvironment, desired, expectedSource, pauseAutoDeploy))) {
      return block('The saved plan has an unresolved trigger or its target changed. Run hv_plan again before changing automatic deployment.');
    }
    const connections = planService.providerPreflight([desired.hosting.provider]);
    if (connections.length) return { kind: 'blocked', applyBlocked: connections };
    const { observed } = await planService.observeEnvironment(projectForPreflight, recordedEnvironment, desired, { hostingOnly: true });
    const fresh = planService.nativeDeploySourcePlan(projectForPreflight, envName, recordedEnvironment, desired, observed, pauseAutoDeploy);
    const reviewed = new Set(loaded.document.actions.map(action => action.id));
    for (const action of fresh.actions) {
      if (!action.verified || action.metadata?.blockedReason) return block(action.reason);
      if (!reviewed.has(action.id)) return block('Another service now needs a trigger change. Run hv_plan to review the current targets.');
    }
    const result = await executor.execute({ planRunId: planId, confirmActions: params.confirmActions, currentSpecRevision: params.specRevision,
      handler: async action => {
        const current = ctx.repos.environments.findByProjectAndName(project.id, envName);
        if (!current || current.id !== loaded.run.environmentId) return { success: false, status: 'blocked', message: 'The reviewed environment binding changed.' };
        return applyNativeAutoDeploy({ project: projectForPreflight, environment: current, environmentSpec: desired,
          expectedSource: planService.expectedDeploySource(projectForPreflight, envName, desired), action, pause: pauseAutoDeploy });
      } });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  const reviewedNamespace = loaded.document.actions.find(action =>
    action.metadata?.operation === HOSTING_ENVIRONMENT_ENSURE_OPERATION && action.metadata.reviewedProjectBinding !== undefined);
  const environment = reviewedNamespace
    ? reviewedHostingEnvironment(project, recordedEnvironment, reviewedNamespace, planService) : recordedEnvironment;
  if (reviewedNamespace && (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id)) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: reviewedNamespace.resource.provider,
      reason: 'The shared project binding changed after the environment was reviewed. Run hv_plan again.' }] };
  }
  try {
    const pendingVariables = pendingRepositoryVariableEnvironment(project.id);
    if (pendingVariables && (planScope !== 'full' || envName !== pendingVariables
      || !loaded.document.actions.some(action => action.type !== 'noop')
      || !loaded.document.actions.every(isRepositoryVariableAction))) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Reconcile the pending repository-variable write in its canonical full plan before other mutations.' }] };
    }
  } catch { return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
    reason: 'Retained repository-variable ownership is malformed or ambiguous; no new mutation is authorized.' }] }; }
  const bootstrapAction = loaded.document.actions[0];
  const observationOrCleanup = planScope === 'database-bootstrap' && environment
    && loaded.run.projectId === project.id && loaded.run.environmentId === environment.id
    && loaded.document.actions.length === 1 && bootstrapAction
    && ctx.repos.components.findByEnvironmentId(environment.id).some(component =>
      component.id === bootstrapAction.metadata?.componentId
      && matchesDatabaseBootstrapObservationOrCleanup(component.bindings, bootstrapAction));
  if (invalidSpec && !observationOrCleanup && planScope !== 'repository' && planScope !== 'credentials') return invalidSpec;
  // These exceptions depend on the validated persisted scope and, for retained
  // tasks, its exact acknowledged execution. User-supplied scope labels cannot
  // authorize infrastructure through the credential/recovery executor.
  if (isEngineManaged(spec.environments[envName]) && planScope !== 'repository' && planScope !== 'credentials' && !observationOrCleanup) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'cloudrun',
      reason: 'Cloud Run infrastructure requires an OpenTofu plan. Run hv_plan again before applying this older plan.' }] };
  }
  if (loaded.document.inputRequired?.length) {
    return { kind: 'input_required', envName, requirements: loaded.document.inputRequired };
  }
  const pendingDatabaseAliases = environment ? ctx.repos.components.findByEnvironmentId(environment.id)
    .some(component => component.bindings.credentialAliasRepair !== undefined) : false;
  if (pendingDatabaseAliases && planScope !== 'database-credential-aliases') {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'A database reference repair needs readback verification. Recover its isolated plan before other mutations.' }] };
  }
  const initializationEnvironments = planScope === 'credentials'
    ? ctx.repos.environments.findByProjectId(project.id) : environment ? [environment] : [];
  if (planScope !== 'database-bootstrap' && initializationEnvironments.some(candidate =>
    ctx.repos.components.findByEnvironmentId(candidate.id).some(component => hasPendingDatabaseBootstrap(component.bindings)))) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'Private database bootstrap has a retained attempt. Recover its isolated stage before other mutations.' }] };
  }
  if (planScope !== 'database-initialization' && initializationEnvironments.some(candidate =>
    ctx.repos.components.findByEnvironmentId(candidate.id).some(component => hasPendingDatabaseInitialization(component.bindings)))) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'Database initialization needs exact readback verification. Recover its isolated stage before other mutations.' }] };
  }
  if (planScope === 'credentials') {
    if (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id || params.alwaysRunBootstrap) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'Credential plans require the exact existing environment and cannot bootstrap.' }] };
    const result = await applyCredentialLifecycle(ctx, { project: projectForPreflight, spec, specRevision: params.specRevision, planId, confirmActions: params.confirmActions });
    return { kind: 'executed', envName, result, actionScopedWarnings: ['Use the managed rollout, then status/health. Configuration, authentication, deployment and application operation are separate outcomes. Revocation remains pending.'] };
  }
  const pendingCredential = pendingCredentialUpdate(project.id);
  if (pendingCredential) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: `Recover credential plan ${pendingCredential} before other lifecycle mutations.` }] };

  const repositoryVariablesOnly = planScope === 'full'
    && loaded.document.actions.every(isRepositoryVariableAction)
    && (loaded.document.actions.length > 0 || spec.devops?.ci?.repositoryVariables !== undefined)
    && envName === repositoryVariablesEnvironment(spec);
  if (repositoryVariablesOnly) {
    if (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id || params.alwaysRunBootstrap) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Repository variables require the exact isolated plan and cannot bootstrap a deployment.' }] };
    }
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision,
      confirmActions: params.confirmActions, handler: action => applyRepositoryVariable({ project: projectForPreflight,
        spec, environmentName: envName, action }) });
    return { kind: 'executed', envName, result, actionScopedWarnings: ['Repository-variable readback does not prove a workflow ran.'] };
  }
  const rawEnvironmentSpec = spec.environments[envName];
  const envSpec = rawEnvironmentSpec && planScope === 'backup-provisioning'
    ? withBackupStorageDefaults(rawEnvironmentSpec) : rawEnvironmentSpec;
  if (planScope === 'repository' || !envSpec) {
    if (planScope === 'repository' && (params.alwaysRunBootstrap || loaded.run.projectId !== project.id
      || !environment || loaded.run.environmentId !== environment.id
      || !(shouldPlanGitHubInfrastructure(spec, envName) || shouldPlanGitHubCollaboration(spec, envName)))) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'github',
        reason: 'Repository changes require a saved plan for this project and its canonical GitHub environment.' }] };
    }
    if (planScope === 'repository' && Array.isArray(loaded.document.reviewBlockers) && loaded.document.reviewBlockers.length) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'github',
        reason: 'Resolve the blockers in the saved repository review and run hv_plan scope="repository" again.' }] };
    }
    if (secretsOnly) return { kind: 'env_missing', envName };
    return shouldPlanGitHubInfrastructure(spec, envName)
      || shouldPlanGitHubCollaboration(spec, envName)
      || shouldPlanGitHubDelegatedSecrets(spec, envName)
      ? executeRepositoryPlanApply(ctx, {
          project,
          spec,
          specRevision: params.specRevision,
          planId,
          confirmActions: params.confirmActions,
          envName,
          actions: loaded.document.actions,
          delegatedSecretValues: loaded.document.overrides?.delegatedSecretVarsEncrypted
            ? getSecretStore().decryptObject<Record<string, string>>(
                loaded.document.overrides.delegatedSecretVarsEncrypted
              )
            : undefined,
        })
      : { kind: 'env_missing', envName };
  }

  if (planScope === 'migration-source-version') {
    const reviewed = migrationVersionActionSchema.safeParse(loaded.document.actions[0]);
    if (!reviewed.success || !environment || params.alwaysRunBootstrap || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'railway', reason: 'The saved private version check belongs to a different environment or workflow.' }] };
    }
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
      handler: action => applyMigrationSourceVersion(ctx, { project, spec, source: environment, targetName: reviewed.data.metadata.targetEnvironment }, planId, action) });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'database-bootstrap') {
    const reviewedAction = databaseBootstrapActionSchema.safeParse(loaded.document.actions[0]);
    if (loaded.document.databaseBootstrapReady !== true || !environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id
      || loaded.document.actions.length !== 1 || !reviewedAction.success || params.alwaysRunBootstrap) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Database bootstrap requires one exact action and the existing environment; it cannot deploy applications.' }] };
    }
    const blocked = planService.providerPreflight([reviewedAction.data.metadata.hostingProvider]);
    if (blocked.length) return { kind: 'blocked', applyBlocked: blocked };
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision,
      confirmActions: params.confirmActions, handler: action =>
        resolvePlanActionAuthority(action)?.capability === 'database.bootstrap'
          ? applyDatabaseBootstrap({ project: projectForPreflight, spec: envSpec, environmentName: envName,
            action, confirmed: new Set(params.confirmActions), encrypted: loaded.document.overrides?.databaseBootstrapEncrypted })
          : Promise.resolve({ success: false, status: 'blocked' as const, message: 'Only the exact reviewed database bootstrap action is authorized.' }) });
    return { kind: 'executed', envName, result, actionScopedWarnings: [
      'Private task authentication and schema bootstrap do not prove running application readiness. Future backups, restore verification and managed deployment remain separate.' ] };
  }
  if (planScope === 'database-initialization') {
    if (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id
      || loaded.document.actions.length !== 1 || params.alwaysRunBootstrap) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Initialization requires its exact ready plan and existing environment; it cannot bootstrap applications.' }] };
    }
    const blocked = planService.providerPreflight([envSpec.database?.provider ?? 'unconfigured']);
    if (blocked.length) return { kind: 'blocked', applyBlocked: blocked };
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision,
      confirmActions: params.confirmActions, handler: action =>
        resolvePlanActionAuthority(action)?.capability === 'database.fresh-initialization'
          ? applyDatabaseFreshInitialization({ project: projectForPreflight, spec: envSpec, environmentName: envName,
            action, confirmed: new Set(params.confirmActions), encrypted: loaded.document.overrides?.databaseInitializationEncrypted })
          : Promise.resolve({ success: false, status: 'blocked' as const, message: 'Only the exact reviewed database initialization is authorized.' }) });
    return { kind: 'executed', envName, result, actionScopedWarnings: [
      'This stage authorizes only database storage initialization. Application rollout, schema migrations, SQL access, backups and restore remain separate.' ] };
  }
  if (planScope === 'database-credential-aliases') {
    if (loaded.document.databaseCredentialAliasesReady !== true || !environment || loaded.run.projectId !== project.id
      || loaded.run.environmentId !== environment.id || params.alwaysRunBootstrap) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Credential alias repair requires its ready plan and exact existing environment; it cannot deploy.' }] };
    }
    if (!loaded.document.actions.length && !await verifyDatabaseCredentialAliases({ project: projectForPreflight,
      spec: envSpec, environmentName: envName, metadata: loaded.document.databaseCredentialAliasesVerification })) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
        reason: 'Database reference configuration changed or could not be verified. Re-plan; no repair was attempted.' }] };
    }
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
      handler: action => applyDatabaseCredentialAliases({ project: projectForPreflight, spec: envSpec, environmentName: envName,
        action, confirmed: new Set(params.confirmActions), encrypted: loaded.document.overrides?.databaseCredentialAliasesEncrypted }) });
    return { kind: 'executed', envName, result, actionScopedWarnings: ['Database reference configuration is separate from SQL authentication, application use and runtime rollout.'] };
  }
  if (secretsOnly && (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id
    || envSpec.deploy?.strategy !== 'branch' || envSpec.deploy.trigger !== 'ci' || params.alwaysRunBootstrap)) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'Secret-only apply requires the reviewed existing project/environment and managed CI; it cannot deploy or repair bindings.' }] };
  }
  if (secretsOnly) {
    const adapter = await adapterFactory.getProviderAdapter(envSpec.hosting.provider, projectForPreflight);
    if (!adapter.success || adapter.adapter?.capabilities.supportsDeferredSecretUpdates !== true) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: envSpec.hosting.provider,
        reason: 'The hosting adapter cannot verify secret-only updates without restarting workloads.' }] };
    }
  }
  if ((backupProvisioningOnly || ciCredentialsOnly) && (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id)) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The reviewed prerequisite plan belongs to another project or environment.' }] };
  }
  if (planScope === 'backup-readiness') {
    if (asRecord(loaded.document.backupReadiness)?.ready === true) {
      const result = await executor.execute({ planRunId: planId, confirmActions: [], currentSpecRevision: params.specRevision,
        handler: async () => ({ success: false, status: 'blocked', message: 'Backup diagnostics authorize no provider mutations.' }) });
      return { kind: 'executed', envName, result, actionScopedWarnings: ['This diagnostic plan performs no provider mutation or application deployment. Use hv_status for current backup health.'] };
    }
    // Saved diagnostics are not execution authority and may predate this field.
    const savedGaps = asRecord(loaded.document.backupReadiness)?.gaps;
    const gaps = Array.isArray(savedGaps) ? savedGaps.filter((gap): gap is string => typeof gap === 'string').join(' ') : '';
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: `Backup readiness is blocked. ${gaps} No provider mutation is authorized; run hv_plan after resolving the reported protection gaps.` }] };
  }
  if (planScope === 'domain-adoption') {
    if (!environment || params.alwaysRunBootstrap || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The domain adoption plan needs its exact existing environment.' }] };
    }
    const result = await executor.execute({ planRunId: planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
      handler: action => applyDomain(ctx, project, envName, envSpec, action) });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'database-bindings') {
    if (!environment || loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The database binding plan belongs to another project or environment.' }] };
    }
    const blocked = planService.providerPreflight(loaded.document.actions.map(action => action.resource.provider));
    if (blocked.length) return { kind: 'blocked', applyBlocked: blocked };
    const result = await executor.execute({ planRunId: planId, confirmActions: params.confirmActions,
      currentSpecRevision: params.specRevision, handler: async action => {
        if (!['database.scope.bind', 'database.provision.recover', 'database.provision.candidate.bind'].includes(resolvePlanActionAuthority(action)?.capability ?? '')) {
          return { success: false, status: 'blocked', message: 'This stage can only record the reviewed existing database scope.' };
        }
        return applyDatabaseScopeBinding({ ctx, project, environmentName: envName, environmentSpec: envSpec,
          action, confirmedActionIds: new Set(params.confirmActions), specRevision: params.specRevision });
      } });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  // Identity-only prerequisite stages may create a missing workload, but may
  // never update an existing workload or activate its schedule.
  const serviceIdentityOnly = managedCiBindingsOnly && (planScope === 'hosting-bindings'
    || Object.values(envSpec.services).some(service => service.volume)
    || hasRetainedServiceVolumes(environment));
  const isDeferredIdentityCandidate = (action: PlanAction) => serviceIdentityOnly
    && resolvePlanActionAuthority(action)?.capability === 'hosting.service.converge'
    && (action.type === 'create' || action.type === 'update' && action.metadata?.workloadCreateRequired === true);
  if (planScope === 'backup-policy') {
    if (!environment) return { kind: 'env_missing', envName };
    if (loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The reviewed backup policy plan belongs to another project or environment.' }] };
    }
    const blocked = planService.providerPreflight(loaded.document.actions.map(action => action.resource.provider));
    if (blocked.length) return { kind: 'blocked', applyBlocked: blocked };
    const result = await executor.execute({
      planRunId: planId, confirmActions: params.confirmActions, currentSpecRevision: params.specRevision,
      handler: async action => {
        if (resolvePlanActionAuthority(action)?.capability !== 'backup-policy.configure') {
          return { success: false, status: 'blocked', message: 'The backup policy stage can only configure the reviewed daily schedule. Re-run hv_plan.' };
        }
        return applyBackupPolicyAction({ ctx, project, environmentName: envName, environmentSpec: envSpec,
          action, confirmedActionIds: new Set(params.confirmActions) });
      },
    });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'database-checkpoint') {
    if (!environment) return { kind: 'env_missing', envName };
    if (loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The snapshot plan belongs to a different project or environment.' }] };
    }
    const blocked = planService.providerPreflight([envSpec.database?.provider ?? 'unconfigured']);
    if (blocked.length) return { kind: 'blocked', applyBlocked: blocked };
    const result = await executor.execute({
      planRunId: planId, confirmActions: params.confirmActions, currentSpecRevision: params.specRevision,
      handler: async (action) => {
        if (resolvePlanActionAuthority(action)?.capability !== 'database.checkpoint.create') {
          return { success: false, status: 'blocked', message: 'The snapshot stage cannot mutate deployment configuration. Re-run hv_plan.' };
        }
        return applyDatabaseResilienceAction({ ctx, project, environmentName: envName, environmentSpec: envSpec,
          action, confirmedActionIds: new Set(params.confirmActions) });
      },
    });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  if (planScope === 'api-policy') {
    if (!environment) return { kind: 'env_missing', envName };
    if (loaded.run.projectId !== project.id || loaded.run.environmentId !== environment.id) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: 'The reviewed API policy plan belongs to a different project or environment.' }] };
    const result = await executor.execute({ planRunId: planId, confirmActions: params.confirmActions, currentSpecRevision: params.specRevision,
      handler: async action => {
        const current = ctx.repos.environments.findByProjectAndName(project.id, envName);
        if (!current || resolvePlanActionAuthority(action)?.capability !== 'api.policy.accept') return { success: false, status: 'blocked', message: 'API policy identity changed; run hv_plan again.' };
        return applyApiPolicy(envName, current.platformBindings.apiPolicy, envSpec.api, action, new Set(params.confirmActions),
          apiPolicy => { ctx.repos.environments.updatePlatformBindings(current.id, { apiPolicy }); });
      },
    });
    return { kind: 'executed', envName, result, actionScopedWarnings: [] };
  }
  const apiPolicyState = planApiPolicy(envName, environment?.platformBindings.apiPolicy, envSpec.api);
  if (!secretsOnly && (apiPolicyState.error || apiPolicyState.action)) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe', reason: apiPolicyState.error ?? 'API policy changed; run hv_plan and accept the isolated policy stage first.' }] };
  const migrationActions = loaded.document.actions.filter((action) =>
    action.type === 'update'
    && (
      action.metadata?.operation === 'dataMigrationDatabaseCopy'
      || action.metadata?.operation === 'dataMigrationStorageCopy'
    )
  );
  const migrationProviders = migrationActions.flatMap((action) => [
    stringField(asRecord(action.metadata), 'sourceProvider'),
    stringField(asRecord(action.metadata), 'targetProvider'),
    action.resource.provider,
  ]).filter((provider): provider is string => Boolean(provider));
  const cleanupProviders = loaded.document.actions
    .filter((action) =>
      action.type === 'destroy'
      && (
        action.metadata?.operation === 'dataMigrationDatabasePreviousDestroy'
        || action.metadata?.operation === 'dataMigrationStoragePreviousDestroy'
        || action.metadata?.operation === 'previousHostingDestroy'
        || action.metadata?.operation === 'retainedDatabaseDestroy'
        || action.metadata?.operation === 'retainedCacheDestroy'
        || action.metadata?.operation === 'retainedResourceDestroy'
      )
    )
    .map((action) => action.resource.provider);
  const workflowPublicationActions = loaded.document.actions.filter((action) =>
    action.type !== 'noop'
    && (action.metadata?.workflowPublicationRequired === true || action.metadata?.backupWorkflowPublicationRequired === true)
  );
  const workflowPublicationProviders = workflowPublicationActions.map((action) => {
    const codeProvider = stringField(asRecord(action.metadata), 'codeProvider');
    return codeProvider ?? action.resource.provider;
  });
  const selectedCi = resolveDevOpsSelection(spec)?.ci;
  const credentialConnectionProvider = selectedCi
    ? devOpsProviderRegistry.ciProvider(selectedCi.provider)?.connectionProvider : undefined;
  const blocked = secretsOnly
    ? planService.providerPreflight([envSpec.hosting.provider])
    : retainedCleanupOnly
    ? planService.providerPreflight([
        envSpec.hosting.provider,
        ...cleanupProviders,
      ])
    : migrationActions.length > 0
    ? planService.providerPreflight(migrationProviders)
    : workflowPublicationOnly
    ? planService.providerPreflight(workflowPublicationProviders)
    : ciCredentialsOnly
    ? planService.providerPreflight(credentialConnectionProvider ? [credentialConnectionProvider]
      : loaded.document.actions.map(action => action.resource.provider))
    : managedCiBindingsOnly || backupProvisioningOnly
    ? planService.providerPreflight(
        loaded.document.actions
          .filter((action) => action.type !== 'noop')
          .map((action) => action.resource.provider)
      )
    : [
        ...planService.preflight(envSpec, envName, spec),
        ...planService.projectPreflight(projectForPreflight, spec, envName),
        ...planService.providerPreflight(cleanupProviders),
      ];
  const { hardBlocked, actionScopedBlocked } = splitActionScopedConnectionBlocks(blocked, loaded.document.actions, {
    project: projectForPreflight.name, repositoryUrl: projectForPreflight.gitRemoteUrl,
  });
  const connectBeforeApply = actionScopedBlocksRequiringConnectBeforeApply(actionScopedBlocked);
  const applyBlocked = [...hardBlocked, ...connectBeforeApply];
  if (applyBlocked.length > 0) {
    return { kind: 'blocked', applyBlocked };
  }
  let freshIntegrationFingerprints: Record<string, string> | undefined;
  const shouldRefreshIntegration = (configured: boolean, planned?: string) =>
    !secretsOnly && !retainedCleanupOnly
    && !workflowPublicationOnly
    && !backupProvisioningOnly
    && !ciCredentialsOnly
    && (managedCiBindingsOnly ? Boolean(planned) : configured || Boolean(planned));
  const stripeSpec = envSpec.payments?.stripe;
  if (shouldRefreshIntegration(Boolean(stripeSpec), loaded.document.integrationFingerprints?.stripe)) {
    const stripeResolution = await resolveStripeIntegrationState({
      environmentName: envName,
      spec: stripeSpec,
      environment,
      verifiedConnection: true,
    });
    if (!stripeResolution.success) {
      return {
        kind: 'blocked',
        applyBlocked: [{
          provider: 'stripe',
          scope: stripeResolution.stripeEnvironment,
          reason: stripeResolution.error,
          policy: 'hard',
        }],
      };
    }
    freshIntegrationFingerprints = {
      stripe: stripeIntegrationFingerprint(stripeResolution),
    };
  }
  if (shouldRefreshIntegration(envSpec.email.enabled, loaded.document.integrationFingerprints?.email)) {
    const emailState = await resolveEmailIntegrationState({
      project: projectForPreflight,
      environment,
      environmentSpec: envSpec,
    });
    freshIntegrationFingerprints = {
      ...(freshIntegrationFingerprints ?? {}),
      email: emailIntegrationFingerprint(emailState),
    };
  }
  const softActionScopedBlocked = actionScopedBlocksAllowedDuringApply(actionScopedBlocked);
  const actionScopedWarnings = softActionScopedBlocked.map((entry) =>
    `${entry.reason} This blocks only the related action; independent service and CI actions will still be applied.`
  );

  const projectForApply = retainedCleanupOnly || secretsOnly
    ? project
    : syncProjectGitRemoteUrl(ctx, project, spec);

  // A workflow-publication action re-observes its exact repository files and
  // proposal state. Unrelated hosting drift cannot stale-reject that stage.
  let observed: ObservedState | null = null;
  let freshFingerprint: string | null = null;
  if (!workflowPublicationOnly && !ciCredentialsOnly) {
    ({ observed } = await planService.observeEnvironment(
      projectForApply,
      environment,
      envSpec,
      { hostingOnly: retainedCleanupOnly || secretsOnly }
    ));
    freshFingerprint = observed ? fingerprintObservedState(observed) : null;
  }
  if (planScope === 'full' && desiredNativeAutoDeploy(envSpec) !== undefined) {
    const triggers = planService.nativeDeploySourcePlan(projectForApply, envName, environment, envSpec, observed);
    if (triggers.actions.length) return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: envSpec.hosting.provider,
      reason: 'Automatic deployment or its source changed after planning. Run hv_plan to review the native trigger before applying other changes.' }] };
  }
  if (secretsOnly) {
    try {
      const evidence = scopedSecretObservation(environment!, envSpec, observed, loaded.document.overrides!.delegatedSecretKeys!);
      if (loaded.document.actions.some(action => action.metadata?.targetFingerprint !== evidence.targetFingerprint)) {
        throw new Error('The reviewed secret destinations have changed. Re-run the secret-only plan.');
      }
      freshFingerprint = evidence.fingerprint;
    } catch (error) {
      return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: envSpec.hosting.provider,
        reason: error instanceof Error ? error.message : 'Secret destinations could not be verified.' }] };
    }
  }

  // The bootstrap path derives the hosting adapter from project.defaultPlatform.
  let applyProject: Project = secretsOnly ? { ...projectForApply, defaultPlatform: envSpec.hosting.provider } : projectForApply;
  if (
    !secretsOnly && !retainedCleanupOnly
    && !workflowPublicationOnly
    && !ciCredentialsOnly
    && projectForApply.defaultPlatform !== envSpec.hosting.provider
  ) {
    applyProject = ctx.repos.projects.update(projectForApply.id, { defaultPlatform: envSpec.hosting.provider }) ?? projectForApply;
  }

  // Each handler below is constrained to the exact authority of one reviewed
  // action. The legacy bootstrap remains an implementation detail for a
  // service deployment, never a whole-environment fallback.
  const overrides = loaded.document.overrides;
  const envFileEnvVars = overrides?.envFileVarsEncrypted
    ? getSecretStore().decryptObject<Record<string, string>>(overrides.envFileVarsEncrypted)
    : undefined;
  const overrideEnvVars = overrides?.envVarsEncrypted
    ? getSecretStore().decryptObject<Record<string, string>>(overrides.envVarsEncrypted)
    : undefined;
  const recaptchaRuntime = overrides?.recaptchaRuntimePairEncrypted
    ? getSecretStore().decryptObject<{ projectId: string; environmentId: string; revision: number; values: Record<string, string>; source?: 'turnstile' }>(overrides.recaptchaRuntimePairEncrypted)
    : undefined;
  const pairSource = recaptchaRuntime?.source === 'turnstile' ? 'turnstile' : 'recaptcha';
  const pairSlots = recaptchaRuntime && issuedPairSlots(envSpec, pairSource);
  if (recaptchaRuntime && (!secretsOnly || !pairSlots || recaptchaRuntime.source !== undefined && recaptchaRuntime.source !== 'turnstile'
    || loaded.document.actions.some(action => action.metadata?.privatePairSource !== pairSource) || recaptchaRuntime.projectId !== project.id
    || recaptchaRuntime.environmentId !== environment?.id || recaptchaRuntime.revision !== params.specRevision
    || !recaptchaRuntime.values || Object.keys(recaptchaRuntime.values).length !== 2
    || ![pairSlots.siteKeySlot, pairSlots.legacySecretSlot].every(key => Object.hasOwn(recaptchaRuntime.values, key)))) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'railway', reason: `The private pair must match the reviewed app environment and its two current ${issuedPairLabel[pairSource]} slots.` }] };
  }
  let googlePairVerified: Promise<boolean> | undefined;
  const delegatedSecretEnvVars = recaptchaRuntime ? recaptchaRuntime.values : overrides?.delegatedSecretVarsEncrypted
    ? getSecretStore().decryptObject<Record<string, string>>(overrides.delegatedSecretVarsEncrypted)
    : undefined;
  if (secretsOnly && (!delegatedSecretEnvVars
    || JSON.stringify(Object.keys(delegatedSecretEnvVars).sort()) !== JSON.stringify([...overrides!.delegatedSecretKeys!].sort())
    || Object.values(delegatedSecretEnvVars).some(value => typeof value !== 'string' || !value))) {
    return { kind: 'blocked', applyBlocked: [{ category: 'prerequisite', provider: 'hypervibe',
      reason: 'The encrypted secret input must match exactly the reviewed keys. Re-run hv_plan.' }] };
  }
  const confirmedActionIds = new Set(params.confirmActions);
  const buildDeployBootstrapParams = async () => {
    let bootstrapParams = specToBootstrapParams(applyProject.name, envName, envSpec, spec.runtime);
    if (loaded.document.sourceCommitSha) {
      bootstrapParams = {
        ...bootstrapParams,
        expectedSourceCommitSha: loaded.document.sourceCommitSha,
      };
    }
    bootstrapParams = applyEnvFileVarsToBootstrapParams(bootstrapParams, envFileEnvVars);
    bootstrapParams = applyOverridesToBootstrapParams(bootstrapParams, {
      envVars: overrideEnvVars,
    });
    if (params.verifyHttpHealth) {
      bootstrapParams = { ...bootstrapParams, verifyHttpHealth: true };
    }
    const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
    const queueEnvVars = await resolveQueueEnvVars(applyProject, envSpec, latestEnvironment);
    if (queueEnvVars) {
      bootstrapParams = { ...bootstrapParams, queueEnvVars };
    }
    const storageServiceEnvVars = await resolveStorageServiceEnvVars(applyProject, envSpec, latestEnvironment);
    if (storageServiceEnvVars) {
      bootstrapParams = { ...bootstrapParams, envVarsByService: storageServiceEnvVars };
    }
    const database = latestEnvironment && envSpec.database
      ? ctx.repos.components.findByEnvironmentAndType(latestEnvironment.id, envSpec.database.engine)
      : null;
    if (database) {
      const databaseEnvVars = buildDatabaseEnvVarsFromComponent(database).envVars;
      const databaseAliasEnvVars = Object.fromEntries(
        Object.entries(envSpec.services)
          .map(([serviceName, serviceSpec]) => [
            serviceName,
            buildDatabaseAliasEnvVars(databaseEnvVars, serviceSpec.databaseEnvAliases),
          ])
          .filter(([, aliases]) => Object.keys(aliases as Record<string, string>).length > 0)
      ) as Record<string, Record<string, string>>;
      bootstrapParams = {
        ...bootstrapParams,
        envVars: {
          ...databaseEnvVars,
          ...(bootstrapParams.envVars ?? {}),
        },
        ...(Object.keys(databaseAliasEnvVars).length > 0
          ? {
            envVarsByService: Object.fromEntries(
              Array.from(new Set([
                ...Object.keys(bootstrapParams.envVarsByService ?? {}),
                ...Object.keys(databaseAliasEnvVars),
              ])).map((serviceName) => [
                serviceName,
                {
                  ...(bootstrapParams.envVarsByService?.[serviceName] ?? {}),
                  ...(databaseAliasEnvVars[serviceName] ?? {}),
                },
              ])
            ),
          }
          : {}),
      };
    }
    const cache = latestEnvironment
      ? ctx.repos.components.findByEnvironmentAndType(latestEnvironment.id, 'redis')
      : null;
    if (cache) {
      bootstrapParams = {
        ...bootstrapParams,
        envVars: {
          ...buildCacheEnvVarsFromComponent(cache).envVars,
          ...(bootstrapParams.envVars ?? {}),
        },
      };
    }
    return bootstrapParams;
  };

  let deployBootstrap: { success: boolean; summary: Record<string, unknown> } | null = null;
  const serviceBootstraps = new Map<string, { success: boolean; summary: Record<string, unknown> }>();

  const ensureServiceBootstrap = async (serviceName: string, requireNewWorkload = false) => {
    const existing = serviceBootstraps.get(serviceName);
    if (existing) return existing;
    const base = await buildDeployBootstrapParams();
    const result = await executeBootstrap({ ...scopeBootstrapParamsToService(base, serviceName),
      ...(serviceIdentityOnly ? { provisionOnly: true } : {}),
      ...(requireNewWorkload ? { requireNewWorkload: true } : {}),
    });
    serviceBootstraps.set(serviceName, result);
    return result;
  };

  const ensureDeployBootstrap = async () => {
    if (!deployBootstrap) {
      let bootstrapParams = await buildDeployBootstrapParams();
      bootstrapParams = applyOverridesToBootstrapParams(bootstrapParams, {
        services: overrides?.services,
      });
      deployBootstrap = await executeBootstrap({
        ...bootstrapParams,
        ensureHostingProject: false,
      });
    }
    return deployBootstrap;
  };

  const handler = async (
    action: PlanAction,
    executionContext: ActionExecutionContext
  ): Promise<ActionResult> => {
    const blockedReason = stringField(asRecord(action.metadata), 'blockedReason');
    if (blockedReason) {
      return {
        success: false,
        status: 'blocked',
        message: action.reason,
        error: blockedReason,
      };
    }
    const authority = resolvePlanActionAuthority(action);
    if (!authority) {
      return {
        success: false,
        status: 'blocked',
        message: `No mutation authority exists for ${action.id}`,
        error: 'The persisted action kind, provider, type, and operation do not map to one supported mutation capability.',
      };
    }
    const capability = authority.capability;
    if (secretsOnly && (!isScopedSecretAction(action) || capability !== 'hosting.delegated-secret.sync')) {
      return blockedActionIdentity(action, 'Secret-only apply permits only the reviewed delegated secret updates.');
    }
    if (recaptchaRuntime) {
      const slots = pairSlots!;
      const issuerTarget = { project, spec, environmentName: envName, specRevision: params.specRevision };
      const issued = { siteKey: recaptchaRuntime.values[slots.siteKeySlot]!, legacySecret: recaptchaRuntime.values[slots.legacySecretSlot]! };
      googlePairVerified ??= (pairSource === 'turnstile'
        ? import('./turnstile.js').then(({ verifyTurnstileInstallSource }) => verifyTurnstileInstallSource(ctx, issuerTarget, issued))
        : import('./recaptcha.js').then(({ verifyRecaptchaInstallSource }) => verifyRecaptchaInstallSource(ctx, issuerTarget, issued))).catch(() => false);
      if (!await googlePairVerified) return blockedActionIdentity(action, `The reviewed ${pairSource === 'turnstile' ? 'Cloudflare widget' : 'Google key'}, allowed domains, or private pair could not be verified. Prepare a fresh installation.`);
    }
    if (ciCredentialsOnly && !isManagedCiCredentialAction(action)) {
      return { success: false, status: 'blocked', message: 'This stage can synchronize only reviewed CI credentials; no application or release mutation is authorized.' };
    }
    const volumeEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
    const boundServices = asRecord(volumeEnvironment?.platformBindings.services);
    const boundService = boundServices && Object.prototype.hasOwnProperty.call(boundServices, action.resource.name)
      ? asRecord(boundServices[action.resource.name]) : undefined;
    const servicesComplete = observed && (observed.completeness?.services === 'complete'
      || observed.completeness?.services === undefined && observed.partial === false);
    const observedServiceIds = observed?.services.filter(service => service.externalId === boundService?.serviceId) ?? [];
    const deferredIdentityCreation = isDeferredIdentityCandidate(action) && servicesComplete
      && (action.type === 'create' && !boundService?.serviceId && !action.metadata?.externalId
          && observed?.services.some(service => service.name === action.resource.name) === false
        || action.metadata?.workloadCreateRequired === true && typeof boundService?.serviceId === 'string'
          && action.metadata.externalId === boundService.serviceId && observedServiceIds.length === 1
          && observedServiceIds[0].identityOnly === true);
    if (isDeferredIdentityCandidate(action) && !deferredIdentityCreation) {
      return { success: false, status: 'blocked', message: 'Identity-only prerequisites cannot update an existing workload. Re-plan after observing its exact identity.' };
    }
    const requireNewWorkload = Boolean(deferredIdentityCreation);

    const volumeSafetyBlock = retainedVolumeHostingBlock(volumeEnvironment, envSpec, action);
    if (volumeSafetyBlock) return { success: false, status: 'blocked', message: volumeSafetyBlock };
    if (capability === 'hosting.service-instance.create') {
      const result = await adapterFactory.getProviderAdapter(envSpec.hosting.provider, applyProject);
      if (!result.success || result.adapter?.name !== envSpec.hosting.provider || !result.adapter.serviceInstances || !volumeEnvironment)
        return { success: false, status: 'blocked', message: 'Scoped service instance capability or environment unavailable.' };
      return applyServiceInstanceAction({ project: applyProject, environment: volumeEnvironment, action,
        driver: result.adapter.serviceInstances, confirmedActionIds, specRevision: params.specRevision, planId });
    }
    if (capability === 'hosting.volume.mutate') {
      const result = await adapterFactory.getProviderAdapter(envSpec.hosting.provider, applyProject);
      const volumes = (result.adapter as IProviderAdapter | undefined)?.serviceVolumes;
      if (!result.success || result.adapter?.name !== envSpec.hosting.provider || !volumes || !volumeEnvironment) return { success: false, status: 'blocked', message: 'Volume adapter or bound environment unavailable.' };
      return applyServiceVolumeAction({ environment: volumeEnvironment, environmentSpec: envSpec, action, volumes, confirmedActionIds,
        save: (serviceVolumes) => {
          if (!ctx.repos.environments.updatePlatformBindings(volumeEnvironment.id, { serviceVolumes })) throw new Error('Volume recovery state was not persisted.');
        },
      });
    }
    // Independently enforce attachment readiness even if a persisted action's
    // dependency list is stripped. Empty managed-CI binding stages do not deploy.
    const createsDeferredWorkload = capability === 'hosting.service.converge'
      && observed?.services.some(service => service.name === action.resource.name && service.identityOnly === true);
    if (createsDeferredWorkload && (action.requiresConfirm !== true || action.billable !== true || !confirmedActionIds.has(action.id))) {
      return { success: false, status: 'blocked', message: 'Creating the first workload in a bound app requires the persisted billable confirmation and exact confirmed action ID.' };
    }
    const deployNeedsVolumes = (!managedCiBindingsOnly || createsDeferredWorkload) && (
      capability === 'hosting.service.converge' || capability === 'hosting.service.rollback'
      || capability === 'github.ci.release' || capability === 'github.ci.rollback'
      || capability === 'github.applied-spec-hash.sync'
    );
    if (deployNeedsVolumes && (volumeEnvironment?.platformBindings.serviceVolumes !== undefined || Object.values(envSpec.services).some((s) => s.volume))) {
      const result = await adapterFactory.getProviderAdapter(envSpec.hosting.provider, applyProject);
      const liveVolumes = await observeServiceVolumes({ environment: volumeEnvironment, environmentSpec: envSpec, volumes: (result.adapter as IProviderAdapter | undefined)?.serviceVolumes });
      const pendingVolume = planServiceVolumes({ environment: volumeEnvironment, environmentSpec: envSpec, observed: { serviceVolumes: liveVolumes } as ObservedState }).actions.find((a) => a.type !== 'noop');
      if (pendingVolume) return { success: false, status: 'blocked', message: `Deployment requires verified retained volume attachment: ${pendingVolume.reason}` };
    }

    if (capability.startsWith('maintenance.')) {
      return await applyMaintenanceAction({
        ctx,
        project: applyProject,
        environmentName: envName,
        environmentSpec: envSpec,
        action,
      }) ?? {
        success: false,
        status: 'blocked',
        message: `Maintenance action ${action.id} was not recognized`,
        error: 'Re-run hv_plan with the current Hypervibe version.',
      };
    }
    if (capability === 'hosting.environment.ensure') {
      return ensureHostingEnvironment(ctx, applyProject, envName, action, planService);
    }
    if (capability === 'domain.registration.mutate') {
      const expectedDomain = envSpec.domain?.trim().replace(/\.$/, '').toLowerCase();
      if (!expectedDomain || action.resource.name !== expectedDomain) {
        return blockedActionIdentity(
          action,
          `Reviewed domain is ${action.resource.name}; the current registration target is ${expectedDomain ?? 'unset'}.`
        );
      }
      return applyCloudflareDomainRegistration({ project: applyProject, envName, environmentSpec: envSpec, action });
    }
    if (capability === 'github.ci.sync') {
      if (ciCredentialsOnly && !resolveGitHubActionsSelection(spec)) {
        return blockedActionIdentity(action, 'The selected CI provider changed; re-run hv_plan.');
      }
      const expectedRepository = parseGitHubRepoFromRemote(applyProject.gitRemoteUrl);
      if (
        action.resource.name !== `deploy-branch:${envName}`
        || stringField(asRecord(action.metadata), 'repository') !== expectedRepository
        || stringField(asRecord(action.metadata), 'provider') !== envSpec.hosting.provider
      ) {
        return blockedActionIdentity(
          action,
          `The GitHub deploy target must be ${expectedRepository ?? 'an unset repository'}/${envName} for ${envSpec.hosting.provider}.`
        );
      }
      return applyManagedCiAction({
        project: applyProject,
        spec,
        environmentName: envName,
        environmentSpec: envSpec,
        action,
        appliedSpecHash: false,
        authority: workflowPublicationOnly ? 'publication-only' : 'secret-sync',
      });
    }
    if (capability === 'github.applied-spec-hash.sync') {
      const desiredHash = stringField(asRecord(action.metadata), 'desiredHash');
      const expectedRepository = parseGitHubRepoFromRemote(applyProject.gitRemoteUrl);
      if (
        !desiredHash
        || action.resource.name !== `applied-spec-hash:${envName}`
        || stringField(asRecord(action.metadata), 'repository') !== expectedRepository
        || stringField(asRecord(action.metadata), 'environmentName') !== envName
      ) {
        return {
          success: false,
          status: 'blocked',
          message: 'Applied deployment contract action has stale mutation authority',
          error: 'The reviewed repository, environment, resource name, or desired hash no longer matches. Re-run hv_plan.',
        };
      }
      return applyManagedCiAction({
        project: applyProject,
        spec,
        environmentName: envName,
        environmentSpec: envSpec,
        action,
        appliedSpecHash: true,
      });
    }
    if (capability === 'hosting.schedule.activate') {
      return applyScheduleActivation({ project: applyProject, spec, environmentName: envName, action });
    }
    if (capability === 'github.ci.release') {
      const expectedRepository = parseGitHubRepoFromRemote(applyProject.gitRemoteUrl);
      const repository = stringField(asRecord(action.metadata), 'repository');
      const environmentName = stringField(asRecord(action.metadata), 'environmentName');
      const workflow = stringField(asRecord(action.metadata), 'workflow');
      const ref = stringField(asRecord(action.metadata), 'ref');
      const targetSha = stringField(asRecord(action.metadata), 'targetSha');
      const workflowInputHash = stringField(asRecord(action.metadata), 'workflowInputHash');
      const workflowContentHash = stringField(asRecord(action.metadata), 'workflowContentHash');
      const forceRelease = asRecord(action.metadata)?.forceRelease === true;
      if (
        repository !== expectedRepository
        || environmentName !== envName
        || action.resource.name !== `release:${envName}`
        || !workflow
        || !ref
        || !targetSha
        || !workflowInputHash
        || !workflowContentHash
      ) {
        return blockedActionIdentity(action, 'The reviewed repository, environment, workflow, ref, or exact commit no longer matches.');
      }
      return applyGitHubActionsRelease({
        project: applyProject,
        environmentName: envName,
        environmentSpec: envSpec,
        workflow,
        ref,
        targetSha,
        workflowInputHash,
        workflowContentHash,
        forceRelease,
      });
    }
    if (capability === 'github.collaboration.sync') {
      const expectedRepository = resolveCollaborationRepository(applyProject, spec);
      if (action.resource.name !== expectedRepository) {
        return blockedActionIdentity(
          action,
          `Reviewed repository is ${action.resource.name}; collaboration currently targets ${expectedRepository ?? 'no repository'}.`
        );
      }
      return applyGitHubCollaboration({ project: applyProject, spec, environmentName: envName, action });
    }
    if (capability === 'github.infrastructure.sync') {
      if (planScope === 'backup-program-publication') {
        const reviewedFiles = action.metadata?.desiredFiles;
        const publishing = Array.isArray(reviewedFiles) && reviewedFiles.length > 0;
        if (action.metadata?.backupEnvironment !== envName || envSpec.backups?.mode !== (publishing ? 'daily' : 'disabled')) {
          return { success: false, status: 'blocked', message: 'The selected backup publication no longer matches the explicit environment backup intent. Re-run hv_plan scope="backups".' };
        }
        if (publishing) {
          const current = await compileManagedBackupFiles({ project: applyProject, spec, environmentName: envName });
          if (current.issues.length || current.files.length !== reviewedFiles.length || current.files.some(file =>
            !reviewedFiles.some(reviewed => reviewed?.path === file.path && reviewed.content === file.content && reviewed.hash === file.hash))) {
            return { success: false, status: 'blocked', message: 'The saved backup program differs from the current configuration or generator. Re-run hv_plan scope="backups" and review the new files.' };
          }
        }
      }
      const expectedRepository = resolveGitHubInfrastructureRepository(applyProject, spec);
      if (action.resource.name !== expectedRepository) {
        return blockedActionIdentity(
          action,
          `Reviewed repository is ${action.resource.name}; GitHub infrastructure currently targets ${expectedRepository ?? 'no repository'}.`
        );
      }
      return applyGitHubInfrastructure({ action });
    }
    if (capability === 'github.delegated-secret.sync') {
      const expectedRepository = resolveGitHubInfrastructureRepository(applyProject, spec);
      if (stringField(asRecord(action.metadata), 'repository') !== expectedRepository) {
        return blockedActionIdentity(
          action,
          `The reviewed secret destination must be ${expectedRepository ?? 'a configured GitHub repository'}.`
        );
      }
      return applyGitHubDelegatedSecret({
        project: applyProject,
        spec,
        environmentName: envName,
        action,
        value: delegatedSecretEnvVars?.[action.resource.name],
      });
    }
    if (capability === 'github.setting.sync') {
      const expectedRepository = resolveGitHubInfrastructureRepository(applyProject, spec);
      if (action.resource.name !== expectedRepository) {
        return blockedActionIdentity(
          action,
          `Reviewed repository is ${action.resource.name}; GitHub settings currently target ${expectedRepository ?? 'no repository'}.`
        );
      }
      return applyGitHubNativeSetting({ action });
    }
    if (capability === 'appstore.mutate') {
      return applyIosAction({ project: applyProject, envName, environmentSpec: envSpec, action });
    }
    if (capability === 'queue.mutate') {
      return applyQueueAction({ project: applyProject, envName, environmentSpec: envSpec, action });
    }
    if (capability === 'storage.mutate') {
      return applyStorageAction({ project: applyProject, envName, environmentSpec: envSpec, action });
    }
    if (capability === 'hosting.delegated-secret.sync') {
      const key = action.resource.name;
      const value = delegatedSecretEnvVars?.[key];
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      const metadata = asRecord(action.metadata);
      const destinationServices = stringArrayField(metadata, 'services');
      const expectedServices = Object.keys(envSpec.services).sort();
      const declaredSecret = spec.secrets[key];
      const plannedOwnership = stringField(metadata, 'ownership') ?? 'delegated';
      const destinationsMatch = destinationServices.length === expectedServices.length
        && new Set(destinationServices).size === destinationServices.length
        && [...destinationServices].sort().every((serviceName, index) => serviceName === expectedServices[index]);

      if (metadata?.acceptLive === true) {
        // Nothing is written: the value the owner set on the provider is re-read, and its fingerprint is
        // recorded as accepted only if it is still the one that was reviewed.
        const expectedValueHash = stringField(metadata, 'expectedValueHash');
        if (!latestEnvironment || !declaredSecret || declaredSecret.ownership !== 'delegated' || !declaredSecret.environments.includes(envName)
          || action.resource.provider !== envSpec.hosting.provider || stringField(metadata, 'principal') !== declaredSecret.principal
          || !destinationsMatch || !expectedValueHash || value !== undefined) {
          return blockedActionIdentity(action, `${key}, its owner or its services changed after this plan was reviewed.`);
        }
        let liveNow: ReturnType<typeof liveHashesForSecret>;
        try {
          liveNow = liveHashesForSecret((await planService.observeEnvironment(applyProject, latestEnvironment, envSpec, { hostingOnly: true })).observed, destinationServices, key);
        } catch {
          return blockedActionIdentity(action, `The live value of ${key} could not be read, so it was not accepted.`);
        }
        if (liveNow.state !== 'consistent' || liveNow.hash !== expectedValueHash) {
          return blockedActionIdentity(action, `The live value of ${key} changed after this plan was reviewed, so it was not accepted.`);
        }
        try {
          recordAcceptedLiveSecretBinding({ environment: latestEnvironment, spec, environmentName: envName, key,
            valueHash: expectedValueHash, applyRunId: executionContext.applyRunId, actionId: action.id });
        } catch (error) {
          return { success: false, message: `Failed to record the accepted value of ${key}`, error: error instanceof Error ? error.message : String(error),
            data: { requestedCount: destinationServices.length, appliedCount: 0, failedCount: 0, skippedCount: destinationServices.length, bindingRecorded: false, failureStage: 'binding' } };
        }
        return { success: true, message: `Accepted the live value of ${key} supplied by ${declaredSecret.principal} without changing it`,
          data: { requestedCount: destinationServices.length, appliedCount: 0, failedCount: 0, skippedCount: destinationServices.length, bindingRecorded: true } };
      }
      if (value === undefined || !latestEnvironment) {
        return {
          success: false,
          message: `Cannot sync managed application secret ${key}`,
          error: value === undefined
            ? 'The reviewed plan does not contain the encrypted secret value.'
            : `Environment "${envName}" is not tracked locally.`,
        };
      }
      if (
        action.resource.provider !== envSpec.hosting.provider
        || !declaredSecret
        || !declaredSecret.environments.includes(envName)
        || plannedOwnership !== declaredSecret.ownership
        || !destinationsMatch
      ) {
        return blockedActionIdentity(
          action,
          action.resource.provider !== envSpec.hosting.provider
            ? `Plan targets ${action.resource.provider}, but ${envName} uses ${envSpec.hosting.provider}.`
            : !declaredSecret || !declaredSecret.environments.includes(envName)
              ? `${key} is not a managed runtime secret for ${envName}.`
              : plannedOwnership !== declaredSecret.ownership
                ? `${key} ownership changed after planning.`
                : `The reviewed destinations must be exactly: ${expectedServices.join(', ')}.`
        );
      }

      const hypervibeOwned = declaredSecret.ownership === 'hypervibe';
      let bindingOnly = false;
      let bindingEnvironment = latestEnvironment;
      let immutableContract: {
        expectedValueHash: string;
        conflictsWith: string[];
      } | undefined;
      if (declaredSecret.ownership === 'delegated') {
        if (
          stringField(metadata, 'principal') !== declaredSecret.principal
          || metadata?.bindingOnly === true
        ) {
          return blockedActionIdentity(
            action,
            `The delegated owner for ${key} must remain ${declaredSecret.principal}.`
          );
        }
      } else {
        const generation = metadata?.generation;
        const expectedValueHash = hashEnvValue(value);
        const declaredReplacementPolicy = declaredSecret.replacementPolicy ?? 'confirm';
        const declaredConflictsWith = declaredSecret.conflictsWith ?? [];
        const plannedReplacementPolicy = stringField(metadata, 'replacementPolicy') ?? 'confirm';
        const plannedConflictsWith = metadata?.conflictsWith === undefined
          ? []
          : stringArrayField(metadata, 'conflictsWith');
        if (
          stringField(metadata, 'principal') !== 'hypervibe'
          || stringField(metadata, 'generator') !== declaredSecret.generator
          || generation !== declaredSecret.generation
          || plannedReplacementPolicy !== declaredReplacementPolicy
          || JSON.stringify(plannedConflictsWith) !== JSON.stringify(declaredConflictsWith)
          || stringField(metadata, 'expectedValueHash') !== expectedValueHash
        ) {
          return blockedActionIdentity(
            action,
            `The reviewed Hypervibe generator, generation, replacement policy, conflicts, or value fingerprint for ${key} no longer matches.`
          );
        }
        if (declaredReplacementPolicy === 'immutable') {
          immutableContract = {
            expectedValueHash,
            conflictsWith: declaredConflictsWith,
          };
        }

        const bindingEvidence = generatedSecretBindingEvidence({
          environment: latestEnvironment,
          key,
          slot: declaredSecret,
          expectedValueHash,
        });
        const bindingIdentityMatches = bindingEvidence.identityMatches;
        const bindingMatches = bindingEvidence.matches;
        if (
          declaredReplacementPolicy === 'immutable'
          && bindingEvidence.hasPriorBinding
          && !bindingMatches
        ) {
          return blockedActionIdentity(
            action,
            `The prior binding for immutable ${key} no longer matches its reviewed generator, generation, policy, conflicts, and value fingerprint. No confirmation can replace it.`
          );
        }
        if (bindingIdentityMatches && !bindingMatches) {
          return blockedActionIdentity(
            action,
            `The accepted ${key} fingerprint cannot be reproduced with the current Hypervibe encryption key.`
          );
        }

        const actionObserved = (await planService.observeEnvironment(
          applyProject,
          latestEnvironment,
          envSpec,
          { hostingOnly: true }
        )).observed;
        const liveState = liveHashesForSecret(actionObserved, destinationServices, key);
        if (liveState.hasUnknownDestination) {
          return blockedActionIdentity(
            action,
            `The current live value for ${key} is not observable, so this action cannot install or replace it.`
          );
        }

        if (declaredReplacementPolicy === 'immutable') {
          const conflict = immutableSecretConflict({
            environment: latestEnvironment,
            observed: actionObserved,
            serviceNames: destinationServices,
            conflictsWith: declaredConflictsWith,
          });
          if (conflict) {
            return blockedActionIdentity(
              action,
              conflict.bindingPresent
                ? `Conflicting key ${conflict.key} has prior binding evidence for immutable ${key}. No confirmation can override this conflict.`
                : conflict.live.hasUnknownDestination
                ? `Conflicting key ${conflict.key} is not verifiably absent from every target for immutable ${key}. No confirmation can override unknown state.`
                : `Conflicting key ${conflict.key} is present on a target for immutable ${key}. No confirmation can override this conflict.`
            );
          }
        }

        bindingOnly = liveState.state === 'consistent'
          && liveState.hash === expectedValueHash;
        if ((metadata?.bindingOnly === true) !== bindingOnly) {
          return blockedActionIdentity(
            action,
            bindingOnly
              ? `${key} already matches and authorizes only value-free binding reconciliation.`
              : `${key} does not match the value required for binding-only reconciliation.`
          );
        }

        const changingAcceptedGeneration = bindingEvidence.hasPriorBinding && !bindingMatches;
        const hasConflictingLiveValue = liveState.hashes
          .some((liveHash) => liveHash !== expectedValueHash);
        const replacingLiveValue = !bindingOnly
          && (changingAcceptedGeneration || hasConflictingLiveValue);
        if (declaredReplacementPolicy === 'immutable' && replacingLiveValue) {
          return blockedActionIdentity(
            action,
            `The live or accepted value for immutable ${key} differs from the reviewed derived value. No confirmation can replace it.`
          );
        }
        if (!hasExactPlanActionConfirmationAuthority(
          action,
          replacingLiveValue,
          confirmedActionIds
        )) {
          return blockedActionIdentity(
            action,
            `Replacing ${key} requires the persisted confirmation marker and explicit confirmation of action ${action.id}.`
          );
        }
      }

      let secretObserved = observed;
      if (secretsOnly) {
        try {
          secretObserved = (await planService.observeEnvironment(applyProject, latestEnvironment, envSpec, { hostingOnly: true })).observed;
          const fresh = scopedSecretObservation(latestEnvironment, envSpec, secretObserved, [key]);
          const previous = scopedSecretObservation(environment!, envSpec, observed, [key]);
          if (fresh.targetFingerprint !== metadata?.targetFingerprint || fresh.fingerprint !== previous.fingerprint) {
            return blockedActionIdentity(action, 'The selected secret or its destination changed before this write.');
          }
        } catch {
          return blockedActionIdentity(action, 'The exact secret destinations could not be verified before this write.');
        }
      }

      if (bindingOnly) {
        try {
          recordDelegatedSecretBinding({
            environment: latestEnvironment,
            spec,
            environmentName: envName,
            key,
            value,
            applyRunId: executionContext.applyRunId,
            actionId: action.id,
          });
        } catch (error) {
          return {
            success: false,
            message: `Failed to record managed application secret ${key}`,
            error: error instanceof Error ? error.message : String(error),
            data: {
              requestedCount: destinationServices.length,
              appliedCount: 0,
              failedCount: 0,
              skippedCount: destinationServices.length,
              bindingRecorded: false,
              failureStage: 'binding',
            },
          };
        }
        return {
          success: true,
          message: `Recorded existing Hypervibe-managed application secret ${key} without changing its live value`,
          data: {
            requestedCount: destinationServices.length,
            appliedCount: 0,
            failedCount: 0,
            skippedCount: destinationServices.length,
            bindingRecorded: true,
          },
        };
      }

      const failures: string[] = [];
      let appliedCount = 0;
      let deploymentDeferred = secretsOnly;
      let runtimeRolloutRequired = secretsOnly;
      const rolloutBaselines: Record<string, unknown> = {};
      for (const serviceName of destinationServices) {
        if (secretsOnly && secretObserved?.services.find(service => service.name === serviceName)?.envVarHashes[key] === hashEnvValue(value)) {
          continue;
        }
        const service = ctx.repos.services.findByProjectAndName(project.id, serviceName);
        if (!service) {
          failures.push(`${serviceName}: service is not tracked locally`);
          if (secretsOnly) break;
          continue;
        }
        const receipt = await syncHostingEnvVars({
          project: applyProject,
          environment: latestEnvironment,
          service,
          vars: { [action.resource.name]: value },
          deferDeployment: secretsOnly || isManualNativeDeploy(envSpec.deploy) || envSpec.deploy?.strategy === 'branch' && envSpec.deploy.trigger !== 'native',
          ...(secretsOnly ? { requireDeferredSecretUpdate: true } : {}),
        });
        if (!receipt.success) {
          failures.push(recaptchaRuntime ? `${serviceName}: the private write could not be verified` : `${serviceName}: ${receipt.error ?? receipt.message}`);
          if (secretsOnly) break;
        } else {
          appliedCount += 1;
          const receiptData = asRecord(receipt.data);
          if (receiptData?.deploymentDeferred === true) {
            deploymentDeferred = true;
          }
          if (receiptData?.runtimeRolloutRequired !== true) continue;
          runtimeRolloutRequired = true;
          const rolloutBaseline = receiptData.rolloutBaseline;
          if (rolloutBaseline) {
            rolloutBaselines[serviceName] = rolloutBaseline;
          }
        }
      }
      const counts = {
        requestedCount: destinationServices.length,
        appliedCount,
        failedCount: failures.length,
        skippedCount: secretsOnly ? destinationServices.length - appliedCount - failures.length : 0,
      };
      if (failures.length > 0) {
        return {
          success: false,
          message: `Failed to sync managed application secret ${key}`,
          error: failures.join('; '),
          data: { ...counts, bindingRecorded: false, failureStage: 'provider' },
        };
      }

      if (immutableContract || secretsOnly) {
        const expectedValueHash = immutableContract?.expectedValueHash ?? hashEnvValue(value);
        let verified = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const verificationEnvironment = ctx.repos.environments
            .findByProjectAndName(project.id, envName);
          if (!verificationEnvironment) {
            return blockedActionIdentity(
              action,
              `Environment ${envName} disappeared before ${key} could be verified.`
            );
          }
          bindingEnvironment = verificationEnvironment;
          let verificationObserved: ObservedState | null;
          try {
            verificationObserved = (await planService.observeEnvironment(
              applyProject,
              verificationEnvironment,
              envSpec,
              { hostingOnly: true }
            )).observed;
          } catch {
            verificationObserved = null;
          }
          const conflict = immutableContract && immutableSecretConflict({
            environment: verificationEnvironment,
            observed: verificationObserved,
            serviceNames: destinationServices,
            conflictsWith: immutableContract.conflictsWith,
          });
          if (conflict) {
            return {
              success: false,
              status: 'blocked',
              message: `Synced ${key}, but its immutable conflict boundary did not converge`,
              error: conflict.bindingPresent
                ? `Conflicting key ${conflict.key} has prior binding evidence.`
                : conflict.live.hasUnknownDestination
                  ? `Conflicting key ${conflict.key} is not verifiably absent from every target.`
                  : `Conflicting key ${conflict.key} is present on one or more targets.`,
              data: { ...counts, bindingRecorded: false, failureStage: 'verification' },
            };
          }
          const verifiedLive = liveHashesForSecret(
            verificationObserved,
            destinationServices,
            key
          );
          let targetsMatch = true;
          if (secretsOnly) {
            try { targetsMatch = scopedSecretObservation(verificationEnvironment, envSpec, verificationObserved, [key]).targetFingerprint === metadata?.targetFingerprint; }
            catch { targetsMatch = false; }
          }
          if (
            targetsMatch && verifiedLive.state === 'consistent'
            && verifiedLive.hash === expectedValueHash
          ) {
            verified = true;
            break;
          }
          if (immutableContract && verifiedLive.hashes.some((hash) => hash !== expectedValueHash)) {
            return {
              success: false,
              status: 'blocked',
              message: `Synced ${key}, but its immutable value did not converge`,
              error: `A live ${key} value differs from the reviewed fingerprint.`,
              data: { ...counts, bindingRecorded: false, failureStage: 'verification' },
            };
          }
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        if (!verified) {
          return {
            success: false,
            status: 'pending',
            message: `Provider acknowledged ${key}, but its reviewed value is not yet visible on every target`,
            error: `Re-run hv_plan after ${key} becomes observable; no binding was recorded.`,
            data: { ...counts, bindingRecorded: false, failureStage: 'verification' },
          };
        }
      }

      try {
        recordDelegatedSecretBinding({
          environment: bindingEnvironment,
          spec,
          environmentName: envName,
          key,
          value,
          applyRunId: executionContext.applyRunId,
          actionId: action.id,
        });
      } catch (error) {
        return {
          success: false,
          message: `Synced ${key}, but failed to record its accepted fingerprint`,
          error: error instanceof Error ? error.message : String(error),
          data: { ...counts, bindingRecorded: false, failureStage: 'binding' },
        };
      }

      return {
        success: true,
        message: hypervibeOwned
          ? `Installed Hypervibe-managed application secret ${key} on ${appliedCount} service(s)`
          : `Synced delegated secret ${key} to ${appliedCount} service(s)`,
        data: {
          ...counts,
          bindingRecorded: true,
          ...(deploymentDeferred ? { deploymentDeferred: true } : {}),
          ...(runtimeRolloutRequired ? { runtimeRolloutRequired: true } : {}),
          services: destinationServices,
          ...(Object.keys(rolloutBaselines).length > 0 ? { rolloutBaselines } : {}),
        },
      };
    }
    if (capability === 'stripe.hosting-env.sync') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      const service = ctx.repos.services.findByProjectAndName(project.id, action.resource.name);
      if (!latestEnvironment || !service) {
        return {
          success: false,
          message: `Cannot sync Stripe runtime variables to ${action.resource.name}`,
          error: !latestEnvironment
            ? `Environment "${envName}" is not tracked locally`
            : `Service "${action.resource.name}" is not tracked locally`,
        };
      }
      return applyStripeHostingEnvSync({
        project: applyProject,
        environment: latestEnvironment,
        environmentSpec: envSpec,
        service,
        action,
      });
    }
    if (capability === 'stripe.catalog.mutate') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      if (!latestEnvironment) {
        return {
          success: false,
          message: `Cannot converge Stripe catalog resource ${action.resource.name}`,
          error: `Environment "${envName}" is not tracked locally`,
        };
      }
      return applyStripeCatalogAction({
        environment: latestEnvironment,
        environmentSpec: envSpec,
        action,
      });
    }
    if (capability === 'stripe.webhook.mutate') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      if (!latestEnvironment) {
        return {
          success: false,
          message: `Cannot converge Stripe webhook ${action.resource.name}`,
          error: `Environment "${envName}" is not tracked locally`,
        };
      }
      return applyStripeWebhookAction({
        project: applyProject,
        environment: latestEnvironment,
        environmentSpec: envSpec,
        action,
      });
    }
    if (capability === 'hosting.env.remove') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      const service = ctx.repos.services.findByProjectAndName(project.id, action.resource.name);
      if (
        action.resource.provider !== envSpec.hosting.provider
        || !envSpec.services[action.resource.name]
      ) {
        return blockedActionIdentity(
          action,
          `Environment ${envName} allows env removal only from a declared ${envSpec.hosting.provider} service.`
        );
      }
      if (!latestEnvironment || !service) {
        return {
          success: false,
          message: `Cannot remove environment variables from ${action.resource.name}`,
          error: !latestEnvironment
            ? `Environment "${envName}" is not tracked locally`
            : `Service "${action.resource.name}" is not tracked locally`,
        };
      }
      const keys = stringArrayField(asRecord(action.metadata), 'keys');
      const retired = new Set([...(envSpec.removeEnvVars ?? []), ...(envSpec.services[action.resource.name]?.removeEnvVars ?? [])]);
      if (keys.length === 0 || keys.some(key => !retired.has(key))) return blockedActionIdentity(action, 'The selected service must declare each retired variable.');
      return removeHostingEnvVars({
        project: applyProject,
        environment: latestEnvironment,
        service,
        keys,
      });
    }
    if (capability === 'hosting.deploy-source.disconnect') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      if (!latestEnvironment) {
        return {
          success: false,
          status: 'blocked',
          message: `Cannot disconnect the provider-native deploy source for ${action.resource.name}`,
          error: `Environment "${envName}" is not tracked locally.`,
        };
      }
      return applyProviderNativeDeploySourceAction({
        project: applyProject,
        environment: latestEnvironment,
        action,
      });
    }
    if (capability === 'cache.provision') {
      return createCache(ctx, applyProject, envName, envSpec, action);
    }
    if (capability === 'cache.env.remove') {
      return unwireCache(ctx, applyProject, envName, envSpec, action);
    }
    if (capability === 'cache.destroy') {
      return destroyCache(ctx, applyProject, envName, action);
    }
    if (capability === 'cache.retained.destroy') {
      return destroyRetainedCache(ctx, applyProject, envName, action);
    }
    if (capability === 'database.provision') {
      return createDatabase(ctx, applyProject, envName, envSpec, action);
    }
    if (
      capability === 'database.migrate'
      || capability === 'storage.migrate'
      || capability === 'database.migration-target.destroy'
      || capability === 'storage.migration-target.destroy'
    ) {
      return applyDataMigrationAction({
        ctx,
        project: applyProject,
        spec,
        targetEnvironmentName: envName,
        action,
      });
    }
    if (
      capability === 'database.checkpoint.create'
      || capability === 'database.availability.configure'
      || capability === 'database.backup-policy.configure'
      || capability === 'database.replica.provision'
      || capability === 'database.replica.destroy'
    ) {
      return applyDatabaseResilienceAction({
        ctx,
        project: applyProject,
        environmentName: envName,
        environmentSpec: envSpec,
        action,
        confirmedActionIds,
      });
    }
    if (capability === 'database.seed') {
      return applyDatabaseSeed(ctx, applyProject, envName, action);
    }
    if (capability === 'database.destroy') {
      return destroyDatabase(ctx, applyProject, envName, action);
    }
    if (capability === 'database.retained.destroy') {
      return destroyRetainedDatabase(ctx, applyProject, envName, action);
    }
    if (capability === 'provider-resource.retained.destroy') {
      return destroyRetainedResource(ctx, applyProject, envName, action);
    }
    if (capability === 'hosting.task-service.destroy') {
      return destroyTaskService(ctx, applyProject, envName, action, observed);
    }
    if (capability === 'hosting.previous-service.destroy') {
      return destroyPreviousHostingService(ctx, applyProject, envName, action);
    }
    if (capability === 'hosting.previous-environment.destroy') {
      return destroyPreviousHostingBoundary(ctx, applyProject, envName, action, 'environment');
    }
    if (capability === 'hosting.previous-project.destroy') {
      return destroyPreviousHostingBoundary(ctx, applyProject, envName, action, 'project');
    }
    if (capability === 'hosting.service.destroy') {
      return destroyService(ctx, applyProject, spec, envName, action, observed);
    }
    if (capability === 'domain.configure') {
      return applyDomain(ctx, applyProject, envName, envSpec, action);
    }
    if (
      capability === 'email.runtime.sync'
      || capability === 'email.authorization.mutate'
      || capability === 'email.dns.sync'
      || capability === 'email.inbound.mutate'
      || capability === 'email.delivery-events.mutate'
      || capability === 'email.forwarding.mutate'
    ) {
      return applyEmailAction({
        project: applyProject,
        environmentName: envName,
        environmentSpec: envSpec,
        action,
        confirmedActionIds,
      });
    }
    if (capability === 'local.environment.record') {
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      return latestEnvironment
        ? { success: true, message: `Environment "${envName}" is recorded locally` }
        : {
            success: false,
            message: `Environment "${envName}" is not recorded locally`,
            error: 'Re-run hv_plan to create the local environment record.',
          };
    }
    if (capability === 'hosting.project.ensure') {
      return ensureHostingProject(ctx, applyProject, envName, envSpec.hosting.provider, action);
    }
    if (capability === 'hosting.service.converge') {
      if (
        action.resource.provider !== envSpec.hosting.provider
        || !envSpec.services[action.resource.name]
      ) {
        return {
          success: false,
          status: 'blocked',
          message: `Service action ${action.id} does not match the current environment spec`,
          error: `Reviewed target is ${action.resource.provider}/${action.resource.name}; expected provider ${envSpec.hosting.provider} and a declared service name.`,
        };
      }
      const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      const rawRecoveryMap = asRecord(latestEnvironment?.platformBindings)?.serviceCreateRecovery;
      const recoveryMap = asRecord(rawRecoveryMap);
      if (rawRecoveryMap !== undefined && (
        !recoveryMap
        || Object.prototype.hasOwnProperty.call(recoveryMap, action.resource.name)
      )) {
        return {
          success: false,
          status: 'blocked',
          message: `Service ${action.resource.name} has retained create-recovery state`,
          error: 'Resolve or explicitly clean up the retained provider service identity before applying another service create. No hosting mutation was attempted.',
        };
      }
      const result = await ensureServiceBootstrap(action.resource.name, requireNewWorkload);
      return bootstrapActionResultFromSummary(action, result);
    }
    return {
      success: false,
      status: 'blocked',
      message: `No action-scoped handler exists for ${action.id}`,
      error: 'Refusing to route an unrecognized plan action through a broader mutation path.',
    };
  };

  let result = await executor.execute({
    planRunId: planId,
    confirmActions: params.confirmActions,
    currentSpecRevision: params.specRevision,
    freshObservedFingerprint: freshFingerprint,
    freshIntegrationFingerprints,
    handler: recaptchaRuntime ? async (action, context) => {
      try {
        return redactExactValues(await handler(action, context), Object.values(recaptchaRuntime.values));
      } catch {
        return { success: false, status: 'blocked', message: 'Railway could not verify private installation. Prepare a fresh review before releasing the app.' };
      }
    } : handler,
  });

  // An all-noop plan never reaches the bootstrap fallback; hv_deploy still
  // means "deploy current code now", so force the pass when asked.
  const planIsAllNoop = loaded.document.actions.every((action) => action.type === 'noop');
  if (
    params.alwaysRunBootstrap
    && !deploymentPrerequisitePhase(loaded.document)
    && planIsAllNoop
    && !deployBootstrap
    && result.success
    && result.applyRunId
  ) {
    const forced = await ensureDeployBootstrap();
    if (!forced.success) {
      result = {
        ...result,
        success: false,
        error: String(forced.summary.error ?? 'Deploy failed'),
      };
    }
  }

  if (result.applyRunId) {
    const latestEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
    if (latestEnvironment) {
      recordRuntimeRolloutRequirements({
        environment: latestEnvironment,
        provider: envSpec.hosting.provider,
        observed,
        actions: loaded.document.actions,
        receipts: result.receipts,
        applyRunId: result.applyRunId,
      });
    }
  }

  return {
    kind: 'executed',
    envName,
    result,
    ...(deployBootstrap
      ? { bootstrapSummary: (deployBootstrap as { summary: Record<string, unknown> }).summary }
      : {}),
    actionScopedWarnings,
  };
}

function projectSpecReferencesService(spec: ProjectSpec, serviceName: string): boolean {
  return Object.values(spec.environments).some((environmentSpec) => Boolean(environmentSpec.services[serviceName]));
}

function environmentHasBinding(environment: Environment, serviceName: string): boolean {
  return Boolean(serviceBindingFor(environment, serviceName));
}

function localServiceBindingUse(params: {
  ctx: CommandContext;
  provider: string;
  projectId: string;
  providerScope?: Record<string, unknown>;
  serviceId: string;
  exclude?: { environmentId: string; source: 'current' | 'previous'; serviceName: string };
}): { environment: Environment; state: 'bound' | 'unknown' } | null {
  const environments = params.ctx.repos.projects.findAll()
    .flatMap((project) => params.ctx.repos.environments.findByProjectId(project.id));
  for (const environment of environments) {
    const platform = asRecord(environment.platformBindings);
    const sources = [
      { source: 'current' as const, bindings: platform },
      { source: 'previous' as const, bindings: asRecord(platform?.previousHosting) },
    ];
    for (const candidate of sources) {
      const candidateProvider = stringField(candidate.bindings, 'provider');
      const rawServices = candidate.bindings?.services;
      const rawRecoveries = candidate.bindings?.serviceCreateRecovery;
      if (!candidateProvider) {
        if (rawServices !== undefined || rawRecoveries !== undefined) {
          return { environment, state: 'unknown' };
        }
        continue;
      }
      if (candidateProvider === params.provider) {
        const projectId = stringField(candidate.bindings, 'projectId');
        if (!projectId) return { environment, state: 'unknown' };
        if (rawServices !== undefined) {
          const services = asRecord(rawServices);
          if (!services) return { environment, state: 'unknown' };
          for (const [serviceName, rawBinding] of Object.entries(services)) {
            if (params.exclude
              && params.exclude.environmentId === environment.id
              && params.exclude.source === candidate.source
              && params.exclude.serviceName === serviceName) {
              continue;
            }
            const binding = asRecord(rawBinding);
            const boundId = stringField(binding, 'serviceId') ?? stringField(binding, 'jobName');
            if (!serviceName.trim() || !binding || !boundId) {
              return { environment, state: 'unknown' };
            }
            if (boundId === params.serviceId) {
              if (params.providerScope) {
                const candidateScope = asRecord(candidate.bindings?.providerScope);
                if (!candidateScope) return { environment, state: 'unknown' };
                if (sortedRecordJson(candidateScope) !== sortedRecordJson(params.providerScope)) {
                  continue;
                }
              }
              return {
                environment,
                state: projectId === params.projectId ? 'bound' : 'unknown',
              };
            }
          }
        }
      }

      if (rawRecoveries === undefined) continue;
      const recoveries = asRecord(rawRecoveries);
      if (!recoveries) return { environment, state: 'unknown' };
      for (const [recoveryName, rawRecovery] of Object.entries(recoveries)) {
        const recoveryRecord = asRecord(rawRecovery);
        const rawProvider = stringField(recoveryRecord, 'provider');
        if (!recoveryName.trim() || !recoveryRecord || !rawProvider) {
          return { environment, state: 'unknown' };
        }
        if (rawProvider !== params.provider) continue;
        const recovery = parseHostingServiceCreateRecovery(rawRecovery);
        if (!recovery || !recovery.providerScope.projectId) {
          return { environment, state: 'unknown' };
        }
        if (recovery.serviceId === params.serviceId) {
          if (
            params.providerScope
            && sortedRecordJson(recovery.providerScope) !== sortedRecordJson(params.providerScope)
          ) {
            continue;
          }
          return {
            environment,
            state: recovery.providerScope.projectId === params.projectId ? 'bound' : 'unknown',
          };
        }
      }
    }
  }
  return null;
}

async function ensureHostingProject(
  ctx: CommandContext,
  project: Project,
  envName: string,
  provider: string,
  action: PlanAction
): Promise<ActionResult> {
  let environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return {
      success: false,
      message: 'Environment not found locally',
      error: `No local environment "${envName}"`,
    };
  }
  if (
    action.resource.provider !== provider
    || action.resource.name !== envName
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Project action ${action.id} does not match the current hosting target`,
      error: `Reviewed target is ${action.resource.provider}/${action.resource.name}; expected ${provider}/${envName}.`,
    };
  }

  const currentBindings = parseHostingBindings(environment);
  if (currentBindings.provider && currentBindings.provider !== provider) {
    const transition = prepareHostingBindingTransition({
      current: environment.platformBindings,
      target: { provider },
    });
    if (!transition.ok) {
      return {
        success: false,
        status: 'blocked',
        message: 'The current hosting scope cannot be safely retained for cleanup',
        error: transition.error,
      };
    }
    ctx.repos.environments.updatePlatformBindings(environment.id, transition.patch);
    environment = ctx.repos.environments.findById(environment.id) ?? environment;
  }

  const adapterResult = await adapterFactory.getHostingAdapter(project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return {
      success: false,
      message: `Cannot ensure ${provider} project`,
      error: adapterResult.error ?? `${provider} hosting adapter is unavailable`,
    };
  }
  if (adapterResult.adapter.name !== action.resource.provider) {
    return {
      success: false,
      status: 'blocked',
      message: 'Hosting adapter does not match the reviewed project action',
      error: `Plan targets ${action.resource.provider}, but resolved ${adapterResult.adapter.name}.`,
    };
  }
  const receipt = await adapterResult.adapter.ensureProject(project.name, environment);
  if (!receipt.success) {
    return {
      success: false,
      message: receipt.message,
      error: receipt.error,
      data: receipt.data,
    };
  }

  const refreshedBindings = parseHostingBindings(
    ctx.repos.environments.findById(environment.id) ?? environment
  );
  const projectId = stringField(asRecord(receipt.data), 'projectId') ?? refreshedBindings.projectId;
  const environmentId = stringField(asRecord(receipt.data), 'environmentId');
  const rawProviderBindings = asRecord(receipt.data)?.providerBindings;
  if (rawProviderBindings !== undefined && !asRecord(rawProviderBindings)) {
    return {
      success: false,
      status: 'blocked',
      message: `${provider} returned an invalid provider binding`,
      error: 'Provider-owned project binding data must be an object.',
      data: receipt.data,
    };
  }
  const providerBindings = asRecord(rawProviderBindings) ?? {};
  if (!projectId) {
    return {
      success: false,
      message: receipt.message,
      error: `${provider} reported success without a project ID and no existing project binding could be verified.`,
      data: receipt.data,
    };
  }
  const transition = prepareHostingBindingTransition({
    current: (ctx.repos.environments.findById(environment.id) ?? environment).platformBindings,
    target: {
      provider,
      projectId,
      ...(environmentId ? { environmentId } : {}),
      providerBindings,
      created: receipt.data?.created === true,
    },
  });
  if (!transition.ok) {
    return {
      success: false,
      status: 'blocked',
      message: 'The current hosting scope cannot be safely retained for cleanup',
      error: transition.error,
      data: receipt.data,
    };
  }
  const updated = ctx.repos.environments.updatePlatformBindings(environment.id, transition.patch);
  const updatedBindings = parseHostingBindings(updated ?? environment);
  return {
    success: true,
    message: receipt.message,
    data: {
      provider,
      projectId,
      ...(updatedBindings.environmentId ? { environmentId: updatedBindings.environmentId } : {}),
      created: receipt.data?.created === true,
      ...(Object.keys(providerBindings).length > 0 ? { providerBindings } : {}),
    },
  };
}

/** Reconstruct the exact shared project used to preview this environment without writing it before provider verification. */
function reviewedHostingEnvironment(
  project: Project, environment: Environment | null, action: PlanAction, planService: PlanService
): Environment | null {
  if (action.metadata?.reviewedProjectBinding === undefined) return environment;
  const review = asRecord(action.metadata.reviewedProjectBinding);
  const projectId = stringField(review, 'projectId');
  if (!environment || !projectId || environment.name !== action.resource.name) return null;
  const previous = environment.platformBindings.projectId ?? null;
  if (previous !== review?.previousId && previous !== projectId) return null;
  const current = planService.sharedProjectBindingForEnvironment(project, environment.name, environment, action.resource.provider);
  if ('error' in current) return null;
  const bindings = current.bindings ?? environment.platformBindings;
  return bindings.provider === action.resource.provider && bindings.projectId === projectId
    ? { ...environment, platformBindings: bindings } : null;
}

async function ensureHostingEnvironment(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction,
  planService: PlanService
): Promise<ActionResult> {
  const reviewedEnvironment = () => reviewedHostingEnvironment(project,
    ctx.repos.environments.findByProjectAndName(project.id, envName), action, planService);
  const environment = reviewedEnvironment();
  if (!environment) {
    return {
      success: false,
      message: 'Environment not found locally',
      error: `The reviewed hosting target for ${envName} is missing or changed. Run hv_plan again.`,
    };
  }
  if (
    action.resource.name !== envName
    || action.resource.provider !== project.defaultPlatform
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Environment action ${action.id} does not match the current hosting target`,
      error: `Reviewed target is ${action.resource.provider}/${action.resource.name}; expected ${project.defaultPlatform}/${envName}.`,
    };
  }

  const currentBindings = parseHostingBindings(environment);
  if (!currentBindings.projectId) {
    return {
      success: false,
      message: `Cannot ensure provider environment "${envName}"`,
      error: 'Provider project binding is missing. The explicit project action must complete first.',
    };
  }

  const adapterResult = await adapterFactory.getHostingAdapter(project);
  if (
    !adapterResult.success
    || !adapterResult.adapter
    || typeof adapterResult.adapter.ensureEnvironment !== 'function'
  ) {
    return {
      success: false,
      message: `Cannot ensure provider environment "${envName}"`,
      error: adapterResult.error
        ?? `${action.resource.provider} does not implement explicit environment lifecycle`,
    };
  }
  if (adapterResult.adapter.name !== action.resource.provider) {
    return {
      success: false,
      status: 'blocked',
      message: 'Hosting adapter does not match the reviewed environment action',
      error: `Plan targets ${action.resource.provider}, but resolved ${adapterResult.adapter.name}.`,
    };
  }

  const target = action.metadata?.reviewedProjectBinding === undefined ? environment : reviewedEnvironment();
  if (!target || target.id !== environment.id || target.platformBindings.environmentId !== environment.platformBindings.environmentId) {
    return { success: false, status: 'blocked', message: 'The reviewed environment binding changed. Run hv_plan again.' };
  }
  const receipt = await adapterResult.adapter.ensureEnvironment(target);
  if (!receipt.success) {
    return {
      success: false,
      message: receipt.message,
      error: receipt.error,
      data: receipt.data,
    };
  }

  const receiptData = asRecord(receipt.data);
  const projectId = stringField(receiptData, 'projectId') ?? currentBindings.projectId;
  const environmentId = stringField(receiptData, 'environmentId');
  const expectedEnvironmentId = stringField(asRecord(action.metadata), 'expectedEnvironmentId');
  if (projectId !== currentBindings.projectId) {
    return {
      success: false,
      message: receipt.message,
      error: `${action.resource.provider} returned project ${projectId}, but the reviewed action targets bound project ${currentBindings.projectId}.`,
      data: receipt.data,
    };
  }
  if (!environmentId) {
    return {
      success: false,
      message: receipt.message,
      error: `${action.resource.provider} reported success without an environment ID.`,
      data: receipt.data,
    };
  }
  if (expectedEnvironmentId && environmentId !== expectedEnvironmentId) {
    return {
      success: false,
      message: receipt.message,
      error: `${action.resource.provider} returned environment ${environmentId}, but the reviewed action observed ${expectedEnvironmentId}.`,
      data: receipt.data,
    };
  }

  const saveBinding = () => ctx.repos.environments.updatePlatformBindings(environment.id, {
    provider: action.resource.provider, projectId, environmentId,
  });
  if (action.metadata?.reviewedProjectBinding !== undefined) {
    const saved = getDb().transaction(() => {
      const latest = reviewedEnvironment();
      return latest?.id === environment.id && latest.platformBindings.environmentId === environment.platformBindings.environmentId
        && saveBinding() !== null;
    }).immediate();
    if (!saved) return { success: false, status: 'blocked', message: 'The shared project binding changed while verifying the environment. Run hv_plan again.',
      data: { projectId, environmentId } };
  } else saveBinding();
  const created = receiptData?.created === true;
  const data = {
    provider: action.resource.provider,
    projectId,
    environmentId,
    created,
  };
  if (created) {
    return {
      success: false,
      status: 'pending',
      message: `${receipt.message}. The provider environment is now bound; re-run hv_plan so storage, databases, and services are planned from fresh live observation.`,
      data,
    };
  }
  return {
    success: true,
    message: receipt.message,
    data,
  };
}

async function applyDomain(
  ctx: CommandContext,
  project: Project,
  envName: string,
  environmentSpec: EnvironmentSpec,
  action: PlanAction
): Promise<ActionResult> {
  let environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return {
      success: false,
      message: 'Environment not found locally',
      error: `No local environment "${envName}"`,
    };
  }
  if (action.type === 'destroy') {
    const metadata = asRecord(action.metadata);
    const bindings = parseHostingBindings(environment);
    const domainBinding = bindings.domainDns;
    if (hasOwnedDnsRecords(environment, 'hosting-domain')) return {
      success: false, status: 'blocked', message: 'Preserve the hosting domain claim until its owned DNS is removed by a reviewed OpenTofu plan.',
    };
    const reviewedRecordIds = stringArrayField(metadata, 'dnsRecordIds').sort();
    const currentRecordIds = (domainBinding?.records ?? []).map((record) => record.id).sort();
    const bindingMatches = action.metadata?.operation === DOMAIN_DETACH_OPERATION
      && action.resource.provider === environmentSpec.hosting.provider
      && !environmentSpec.domain
      && domainBinding?.name === action.resource.name
      && stringField(metadata, 'projectId') === bindings.projectId
      && stringField(metadata, 'serviceName') === domainBinding.serviceName
      && stringField(metadata, 'serviceId') === domainBinding.serviceId
      && stringField(metadata, 'environmentId') === domainBinding.environmentId
      && stringField(metadata, 'providerDomainId') === domainBinding.providerDomainId
      && stringField(metadata, 'zoneId') === domainBinding.zoneId
      && (domainBinding.dnsEngineRemoved !== true || metadata?.dnsEngineRemoved === true)
      && JSON.stringify(reviewedRecordIds) === JSON.stringify(currentRecordIds);
    if (!bindingMatches) {
      return {
        success: false,
        status: 'blocked',
        message: `Domain teardown ${action.id} no longer matches desired state`,
        error: 'The reviewed provider or DNS identities changed, the domain was re-declared, or the environment binding is incomplete. Re-run hv_plan.',
      };
    }

    let verifiedDnsAbsence: { zoneFingerprint: string; connectionId: string } | undefined;
    if (metadata?.dnsCancellationVerified === true) {
      const proof = asRecord(metadata.dnsCancellationProof);
      const zoneFingerprint = stringField(proof, 'zoneFingerprint');
      const connectionId = stringField(proof, 'connectionId');
      if (domainBinding.dnsStagePending !== true || !domainBinding.dnsSelection || domainBinding.zoneId
        || !Array.isArray(domainBinding.records) || domainBinding.records.length !== 0 || !zoneFingerprint || !connectionId) {
        return { success: false, status: 'blocked', message: 'The pending attachment or reviewed DNS absence evidence changed. Run hv_plan again.' };
      }
      const absence = await verifyDnsTrafficAbsent({ ctx, project, domain: action.resource.name,
        zone: dnsZoneIdentity(domainBinding.dnsSelection), connectionScope: domainBinding.dnsSelection.connectionScope,
        expected: { zoneFingerprint, connectionId } });
      if (!absence.ready) return { success: false, status: 'blocked', message: absence.reason };
      verifiedDnsAbsence = { zoneFingerprint: absence.zoneFingerprint, connectionId: absence.connectionId };
    }
    const result = await teardownCustomDomain({
      project,
      environment,
      domain: action.resource.name,
      verifiedDnsAbsence,
    });
    if (!result.success) {
      return {
        success: false,
        message: `Domain teardown failed for ${action.resource.name}`,
        error: result.error ?? 'Domain teardown failed',
        data: result as unknown as Record<string, unknown>,
      };
    }

    const serviceName = domainBinding.serviceName!;
    const services = { ...(bindings.services ?? {}) };
    const serviceBinding = services[serviceName];
    if (serviceBinding) {
      services[serviceName] = {
        ...serviceBinding,
        customDomains: (serviceBinding.customDomains ?? [])
          .filter((domain) => domain !== action.resource.name),
      };
    }
    ctx.repos.environments.updatePlatformBindings(environment.id, {
      services,
      domainDns: undefined,
    });
    return {
      success: true,
      message: `Detached domain ${action.resource.name} after verifying DNS cleanup or absence`,
      data: result as unknown as Record<string, unknown>,
    };
  }
  if (
    action.resource.provider !== environmentSpec.hosting.provider
    || action.resource.name !== environmentSpec.domain
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Domain action ${action.id} does not match the current environment spec`,
      error: `Reviewed target is ${action.resource.provider}/${action.resource.name}; expected ${environmentSpec.hosting.provider}/${environmentSpec.domain ?? 'no domain'}.`,
    };
  }
  const metadata = asRecord(action.metadata);
  if (metadata?.operation === 'domainDnsReady' && metadata.dnsEngineReady === true) {
    const adapter = await ctx.adapterFactory.getProviderAdapter(environmentSpec.hosting.provider, project);
    if (!adapter.success || !adapter.adapter?.observe) return { success: false, status: 'blocked', message: 'The hosting certificate cannot be observed.' };
    const observed = await adapter.adapter.observe(environment);
    const bindings = parseHostingBindings(environment);
    const binding = bindings.domainDns;
    const serviceName = desiredDomainServiceName(environmentSpec);
    const serviceId = serviceName ? bindings.services?.[serviceName]?.serviceId : undefined;
    const target = observedDomainService(observed, { projectId: bindings.projectId,
      environmentId: bindings.environmentId, serviceName, serviceId });
    const owners = observed.services.filter(service => service.customDomains.includes(action.resource.name));
    const status = target?.customDomainStatus?.[action.resource.name];
    if (!target || owners.length !== 1 || owners[0] !== target || binding?.name !== action.resource.name
      || binding.serviceName !== serviceName || binding.serviceId !== serviceId || binding.environmentId !== bindings.environmentId
      || !binding.providerDomainId || status?.providerDomainId !== binding.providerDomainId) return { success: false, status: 'blocked', message: 'The exact hosting domain identity changed. Run hv_plan again.' };
    return status.providerVerified === true
      ? { success: true, message: 'The provider verified the custom domain and its DNS.' }
      : { success: false, status: 'pending', message: 'DNS is configured; hosting certificate verification is still pending.' };
  }
  const serviceName = desiredDomainServiceName(environmentSpec);
  let bindings = parseHostingBindings(environment);
  const target = {
    projectId: stringField(metadata, 'projectId'),
    environmentId: stringField(metadata, 'environmentId'),
    serviceName: stringField(metadata, 'serviceName'),
    serviceId: stringField(metadata, 'serviceId'),
  };
  const retarget = metadata?.operation === DOMAIN_RETARGET_OPERATION;
  if (!serviceName || target.serviceName !== serviceName || !target.serviceId || !target.projectId || !target.environmentId
    || bindings.provider !== action.resource.provider || bindings.projectId !== target.projectId
    || bindings.environmentId !== target.environmentId || bindings.services?.[serviceName]?.serviceId !== target.serviceId) {
    return { success: false, status: 'blocked', message: `Domain target ${action.id} changed or is not yet bound`,
      error: 'The reviewed unique public web service and its exact project/environment/service identities are required. Re-run hv_plan after service creation or binding changes.' };
  }
  if (retarget && (action.type !== 'replace' || action.requiresConfirm !== true
    || providerRegistry.getMetadata(action.resource.provider)?.lifecycle?.hosting?.customDomainRetarget !== 'managed')) {
    return { success: false, status: 'blocked', message: `Domain retarget is not authorized for ${action.resource.provider}`,
      error: 'This provider does not admit the reviewed, confirmation-gated service-to-service domain operation.' };
  }
  if (!retarget && bindings.domainDns?.providerDomainId
    && stringField(metadata, 'providerDomainId') !== bindings.domainDns.providerDomainId) {
    return { success: false, status: 'blocked', message: `Reviewed provider-domain identity changed for ${action.resource.name}`,
      error: 'The current domain binding no longer matches the reviewed provider-domain ID. Re-run hv_plan.' };
  }
  const adapterResult = await ctx.adapterFactory.getProviderAdapter(action.resource.provider, project);
  const adapter = adapterResult.adapter as IProviderAdapter | undefined;
  if (!adapterResult.success || !adapter?.capabilities.supportsObserve || typeof adapter.observe !== 'function') {
    return { success: false, status: 'blocked', message: `Cannot verify the exact service for ${action.resource.name}`,
      error: adapterResult.error ?? 'Live service observation is required before domain changes.' };
  }
  let observed;
  try {
    await adapter.configureTarget?.({ region: environmentSpec.hosting.region });
    observed = await adapter.observe(environment);
  } catch (error) {
    return { success: false, status: 'blocked', message: `Cannot re-observe ${action.resource.name}`,
      error: error instanceof Error ? error.message : String(error) };
  }
  const targetService = observedDomainService(observed, target);
  const owners = observed.services.filter(service => service.customDomains.includes(action.resource.name));
  const sameServiceRecreateAbsent = !retarget && action.type === 'replace' && action.requiresConfirm === true
    && environmentSpec.domainRecreateRevision
    && stringField(metadata, 'domainRecreateRevision') === environmentSpec.domainRecreateRevision
    && bindings.domainDns?.recreateRevision !== environmentSpec.domainRecreateRevision
    && bindings.domainDns?.creationAcknowledged !== true && owners.length === 0;
  if (!targetService || owners.length > 1) {
    return { success: false, status: 'blocked', message: `Domain target ${action.id} is unknown or ambiguous`,
      error: 'The exact public service was not observed in the reviewed scope, or multiple services own the hostname. No mutation was attempted.' };
  }
  if (retarget) {
    if (!getDnsBindingIdentity(environment) || hasOwnedDnsRecords(environment, 'hosting-domain')) return { success: false, status: 'blocked',
      message: 'Preserve the old hosting attachment until its DNS is removed by the reviewed OpenTofu plan and retained ownership is available.' };
    const previous = domainRetargetBindingSchema.safeParse(metadata?.previousDomain);
    const previousService = previous.success ? observedDomainService(observed, {
      projectId: target.projectId, ...previous.data,
    }) : undefined;
    if (!previous.success || !isDeepStrictEqual(metadata?.previousDomain, bindings.domainDns)
      || previous.data.name !== action.resource.name || previous.data.environmentId !== target.environmentId
      || bindings.services?.[previous.data.serviceName]?.serviceId !== previous.data.serviceId
      || previous.data.serviceId === target.serviceId || !previousService
      || (owners.length === 1 && (owners[0] !== previousService
        || owners[0].customDomainStatus?.[action.resource.name]?.providerDomainId !== previous.data.providerDomainId))) {
      return { success: false, status: 'blocked', message: `Domain retarget ${action.id} no longer matches reviewed ownership`,
        error: 'The old domain/DNS snapshot, current owner, or destination identity changed. No mutation was attempted; re-run hv_plan.' };
    }
    const result = await teardownCustomDomain({ project, environment, domain: action.resource.name });
    if (!result.success) return { success: false, message: `Domain retarget cleanup failed for ${action.resource.name}`,
      error: result.error ?? 'Exact provider/DNS cleanup was not completed; the old binding remains for recovery.' };
    const services = { ...(bindings.services ?? {}) };
    const oldService = services[previous.data.serviceName]!;
    services[previous.data.serviceName] = { ...oldService,
      customDomains: (oldService.customDomains ?? []).filter(domain => domain !== action.resource.name) };
    ctx.repos.environments.updatePlatformBindings(environment.id, { services, domainDns: undefined });
    environment = ctx.repos.environments.findById(environment.id)!;
    bindings = parseHostingBindings(environment);
  } else if ((owners.length === 1 && owners[0] !== targetService)
    || (metadata?.operation !== DOMAIN_ADOPT_OPERATION && bindings.domainDns && (bindings.domainDns.name !== action.resource.name
      || bindings.domainDns.serviceName !== serviceName || bindings.domainDns.serviceId !== target.serviceId
      || bindings.domainDns.environmentId !== target.environmentId
      || !bindings.domainDns.providerDomainId
      || (!sameServiceRecreateAbsent && (owners.length !== 1
        || owners[0]?.customDomainStatus?.[action.resource.name]?.providerDomainId !== bindings.domainDns.providerDomainId))))) {
    return { success: false, status: 'blocked', message: `Domain ${action.resource.name} belongs to a different target`,
      error: 'The exact bound provider-domain ID must be observed before retrying. Ordinary attach and recreate cannot adopt a replacement or repeat an unverified create.' };
  }
  if (metadata?.operation === DOMAIN_ADOPT_OPERATION) {
    const providerDomainId = stringField(metadata, 'providerDomainId');
    const projectId = stringField(metadata, 'projectId');
    const serviceName = stringField(metadata, 'serviceName');
    const serviceId = stringField(metadata, 'serviceId');
    const environmentId = stringField(metadata, 'environmentId');
    const bindings = parseHostingBindings(environment);
    const serviceBinding = serviceName ? bindings.services?.[serviceName] : undefined;
    const exactLegacyBinding = Boolean(
      providerDomainId
      && projectId
      && serviceName
      && serviceId
      && environmentId
      && bindings.provider === action.resource.provider
      && bindings.projectId === projectId
      && bindings.environmentId === environmentId
      && (!bindings.domainDns?.name || bindings.domainDns.name === action.resource.name)
      && (!bindings.domainDns?.serviceName || bindings.domainDns.serviceName === serviceName)
      && (!bindings.domainDns?.serviceId || bindings.domainDns.serviceId === serviceId)
      && (!bindings.domainDns?.environmentId || bindings.domainDns.environmentId === environmentId)
      && (!bindings.domainDns?.providerDomainId || bindings.domainDns.providerDomainId === providerDomainId)
      && serviceBinding?.serviceId === serviceId
    );
    if (!exactLegacyBinding) {
      return {
        success: false,
        status: 'blocked',
        message: `Legacy domain adoption ${action.id} no longer matches local state`,
        error: 'The reviewed provider, environment, service, or legacy hostname binding changed. Re-run hv_plan.',
      };
    }

    const normalizedDomain = action.resource.name.toLowerCase();
    const matches = observed.services.filter((service) => (
      service.name === serviceName
      && service.externalId === serviceId
      && service.customDomains.some((domain) => domain.toLowerCase() === normalizedDomain)
    ));
    const observedDomainStatus = matches.length === 1
      ? Object.entries(matches[0]!.customDomainStatus ?? {})
          .find(([domain]) => domain.toLowerCase() === normalizedDomain)?.[1]
      : undefined;
    if (
      matches.length !== 1 || !completeHostingDomainInventory(observed, { provider: action.resource.provider, projectId, environmentId })
      || observedDomainStatus?.providerDomainId !== providerDomainId || observedDomainStatus?.providerVerified !== true
    ) {
      return {
        success: false,
        status: 'blocked',
        message: `Provider identity for ${action.resource.name} changed before adoption`,
        error: 'The exact reviewed domain, service, or provider-domain identity was not re-observed. No binding was changed; re-run hv_plan.',
      };
    }

    const existingDomainBinding = bindings.domainDns?.name === action.resource.name
      ? bindings.domainDns
      : {};
    ctx.repos.environments.updatePlatformBindings(environment.id, {
      services: {
        ...(bindings.services ?? {}),
        [serviceName!]: {
          ...serviceBinding!,
          customDomains: Array.from(new Set([
            ...(serviceBinding!.customDomains ?? []),
            action.resource.name,
          ])),
        },
      },
      domainDns: {
        records: [],
        ...existingDomainBinding,
        name: action.resource.name,
        proxied: booleanField(metadata, 'domainProxy') ?? environmentSpec.domainProxy ?? true,
        providerDomainId,
        serviceName,
        serviceId,
        environmentId,
      },
    });
    return {
      success: true,
      message: `Adopted the existing ${action.resource.provider} domain identity without changing provider or DNS resources`,
      data: {
        applied: 1,
        skipped: 0,
        providerMutations: 0,
        providerDomainId,
        projectId,
        serviceName,
        serviceId,
        environmentId,
      },
    };
  }
  const recreateRequested = action.type === 'replace' && !retarget;
  const reviewedRecreateRevision = stringField(asRecord(action.metadata), 'domainRecreateRevision');
  if (
    recreateRequested
    && (
      !environmentSpec.domainRecreateRevision
      || reviewedRecreateRevision !== environmentSpec.domainRecreateRevision
    )
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Domain replacement ${action.id} no longer matches desired state`,
      error: 'The reviewed domain recreate revision changed or was removed. Re-run hv_plan.',
    };
  }

  const effectiveDomainProxy = booleanField(
    asRecord(action.metadata) ?? {},
    'domainProxy'
  ) ?? environmentSpec.domainProxy ?? true;
  const result = await setupCustomDomain({
    project,
    environment,
    domain: action.resource.name,
    serviceName,
    trafficProxied: effectiveDomainProxy,
    recreate: recreateRequested,
    dnsZone: environmentSpec.dns?.zone.name,
  });
  if (
    (result.customDomainAttached || result.creationAcknowledged)
    && result.customDomainId
  ) {
    const bindings = parseHostingBindings(environment);
    const serviceName = result.service;
    const serviceBinding = serviceName ? bindings.services?.[serviceName] : undefined;
    const sameAttachment = bindings.domainDns?.name === action.resource.name
      && bindings.domainDns.providerDomainId === result.customDomainId
      && bindings.domainDns.serviceId === serviceBinding?.serviceId
      && bindings.domainDns.environmentId === bindings.environmentId;
    const records = new Map((sameAttachment ? bindings.domainDns?.records ?? [] : []).map(record => [record.id, record]));
    for (const record of result.dnsRecords ?? []) records.set(record.id, {
      id: record.id, name: record.name, type: record.type, target: record.target,
    });
    ctx.repos.environments.updatePlatformBindings(environment.id, {
      ...(result.customDomainAttached && serviceName && serviceBinding
        ? {
          services: {
            ...(bindings.services ?? {}),
            [serviceName]: {
              ...serviceBinding,
              customDomains: Array.from(new Set([
                ...(serviceBinding.customDomains ?? []),
                action.resource.name,
              ])),
            },
          },
        }
        : {}),
      domainDns: {
        ...(bindings.domainDns?.name === action.resource.name ? bindings.domainDns : {}),
        ...(!bindings.domainDns && environmentSpec.dns && !hasOwnedDnsRecords(environment, 'hosting-domain')
          ? { dnsStagePending: true, dnsSelection: { provider: environmentSpec.dns.provider, zone: environmentSpec.dns.zone,
            ...(environmentSpec.dns.connectionScope ? { connectionScope: environmentSpec.dns.connectionScope } : {}) } }
          : {}),
        name: action.resource.name,
        proxied: effectiveDomainProxy,
        ...(result.customDomainId ? { providerDomainId: result.customDomainId } : {}),
        creationAcknowledged: result.creationAcknowledged === true ? true : undefined,
        ...(serviceName ? { serviceName } : {}),
        ...(serviceBinding?.serviceId ? { serviceId: serviceBinding.serviceId } : {}),
        ...(bindings.environmentId ? { environmentId: bindings.environmentId } : {}),
        ...(result.zone?.id ? { zoneId: result.zone.id } : {}),
        records: [...records.values()],
        ...(!retarget && environmentSpec.domainRecreateRevision
          ? { recreateRevision: environmentSpec.domainRecreateRevision }
          : {}),
      },
    });
  }
  if (result.pending) {
    return {
      success: true,
      status: 'pending',
      message: `Recorded the hosting attachment for ${action.resource.name}; run hv_plan to review its DNS records through OpenTofu`,
      data: result as unknown as Record<string, unknown>,
    };
  }
  if (result.success) {
    return {
      success: true,
      message: `Configured domain ${action.resource.name}`,
      data: result as unknown as Record<string, unknown>,
    };
  }
  return {
    success: false,
    message: `Domain setup failed for ${action.resource.name}`,
    error: result.error ?? result.dnsError ?? result.customDomainError ?? 'Domain setup failed',
    data: result as unknown as Record<string, unknown>,
  };
}

async function destroyTaskService(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction,
  observed: ObservedState | null
): Promise<ActionResult> {
  const target = serviceDeleteTarget(action);
  if (!target) {
    return {
      success: false,
      message: 'Task service cleanup target is incomplete',
      error: `No exact provider service scope was recorded for ${action.resource.name}. Re-run hv_plan.`,
    };
  }
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  const bindings = asRecord(environment?.platformBindings);
  const currentProjectId = stringField(bindings, 'projectId');
  const currentEnvironmentId = stringField(bindings, 'environmentId');
  if (
    !environment
    || stringField(bindings, 'provider') !== action.resource.provider
    || target.scope.scope !== providerServiceDeleteScope(action.resource.provider)
    || target.scope.projectId !== currentProjectId
    || (target.scope.scope === 'environment' && target.scope.environmentId !== currentEnvironmentId)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Task service cleanup scope changed after planning',
      error: 'The current provider project/environment no longer matches the reviewed task cleanup target. Re-run hv_plan.',
    };
  }
  const plannedFingerprint = stringField(asRecord(action.metadata), 'bindingsFingerprint');
  const taskIdentity = {
    provider: action.resource.provider,
    projectId: target.scope.projectId,
    ...(target.scope.scope === 'environment'
      ? { environmentId: target.scope.environmentId }
      : {}),
    serviceName: action.resource.name,
    serviceId: target.serviceId,
  };
  if (!plannedFingerprint || bindingIdentityFingerprint(taskIdentity) !== plannedFingerprint) {
    return {
      success: false,
      status: 'blocked',
      message: 'Task cleanup identity does not match the reviewed target',
      error: 'The task provider, name, scope, or external id changed after planning. Re-run hv_plan.',
    };
  }
  if (
    !observed
    || observed.provider !== action.resource.provider
    || observed.completeness?.services !== 'complete'
    || observed.projectId !== target.scope.projectId
    || (target.scope.scope === 'environment' && observed.environmentId !== target.scope.environmentId)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Task service observation is incomplete',
      error: 'A complete fresh observation of the exact provider project/environment is required before task cleanup.',
    };
  }
  const identityMatches = observed.services.filter((service) => (
    service.name === action.resource.name || service.externalId === target.serviceId
  ));
  const exactMatches = identityMatches.filter((service) => (
    service.name === action.resource.name && service.externalId === target.serviceId
  ));
  if (identityMatches.length > 1 || (identityMatches.length === 1 && exactMatches.length !== 1)) {
    return {
      success: false,
      status: 'blocked',
      message: 'Task service observation does not match the reviewed identity',
      error: 'Fresh observation found a duplicate or mismatched task name/provider id. No provider mutation was attempted.',
    };
  }
  const observedPresent = exactMatches.length === 1;
  if (!observedPresent && target.scope.scope === 'project') {
    return {
      success: false,
      status: 'blocked',
      message: 'Project-scoped task service absence requires exact provider verification',
      error: 'The aggregate service inventory is not sufficient to authorize a project-scoped provider mutation.',
    };
  }

  const adapterResult = await adapterFactory.getProviderAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: `${action.resource.provider} adapter unavailable`, error: adapterResult.error };
  }
  const adapter = adapterResult.adapter as { deleteService?: (serviceId: string, scope: HostingServiceDeleteScope, options: HostingServiceDeleteOptions) => Promise<{ success: boolean; error?: string; message?: string; alreadyAbsent?: boolean }> };
  if (typeof adapter.deleteService !== 'function') {
    return {
      success: false,
      message: `${action.resource.provider} does not support service deletion via Hypervibe`,
      error: `Manual cleanup required: ${action.resource.provider} service ${target.serviceId}`,
    };
  }

  const sharedBinding = localServiceBindingUse({
    ctx,
    provider: action.resource.provider,
    projectId: target.scope.projectId,
    serviceId: target.serviceId,
  });
  if (target.scope.scope === 'project' && sharedBinding) {
    return {
      success: false,
      status: 'blocked',
      message: 'Task cleanup target is shared by a managed service binding',
      error: `${sharedBinding.environment.name} still binds or may bind the reviewed provider resource. Hypervibe will not issue a project-scoped service deletion.`,
    };
  }
  const deleted = await adapter.deleteService(
    target.serviceId,
    target.scope,
    { allowMutation: observedPresent && sharedBinding === null }
  );
  if (!deleted.success) {
    return {
      success: false,
      message: `Failed to delete leftover task service ${action.resource.name}`,
      error: deleted.error,
    };
  }
  if (!observedPresent && deleted.alreadyAbsent !== true) {
    return {
      success: false,
      message: `Failed to verify leftover task service ${action.resource.name} was already absent`,
      error: 'The environment-scoped provider adapter did not return an exact already-absent result; no cleanup was reported.',
    };
  }

  return {
    success: true,
    message: deleted.alreadyAbsent
      ? `Leftover task service ${action.resource.name} is already absent from the exact provider scope`
      : `Deleted leftover task service ${action.resource.name}${deleted.message ? ` (${deleted.message})` : ''}`,
    data: {
      serviceId: target.serviceId,
      ...(deleted.alreadyAbsent ? { alreadyAbsent: true } : {}),
    },
  };
}

/**
 * Delete a service left running on the hosting provider abandoned by a
 * provider switch. Resolves the OLD provider's adapter (not the current
 * hosting adapter) and prunes the previousHosting stash as services go.
 */
async function destroyPreviousHostingService(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const previousHosting = asRecord((environment.platformBindings as Record<string, unknown>).previousHosting);
  const services = asRecord(previousHosting?.services) ?? {};
  const binding = asRecord(services[action.resource.name]);
  const serviceId = stringField(binding, 'serviceId') ?? stringField(binding, 'jobName');
  const target = serviceDeleteTarget(action);
  const cleanupBoundary = stringField(asRecord(action.metadata), 'cleanupBoundary');
  const reviewedServiceId = stringField(asRecord(action.metadata), 'serviceId');
  const retainedProviderScope = asRecord(previousHosting?.providerScope);
  const plannedRetainedProviderScope = asRecord(action.metadata?.retainedProviderScope);
  const retainedProjectId = stringField(retainedProviderScope, 'projectId')
    ?? stringField(previousHosting, 'projectId');
  const retainedEnvironmentId = stringField(retainedProviderScope, 'environmentId')
    ?? stringField(previousHosting, 'environmentId');
  if (
    !previousHosting
    || stringField(previousHosting, 'provider') !== action.resource.provider
    || !['services', 'project'].includes(cleanupBoundary ?? '')
    || !serviceId
    || reviewedServiceId !== serviceId
    || !target
    || target.scope.scope !== providerServiceDeleteScope(action.resource.provider)
    || target.serviceId !== serviceId
    || target.scope.projectId !== retainedProjectId
    || (target.scope.scope === 'environment'
      && target.scope.environmentId !== retainedEnvironmentId)
    || Boolean(retainedProviderScope) !== Boolean(plannedRetainedProviderScope)
    || (retainedProviderScope && plannedRetainedProviderScope
      && sortedRecordJson(retainedProviderScope) !== sortedRecordJson(plannedRetainedProviderScope))
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Previous-provider service binding does not match the reviewed target',
      error: `The retained ${action.resource.provider} binding for "${action.resource.name}" changed or is absent. Re-run hv_plan before cleanup.`,
    };
  }

  const adapterResult = await adapterFactory.getProviderAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: `${action.resource.provider} adapter unavailable`, error: adapterResult.error };
  }
  const adapter = adapterResult.adapter as {
    name: string;
    configureTarget?: (target: { region?: string }) => void | Promise<void>;
    deleteService?: (
      serviceId: string,
      scope: HostingServiceDeleteScope,
      options: HostingServiceDeleteOptions
    ) => Promise<{ success: boolean; error?: string; message?: string }>;
  };
  if (typeof adapter.deleteService !== 'function') {
    return {
      success: false,
      message: `${action.resource.provider} does not support service deletion via Hypervibe`,
      error: `Manual cleanup required: ${action.resource.provider} service ${serviceId}`,
    };
  }

  const activeBindings = asRecord(environment.platformBindings);
  const activeProviderScope = asRecord(activeBindings?.providerScope);
  if (stringField(activeBindings, 'provider') === action.resource.provider && retainedProviderScope) {
    const retainedScopeProject = stringField(retainedProviderScope, 'projectId');
    const activeScopeProject = stringField(activeProviderScope, 'projectId');
    if (!retainedScopeProject || !activeScopeProject || retainedScopeProject !== activeScopeProject) {
      return {
        success: false,
        status: 'blocked',
        message: 'The retained hosting service is in a different provider project',
        error: 'Hypervibe will not use the active same-provider connection to delete a service in an unverified earlier project scope.',
      };
    }
  }
  const retainedRegion = stringField(retainedProviderScope, 'region')
    ?? stringField(retainedProviderScope, 'location');
  if (retainedRegion) {
    await adapter.configureTarget?.({ region: retainedRegion });
  }

  const sharedBinding = localServiceBindingUse({
    ctx,
    provider: action.resource.provider,
    projectId: target.scope.projectId,
    ...(retainedProviderScope ? { providerScope: retainedProviderScope } : {}),
    serviceId: target.serviceId,
    exclude: {
      environmentId: environment.id,
      source: 'previous',
      serviceName: action.resource.name,
    },
  });
  if (target.scope.scope === 'project' && sharedBinding) {
    return {
      success: false,
      status: 'blocked',
      message: 'Previous-provider service target is shared by another binding',
      error: `${sharedBinding.environment.name} still binds or may bind the reviewed provider resource. Hypervibe will not issue a project-scoped service deletion.`,
    };
  }
  const deleted = await adapter.deleteService(
    target.serviceId,
    target.scope,
    { allowMutation: sharedBinding === null }
  );
  if (!deleted.success) {
    return {
      success: false,
      message: `Failed to delete ${action.resource.provider} service ${action.resource.name}`,
      error: deleted.error,
    };
  }

  // Prune the stash; drop it entirely when the last service is gone.
  const remaining = Object.fromEntries(Object.entries(services).filter(([name]) => name !== action.resource.name));
  ctx.repos.environments.updatePlatformBindings(environment.id, {
    previousHosting: Object.keys(remaining).length > 0 || cleanupBoundary === 'project'
      ? { ...previousHosting, services: remaining }
      : null,
  });

  return {
    success: true,
    message: `Deleted ${action.resource.provider} service ${action.resource.name}${deleted.message ? ` (${deleted.message})` : ''}`,
  };
}

async function destroyPreviousHostingBoundary(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction,
  boundary: 'environment' | 'project'
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const previousHosting = asRecord((environment.platformBindings as Record<string, unknown>).previousHosting);
  const metadata = asRecord(action.metadata);
  const retainedProvider = stringField(previousHosting, 'provider');
  const retainedProviderScope = asRecord(previousHosting?.providerScope);
  const plannedRetainedProviderScope = asRecord(metadata?.retainedProviderScope);
  const retainedProjectId = stringField(retainedProviderScope, 'projectId')
    ?? stringField(previousHosting, 'projectId');
  const retainedEnvironmentId = stringField(retainedProviderScope, 'environmentId')
    ?? stringField(previousHosting, 'environmentId');
  if (
    retainedProvider !== action.resource.provider
    || !retainedProjectId
    || (boundary === 'environment' && !retainedEnvironmentId)
    || stringField(metadata, 'previousProvider') !== retainedProvider
    || stringField(metadata, 'cleanupBoundary') !== boundary
    || stringField(metadata, 'projectId') !== retainedProjectId
    || (boundary === 'environment' && stringField(metadata, 'environmentId') !== retainedEnvironmentId)
    || Boolean(retainedProviderScope) !== Boolean(plannedRetainedProviderScope)
    || (retainedProviderScope && plannedRetainedProviderScope
      && sortedRecordJson(retainedProviderScope) !== sortedRecordJson(plannedRetainedProviderScope))
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Previous-provider ${boundary} binding does not match the reviewed target`,
      error: 'The retained cleanup identity changed or is incomplete. Re-run hv_plan before deleting provider infrastructure.',
    };
  }

  const declaredBoundary = providerRegistry.getMetadata(retainedProvider)
    ?.lifecycle?.hosting?.teardownBoundary;
  if (declaredBoundary !== boundary) {
    return {
      success: false,
      status: 'blocked',
      message: `Previous-provider ${boundary} target no longer matches provider capabilities`,
      error: `The retained ${retainedProvider} cleanup boundary is ${declaredBoundary ?? 'unknown'}, not ${boundary}. Re-run hv_plan before deleting provider infrastructure.`,
    };
  }

  const localUse = findLocalProviderBoundaryUse(
    ctx,
    boundary === 'environment'
      ? {
          boundary,
          provider: retainedProvider,
          projectId: retainedProjectId,
          environmentId: retainedEnvironmentId!,
        }
      : {
          boundary,
          provider: retainedProvider,
          projectId: retainedProjectId,
        },
    { localEnvironmentId: environment.id }
  );
  if (localUse) {
    return {
      success: false,
      status: 'blocked',
      message: `Previous-provider ${boundary} target is still used locally`,
      error: `${localUse.projectName}/${localUse.environmentName} has ${localUse.scopeState === 'exact' ? 'an exact' : 'an incompletely scoped'} ${localUse.source} binding for the reviewed ${retainedProvider} ${boundary}. Resolve that binding before deleting provider infrastructure.`,
    };
  }

  const adapterResult = await adapterFactory.getProviderAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: `${action.resource.provider} adapter unavailable`, error: adapterResult.error };
  }
  const adapter = adapterResult.adapter as {
    configureTarget?: (target: { region?: string }) => void | Promise<void>;
    deleteProject?: (projectId: string) => Promise<{ success: boolean; error?: string }>;
    deleteEnvironment?: (
      projectId: string,
      environmentId: string
    ) => Promise<{ success: boolean; error?: string; alreadyAbsent?: boolean }>;
  };
  const activeBindings = asRecord(environment.platformBindings);
  const activeProviderScope = asRecord(activeBindings?.providerScope);
  if (stringField(activeBindings, 'provider') === retainedProvider && retainedProviderScope) {
    const retainedScopeProject = stringField(retainedProviderScope, 'projectId');
    const activeScopeProject = stringField(activeProviderScope, 'projectId');
    if (!retainedScopeProject || !activeScopeProject || retainedScopeProject !== activeScopeProject) {
      return {
        success: false,
        status: 'blocked',
        message: `The retained hosting ${boundary} is in a different provider project`,
        error: 'Hypervibe will not use the active same-provider connection to delete an unverified earlier project scope.',
      };
    }
  }
  const retainedRegion = stringField(retainedProviderScope, 'region')
    ?? stringField(retainedProviderScope, 'location');
  if (retainedRegion) await adapter.configureTarget?.({ region: retainedRegion });
  const deleted = boundary === 'environment'
    ? typeof adapter.deleteEnvironment === 'function'
      ? await adapter.deleteEnvironment(retainedProjectId, retainedEnvironmentId!)
      : { success: false, error: `${action.resource.provider} does not support exact environment deletion` }
    : typeof adapter.deleteProject === 'function'
      ? await adapter.deleteProject(retainedProjectId)
      : { success: false, error: `${action.resource.provider} does not support owned-project deletion` };
  if (!deleted.success) {
    return {
      success: false,
      message: `Failed to delete abandoned ${action.resource.provider} ${boundary}`,
      error: deleted.error,
    };
  }

  ctx.repos.environments.updatePlatformBindings(environment.id, { previousHosting: null });
  return {
    success: true,
    message: `Deleted abandoned ${action.resource.provider} ${boundary} for ${envName}`,
  };
}

async function destroyService(
  ctx: CommandContext,
  project: Project,
  spec: ProjectSpec,
  envName: string,
  action: PlanAction,
  observed: ObservedState | null
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }

  const binding = serviceBindingFor(environment, action.resource.name);
  const serviceId = stringField(binding ?? null, 'serviceId');
  if (!serviceId) {
    return {
      success: false,
      message: 'Service destroy target is missing a local provider binding',
      error: `No local serviceId binding for "${action.resource.name}" in ${envName}.`,
    };
  }
  if (spec.environments[envName]?.services[action.resource.name]) {
    return {
      success: false,
      status: 'blocked',
      message: 'Service is present in the current desired spec',
      error: `Service "${action.resource.name}" is desired again. Re-run hv_plan before deleting provider infrastructure.`,
    };
  }
  const target = serviceDeleteTarget(action);
  const currentBindings = asRecord(environment.platformBindings);
  const currentProvider = stringField(currentBindings, 'provider');
  const currentProjectId = stringField(currentBindings, 'projectId');
  const currentEnvironmentId = stringField(currentBindings, 'environmentId');
  const currentBindingIdentity = currentProvider && currentProjectId
    ? {
        provider: currentProvider,
        projectId: currentProjectId,
        ...(target?.scope.scope === 'environment' && currentEnvironmentId
          ? { environmentId: currentEnvironmentId }
          : {}),
        serviceName: action.resource.name,
        serviceId,
      }
    : undefined;
  const plannedBindingsFingerprint = stringField(asRecord(action.metadata), 'bindingsFingerprint');
  if (
    !target
    || target.scope.scope !== providerServiceDeleteScope(action.resource.provider)
    || target.serviceId !== serviceId
    || target.scope.projectId !== currentProjectId
    || (target.scope.scope === 'environment' && target.scope.environmentId !== currentEnvironmentId)
    || currentProvider !== action.resource.provider
    || !currentBindingIdentity
    || !plannedBindingsFingerprint
    || bindingIdentityFingerprint(currentBindingIdentity) !== plannedBindingsFingerprint
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Service destroy target changed after planning',
      error: 'The current provider, project, environment, or service binding differs from the reviewed destroy target. Re-run hv_plan before deleting provider infrastructure.',
    };
  }

  if (
    !observed
    || observed.provider !== action.resource.provider
    || observed.completeness?.services !== 'complete'
    || observed.projectId !== target.scope.projectId
    || (target.scope.scope === 'environment' && observed.environmentId !== target.scope.environmentId)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Service destroy observation is incomplete',
      error: 'A complete fresh observation of the exact provider project/environment is required before service cleanup.',
    };
  }
  const observedIdentityMatches = observed.services.filter((service) => service.externalId === target.serviceId);
  if (
    observedIdentityMatches.length > 1
    || (observedIdentityMatches.length === 1
      && observedIdentityMatches[0]!.name !== action.resource.name)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Observed service identity does not match the reviewed destroy target',
      error: 'The provider id is duplicated or now belongs to another logical service. No provider mutation or local cleanup was attempted.',
    };
  }

  const clearLocalBinding = (): void => {
    removeServiceBinding(environment.id, environment, action.resource.name);
    const stillBound = ctx.repos.environments
      .findByProjectId(project.id)
      .some((candidate) => environmentHasBinding(candidate, action.resource.name));
    const stillDesired = projectSpecReferencesService(spec, action.resource.name);
    if (!stillBound && !stillDesired) {
      const service = ctx.repos.services.findByProjectAndName(project.id, action.resource.name);
      if (service) ctx.repos.services.delete(service.id);
    }
  };
  const observedPresent = observedIdentityMatches.length === 1;
  if (!observedPresent && target.scope.scope === 'project') {
    return {
      success: false,
      status: 'blocked',
      message: 'Project-scoped service absence requires exact provider verification',
      error: 'The aggregate service inventory is not sufficient to authorize local cleanup or a project-scoped provider mutation.',
    };
  }

  const sharedBinding = localServiceBindingUse({
    ctx,
    provider: action.resource.provider,
    projectId: target.scope.projectId,
    serviceId: target.serviceId,
    exclude: {
      environmentId: environment.id,
      source: 'current',
      serviceName: action.resource.name,
    },
  });
  if (target.scope.scope === 'project' && sharedBinding) {
    const conflict = sharedBinding.environment;
    return {
      success: false,
      status: 'blocked',
      message: 'Service destroy target is shared by another environment',
      error: `${conflict.name} still binds the reviewed provider resource. Hypervibe will not issue a project-scoped service deletion.`,
    };
  }

  const adapterResult = await adapterFactory.getHostingAdapter(project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: 'Hosting adapter unavailable', error: adapterResult.error };
  }
  if (adapterResult.adapter.name !== action.resource.provider) {
    return {
      success: false,
      message: 'Hosting adapter does not match the planned service destroy',
      error: `Plan targets ${action.resource.provider}, but the resolved hosting adapter is ${adapterResult.adapter.name}.`,
    };
  }
  if (typeof adapterResult.adapter.deleteService !== 'function') {
    return {
      success: false,
      message: 'Provider does not support service deletion via Hypervibe',
      error: `Manual cleanup required: ${action.resource.provider} service ${serviceId}`,
    };
  }

  const deleted = await adapterResult.adapter.deleteService(
    target.serviceId,
    target.scope,
    { allowMutation: observedPresent && sharedBinding === null }
  );
  if (!deleted.success) {
    return {
      success: false,
      message: `Failed to delete ${action.resource.provider} service ${action.resource.name}`,
      error: deleted.error,
    };
  }
  if (!observedPresent && deleted.alreadyAbsent !== true) {
    return {
      success: false,
      message: `Failed to verify ${action.resource.provider} service ${action.resource.name} was already absent`,
      error: 'The environment-scoped provider adapter did not return an exact already-absent result; the local binding was preserved.',
    };
  }

  clearLocalBinding();

  return {
    success: true,
    message: deleted.alreadyAbsent
      ? `${action.resource.provider} service target for ${action.resource.name} was already absent; removed only the ${envName} binding`
      : `Destroyed ${action.resource.provider} service ${action.resource.name} and removed the ${envName} binding`,
  };
}

async function destroyDatabase(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const component = ctx.repos.components.findByEnvironmentAndType(environment.id, action.resource.name);
  if (!component) {
    return {
      success: false,
      status: 'blocked',
      message: 'Database destroy target disappeared after planning',
      error: `The reviewed ${action.resource.name} binding is no longer present locally, so provider absence cannot be proven. Re-run hv_plan.`,
    };
  }

  const bindings = asRecord(component.bindings) ?? {};
  const componentProvider = stringField(bindings, 'provider');
  const previousProvider = stringField(bindings, 'previousProvider');
  const previousBindings = asRecord(bindings.previousBindings);
  const destroysPrevious = componentProvider !== action.resource.provider
    && previousProvider === action.resource.provider
    && previousBindings;
  let componentToDestroy: Component = component;

  if (componentProvider !== action.resource.provider) {
    if (!destroysPrevious) {
      return {
        success: false,
        message: 'Database destroy target does not match the locally tracked component',
        error: `Refusing to destroy ${action.resource.provider}; local ${action.resource.name} is tracked as ${componentProvider ?? 'unknown'}.`,
      };
    }
    componentToDestroy = {
      ...component,
      bindings: previousBindings,
      externalId: stringField(bindings, 'previousExternalId')
        ?? stringField(previousBindings, 'instanceId')
        ?? stringField(previousBindings, 'serviceId')
        ?? null,
    };
  }

  const targetBindings = asRecord(componentToDestroy.bindings) ?? {};
  const targetExternalId = componentToDestroy.externalId
    ?? stringField(targetBindings, 'instanceId')
    ?? stringField(targetBindings, 'serviceId');
  const targetProviderScope = asRecord(targetBindings.providerScope);
  const actionMetadata = asRecord(action.metadata);
  const plannedExternalId = stringField(actionMetadata, 'externalId');
  const plannedBindingsFingerprint = stringField(actionMetadata, 'bindingsFingerprint');
  const plannedProviderScope = asRecord(actionMetadata?.providerScope);
  const plannedScopeEntries = Object.entries(plannedProviderScope ?? {});
  const targetScopeEntries = Object.entries(targetProviderScope ?? {});
  const providerScopeMatches = plannedScopeEntries.length > 0
    && targetScopeEntries.length > 0
    && plannedScopeEntries.every(([, value]) => typeof value === 'string' && value.length > 0)
    && targetScopeEntries.every(([, value]) => typeof value === 'string' && value.length > 0)
    && sortedRecordJson(plannedProviderScope!) === sortedRecordJson(targetProviderScope!);
  if (
    !plannedExternalId
    || targetExternalId !== plannedExternalId
    || !providerScopeMatches
    || !plannedBindingsFingerprint
    || bindingIdentityFingerprint(targetBindings) !== plannedBindingsFingerprint
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Database destroy target changed after planning',
      error: 'The current database provider id or provider-native scope differs from the reviewed destroy action. Re-run hv_plan before deleting data.',
    };
  }

  const adapterResult = await adapterFactory.getDatabaseAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: 'Database adapter unavailable', error: adapterResult.error };
  }

  const volumeProvider = databaseTeardownVolumeProvider(action.resource.provider);
  const verifyAbsentVolumeId = actionMetadata?.verifyAbsentVolumeId;
  if (verifyAbsentVolumeId !== undefined) {
    const observer = adapterResult.adapter;
    if (!volumeProvider || typeof verifyAbsentVolumeId !== 'string'
      || verifyAbsentVolumeId !== targetBindings.volumeId || !observer.observeTeardownVolume) {
      return { success: false, status: 'blocked', message: 'The reviewed disk absence cannot be verified.' };
    }
    const disk = await observer.observeTeardownVolume(environment, componentToDestroy);
    if (disk.volumeId !== verifyAbsentVolumeId || disk.state !== 'absent') {
      return { success: false, status: 'blocked', message: 'The database service and disk are no longer verified absent. The local record was preserved.' };
    }
  } else {
    if (volumeProvider && typeof targetBindings.volumeId === 'string'
      && actionMetadata?.reviewedVolumeId !== targetBindings.volumeId) {
      return { success: false, status: 'blocked', message: `This plan did not review deletion of the recorded ${volumeProvider} disk. Run hv_plan to review the disk before applying.` };
    }
    const destroyed = await adapterResult.adapter.destroy(componentToDestroy);
    if (!destroyed.success) {
      return { success: false, message: destroyed.message, error: destroyed.error };
    }
  }
  if (destroysPrevious) {
    const nextBindings = { ...bindings };
    delete nextBindings.previousProvider;
    delete nextBindings.previousExternalId;
    delete nextBindings.previousBindings;
    ctx.repos.components.update(component.id, {
      bindings: nextBindings,
      externalId: component.externalId ?? undefined,
    });
    return { success: true, message: `Destroyed previous ${action.resource.provider} ${action.resource.name}` };
  }
  if (
    bindings.provisioningIncomplete === true
    && previousProvider
    && previousBindings
  ) {
    const restoredExternalId = stringField(bindings, 'previousExternalId')
      ?? stringField(previousBindings, 'instanceId')
      ?? stringField(previousBindings, 'serviceId');
    const restoredScope = asRecord(previousBindings.providerScope);
    if (!restoredExternalId || !restoredScope || Object.keys(restoredScope).length === 0) {
      return {
        success: false,
        status: 'blocked',
        message: `Destroyed incomplete ${action.resource.provider} ${action.resource.name}, but the previous database binding is incomplete`,
        error: 'The exact previous provider id and scope must be repaired before Hypervibe can restore that binding safely.',
      };
    }
    ctx.repos.components.update(component.id, {
      bindings: previousBindings,
      externalId: restoredExternalId,
    });
    return {
      success: true,
      message: `Destroyed incomplete ${action.resource.provider} ${action.resource.name} and restored the previous ${previousProvider} database binding`,
    };
  }
  ctx.repos.components.delete(component.id);
  return { success: true, message: verifyAbsentVolumeId !== undefined
    ? `Verified database service and disk ${verifyAbsentVolumeId} are gone and removed the local record`
    : `Destroyed ${action.resource.provider} ${action.resource.name} and removed local component` };
}

function sortedRecordJson(record: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right))));
}

async function destroyRetainedDatabase(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, status: 'blocked', message: 'Retained database environment is missing', error: `No local environment "${envName}".` };
  }
  const retained = asRecord(environment.platformBindings.previousDatabase);
  const metadata = asRecord(action.metadata);
  const provider = stringField(retained, 'provider');
  const externalId = stringField(retained, 'externalId');
  const engine = stringField(retained, 'engine');
  const resourceKind = stringField(retained, 'resourceKind');
  const retainedName = stringField(retained, 'name');
  const providerScope = asRecord(retained?.providerScope);
  const plannedScope = asRecord(metadata?.providerScope);
  if (
    provider !== action.resource.provider
    || externalId !== stringField(metadata, 'externalId')
    || engine !== action.resource.name
    || resourceKind !== stringField(metadata, 'resourceKind')
    || !providerScope
    || !plannedScope
    || Object.keys(providerScope).length === 0
    || Object.keys(plannedScope).length === 0
    || Object.entries(providerScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
    || Object.entries(plannedScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
    || sortedRecordJson(providerScope) !== sortedRecordJson(plannedScope)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained database cleanup identity changed after planning',
      error: 'Re-run hv_plan before deleting any data-bearing provider resource.',
    };
  }

  const activeBinding = findActiveDatastoreBindingConflict(ctx, {
    componentType: 'postgres',
    provider: provider!,
    externalId: externalId!,
    providerScope: providerScope as Record<string, string>,
  });
  if (activeBinding) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained database target became an active local binding after import',
      error: `${activeBinding.projectName}/${activeBinding.environmentName} binds the same provider id with ${activeBinding.scopeState} scope. Use its ordinary desired-state database destroy lifecycle.`,
    };
  }

  const matchingUnresolvedComponents = ctx.repos.components
    .findByEnvironmentId(environment.id)
    .filter((candidate) => {
      const bindings = asRecord(candidate.bindings);
      const marker = parseUnresolvedDatabaseMutation(bindings);
      return candidate.type === 'postgres'
        && candidate.externalId === null
        && bindings?.provisioningIncomplete === true
        && stringField(bindings, 'provider') === provider
        && marker !== null
        && marker.resourceName === retainedName
        && sortedRecordJson(marker.providerScope) === sortedRecordJson(providerScope);
    });
  if (matchingUnresolvedComponents.length > 1) {
    return {
      success: false,
      status: 'blocked',
      message: 'Multiple unresolved database markers match the retained cleanup target',
      error: 'Hypervibe cannot choose which local database state to clear after deletion. Repair the duplicate local components before retrying.',
    };
  }
  const unresolvedComponent = matchingUnresolvedComponents[0];
  let restorePrevious: { bindings: Record<string, unknown>; externalId: string } | undefined;
  if (unresolvedComponent) {
    const unresolvedBindings = asRecord(unresolvedComponent.bindings)!;
    const previousProvider = stringField(unresolvedBindings, 'previousProvider');
    if (previousProvider) {
      const previousBindings = asRecord(unresolvedBindings.previousBindings);
      const previousExternalId = stringField(unresolvedBindings, 'previousExternalId')
        ?? stringField(previousBindings, 'instanceId')
        ?? stringField(previousBindings, 'serviceId');
      const previousScope = asRecord(previousBindings?.providerScope);
      if (
        !previousBindings
        || stringField(previousBindings, 'provider') !== previousProvider
        || !previousExternalId
        || !previousScope
        || Object.keys(previousScope).length === 0
        || Object.entries(previousScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
      ) {
        return {
          success: false,
          status: 'blocked',
          message: 'The unresolved database marker has no complete previous binding to restore',
          error: 'Repair the exact previous provider id and provider scope before deleting the unresolved provider-switch target.',
        };
      }
      restorePrevious = { bindings: previousBindings, externalId: previousExternalId };
    }
  }

  const adapterResult = await adapterFactory.getDatabaseAdapter(provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, status: 'blocked', message: 'Retained database adapter unavailable', error: adapterResult.error };
  }
  const component: Component = {
    id: `retained:${externalId}`,
    environmentId: environment.id,
    type: engine,
    externalId: externalId!,
    bindings: {
      provider,
      instanceId: externalId,
      providerScope,
      ...providerScope,
      retainedCleanup: true,
      ...(resourceKind ? { resourceKind } : {}),
    },
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  };
  const clearBinding = (): void => {
    if (unresolvedComponent) {
      if (restorePrevious) {
        const restored = ctx.repos.components.update(unresolvedComponent.id, {
          bindings: restorePrevious.bindings,
          externalId: restorePrevious.externalId,
        });
        if (!restored) {
          throw new Error(`Could not restore previous database binding after deleting ${externalId}.`);
        }
      } else if (!ctx.repos.components.delete(unresolvedComponent.id)) {
        throw new Error(`Could not clear unresolved database marker after deleting ${externalId}.`);
      }
    }
    const nextBindings = { ...environment.platformBindings };
    delete nextBindings.previousDatabase;
    if (!ctx.repos.environments.update(environment.id, { platformBindings: nextBindings })) {
      throw new Error(`Could not clear retained database cleanup binding after deleting ${externalId}.`);
    }
  };

  try {
    const before = await adapterResult.adapter.observeDatabase(environment, component);
    if (before) {
      if (before.externalId !== externalId) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained database observation returned a different identity',
          error: `Expected ${externalId}, observed ${before.externalId}. No deletion was attempted.`,
        };
      }
      if (!before.providerScope) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained database observation omitted its provider scope',
          error: 'Hypervibe cannot authorize deletion by an unscoped provider id. No deletion was attempted.',
        };
      }
      if (sortedRecordJson(before.providerScope) !== sortedRecordJson(providerScope)) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained database provider scope changed',
          error: 'The live provider scope no longer matches the reviewed binding. No deletion was attempted.',
        };
      }
    }
    // Always invoke idempotent teardown. Provider-owned dependents such as a
    // Railway volume can survive after the primary database instance is absent.
    const destroyed = await adapterResult.adapter.destroy(component);
    if (!destroyed.success) {
      return { success: false, message: destroyed.message, error: destroyed.error };
    }
    const after = await adapterResult.adapter.observeDatabase(environment, component);
    if (after) {
      return {
        success: false,
        status: 'blocked',
        message: 'Provider acknowledged deletion but the retained database is still present',
        error: `Database ${externalId} remains observable; its cleanup binding was preserved.`,
      };
    }
    clearBinding();
    return {
      success: true,
      message: before
        ? `Deleted retained ${provider} database ${externalId} and cleared its cleanup binding${restorePrevious ? ' while restoring the previous database binding' : unresolvedComponent ? ' and unresolved create marker' : ''}`
        : `Retained ${provider} database ${externalId} was already absent; cleared its cleanup binding${restorePrevious ? ' and restored the previous database binding' : unresolvedComponent ? ' and unresolved create marker' : ''}`,
    };
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained database cleanup could not prove terminal absence',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await adapterResult.adapter.disconnect?.();
  }
}

async function destroyRetainedCache(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, status: 'blocked', message: 'Retained cache environment is missing', error: `No local environment "${envName}".` };
  }
  const retained = asRecord(environment.platformBindings.previousCache);
  const metadata = asRecord(action.metadata);
  const provider = stringField(retained, 'provider');
  const externalId = stringField(retained, 'externalId');
  const engine = stringField(retained, 'engine');
  const providerEngine = stringField(retained, 'providerEngine');
  const retainedName = stringField(retained, 'name');
  const resourceKind = stringField(retained, 'resourceKind');
  const providerScope = asRecord(retained?.providerScope);
  const plannedScope = asRecord(metadata?.providerScope);
  if (
    provider !== action.resource.provider
    || action.resource.kind !== 'cache'
    || action.resource.name !== 'redis'
    || externalId !== stringField(metadata, 'externalId')
    || engine !== 'redis'
    || stringField(metadata, 'engine') !== engine
    || !retainedName
    || stringField(metadata, 'name') !== retainedName
    || stringField(metadata, 'providerEngine') !== providerEngine
    || stringField(metadata, 'resourceKind') !== resourceKind
    || !providerScope
    || !plannedScope
    || Object.keys(providerScope).length === 0
    || Object.keys(plannedScope).length === 0
    || Object.entries(providerScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
    || Object.entries(plannedScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
    || sortedRecordJson(providerScope) !== sortedRecordJson(plannedScope)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained cache cleanup identity changed after planning',
      error: 'Re-run hv_plan before deleting any data-bearing provider resource.',
    };
  }

  const activeBinding = findActiveDatastoreBindingConflict(ctx, {
    componentType: 'redis',
    provider: provider!,
    externalId: externalId!,
    providerScope: providerScope as Record<string, string>,
  });
  if (activeBinding) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained cache target became an active local binding after import',
      error: `${activeBinding.projectName}/${activeBinding.environmentName} binds the same provider id with ${activeBinding.scopeState} scope. Use its ordinary desired-state cache destroy lifecycle.`,
    };
  }
  const localComponents = ctx.repos.components.findByEnvironmentId(environment.id);
  const matchingUnresolvedComponents = localComponents.filter((candidate) => {
    const bindings = asRecord(candidate.bindings);
    const marker = parseUnresolvedDatastoreMutation(bindings, 'cache');
    return candidate.type === 'redis'
      && candidate.externalId === null
      && bindings?.provisioningIncomplete === true
      && stringField(bindings, 'provider') === provider
      && marker !== null
      && marker.resourceName === retainedName
      && sortedRecordJson(marker.providerScope) === sortedRecordJson(providerScope);
  });
  if (matchingUnresolvedComponents.length > 1) {
    return {
      success: false,
      status: 'blocked',
      message: 'Multiple unresolved cache markers match the retained cleanup target',
      error: 'Hypervibe cannot choose which local cache state to clear after deletion. Repair the duplicate local components before retrying.',
    };
  }
  const unresolvedComponent = matchingUnresolvedComponents[0];
  let restorePrevious: { bindings: Record<string, unknown>; externalId: string } | undefined;
  if (unresolvedComponent) {
    const unresolvedBindings = asRecord(unresolvedComponent.bindings)!;
    const previousProvider = stringField(unresolvedBindings, 'previousProvider');
    if (previousProvider) {
      const previousBindings = asRecord(unresolvedBindings.previousBindings);
      const previousExternalId = stringField(unresolvedBindings, 'previousExternalId')
        ?? stringField(previousBindings, 'instanceId')
        ?? stringField(previousBindings, 'serviceId');
      const previousScope = asRecord(previousBindings?.providerScope);
      const nestedExternalId = stringField(previousBindings, 'instanceId')
        ?? stringField(previousBindings, 'serviceId');
      if (
        !previousBindings
        || stringField(previousBindings, 'provider') !== previousProvider
        || !previousExternalId
        || (nestedExternalId && nestedExternalId !== previousExternalId)
        || !previousScope
        || Object.keys(previousScope).length === 0
        || Object.entries(previousScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())
      ) {
        return {
          success: false,
          status: 'blocked',
          message: 'The unresolved cache marker has no complete previous binding to restore',
          error: 'Repair the exact previous provider id and provider scope before deleting the unresolved provider-switch target.',
        };
      }
      restorePrevious = { bindings: previousBindings, externalId: previousExternalId };
    }
  }

  const adapterResult = await adapterFactory.getCacheAdapter(provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, status: 'blocked', message: 'Retained cache adapter unavailable', error: adapterResult.error };
  }
  const component: Component = {
    id: `retained:${externalId}`,
    environmentId: environment.id,
    type: 'redis',
    externalId: externalId!,
    bindings: {
      provider,
      instanceId: externalId,
      providerScope,
      retainedCleanup: true,
      ...(resourceKind ? { resourceKind } : {}),
    },
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  };
  const clearBinding = (): void => {
    if (unresolvedComponent) {
      if (restorePrevious) {
        const restored = ctx.repos.components.update(unresolvedComponent.id, {
          bindings: restorePrevious.bindings,
          externalId: restorePrevious.externalId,
        });
        if (!restored) {
          throw new Error(`Could not restore previous cache binding after deleting ${externalId}.`);
        }
      } else if (!ctx.repos.components.delete(unresolvedComponent.id)) {
        throw new Error(`Could not clear unresolved cache marker after deleting ${externalId}.`);
      }
    }
    const nextBindings = { ...environment.platformBindings };
    delete nextBindings.previousCache;
    if (!ctx.repos.environments.update(environment.id, { platformBindings: nextBindings })) {
      throw new Error(`Could not clear retained cache cleanup binding after deleting ${externalId}.`);
    }
  };

  try {
    const before = await adapterResult.adapter.observeCache(environment, component);
    if (before) {
      if (
        before.provider !== provider
        || before.engine !== engine
        || before.externalId !== externalId
        || before.name !== retainedName
      ) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained cache observation returned a different identity',
          error: `Expected ${provider}/${engine}/${retainedName}/${externalId}. No deletion was attempted.`,
        };
      }
      if (!before.providerScope) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained cache observation omitted its provider scope',
          error: 'Hypervibe cannot authorize deletion by an unscoped provider id. No deletion was attempted.',
        };
      }
      if (sortedRecordJson(before.providerScope) !== sortedRecordJson(providerScope)) {
        return {
          success: false,
          status: 'blocked',
          message: 'Retained cache provider scope changed',
          error: 'The live provider scope no longer matches the reviewed binding. No deletion was attempted.',
        };
      }
    }
    // Always invoke the idempotent cache teardown, even when the primary cache
    // is already absent. Provider-owned dependent resources (for example a
    // Railway persistent volume) may remain after a prior partial teardown.
    const destroyed = await adapterResult.adapter.destroy(component);
    if (!destroyed.success) {
      return { success: false, message: destroyed.message, error: destroyed.error };
    }
    const after = await adapterResult.adapter.observeCache(environment, component);
    if (after) {
      return {
        success: false,
        status: 'blocked',
        message: 'Provider acknowledged deletion but the retained cache is still present',
        error: `Cache ${externalId} remains observable; its cleanup binding was preserved.`,
      };
    }
    clearBinding();
    return {
      success: true,
      message: before
        ? `Deleted retained ${provider} cache ${externalId} and cleared its cleanup binding${restorePrevious ? ' while restoring the previous cache binding' : unresolvedComponent ? ' and unresolved create marker' : ''}`
        : `Retained ${provider} cache ${externalId} was already absent; cleared its cleanup binding${restorePrevious ? ' and restored the previous cache binding' : unresolvedComponent ? ' and unresolved create marker' : ''}`,
    };
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained cache cleanup could not prove terminal absence',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await adapterResult.adapter.disconnect?.();
  }
}

async function destroyRetainedResource(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, status: 'blocked', message: 'Retained resource environment is missing', error: `No local environment "${envName}".` };
  }
  const retained = asRecord(environment.platformBindings.previousResource);
  const metadata = asRecord(action.metadata);
  const provider = stringField(retained, 'provider');
  const resource = stringField(retained, 'resource');
  const externalId = stringField(retained, 'externalId');
  const name = stringField(retained, 'name');
  const providerScope = asRecord(retained?.providerScope);
  const plannedScope = asRecord(metadata?.providerScope);
  if (
    provider !== action.resource.provider
    || resource !== action.resource.name
    || resource !== stringField(metadata, 'resource')
    || externalId !== stringField(metadata, 'externalId')
    || name !== stringField(metadata, 'name')
    || !providerScope
    || !plannedScope
    || Object.values(providerScope).some((value) => typeof value !== 'string' || !value)
    || Object.values(plannedScope).some((value) => typeof value !== 'string' || !value)
    || sortedRecordJson(providerScope) !== sortedRecordJson(plannedScope)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained provider-resource cleanup identity changed after planning',
      error: 'Re-run hv_plan before deleting any data-bearing provider resource.',
    };
  }

  const registration = provider ? providerRegistry.get(provider) : undefined;
  const contract = resource ? registration?.inspection?.selectors[resource] : undefined;
  if (!resource || !externalId || !name || !registration?.retainedCleanup?.resources.includes(resource) || !contract?.collectionKey) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained provider-resource cleanup is no longer supported',
      error: 'The provider registration no longer exposes matching inspection and deletion capabilities. No deletion was attempted.',
    };
  }
  const collectionKey = contract.collectionKey;
  const adapterResult = await adapterFactory.getProviderAdapter(provider!, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, status: 'blocked', message: 'Retained provider adapter unavailable', error: adapterResult.error };
  }

  const inspectExact = async (): Promise<Record<string, unknown> | null> => {
    const inspected = await registration.inspection!.inspect(adapterResult.adapter, {
      resource,
      id: externalId,
      region: stringField(providerScope, 'region') ?? stringField(providerScope, 'location'),
      limit: 1,
      project: { id: project.id, name: project.name },
    });
    const items = Array.isArray(inspected[collectionKey])
      ? inspected[collectionKey] as unknown[]
      : [];
    if (
      inspected.resource !== resource
      || inspected.partial !== false
      || inspected.truncated !== false
      || !['present', 'absent'].includes(String(inspected.observation))
    ) {
      throw new Error('Provider returned an incomplete or unknown retained-resource observation.');
    }
    if (inspected.observation === 'absent') {
      if (items.length > 0) throw new Error('Provider reported absence with a non-empty resource collection.');
      return null;
    }
    const exact = items.filter((item) => (
      item && typeof item === 'object' && !Array.isArray(item)
      && (item as Record<string, unknown>).id === externalId
    ));
    if (exact.length !== 1) throw new Error(`Provider did not return exactly one retained id ${externalId}.`);
    const item = exact[0] as Record<string, unknown>;
    const liveScope = asRecord(item.providerScope);
    if (!liveScope || sortedRecordJson(liveScope) !== sortedRecordJson(providerScope)) {
      throw new Error('The live provider scope no longer matches the reviewed binding.');
    }
    return item;
  };
  const clearBinding = (): void => {
    const nextBindings = { ...environment.platformBindings };
    delete nextBindings.previousResource;
    ctx.repos.environments.update(environment.id, { platformBindings: nextBindings });
  };

  try {
    const before = await inspectExact();
    if (before) {
      const destroyed = await registration.retainedCleanup.destroy(adapterResult.adapter, {
        resource,
        id: externalId,
        name,
        providerScope: providerScope as Record<string, string>,
      });
      if (!destroyed.success) {
        return { success: false, message: destroyed.message, error: destroyed.error, data: destroyed.data };
      }
      const attempts = Math.max(1, Number(process.env.HYPERVIBE_RETAINED_DELETE_ATTEMPTS ?? 10));
      const delayMs = Math.max(0, Number(process.env.HYPERVIBE_RETAINED_DELETE_DELAY_MS ?? 1000));
      let after: Record<string, unknown> | null = before;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        after = await inspectExact();
        if (!after) break;
        if (attempt < attempts - 1 && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
      if (after) {
        return {
          success: false,
          status: 'blocked',
          message: 'Provider acknowledged deletion but the retained resource is still present',
          error: `${resource} ${externalId} remains observable; its cleanup binding was preserved.`,
        };
      }
    }
    clearBinding();
    return {
      success: true,
      message: before
        ? `Deleted retained ${provider} ${resource} ${externalId} and cleared its cleanup binding`
        : `Retained ${provider} ${resource} ${externalId} was already absent; cleared its cleanup binding`,
    };
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Retained provider-resource cleanup could not prove terminal absence',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await adapterResult.adapter.disconnect?.();
  }
}

async function createDatabase(
  ctx: CommandContext,
  project: Project,
  envName: string,
  environmentSpec: EnvironmentSpec,
  action: PlanAction
): Promise<ActionResult> {
  if (typeof action.metadata?.blockedReason === 'string') {
    return {
      success: false,
      status: 'blocked',
      message: action.reason,
      error: 'The database action is blocked by unresolved observation or durable identity. Re-run hv_plan after resolving the reported state.',
    };
  }
  const desired = environmentSpec.database;
  if (
    !desired
    || desired.provider !== action.resource.provider
    || desired.engine !== action.resource.name
  ) {
    return blockedActionIdentity(
      action,
      'The reviewed database provider or engine no longer matches desired state.'
    );
  }
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const existing = ctx.repos.components.findByEnvironmentAndType(environment.id, action.resource.name);
  const unresolvedCreate = parseUnresolvedDatabaseMutation(existing?.bindings);
  if (unresolvedCreate) {
    return {
      success: false,
      status: 'blocked',
      message: 'The previous database create outcome is still unresolved',
      error: `Hypervibe will not issue another create for ${unresolvedCreate.resourceName} in ${JSON.stringify(unresolvedCreate.providerScope)}. Re-observe that exact name/scope and explicitly import or clean up the resulting provider identity first.`,
    };
  }

  const adapterResult = await adapterFactory.getDatabaseAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: 'Database adapter unavailable', error: adapterResult.error };
  }

  try {
    await adapterResult.adapter.configureTarget?.({
      projectName: project.name,
      region: environmentSpec.hosting.region,
    });
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Database placement is invalid or unavailable',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const engine = desired.engine as DatabaseType;
  const provisioned = await adapterResult.adapter.provision(engine, environment, {
    databaseName: 'app',
    resourceName: environmentResourceName(engine, environment),
  });
  if (!provisioned.receipt.success) {
    const recoverableComponentRetained = retainFailedProvisionIdentity({
      ctx,
      environment,
      provider: action.resource.provider,
      capability: 'database',
      component: provisioned.component,
      existing,
    });
    return {
      success: false,
      message: provisioned.receipt.message,
      error: provisioned.receipt.error,
      data: {
        ...(provisioned.receipt.data ?? {}),
        ...(recoverableComponentRetained ? { recoverableComponentRetained: true } : {}),
      },
    };
  }

  const newBindings = { ...(asRecord(provisioned.component.bindings) ?? {}) };
  delete newBindings.provisioningIncomplete;
  delete newBindings.reconciliationIncomplete;
  const existingBindings = asRecord(existing?.bindings) ?? null;
  const existingProvider = stringField(existingBindings, 'provider');
  const bindingsToStore = existing && existingProvider && existingProvider !== action.resource.provider
    ? {
        ...newBindings,
        previousProvider: existingProvider,
        previousExternalId: existing.externalId ?? undefined,
        previousBindings: existing.bindings,
      }
    : newBindings;

  if (existing) {
    ctx.repos.components.update(existing.id, {
      bindings: bindingsToStore,
      externalId: provisioned.component.externalId ?? undefined,
    });
  } else {
    ctx.repos.components.create({
      environmentId: environment.id,
      type: action.resource.name,
      bindings: bindingsToStore,
      externalId: provisioned.component.externalId ?? undefined,
    });
  }
  const primaryExternalId = provisioned.component.externalId
    ?? stringField(newBindings, 'instanceId');
  if (primaryExternalId) {
    ctx.repos.environments.updatePlatformBindings(environment.id, {
      databaseTopology: {
        primary: { provider: action.resource.provider, externalId: primaryExternalId },
        replicas: {},
      },
    });
  }

  return {
    success: true,
    message: `${provisioned.receipt.message}. Database recorded locally; run hv_plan again after data restore to repoint services.`,
    data: {
      provider: action.resource.provider,
      componentId: provisioned.component.externalId ?? provisioned.component.id,
      previousProvider: existingProvider && existingProvider !== action.resource.provider ? existingProvider : undefined,
      receiptData: provisioned.receipt.data,
    },
  };
}

async function createCache(
  ctx: CommandContext,
  project: Project,
  envName: string,
  environmentSpec: EnvironmentSpec,
  action: PlanAction
): Promise<ActionResult> {
  if (typeof action.metadata?.blockedReason === 'string') {
    return {
      success: false,
      status: 'blocked',
      message: action.reason,
      error: 'The cache action is blocked by unresolved observation or durable identity. Re-run hv_plan after resolving the reported state.',
    };
  }
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }

  const desired = environmentSpec.cache;
  const metadata = asRecord(action.metadata) ?? {};
  const configFields = ['region', 'network', 'subnetwork', 'tier', 'size'] as const;
  const staleConfigField = configFields.find((field) => (
    metadata[field] !== (desired?.[field] ?? null)
  ));
  if (
    !desired
    || desired.provider !== action.resource.provider
    || desired.engine !== action.resource.name
    || staleConfigField
  ) {
    return blockedActionIdentity(
      action,
      staleConfigField
        ? `Cache ${staleConfigField} changed after planning; re-run hv_plan before provisioning.`
        : 'The reviewed cache provider or engine no longer matches desired state.'
    );
  }

  const engine = action.resource.name as CacheEngine;
  const existing = ctx.repos.components.findByEnvironmentAndType(environment.id, engine);
  const unresolvedCreate = parseUnresolvedDatastoreMutation(existing?.bindings, 'cache');
  if (unresolvedCreate) {
    return {
      success: false,
      status: 'blocked',
      message: 'The previous cache create outcome is still unresolved',
      error: `Hypervibe will not issue another create for ${unresolvedCreate.resourceName} in ${JSON.stringify(unresolvedCreate.providerScope)}. Re-observe that exact name/scope and explicitly import or clean up the resulting provider identity first.`,
    };
  }
  const unresolvedNetworkCreate = parseUnresolvedCacheNetworkMutation(existing?.bindings);
  const actionDeclaresNetworkRecovery = Object.prototype.hasOwnProperty.call(
    metadata,
    'recoveryMarker'
  );
  const plannedNetworkRecovery = actionDeclaresNetworkRecovery
    ? parseUnresolvedCacheNetworkMutation({
        unresolvedNetworkMutation: metadata.recoveryMarker,
      })
    : null;
  if (
    Boolean(unresolvedNetworkCreate) !== Boolean(plannedNetworkRecovery)
    || (actionDeclaresNetworkRecovery && !plannedNetworkRecovery)
    || (
      unresolvedNetworkCreate
      && plannedNetworkRecovery
      && JSON.stringify(unresolvedNetworkCreate) !== JSON.stringify(plannedNetworkRecovery)
    )
  ) {
    return blockedActionIdentity(
      action,
      'The unresolved cache-network create marker changed after planning; its exact resource name, cache name, provider scope, network scope, and ownership tags must all remain unchanged.'
    );
  }
  const adapterResult = await adapterFactory.getCacheAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: 'Cache adapter unavailable', error: adapterResult.error };
  }
  const existingBindings = asRecord(existing?.bindings);
  const existingProvider = stringField(existingBindings, 'provider');
  const target = {
    projectName: project.name,
    region: desired.region,
    network: desired.network,
    subnetwork: desired.subnetwork,
    tier: desired.tier,
    size: desired.size,
  };
  try {
    await adapterResult.adapter.configureTarget?.(target);
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Cache placement is invalid or unavailable',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const provisioned = await adapterResult.adapter.provision(engine, environment, {
    resourceName: unresolvedNetworkCreate?.cacheName ?? environmentResourceName(engine, environment),
    ...target,
    component: existingProvider === action.resource.provider ? existing : null,
  });
  if (!provisioned.receipt.success) {
    const recoverableComponentRetained = retainFailedProvisionIdentity({
      ctx,
      environment,
      provider: action.resource.provider,
      capability: 'cache',
      component: provisioned.component,
      existing,
    });
    return {
      success: false,
      message: provisioned.receipt.message,
      error: provisioned.receipt.error,
      data: {
        ...(provisioned.receipt.data ?? {}),
        ...(recoverableComponentRetained ? { recoverableComponentRetained: true } : {}),
      },
    };
  }

  const newBindings = { ...(asRecord(provisioned.component.bindings) ?? {}) };
  delete newBindings.provisioningIncomplete;
  delete newBindings.reconciliationIncomplete;
  const runtimeNetwork = asRecord(newBindings.runtimeNetwork);
  const requiredNetworkFields = ['provider', 'projectId', 'region', 'network', 'subnetwork', 'egress'];
  const validRuntimeNetwork = runtimeNetwork
    && requiredNetworkFields.every((field) => (
      typeof runtimeNetwork[field] === 'string' && String(runtimeNetwork[field]).length > 0
    ));
  const bindingsToStore = existing && existingProvider && existingProvider !== action.resource.provider
    ? {
        ...newBindings,
        previousProvider: existingProvider,
        previousExternalId: existing.externalId ?? undefined,
        previousBindings: existing.bindings,
      }
    : newBindings;

  if (existing) {
    ctx.repos.components.update(existing.id, {
      bindings: bindingsToStore,
      externalId: provisioned.component.externalId ?? undefined,
    });
  } else {
    ctx.repos.components.create({
      environmentId: environment.id,
      type: engine,
      bindings: bindingsToStore,
      externalId: provisioned.component.externalId ?? undefined,
    });
  }

  if (validRuntimeNetwork) {
    ctx.repos.environments.updatePlatformBindings(environment.id, {
      cacheNetwork: runtimeNetwork,
    });
  } else if (!adapterResult.adapter.capabilities.requiresRuntimeNetwork) {
    // A cache provider without private runtime networking replaces any stale
    // Memorystore attachment. The dependent service action owns its removal.
    ctx.repos.environments.updatePlatformBindings(environment.id, { cacheNetwork: null });
  }
  if (adapterResult.adapter.capabilities.requiresRuntimeNetwork && !validRuntimeNetwork) {
    return {
      success: false,
      message: 'Cache provider succeeded without a usable runtime network binding',
      error: 'The exact cache component was retained locally for recovery, but service wiring is blocked because provider/project/region/network/subnetwork/egress were not all verified.',
      data: {
        provider: action.resource.provider,
        componentId: provisioned.component.externalId ?? provisioned.component.id,
        recoverableComponentRetained: true,
      },
    };
  }

  return {
    success: true,
    message: `${provisioned.receipt.message}. Cache recorded locally; run hv_plan again to verify REDIS_URL wiring.`,
    data: {
      provider: action.resource.provider,
      componentId: provisioned.component.externalId ?? provisioned.component.id,
      previousProvider: existingProvider && existingProvider !== action.resource.provider
        ? existingProvider
        : undefined,
      receiptData: provisioned.receipt.data,
    },
  };
}

async function unwireCache(
  ctx: CommandContext,
  project: Project,
  envName: string,
  environmentSpec: EnvironmentSpec,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  const serviceName = stringField(asRecord(action.metadata), 'serviceName');
  const service = serviceName
    ? ctx.repos.services.findByProjectAndName(project.id, serviceName)
    : null;
  if (!environment || !service || !serviceName) {
    return {
      success: false,
      message: 'Cannot remove Redis environment variables',
      error: !environment
        ? `Environment "${envName}" is not tracked locally`
        : `Service "${serviceName ?? 'unknown'}" is not tracked locally`,
    };
  }
  if (environmentSpec.cache) {
    return blockedActionIdentity(
      action,
      `Redis is still desired through ${environmentSpec.cache.provider}; re-run hv_plan before removing its runtime wiring.`
    );
  }
  const environmentWithoutCacheNetwork: Environment = {
    ...environment,
    platformBindings: {
      ...environment.platformBindings,
      cacheNetwork: null,
    },
  };
  const result = await removeHostingEnvVars({
    project,
    environment: environmentWithoutCacheNetwork,
    service,
    keys: ['REDIS_URL'],
  });
  if (result.success) {
    ctx.repos.environments.updatePlatformBindings(environment.id, { cacheNetwork: null });
  }
  return result;
}

async function destroyCache(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const component = ctx.repos.components.findByEnvironmentAndType(environment.id, 'redis');
  if (!component) {
    return {
      success: false,
      status: 'blocked',
      message: 'Cache destroy target disappeared after planning',
      error: 'The reviewed Redis binding is no longer present locally, so Hypervibe cannot prove which provider resource the action authorized. Re-run hv_plan.',
    };
  }

  const bindings = asRecord(component.bindings) ?? {};
  const componentProvider = stringField(bindings, 'provider');
  const previousProvider = stringField(bindings, 'previousProvider');
  const previousBindings = asRecord(bindings.previousBindings);
  const destroysPrevious = componentProvider !== action.resource.provider
    && previousProvider === action.resource.provider
    && previousBindings;
  let componentToDestroy: Component = component;

  if (componentProvider !== action.resource.provider) {
    if (!destroysPrevious) {
      return {
        success: false,
        message: 'Cache destroy target does not match the locally tracked component',
        error: `Refusing to destroy ${action.resource.provider}; local Redis is tracked as ${componentProvider ?? 'unknown'}.`,
      };
    }
    componentToDestroy = {
      ...component,
      bindings: previousBindings,
      externalId: stringField(bindings, 'previousExternalId')
        ?? stringField(previousBindings, 'instanceId')
        ?? null,
    };
  }

  const targetBindings = asRecord(componentToDestroy.bindings) ?? {};
  const targetExternalId = componentToDestroy.externalId
    ?? stringField(targetBindings, 'instanceId')
    ?? stringField(targetBindings, 'serviceId');
  const targetProviderScope = asRecord(targetBindings.providerScope);
  const actionMetadata = asRecord(action.metadata);
  const plannedExternalId = stringField(actionMetadata, 'externalId');
  const plannedBindingsFingerprint = stringField(actionMetadata, 'bindingsFingerprint');
  const plannedProviderScope = asRecord(actionMetadata?.providerScope);
  const plannedScopeEntries = Object.entries(plannedProviderScope ?? {});
  const targetScopeEntries = Object.entries(targetProviderScope ?? {});
  const providerScopeMatches = plannedScopeEntries.length > 0
    && targetScopeEntries.length > 0
    && plannedScopeEntries.every(([, value]) => typeof value === 'string' && value.length > 0)
    && targetScopeEntries.every(([, value]) => typeof value === 'string' && value.length > 0)
    && sortedRecordJson(plannedProviderScope!) === sortedRecordJson(targetProviderScope!);
  if (
    !plannedExternalId
    || targetExternalId !== plannedExternalId
    || !providerScopeMatches
    || !plannedBindingsFingerprint
    || bindingIdentityFingerprint(targetBindings) !== plannedBindingsFingerprint
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Cache destroy target changed after planning',
      error: 'The current Redis provider id or provider-native scope differs from the reviewed destroy action. Re-run hv_plan before deleting data.',
    };
  }

  const adapterResult = await adapterFactory.getCacheAdapter(action.resource.provider, project);
  if (!adapterResult.success || !adapterResult.adapter) {
    return { success: false, message: 'Cache adapter unavailable', error: adapterResult.error };
  }
  const destroyed = await adapterResult.adapter.destroy(componentToDestroy);
  if (!destroyed.success) {
    return { success: false, message: destroyed.message, error: destroyed.error };
  }
  if (destroysPrevious) {
    const nextBindings = { ...bindings };
    delete nextBindings.previousProvider;
    delete nextBindings.previousExternalId;
    delete nextBindings.previousBindings;
    ctx.repos.components.update(component.id, {
      bindings: nextBindings,
      externalId: component.externalId ?? undefined,
    });
    return { success: true, message: `Destroyed previous ${action.resource.provider} Redis cache` };
  }
  if (
    bindings.provisioningIncomplete === true
    && previousProvider
    && previousBindings
  ) {
    const restoredExternalId = stringField(bindings, 'previousExternalId')
      ?? stringField(previousBindings, 'instanceId')
      ?? stringField(previousBindings, 'serviceId');
    const restoredScope = asRecord(previousBindings.providerScope);
    if (!restoredExternalId || !restoredScope || Object.keys(restoredScope).length === 0) {
      return {
        success: false,
        status: 'blocked',
        message: `Destroyed incomplete ${action.resource.provider} Redis cache, but the previous cache binding is incomplete`,
        error: 'The exact previous provider id and scope must be repaired before Hypervibe can restore that binding safely.',
      };
    }
    ctx.repos.components.update(component.id, {
      bindings: previousBindings,
      externalId: restoredExternalId,
    });
    return {
      success: true,
      message: `Destroyed incomplete ${action.resource.provider} Redis cache and restored the previous ${previousProvider} cache binding`,
    };
  }
  ctx.repos.components.delete(component.id);
  ctx.repos.environments.updatePlatformBindings(environment.id, { cacheNetwork: null });
  return { success: true, message: `Destroyed ${action.resource.provider} Redis cache and removed local component` };
}

export async function applyDatabaseSeed(
  ctx: CommandContext,
  project: Project,
  envName: string,
  action: PlanAction
): Promise<ActionResult> {
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment) {
    return { success: false, message: 'Environment not found locally', error: `No local environment "${envName}"` };
  }
  const command = stringField(asRecord(action.metadata), 'command');
  const commandHash = stringField(asRecord(action.metadata), 'commandHash');
  if (!command || !commandHash) {
    return {
      success: false,
      message: 'Database seed action is missing command metadata',
      error: 'Re-run hv_plan so the seed action includes command and commandHash.',
    };
  }

  const engine = stringField(asRecord(action.metadata), 'engine') ?? 'postgres';
  const component = ctx.repos.components.findByEnvironmentAndType(environment.id, engine);
  if (!component) {
    return {
      success: false,
      message: 'Database component not found',
      error: `No ${engine} component is recorded for ${project.name}/${envName}. Re-run hv_plan/hv_apply to create the database first.`,
    };
  }

  const databaseGeneration = databaseSeedGeneration(component, environment.platformBindings);
  if (databaseGeneration === null || action.metadata?.databaseGeneration !== databaseGeneration) {
    return { success: false, status: 'blocked', message: 'The database generation changed or is unverified. Re-plan before running the seed command.' };
  }
  const result = await runEnvironmentTask({
    project,
    environment,
    command,
    purpose: 'database seed command',
  });
  if (result.success === false) {
    const receiptData = asRecord(asRecord(result.receipt)?.data);
    if (receiptData?.pendingDeploy) {
      // Fresh environment: the database exists but CI has not deployed an
      // image yet. Not stamping seededAt keeps the seed action in the next
      // plan, so it runs once a deploy exists.
      return {
        success: true,
        message: `Database seed is pending the first deploy for ${project.name}/${envName}`,
        data: {
          pendingDeploy: true,
          hint: 'Deploy first (push to the deploy branch or hv_ci_trigger), then re-run hv_plan/hv_apply — the declarative seed action stays planned until it completes.',
        },
      };
    }
    return {
      success: false,
      message: 'Database seed command failed',
      error: result.error,
      data: result as unknown as Record<string, unknown>,
    };
  }

  const currentComponent = ctx.repos.components.findById(component.id);
  const currentEnvironment = ctx.repos.environments.findById(environment.id);
  if (!currentComponent || !currentEnvironment || currentComponent.externalId !== component.externalId
    || databaseSeedGeneration(currentComponent, currentEnvironment.platformBindings) !== databaseGeneration) {
    return { success: false, status: 'blocked', message: 'The database generation changed during the seed task. Its outcome was not recorded as current seed completion.' };
  }
  const seededAt = new Date().toISOString();
  ctx.repos.components.updateBindings(component.id, {
    seed: {
      commandHash,
      seededAt,
      source: 'hv_apply',
      ...(databaseGeneration ? { databaseGeneration } : {}),
    },
  });

  return {
    success: true,
    message: `Database seed command completed for ${project.name}/${envName}`,
    data: {
      ...result,
      seed: {
        commandHash,
        seededAt,
      },
    },
  };
}
