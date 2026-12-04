import { sharedCloudSqlConnections } from '../spec/database-defaults.js';
import { retirementAction, retirementLocks, retirementOperation, retirementReview, retiringMxReason } from './test-inbound-retirement.js';
import { externalRouteMxReason, inboundCreateAction, testInboundDnsSource, testInboundReview } from './test-inbound-email.js';
import { recaptchaAction } from './recaptcha.contract.js';
import { turnstileAction } from './turnstile.contract.js';
import { awsDomainResource } from '../services/aws-domain-resource.js';
import { projectStateReviewSchema } from '../spec/project-engine-state.js';
import { isGitHubCollaborationAction } from '../services/repo-collaboration.service.js';
import { isGitHubInfrastructureAction, isGitHubNativeSettingAction } from '../services/github-infrastructure.service.js';
import { productionSourceSchema } from '../../lib/production-source.js';
import { PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION, isNativeAutoDeployAction, reviewedNativeAutoDeploy } from '../services/provider-native-deploy-source.service.js';
import { billingReadAction } from './billing-read.contract.js';
import { DATABASE_PASSWORD_OPERATIONS, isDatabasePasswordPlan } from './database-password-plan.contract.js';
import { isDatabaseBootstrapAction } from './database-bootstrap.contract.js';
import { DATABASE_FRESH_INITIALIZATION_OPERATION, isDatabaseInitializationAction } from './database-initialization.contract.js';
import { isCredentialAction, CREDENTIAL_OPERATION } from './credential-plan.contract.js';
import { databaseCredentialAliasesActionSchema, databaseCredentialAliasesMetadataSchema,
  DATABASE_CREDENTIAL_ALIASES_OPERATION } from '../services/database-credential-aliases.service.js';
import { isDeepStrictEqual } from 'node:util';
import { API_POLICY_OPERATION } from '../services/api-policy.js';
import { DATABASE_SCOPE_BIND_OPERATION, isDatabaseScopeBindingAction, DATABASE_PROVISION_RECOVERY_OPERATION, DATABASE_PROVISION_CANDIDATE_OPERATION, isDatabaseProvisionRecoveryAction } from '../services/database-scope-binding.service.js';
import { createHash } from 'crypto';
import { z } from 'zod';
import { dnsHostnameBelongsToZone, dnsHostnameSchema, dnsSpecSchema } from '../spec/dns.schema.js';
import { dnsZoneIdentity } from '../services/dns-policy.service.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import type { Run, RunReceipt } from '../entities/run.entity.js';
import type { ObservedState } from '../ports/observe.port.js';
import { engineSegmentOf, type EngineActionSegment, type EngineSegmentResult } from '../ports/infrastructure-engine.port.js';
import { validBucketBackupActions } from './bucket-backup-plan.contract.js';
import { handoffReviewSchema, handoffSteps } from './domain-handoff.js';
import { resolvePlanActionAuthority } from './action-authority.js';
import { migrationVersionActionSchema } from './migration-version.contract.js';
import { requiresActionConfirmation, type PlanAction } from './plan.types.js';
import { isManagedCiCredentialAction } from './plan-stage.js';
import { isScopedSecretAction } from './scoped-secrets.js';
import { managedBackupTargetSchema } from '../services/managed-backup-target.service.js';
import { managedBackupFilePaths, parseBackupRetirementFiles } from '../services/backup-workflow.service.js';
import { additionalGcpDomainDnsOwner } from '../services/domain-scope.js';

/**
 * Converge executor: applies a previously persisted plan (terraform
 * `plan -out` style). hv_plan stores its actions as a run of type 'plan';
 * hv_apply hands the planId here, and we reject stale plans instead of
 * applying against a world that has moved.
 */

const planActionSchema: z.ZodType<PlanAction> = z.object({
  id: z.string().min(1),
  type: z.enum(['create', 'update', 'replace', 'destroy', 'noop']),
  resource: z.object({
    kind: z.enum(['project', 'environment', 'service', 'volume', 'database', 'cache', 'storage', 'retained-resource', 'domain', 'email', 'ci', 'repo', 'ios', 'queue', 'secret', 'payment', 'maintenance']),
    name: z.string().min(1),
    provider: z.string().min(1),
  }),
  verified: z.boolean(),
  reason: z.string(),
  diff: z.array(z.object({ field: z.string().min(1), from: z.string().optional(), to: z.string().optional() })).optional(),
  dataBearing: z.boolean().optional(),
  billable: z.boolean().optional(),
  requiresConfirm: z.boolean().optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  background: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough().superRefine((action, ctx) => {
  const billableDataResource = ['database', 'cache', 'storage', 'volume'].includes(action.resource.kind);
  const destructiveDataResource = ['database', 'cache', 'storage', 'volume'].includes(action.resource.kind)
    || (
      action.resource.kind === 'queue'
      && action.metadata?.operation === 'queueDestroy'
      && action.metadata?.backend === 'pubsub'
    );
  // A database made on the app's existing shared server is a create the person must see, yet it starts no new charge:
  // the server is the billable thing, and its own create is marked so. Only that exact step is exempt.
  const sharedStep = action.metadata?.operation === 'gcpSharedDatabase' ? String(action.metadata.step) : undefined;
  const restrictDatabase = action.metadata?.operation === 'gcpDatabaseCredentialEnsure' && action.metadata.mode === 'restrict';
  if (restrictDatabase || action.id === 'database-access:postgres') {
    if (!restrictDatabase || action.id !== 'database-access:postgres' || action.type !== 'update' || action.requiresConfirm !== true
      || !action.verified || action.resource.kind !== 'database' || action.resource.name !== 'postgres' || action.resource.provider !== 'gcp'
      || action.metadata?.appAccess !== 'database-only' || action.metadata.engineSegment !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'Changing existing app database permissions requires its exact confirmed database access action.' });
    }
  }
  const onExistingSharedServer = action.resource.kind === 'database' && sharedStep === 'allocate' && action.metadata?.engineSegment === undefined;
  if (sharedStep !== undefined) {
    // Confirmation follows what an action is shown as, and apply runs its step: the two must agree, so a saved plan
    // can never present a deletion as an update or a new server as free.
    const destroys = sharedStep === 'release' || sharedStep === 'remove-server';
    const types: Record<string, string[]> = { server: ['create'], allocate: ['create', 'update'], connections: ['update'], rotate: ['update'], retire: ['update'], release: ['destroy'], 'unprotect-server': ['update'], 'remove-server': ['destroy'], switch: ['update'], 'confirm-moved': ['update'] };
    // Confirmation is given by action id, so the id must name the step it runs.
    // A cap is only ever one the setup can ask for, and the step that changes it must say which.
    const cap = action.metadata?.connectionLimit;
    const capped = cap === undefined ? sharedStep !== 'connections' : Number.isInteger(cap) && (cap as number) >= 1 && (cap as number) <= sharedCloudSqlConnections.max;
    const honest = capped && action.id === `shared-database:${sharedStep}` && action.resource.kind === 'database' && action.metadata?.engineSegment === undefined && (types[sharedStep] ?? []).includes(action.type)
      && (!destroys || (action.dataBearing === true && action.requiresConfirm === true))
      && (sharedStep !== 'unprotect-server' || action.requiresConfirm === true)
      && (sharedStep !== 'allocate' || action.metadata?.host === undefined || action.requiresConfirm === true)
      && (action.metadata?.restoreProtection === undefined || (action.metadata.restoreProtection === true && sharedStep === 'allocate'
        && action.type === 'create' && action.metadata.host === undefined && action.requiresConfirm === true))
      // The switch shuts the app out of its database for a while: it is never applied without the person saying so.
      && (sharedStep !== 'switch' || action.requiresConfirm === true)
      && (sharedStep !== 'server' || (action.billable === true && action.requiresConfirm === true));
    if (!honest) ctx.addIssue({ code: 'custom', path: ['metadata', 'step'], message: 'A shared database step must be shown as what it does.' });
  }
  if (billableDataResource && action.type === 'create' && action.billable !== true && !onExistingSharedServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['billable'],
      message: `${action.resource.kind} creation must be marked billable`,
    });
  }
  if (
    destructiveDataResource
    && action.type === 'destroy'
    && (action.dataBearing !== true || action.requiresConfirm !== true)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['requiresConfirm'],
      message: `${action.resource.kind} destruction must be marked data-bearing and confirmation-gated`,
    });
  }
  if (
    action.resource.kind === 'domain'
    && action.type === 'create'
    && action.metadata?.operation === 'cloudflareRegistrarRegistration'
    && (action.billable !== true || action.requiresConfirm !== true)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['requiresConfirm'],
      message: 'domain registration must be marked billable and confirmation-gated',
    });
  }
  if (
    action.resource.kind === 'maintenance'
    && action.type === 'update'
    && action.metadata?.operation === 'maintenanceEdgeEnable'
    && (action.billable !== true || action.requiresConfirm !== true)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['requiresConfirm'],
      message: 'maintenance edge enablement must be marked billable and confirmation-gated',
    });
  }
  if (
    action.resource.kind === 'repo'
    && action.type === 'update'
    && action.metadata?.operation === 'githubCodeScanning'
    && action.metadata?.privateRepository !== false
    && (action.billable !== true || action.requiresConfirm !== true)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['requiresConfirm'],
      message: 'private-repository code scanning must be marked billable and confirmation-gated',
    });
  }
  if (
    action.resource.kind === 'repo'
    && action.type === 'update'
    && action.metadata?.operation === 'githubInfrastructurePullRequest'
    && Array.isArray(action.metadata?.desiredFiles)
    && action.metadata.desiredFiles.some((file) => (
      file
      && typeof file === 'object'
      && !Array.isArray(file)
      && typeof (file as Record<string, unknown>).path === 'string'
      && ((file as Record<string, unknown>).path as string).includes('restore-drill')
    ))
    && action.billable !== true
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['billable'],
      message: 'restore-drill infrastructure mutation must be marked billable',
    });
  }
});

/** Keep root actions and every transitive prerequisite they name. */
export function actionDependencyClosure(actions: PlanAction[], rootIds: string[]): PlanAction[] {
  const byId = new Map(actions.map((action) => [action.id, action]));
  const retained = new Set(rootIds);
  const pending = [...rootIds];
  while (pending.length > 0) {
    for (const dependency of byId.get(pending.pop()!)?.dependsOn ?? []) {
      if (!retained.has(dependency)) {
        retained.add(dependency);
        pending.push(dependency);
      }
    }
  }
  return actions.filter((action) => retained.has(action.id));
}

export function isManagedCiBindingRoot(action: PlanAction): boolean {
  return action.type !== 'noop'
    && action.type !== 'destroy'
    && (
      (action.resource.kind === 'project' || action.resource.kind === 'environment')
      || (action.resource.kind === 'service' && (action.type === 'create' || action.type === 'replace' || action.metadata?.workloadCreateRequired === true || ['serviceInstanceFinalize','serviceInstanceFinalizeRecovery'].includes(String(action.metadata?.operation))))
    );
}

export function isManagedCiBindingAction(action: PlanAction): boolean {
  return action.type === 'noop' || (
    action.type !== 'destroy'
    && [
      'project',
      'environment',
      'service',
      'database',
      'cache',
      'queue',
      'storage',
    ].includes(action.resource.kind)
  );
}

/** Provision durable data identities only; never wire them into application workloads. */
export function isBackupProvisioningAction(action: PlanAction): boolean {
  if (action.type === 'noop') return true;
  if (action.type === 'destroy' || action.type === 'replace') return false;
  if (['project', 'environment'].includes(action.resource.kind)) {
    return ['hosting.project.ensure', 'hosting.environment.ensure', 'local.environment.record']
      .includes(resolvePlanActionAuthority(action)?.capability ?? '');
  }
  if (action.resource.kind === 'database') return action.type === 'create'
    && resolvePlanActionAuthority(action)?.capability === 'database.provision';
  return action.resource.kind === 'storage'
    && ['storageEnsure', 'storageCreateRecoveryFinalize', 'storageCreateRecoveryClear'].includes(String(action.metadata?.operation))
    && resolvePlanActionAuthority(action)?.capability === 'storage.mutate';
}

/** A reviewed repository proposal may publish the initial backup program before a point exists. */
export function isBackupProgramPublicationAction(action: PlanAction): boolean {
  const environment = action.metadata?.backupEnvironment;
  if (typeof environment !== 'string' || !managedBackupTargetSchema.shape.environment.safeParse(environment).success) return false;
  const files = action.metadata?.desiredFiles;
  if (!Array.isArray(files)) return false;
  if (files.some(file => !file || typeof file !== 'object' || typeof file.content !== 'string'
    || typeof file.hash !== 'string' || file.hash !== createHash('sha256').update(file.content, 'utf8').digest('hex'))) return false;
  const paths = files.map(file => file && typeof file === 'object' ? (file as { path?: unknown }).path : undefined);
  const expected = managedBackupFilePaths(environment);
  if (paths.length !== 0 && (paths.length !== 2 || new Set(paths).size !== 2 || paths.some(path => !expected.includes(String(path))))) return false;
  if (paths.length === 0 ? !parseBackupRetirementFiles(action.metadata?.retiredManagedFiles, environment)
    : action.metadata?.retiredManagedFiles !== undefined) return false;
  return action.type === 'update' && action.resource.kind === 'repo' && action.resource.provider === 'github'
    && action.metadata?.operation === 'githubInfrastructurePullRequest'
    && action.metadata?.backupWorkflowPublicationRequired === true && !action.metadata?.blockedReason
    && action.verified && action.requiresConfirm === true && (files.length === 0 || action.billable === true)
    && resolvePlanActionAuthority(action)?.capability === 'github.infrastructure.sync';
}

/** Runtime-validated document stored in runs.plan for type 'plan' runs. */
const dnsPlanDescriptorSchema = z.object({
  version: z.literal(1), planId: z.string().min(1),
  segment: z.object({ id: z.string().min(1), engine: z.literal('opentofu'), planDigest: z.string().min(1),
    configurationDigest: z.string().min(1), engineVersion: z.string().min(1), providerVersions: z.record(z.string(), z.string()) }).strict(),
  state: z.object({ provider: z.string().regex(/^dns-(cloudflare|gcp|aws|azure)$/), projectId: z.string().min(1),
    environmentId: z.string().min(1), partition: z.literal('environment') }).strict(),
  zone: z.object({ provider: z.enum(['cloudflare', 'gcp', 'aws', 'azure']), zoneId: z.string().min(1), zoneName: z.string().min(1),
    scope: z.object({ accountId: z.string().optional(), projectId: z.string().optional(), subscriptionId: z.string().optional(), resourceGroup: z.string().optional() }).strict() }).strict(),
  owner: z.string().min(1), domain: z.string().min(1), connectionId: z.string().min(1), connectionScope: z.string().optional(),
  zoneFingerprint: z.string().min(1), payloadEncrypted: z.string().min(1),
}).strict();

export const planRunDocumentSchema = z.object({
  productionSource: productionSourceSchema.nullish(),
  kind: z.literal('hv_plan'),
  /** Omitted by plans created before scoped planning; those remain full plans. */
  scope: z.enum([
    'full',
    'repository',
    'secrets',
    'credentials',
    'api-policy',
    'retained-cleanup',
    'pause-autodeploy',
    'managed-ci-bindings',
    'hosting-bindings',
    'service-volumes',
    'database-checkpoint',
    'database-credential-aliases',
    'database-bindings',
    'database-initialization',
    'database-bootstrap',
    'migration-source-version',
    'spend',
    'recaptcha',
    'recaptcha-install',
    'turnstile',
    'turnstile-install',
    'backup-policy',
    'backup-provisioning',
    'backup-readiness',
    'backup-program-publication',
    'bucket-backups',
    'managed-ci-publication',
    'managed-ci-credentials',
    'native-commit-release',
    'infrastructure-engine',
    'project-engine-state',
    'domain-handoff',
    'test-inbound-email',
    'test-inbound-retirement',
    'dns-engine',
    'domain-adoption',
    'domain-registration',
  ]).optional(),
  environmentName: z.string().min(1),
  dns: z.object({ descriptor: dnsPlanDescriptorSchema, source: z.record(z.string(), z.unknown()).optional() }).strict().optional(),
  databaseCredentialAliasesReady: z.boolean().optional(),
  databaseBootstrapReady: z.boolean().optional(),
  databaseCredentialAliasesVerification: databaseCredentialAliasesMetadataSchema.optional(),
  specRevision: z.number().int().nonnegative(),
  /** Immutable application revision reviewed with this deployment plan. */
  sourceCommitSha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  observedFingerprint: z.string().nullable(),
  integrationFingerprints: z.record(z.string(), z.string()).optional(),
  lockEnvironmentIds: z.array(z.string().min(1)).optional(),
  actions: z.array(planActionSchema),
  unmanaged: z.array(z.object({ kind: z.string(), name: z.string(), detail: z.string().optional() })).optional(),
  warnings: z.array(z.string()).optional(),
  inputRequired: z.array(z.object({ key: z.string(), principal: z.string(), reason: z.string() })).optional(),
  overrides: z.object({
    services: z.array(z.string()).optional(),
    envFilePath: z.string().optional(),
    envFileKeys: z.array(z.string()).optional(),
    envFileVarsEncrypted: z.string().optional(),
    envVarKeys: z.array(z.string()).optional(),
    envVarsEncrypted: z.string().optional(),
    databaseCredentialAliasesEncrypted: z.string().min(1).optional(),
    databaseInitializationEncrypted: z.string().min(1).optional(),
    databaseBootstrapEncrypted: z.string().min(1).optional(),
    delegatedSecretKeys: z.array(z.string()).optional(),
    delegatedSecretVarsEncrypted: z.string().optional(),
    recaptchaRuntimePairEncrypted: z.string().min(1).optional(),
  }).passthrough().optional(),
}).passthrough().superRefine((document, ctx) => {
  const recaptchaRuntime = document.overrides?.recaptchaRuntimePairEncrypted;
  const markedPair = document.actions.filter(action => ['recaptcha', 'turnstile'].includes(action.metadata?.privatePairSource as string));
  if ((recaptchaRuntime || markedPair.length) && (document.scope !== 'secrets' || !recaptchaRuntime || document.overrides?.delegatedSecretVarsEncrypted
    || markedPair.length !== 2 || document.actions.length !== 2
    || markedPair[0]!.metadata?.privatePairSource !== markedPair[1]!.metadata?.privatePairSource)) {
    ctx.addIssue({ code: 'custom', message: 'Private installation of an issued key pair requires its two reviewed Railway secret actions from one issuer and an encrypted pair.' });
  }

  if (document.scope === 'pause-autodeploy' || document.actions.some(action => action.metadata?.operation === PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION)) {
    const fields = ['kind', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'warnings', 'reviewBlockers', 'productionSource'];
    const actionIds = new Set(document.actions.map(action => action.id));
    const invalidAction = document.actions.some(action => {
      if (!isNativeAutoDeployAction(action) || action.id !== `service:${action.resource.name}:auto-deploy`
        || action.type !== 'update' || action.billable || action.dataBearing || action.background || action.dependsOn?.length || engineSegmentOf(action)) return true;
      if (!action.verified && action.metadata?.blockedReason === 'provider_native_auto_deploy_unverified') return false;
      const target = reviewedNativeAutoDeploy(action);
      return !target || document.scope === 'pause-autodeploy' && target.enabled !== false;
    });
    if (document.scope !== 'full' && document.scope !== 'pause-autodeploy' || document.observedFingerprint !== null || invalidAction
      || actionIds.size !== document.actions.length || Object.keys(document).some(key => !fields.includes(key))) {
      ctx.addIssue({ code: 'custom', message: 'Automatic deployment changes require an isolated plan for the exact linked services. A pause can only disable deployment on push.' });
    }
    return;
  }
  if (document.scope === 'repository') {
    const fields = ['kind', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'unmanaged', 'warnings', 'reviewBlockers'];
    const invalidAction = document.actions.some(action => action.resource.kind !== 'repo' || action.resource.provider !== 'github'
      || action.resource.name !== action.metadata?.repository
      || !(isGitHubInfrastructureAction(action) || isGitHubNativeSettingAction(action)
        || isGitHubCollaborationAction(action) && action.id === 'repo:github-collaboration'
          && action.metadata?.canonicalEnvironment === document.environmentName && /^[a-f0-9]{64}$/.test(String(action.metadata?.reviewedSettingsHash)))
      || (action.type !== 'noop' && !['github.infrastructure.sync', 'github.setting.sync', 'github.collaboration.sync'].includes(resolvePlanActionAuthority(action)?.capability ?? '')));
    if (invalidAction || Object.keys(document).some(key => !fields.includes(key)) || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'A repository plan may contain only GitHub file publication and native repository settings.' });
    }
  }
  if (document.scope === 'recaptcha' || document.scope === 'recaptcha-install') {
    const action = recaptchaAction.safeParse(document.actions[0]);
    const fields = ['kind', 'productionSource', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'reviewConfirmActions', 'recaptchaEncrypted'];
    if (!action.success || document.actions.length !== 1 || typeof document.recaptchaEncrypted !== 'string'
      || document.observedFingerprint !== null || Object.keys(document).some(key => !fields.includes(key))
      || action.data.resource.name !== document.environmentName || !Array.isArray(document.reviewConfirmActions)
      || (action.data.type === 'noop' ? document.reviewConfirmActions.length !== 0 :
        document.reviewConfirmActions.length !== 1 || document.reviewConfirmActions[0] !== action.data.id)
      || (document.scope === 'recaptcha-install') !== ['prepare', 'install'].includes(action.data.metadata.decision)) {
      ctx.addIssue({ code: 'custom', message: 'A reCAPTCHA plan requires one exact environment operation and its private review.' });
    }
    return;
  }
  if (document.scope === 'turnstile' || document.scope === 'turnstile-install') {
    const action = turnstileAction.safeParse(document.actions[0]);
    const fields = ['kind', 'productionSource', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'reviewConfirmActions', 'turnstileEncrypted'];
    if (!action.success || document.actions.length !== 1 || typeof document.turnstileEncrypted !== 'string'
      || document.observedFingerprint !== null || Object.keys(document).some(key => !fields.includes(key))
      || action.data.resource.name !== document.environmentName || !Array.isArray(document.reviewConfirmActions)
      || (action.data.type === 'noop' ? document.reviewConfirmActions.length !== 0 :
        document.reviewConfirmActions.length !== 1 || document.reviewConfirmActions[0] !== action.data.id)
      || (document.scope === 'turnstile-install') !== ['prepare', 'install'].includes(action.data.metadata.decision)) {
      ctx.addIssue({ code: 'custom', message: 'A Turnstile plan requires one exact environment operation and its private review.' });
    }
    return;
  }
  if (document.actions.some(action => action.id.startsWith('turnstile:') || action.metadata?.operation === 'cloudflareTurnstile') || document.turnstileEncrypted !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Only a scoped Turnstile plan can manage a Cloudflare widget.' });
  }
  if (document.actions.some(action => action.id.startsWith('recaptcha:') || action.metadata?.operation === 'googleRecaptcha') || document.recaptchaEncrypted !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Only a scoped reCAPTCHA plan can manage a Google website key.' });
  }
  if (document.scope === 'spend') {
    const fields = ['kind', 'productionSource', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'reviewConfirmActions'];
    if (Object.keys(document).some(key => !fields.includes(key)) || document.observedFingerprint !== null
      || document.actions.length !== 1 || !billingReadAction.safeParse(document.actions[0]).success
      || !Array.isArray(document.reviewConfirmActions) || document.reviewConfirmActions.length !== 1 || document.reviewConfirmActions[0] !== document.actions[0]?.id) {
      ctx.addIssue({ code: 'custom', message: 'A spend plan must contain only the reviewed billing query.' });
    }
    return;
  }
  if (document.actions.some(action => action.metadata?.operation === 'gcpBillingExportRead' || action.metadata?.operation === 'awsCostExplorerRead' || action.id.startsWith('billing:report:'))) {
    ctx.addIssue({ code: 'custom', message: 'A paid billing report requires its own spend plan.' });
  }
  const bucketBackup = (document.engine as { bucketBackup?: unknown } | undefined)?.bucketBackup;
  if (document.actions.some(action => action.id.startsWith('owner-state:')) || (document.engine as Record<string, unknown> | undefined)?.ownerEnrollment
    || (document.engine as Record<string, unknown> | undefined)?.ownerVault) ctx.addIssue({ code: 'custom', message: 'This saved workspace backup action is no longer supported.' });
  if (document.scope === 'bucket-backups') {
    if (!validBucketBackupActions(bucketBackup, document.actions) || document.dns || document.overrides || document.inputRequired?.length
      || document.sourceCommitSha || document.integrationFingerprints || document.lockEnvironmentIds?.length || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'A bucket backup plan must contain only the reviewed archive and daily backup setup for its selected storage.' });
    }
    return;
  }
  if (bucketBackup !== undefined || document.actions.some(action => action.id.startsWith('bucket-backup:'))) {
    ctx.addIssue({ code: 'custom', message: 'Bucket backups require a separate backup plan.' });
  }
  if (document.scope === 'migration-source-version') {
    const fields = ['kind', 'productionSource', 'scope', 'environmentName', 'specRevision', 'observedFingerprint', 'actions', 'reviewBlockers'];
    if (Object.keys(document).some(key => !fields.includes(key)) || document.observedFingerprint !== null
      || document.actions.length !== 1 || !migrationVersionActionSchema.safeParse(document.actions[0]).success) {
      ctx.addIssue({ code: 'custom', message: 'A source version plan must contain only its exact reviewed inspection.' });
    }
    return;
  }
  if (document.actions.some(action => action.metadata?.operation === 'migrationSourceVersion')) {
    ctx.addIssue({ code: 'custom', message: 'Private source version inspection requires its own plan.' });
  }
  if (document.scope === 'domain-adoption') {
    const [action] = document.actions;
    if (document.actions.length !== 1 || !action || action.resource.kind !== 'domain'
      || action.id !== `domain:${action.resource.name}` || !action.verified || action.billable || action.requiresConfirm
      || !(action.type === 'update' && action.metadata?.operation === 'customDomainAdopt'
        || action.type === 'noop' && action.metadata?.operation === 'domainDnsReady' && action.metadata.dnsEngineReady === true)
      || document.dns || document.engine || document.overrides || document.inputRequired?.length || document.sourceCommitSha
      || document.integrationFingerprints || document.lockEnvironmentIds?.length || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'Domain adoption requires one verified existing service domain.' });
    }
    return;
  }
  if (document.scope === 'domain-registration') {
    const [action] = document.actions;
    if (document.actions.length !== 1 || !action || action.resource.kind !== 'domain' || action.resource.provider !== 'cloudflare'
      || action.metadata?.operation !== 'cloudflareRegistrarRegistration' || typeof action.metadata.accountId !== 'string'
      || action.id !== `domain:${action.resource.name}:register` || action.verified !== true || engineSegmentOf(action)
      || !(action.type === 'create' && action.billable === true && action.requiresConfirm === true
        || action.type === 'update' && !action.billable && !action.requiresConfirm)
      || document.dns || document.overrides || document.lockEnvironmentIds || document.sourceCommitSha
      || document.inputRequired?.length || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'Registration plans require one exact account and domain purchase or status check.' });
    }
    return;
  }
  if (document.scope === 'dns-engine') {
    const descriptor = document.dns?.descriptor;
    const handoff = document.dns?.source?.kind === 'domain-handoff' ? handoffReviewSchema.safeParse(document.dns.source.review) : undefined;
    // Stopping the forwarding removes the record from the state the target received, so the plan belongs to the target alone.
    const releasing = ['release','direct','restore-worker'].includes(String(document.dns?.source?.stage));
    const handoffLocks = handoff?.success && descriptor?.domain === handoff.data.hostname
      && descriptor.state.environmentId === handoff.data.sourceId && descriptor.state.projectId === handoff.data.projectId
      && isDeepStrictEqual(descriptor.zone, handoff.data.zone)
      && (releasing ? descriptor.owner === 'edge-domain' && document.environmentName === handoff.data.targetEnvironment && !document.lockEnvironmentIds?.length
        : descriptor.owner === 'hosting-domain' && document.environmentName === handoff.data.sourceEnvironment
          && isDeepStrictEqual(document.lockEnvironmentIds, [handoff.data.targetId]));
    const inbox = document.dns?.source?.kind === 'test-inbound-email' ? testInboundDnsSource.safeParse(document.dns.source) : undefined;
    const mx = document.actions[0];
    const mxSegment = mx && engineSegmentOf(mx);
    const recovery = document.dns?.source?.recoverId;
    const retiring = document.dns?.source?.kind === 'test-inbound-retirement';
    if (retiring) {
      const review = retirementReview.safeParse(document.dns?.source?.review).data;
      const old = review?.original.review;
      const reconcile = document.dns?.source?.reconcile;
      if (!review || !old || descriptor?.owner !== 'test-inbound-email' || descriptor.domain !== old.hostname || !isDeepStrictEqual(descriptor.zone, old.zone)
        || descriptor.connectionId !== old.dnsId || descriptor.state.projectId !== old.projectId || descriptor.state.environmentId !== old.targetId + '-test-inbound-email'
        || document.environmentName !== old.environment || !isDeepStrictEqual(document.lockEnvironmentIds, retirementLocks(review))
        || document.actions.length !== 1 || !mx?.verified || mx.requiresConfirm !== true || mx.resource.kind !== 'domain' || mx.resource.provider !== 'dns-cloudflare'
        || mx.reason !== retiringMxReason(review, reconcile === true)
        || (reconcile === true ? mx.id !== 'dns-reconcile:test-inbound-email' || mx.type !== 'update' || mx.metadata?.operation !== 'dnsOwnershipReconcile' || mxSegment
          : reconcile !== false || mx.id !== 'dns:' + review.address || mx.type !== 'destroy' || mx.metadata?.operation !== 'dnsEngine'
            || !isDeepStrictEqual(mxSegment?.addresses, [review.address]) || mx.resource.name !== old.hostname + '. MX')) {
        ctx.addIssue({ code: 'custom', message: 'MX retirement requires exactly the reviewed isolated native record and replacement.' });
      }
    }
    if ((!retiring && descriptor?.owner === 'test-inbound-email' || inbox) && (!inbox?.success || descriptor?.owner !== 'test-inbound-email'
      || descriptor.domain !== inbox.data.review.hostname || !isDeepStrictEqual(descriptor.zone, inbox.data.review.zone)
      || descriptor.state.environmentId !== inbox.data.review.targetId + '-test-inbound-email' || descriptor.state.projectId !== inbox.data.review.projectId
      || document.environmentName !== inbox.data.review.environment || descriptor.connectionId !== inbox.data.review.dnsId
      || document.actions.length !== 1 || !mx?.verified || mx.requiresConfirm !== true || mx.resource.provider !== 'dns-cloudflare' || mx.resource.kind !== 'domain'
      || inbox.data.routeProvenance === 'externally_observed' && mx.reason !== externalRouteMxReason(inbox.data.review, recovery !== undefined)
      || !isDeepStrictEqual(document.lockEnvironmentIds, [inbox.data.review.sourceId])
      || (recovery === undefined ? mx.type !== 'create' || mx.metadata?.operation !== 'dnsEngine' || !mxSegment || mxSegment.addresses.length !== 1
        || mx.id !== 'dns:' + mxSegment.addresses[0] || !/^cloudflare_dns_record\.record_[a-f0-9]+$/.test(mxSegment.addresses[0]!)
        || mx.resource.name !== inbox.data.review.hostname + '. MX'
        : typeof recovery !== 'string' || mx.id !== 'dns-reconcile:test-inbound-email' || mx.type !== 'update' || mx.metadata?.operation !== 'dnsOwnershipReconcile' || mxSegment))) {
      ctx.addIssue({ code: 'custom', message: 'A dedicated test inbox requires its exact confirmed MX creation or local recovery, and both environment identities.' });
    }
    const reconciliation = descriptor && document.actions.length === 1
      && document.actions[0]?.type === 'update' && document.actions[0]?.verified === true
      && document.actions[0]?.metadata?.operation === 'dnsOwnershipReconcile'
      && !engineSegmentOf(document.actions[0]) && document.actions[0]?.resource.kind === 'domain'
      && document.actions[0]?.resource.name === descriptor.domain
      && document.actions[0]?.resource.provider === `dns-${descriptor.zone.provider}`;
    if (!descriptor || document.overrides || document.inputRequired?.length || document.sourceCommitSha
      || document.integrationFingerprints || (handoff ? !handoffLocks : !inbox && !retiring && document.lockEnvironmentIds?.length)
      || descriptor.state.provider !== `dns-${descriptor.zone.provider}`
      || descriptor.state.partition !== 'environment'
      || !reconciliation && document.actions.some(action => {
        if (action.resource.kind !== 'domain' || action.resource.provider !== `dns-${descriptor.zone.provider}`) return true;
        if (action.type === 'noop') return Boolean(action.metadata?.engineSegment);
        const member = engineSegmentOf(action);
        if (!member) return true;
        const { addresses: _addresses, ...reviewed } = member;
        return !isDeepStrictEqual(reviewed, descriptor.segment);
      })) ctx.addIssue({ code: 'custom', message: 'DNS plans contain only the exact saved DNS engine segment and its source identity.' });
    return;
  }
  if (document.scope === 'test-inbound-retirement' || document.actions.some(action => action.metadata?.operation === 'testInboundRetire')) {
    const action = document.actions[0];
    const review = retirementReview.safeParse(action?.metadata?.review).data;
    const step = retirementOperation.safeParse(action?.metadata?.step).data;
    if (document.scope !== 'test-inbound-retirement' || !review || !step || !isDeepStrictEqual(document.actions, [retirementAction(review, step)])
      || document.environmentName !== review.original.review.environment || !isDeepStrictEqual(document.lockEnvironmentIds, retirementLocks(review))
      || document.engine || document.dns || document.overrides || document.inputRequired?.length || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'Test receiver retirement must contain one exact separately approved step.' });
    }
    return;
  }
  if (document.scope === 'test-inbound-email' || document.actions.some(action => action.metadata?.operation === 'testInboundCreate')) {
    const review = testInboundReview.safeParse(document.actions[0]?.metadata?.review);
    if (document.scope !== 'test-inbound-email' || !review.success ||
      !isDeepStrictEqual(document.actions, [inboundCreateAction(review.data)]) || document.environmentName !== review.data.environment
      || !isDeepStrictEqual(document.lockEnvironmentIds, [review.data.sourceId]) || document.engine || document.dns
      || document.overrides || document.inputRequired?.length) {
      ctx.addIssue({ code: 'custom', message: 'A test inbox must contain one confirmed creation for the reviewed hostname, destination and domain owner.' });
    }
    return;
  }
  if (document.scope === 'domain-handoff') {
    const review = handoffReviewSchema.safeParse(document.handoff);
    const action = document.actions[0];
    const step = z.enum(handoffSteps).safeParse(action?.metadata?.step);
    if (!review.success || !step.success || !action || document.actions.length !== 1 || action.metadata?.operation !== 'domainHandoff'
      || action.id !== `domain-handoff:${step.data}:${review.data.hostname}` || action.resource.kind !== 'domain'
      || action.type !== ({ detach: 'destroy', claim: 'update', cancel: 'update', verify: 'noop', release: 'destroy', withdraw: 'destroy', 'verify-direct': 'noop', 'forget-direct': 'destroy', 'resume-worker': 'update' } as const)[step.data] || !action.verified
      || action.resource.name !== review.data.hostname || action.resource.provider !== (step.data === 'detach' ? review.data.sourceProvider : 'cloudflare')
      || action.type !== 'noop' && action.requiresConfirm !== true || action.metadata.engineSegment || document.dns || document.engine || document.overrides
      || document.inputRequired?.length || document.environmentName !== review.data.targetEnvironment
      || !isDeepStrictEqual(document.lockEnvironmentIds ?? [], !['verify','verify-direct','release','withdraw','forget-direct','resume-worker'].includes(step.data) ? [review.data.sourceId] : [])) {
      ctx.addIssue({ code: 'custom', message: 'A domain handoff requires one exact reviewed action and both environment identities.' });
    }
    return;
  }
  if (document.actions.some(action => action.metadata?.operation === 'domainHandoff') || document.handoff !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'A domain handoff requires its own plan.' });
  }
  if (document.dns) ctx.addIssue({ code: 'custom', message: 'A DNS descriptor requires its isolated DNS engine stage.' });
  const engineOperations = ['gcpDatabaseHostRestoreRehearsal', 'gcpDatabaseHostAccess', 'gcpRuntimeObserverSetup', 'gcpSecretManagerEnsure', 'gcpSecretManagerDelete', 'engineImageRelease', 'gcpDatabaseHostLogins', 'gcpDatabaseHostForget', 'gcpDatabaseCredentialEnsure', 'gcpRetainDatabaseAliasImports', 'engineRetainDatabaseAliasImports',
    'gcpDomainVerify', 'gcpDomainDns', 'gcpDomainReady', 'gcpDomainDnsRemove', 'gcpDomainForget', 'gcpCacheCredentialEnsure', 'gcpStorageS3KeyEnsure', 'gcpWorkerWakeGrant',
    'awsParameterEnsure', 'awsDatabaseLoginEnsure', 'awsBucketEmpty', 'awsTeardownCleanup', 'awsSnapshotDelete', 'awsImageBuild', 'awsDatabaseDrop', 'awsDomainForget',
    'azureSecretEnsure', 'azureDatabaseLoginEnsure', 'azureImageBuild', 'azureStorageEmpty', 'azureDatabaseDrop', 'azureTeardownCleanup', 'azureFailedAppEnvironment', 'azureDomainForget', 'gcpStorageEmpty', 'gcpTeardownCleanup', 'gcpSharedDatabase'];
  const management = (document.engine as { projectManagement?: unknown } | undefined)?.projectManagement;
  if (document.scope === 'project-engine-state') {
    const review = projectStateReviewSchema.safeParse(management).data;
    const action = document.actions[0];
    const segment = action && engineSegmentOf(action);
    const exact = action && review && document.actions.length === 1 && action.requiresConfirm === true && action.verified === true && action.resource.kind === 'storage'
      && (review.step !== 'setup' ? action.id === 'project-state:' + review.step && action.type === 'update' && !segment
        : review.setupPlanId && (action.id === 'project-state:bind' && action.type === 'update' && !segment
          || action.id === 'project-state:setup' && action.type === 'create' && action.billable === true && segment?.id === 'opentofu:' + review.setupPlanId));
    if (!exact || document.overrides || document.sourceCommitSha || document.inputRequired?.length || document.integrationFingerprints || document.lockEnvironmentIds?.length)
      ctx.addIssue({ code: 'custom', message: 'Project state requires its exact reviewed setup or transfer action.' });
    return;
  }
  if (management !== undefined || document.actions.some(a => a.id.startsWith('project-state:'))) {
    ctx.addIssue({ code: 'custom', message: 'Project state setup and transfer require their own review.' });
  }
  if (document.scope === 'infrastructure-engine') {
    const engine = (document as { engine?: { planId?: unknown } }).engine;
    const host = (engine as { databaseHost?: { identity?: { id?: string } } } | undefined)?.databaseHost;
    const hostLock = host === undefined ? !document.lockEnvironmentIds?.length : typeof host?.identity?.id === 'string'
      && isDeepStrictEqual(document.lockEnvironmentIds, [host.identity.id]);
    const restore = document.actions.find(a => a.metadata?.operation === 'gcpDatabaseHostRestoreRehearsal' || a.id === 'database-host:rehearse-restore');
    if (restore || (engine as { hostRestoreRehearsal?: unknown })?.hostRestoreRehearsal) {
      if (!restore || !(engine as { hostRestoreRehearsal?: unknown }).hostRestoreRehearsal || document.actions.length !== 1
        || !restore.verified || !restore.billable || !restore.requiresConfirm || restore.type !== 'create' || restore.id !== 'database-host:rehearse-restore'
        || restore.metadata?.operation !== 'gcpDatabaseHostRestoreRehearsal' || restore.metadata.gcpProjectId !== (engine as { gcpProjectId?: string })?.gcpProjectId
        || restore.resource.kind !== 'database' || restore.resource.provider !== 'gcp' || restore.resource.name !== 'restore-rehearsal'
        || engineSegmentOf(restore) || host || document.lockEnvironmentIds?.length || restore.dependsOn?.length) {
        ctx.addIssue({ code: 'custom', message: 'A disposable database restore requires its exact, separately confirmed staging job.' });
      }
    }
    const hostStage = document.actions.find(action => ['gcpDatabaseHostLogins', 'gcpDatabaseHostForget'].includes(String(action.metadata?.operation)));
    if (hostStage && (!host || document.actions.length !== 1 || !hostStage.verified || hostStage.resource.provider !== 'gcp'
      || hostStage.resource.kind !== 'environment' || engineSegmentOf(hostStage)
      || !(hostStage.id === 'database-host:logins' && hostStage.metadata?.operation === 'gcpDatabaseHostLogins' && hostStage.requiresConfirm === true
        && ['update', 'destroy'].includes(hostStage.type) || hostStage.id === 'database-host:forget' && hostStage.metadata?.operation === 'gcpDatabaseHostForget' && hostStage.type === 'update'))) {
      ctx.addIssue({ code: 'custom', message: 'The tenant login and detach stages require their exact reviewed host and action.' });
    }
    if (typeof engine?.planId !== 'string' || document.overrides || document.inputRequired?.length || document.sourceCommitSha
      || document.integrationFingerprints || !hostLock
      || document.actions.some((action) => action.type !== 'noop' && !engineSegmentOf(action)
        && !engineOperations.includes(String(action.metadata?.operation)))) {
      ctx.addIssue({ code: 'custom', message: 'Engine plans contain only reviewed engine changes and Hypervibe-owned secret actions.' });
    }
    const hostAccess = document.actions.find(action => action.metadata?.operation === 'gcpDatabaseHostAccess');
    if (hostAccess) {
      const metadata = hostAccess.metadata!;
      if (document.actions.length !== 1 || !hostAccess.verified || !hostAccess.requiresConfirm || hostAccess.type !== 'update'
        || hostAccess.resource.kind !== 'project' || hostAccess.resource.provider !== 'gcp' || engineSegmentOf(hostAccess)
        || !z.uuid().safeParse(metadata.planId).success || hostAccess.id !== 'database-host-access:' + metadata.planId
        || metadata.gcpProjectId !== (engine as { gcpProjectId?: string })?.gcpProjectId || hostAccess.resource.name === metadata.gcpProjectId
        || !isDeepStrictEqual(document.lockEnvironmentIds, [metadata.hostEnvironmentId])) {
        ctx.addIssue({ code: 'custom', message: 'Database host IAM requires one exact reviewed grant stage locked to both environments.' });
      }
    }
    const observer = document.actions.find(action => action.metadata?.operation === 'gcpRuntimeObserverSetup');
    if (observer && (document.actions.filter(a => a.type !== 'noop').length !== 1 || observer.type !== 'update'
      || observer.resource.kind !== 'environment' || observer.resource.name !== document.environmentName || observer.resource.provider !== 'gcp'
      || !observer.verified || observer.requiresConfirm !== true || typeof observer.metadata?.setupPlanId !== 'string'
      || !/^setup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(observer.metadata.setupPlanId)
      || observer.id !== 'gcp-monitoring:' + observer.metadata.setupPlanId || engineSegmentOf(observer)
      || observer.metadata.gcpProjectId !== (engine as { gcpProjectId?: string })?.gcpProjectId)) {
      ctx.addIssue({ code: 'custom', message: 'Project monitoring requires its exact isolated, owner-reviewed Google setup plan.' });
    }
    // Removing the app's shared database server is a plan of its own: exactly one of its two steps, and never inside an environment's plan.
    const serverSteps = document.actions.filter((action) => action.metadata?.operation === 'gcpSharedDatabase' && ['unprotect-server', 'remove-server'].includes(String(action.metadata.step)));
    const serverRemoval = (engine as { serverRemoval?: unknown } | undefined)?.serverRemoval === true;
    if ((serverSteps.length > 0 || serverRemoval) && !(serverRemoval && serverSteps.length === 1 && document.actions.length === 1)) {
      ctx.addIssue({ code: 'custom', message: 'A plan to remove the shared database server holds exactly that one step and nothing else.' });
    }
    return;
  }
  if (document.actions.some((action) => engineSegmentOf(action) || engineOperations.includes(String(action.metadata?.operation)))) {
    ctx.addIssue({ code: 'custom', message: 'Infrastructure-engine actions require their isolated stage.' });
  }
  if (document.scope === 'database-bootstrap') {
    if (document.actions.length > 1 || document.actions.some(action => !isDatabaseBootstrapAction(action))
      || (document.actions.length === 1) !== (document.databaseBootstrapReady === true)
      || (document.actions.length === 1) !== Boolean(document.overrides?.databaseBootstrapEncrypted)
      || document.overrides && Object.keys(document.overrides).some(key => key !== 'databaseBootstrapEncrypted')
      || document.observedFingerprint !== null || document.integrationFingerprints || document.sourceCommitSha
      || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'Database bootstrap requires one exact confirmed action and encrypted private evidence, without rollout inputs.' });
    }
    return;
  }
  if (document.databaseBootstrapReady !== undefined || document.overrides?.databaseBootstrapEncrypted || document.actions.some(action =>
    ['databaseBootstrapAuthenticate', 'databaseBootstrapMigrate'].includes(String(action.metadata?.operation)))) {
    ctx.addIssue({ code: 'custom', message: 'Database bootstrap requires its isolated stage.' });
  }
  if (document.scope === 'database-initialization') {
    if (document.actions.length > 1 || document.actions.some(action => !isDatabaseInitializationAction(action))
      || (document.actions.length === 1) !== Boolean(document.overrides?.databaseInitializationEncrypted)
      || document.overrides && Object.keys(document.overrides).some(key => key !== 'databaseInitializationEncrypted')
      || document.observedFingerprint !== null || document.integrationFingerprints || document.sourceCommitSha
      || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'Database initialization requires one exact confirmed action and encrypted private evidence, without rollout inputs.' });
    }
    return;
  }
  if (document.overrides?.databaseInitializationEncrypted
    || document.actions.some(action => action.metadata?.operation === DATABASE_FRESH_INITIALIZATION_OPERATION)) {
    ctx.addIssue({ code: 'custom', message: 'Fresh database initialization requires its isolated stage.' });
  }
  if (document.scope === 'credentials') {
    if (!document.actions.length || (!isDatabasePasswordPlan(document.actions) && document.actions.some(a => !isCredentialAction(a)))
      || new Set(document.actions.map(a => a.id)).size !== document.actions.length
      || !document.overrides?.delegatedSecretVarsEncrypted
      || Object.keys(document.overrides).some(k => k !== 'delegatedSecretVarsEncrypted')
      || !document.lockEnvironmentIds?.length || document.observedFingerprint !== null
      || document.sourceCommitSha || document.integrationFingerprints || document.inputRequired?.length) {
      ctx.addIssue({ code: 'custom', message: 'Credential plans contain only reviewed credential actions, exact environment locks and one encrypted replacement.' });
    }
  } else if (document.actions.some(a => a.metadata?.operation === CREDENTIAL_OPERATION || DATABASE_PASSWORD_OPERATIONS.includes(a.metadata?.operation as typeof DATABASE_PASSWORD_OPERATIONS[number]))) {
    ctx.addIssue({ code: 'custom', message: 'Credential updates require their isolated scope.' });
  }
  if (document.scope === 'database-credential-aliases') {
    const m = document.databaseCredentialAliasesVerification;
    if (document.actions.length > 1 || document.actions.some(action => !databaseCredentialAliasesActionSchema.safeParse(action).success
      || !isDeepStrictEqual(action.metadata, m)) || document.databaseCredentialAliasesReady === true
        && (!m || !document.overrides?.databaseCredentialAliasesEncrypted || (m.changeNames.length > 0) !== (document.actions.length === 1))
      || document.overrides && Object.keys(document.overrides).some(key => key !== 'databaseCredentialAliasesEncrypted')
      || document.inputRequired?.length || document.lockEnvironmentIds?.length || document.sourceCommitSha || document.integrationFingerprints
      || document.observedFingerprint !== null) {
      ctx.addIssue({ code: 'custom', message: 'Credential alias plans require one exact database action or verified noop and encrypted private evidence only.' });
    }
  } else if (document.databaseCredentialAliasesReady !== undefined || document.databaseCredentialAliasesVerification
    || document.overrides?.databaseCredentialAliasesEncrypted || document.actions.some(action => action.metadata?.operation === DATABASE_CREDENTIAL_ALIASES_OPERATION)) {
    ctx.addIssue({ code: 'custom', message: 'Credential alias repair requires its isolated scope.' });
  }
  if (document.scope === 'secrets') {
    const keys = document.overrides?.delegatedSecretKeys ?? [];
    if (!keys.length || new Set(keys).size !== keys.length || document.actions.length !== keys.length
      || new Set(document.actions.map(action => action.resource.name)).size !== keys.length
      || document.actions.some(action => !isScopedSecretAction(action) || !keys.includes(action.resource.name))
      || !document.observedFingerprint || !document.overrides || !(document.overrides.delegatedSecretVarsEncrypted || recaptchaRuntime)
      || Object.keys(document.overrides).some(key => !['delegatedSecretKeys', 'delegatedSecretVarsEncrypted', 'recaptchaRuntimePairEncrypted'].includes(key))
      || document.sourceCommitSha || document.integrationFingerprints || document.lockEnvironmentIds?.length || document.inputRequired?.length) {
      ctx.addIssue({ code: 'custom', message: 'Secret-only plans require exact selected delegated keys, encrypted input, verified bound targets and no other actions or deployment inputs.' });
    }
    return;
  }
  if (document.scope === 'managed-ci-credentials') {
    const ids = new Set(document.actions.map(action => action.id));
    if (!document.actions.length || document.actions.some(action => !isManagedCiCredentialAction(action)
      || action.dependsOn?.some(dependency => !ids.has(dependency)))
      || document.observedFingerprint !== null || document.overrides || document.integrationFingerprints
      || document.sourceCommitSha || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'CI credential prerequisites contain only verified credential synchronization for accepted workflows and no rollout inputs or external dependencies.' });
    }
    return;
  }
  if (document.scope !== 'database-bindings' && document.actions.some(action =>
    action.metadata?.operation === DATABASE_SCOPE_BIND_OPERATION || action.metadata?.operation === DATABASE_PROVISION_RECOVERY_OPERATION
    || action.metadata?.operation === DATABASE_PROVISION_CANDIDATE_OPERATION)) {
    ctx.addIssue({ code: 'custom', message: 'Database scope binding requires its isolated database-bindings stage.' });
  }
  if (document.scope === 'database-bindings') {
    if (document.actions.length !== 1 || document.actions.some(action => !isDatabaseScopeBindingAction(action) && !isDatabaseProvisionRecoveryAction(action))
      || document.observedFingerprint !== null || document.overrides || document.integrationFingerprints
      || document.sourceCommitSha || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'Database binding plans contain only one confirmed local scope repair and no rollout inputs.' });
    }
    return;
  }
  if (document.scope !== 'backup-program-publication' && document.actions.some(action => action.metadata?.backupWorkflowPublicationRequired === true
    || action.metadata?.backupEnvironment !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Backup program publication requires its isolated selected-environment stage.' });
  }
  if (document.scope === 'backup-program-publication') {
    if (document.actions.length !== 1 || document.actions.some(action => !isBackupProgramPublicationAction(action)
      || action.metadata?.backupEnvironment !== document.environmentName || action.dependsOn?.length)
      || document.observedFingerprint !== null || document.overrides || document.integrationFingerprints
      || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'Backup program publication contains only its confirmed reviewed repository proposal and no provider or rollout inputs.' });
    }
    return;
  }
  if (document.scope === 'backup-readiness' || document.scope === 'backup-provisioning') {
    if ((document.scope === 'backup-readiness' ? document.actions.length !== 0
      : !document.actions.some(action => action.type !== 'noop') || document.actions.some(action => !isBackupProvisioningAction(action)))
      || document.scope === 'backup-readiness' && document.observedFingerprint !== null
      || document.overrides || document.integrationFingerprints || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'Backup prerequisite plans may provision only reviewed durable data identities and may not carry rollout inputs.' });
    }
    return;
  }
  if (document.scope !== 'backup-policy' && document.actions.some(action => action.metadata?.operation === 'dailyBackupConfigure')) {
    ctx.addIssue({ code: 'custom', message: 'Daily backup policy actions require their isolated backup-policy stage.' });
  }
  if (document.scope === 'backup-policy') {
    if (!document.actions.length || document.actions.some(action => action.metadata?.operation !== 'dailyBackupConfigure'
      || action.type !== 'update' || action.dependsOn?.length)
      || document.overrides || document.integrationFingerprints || document.observedFingerprint !== null
      || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'backup-policy plans contain only independent daily backup actions and no deployment inputs.' });
    }
    return;
  }
  if (document.scope === 'api-policy' && (document.actions.length !== 1
    || document.actions[0].metadata?.operation !== API_POLICY_OPERATION
    || document.actions[0].resource.provider !== 'hypervibe'
    || document.actions[0].resource.name !== `api-policy:${document.environmentName}`
    || document.actions[0].type !== 'update' || document.actions[0].resource.kind !== 'ci'
    || document.overrides || document.integrationFingerprints || document.observedFingerprint !== null
    || document.lockEnvironmentIds || document.inputRequired?.length)) {
    ctx.addIssue({ code: 'custom', message: 'API policy acceptance must be isolated from provider and deploy actions.' });
  }

  if (document.scope === 'managed-ci-publication') {
    const invalidAction = document.actions.find((action) =>
      action.metadata?.workflowPublicationRequired !== true
      || action.resource.kind !== 'ci'
      || !(
        action.resource.provider === 'github'
          && (action.type === 'create' || action.type === 'update')
          && action.metadata?.operation === 'githubActionsDeployBranch'
      )
    );
    if (document.actions.length === 0 || invalidAction) {
      ctx.addIssue({
        code: 'custom',
        path: ['actions'],
        message: `managed-ci-publication plan contains ${invalidAction ? `unrelated action ${invalidAction.id}` : 'no publication action'}`,
      });
    }
    if (
      document.observedFingerprint !== null
      || document.integrationFingerprints
      || document.overrides
      || document.inputRequired?.length
      || document.lockEnvironmentIds?.length
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'managed-ci-publication plan contains unrelated provider state, integration, deploy-input, or environment-lock state',
      });
    }
    return;
  }

  if (document.scope === 'database-checkpoint') {
    const action = document.actions[0];
    if (document.actions.length !== 1 || action?.resource.kind !== 'database'
      || action.metadata?.operation !== 'databaseCheckpointCreate'
      || (action.type !== 'create' && action.type !== 'update') || action.dependsOn?.length
      || document.overrides || document.integrationFingerprints
      || document.inputRequired?.length || document.lockEnvironmentIds?.length) {
      ctx.addIssue({ code: 'custom', message: 'database-checkpoint plans must contain only the independent checkpoint action and no runtime or cross-environment inputs.' });
    }
    return;
  }
  if (document.scope === 'service-volumes') {
    if (!document.actions.length || document.actions.some(action => action.resource.kind !== 'volume') || document.overrides || document.inputRequired?.length) {
      ctx.addIssue({ code: 'custom', message: 'service-volumes plan must contain only filesystem actions and no runtime secret inputs.' });
    }
    return;
  }
  if (document.scope === 'managed-ci-bindings' || document.scope === 'hosting-bindings') {
    const roots = document.actions.filter(isManagedCiBindingRoot);
    const retained = new Set(actionDependencyClosure(
      document.actions,
      roots.map((action) => action.id)
    ).map((action) => action.id));
    const invalidAction = document.actions.find((action) => (
      !retained.has(action.id) || !isManagedCiBindingAction(action)
    ));
    if (roots.length === 0 || invalidAction) {
      ctx.addIssue({
        code: 'custom',
        path: ['actions'],
        message: `managed-ci-bindings plan contains ${invalidAction ? `unrelated action ${invalidAction.id}` : 'no provider identity action'}`,
      });
    }
    return;
  }

  if (document.scope !== 'retained-cleanup') return;

  const invalidAction = document.actions.find((action) =>
    action.type !== 'destroy'
    || !['previousHostingDestroy', 'retainedDatabaseDestroy', 'retainedCacheDestroy', 'retainedResourceDestroy'].includes(String(action.metadata?.operation ?? ''))
  );
  if (invalidAction) {
    ctx.addIssue({
      code: 'custom',
      path: ['actions'],
      message: `retained-cleanup plan contains unrelated action ${invalidAction.id}`,
    });
  }
  if (
    document.integrationFingerprints
    || document.overrides
    || document.inputRequired?.length
    || document.lockEnvironmentIds?.length
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'retained-cleanup plan contains unrelated integration, deploy-input, or environment-lock state',
    });
  }
});

export type PlanRunDocument = z.infer<typeof planRunDocumentSchema>;

export interface ActionResult {
  success: boolean;
  status?: 'pending' | 'blocked';
  message: string;
  error?: string;
  data?: Record<string, unknown>;
}

export interface ActionExecutionContext {
  /** Durable id of the apply run that will receive this action's receipt. */
  applyRunId: string;
}

export type ActionHandler = (
  action: PlanAction,
  context: ActionExecutionContext
) => Promise<ActionResult>;

export interface ConvergeParams {
  planRunId: string;
  /** Action ids (requiresConfirm) the caller explicitly confirmed. */
  confirmActions?: string[];
  /** Latest spec revision for the project (from SpecStore). */
  currentSpecRevision: number;
  /**
   * Fingerprint of a fresh observation taken just before apply.
   * Pass null when the provider is unobservable; undefined skips the check.
   */
  freshObservedFingerprint?: string | null;
  /** Fresh hash-only integration observations used in the same stale-plan gate. */
  freshIntegrationFingerprints?: Record<string, string>;
  /** Executes a single non-noop action. */
  handler: ActionHandler;
  /**
   * Executes one saved infrastructure-engine plan covering several actions.
   * Called at most once per segment; actions carrying an engine segment are
   * never passed to `handler`.
   */
  segmentHandler?: EngineSegmentHandler;
  /** Maximum plan age before it must be regenerated. Default 24h. */
  maxPlanAgeMs?: number;
}

export type EngineSegmentHandler = (
  segment: EngineActionSegment,
  actions: PlanAction[],
  context: ActionExecutionContext
) => Promise<EngineSegmentResult>;

/** Collapses per-address engine outcomes into one truthful action result. */
export function engineSegmentActionResult(action: PlanAction, segment: EngineActionSegment, result: EngineSegmentResult): ActionResult {
  const outcomes = segment.addresses.map((address) => result.outcomes[address] ?? 'not_started');
  const diagnostics = result.diagnostics.join('\n') || undefined;
  const data = { engineSegment: segment.id, outcomes: Object.fromEntries(segment.addresses.map((a, i) => [a, outcomes[i]])) };
  if (outcomes.some((outcome) => outcome === 'failed')) {
    return { success: false, message: `OpenTofu failed to change ${action.resource.name}.`, error: diagnostics ?? 'Engine apply failed.', data };
  }
  if (outcomes.some((outcome) => outcome === 'unknown')) {
    return { success: false, status: 'pending', message: `The outcome for ${action.resource.name} is unknown. Observe it with hv_status before planning a retry.`, error: diagnostics, data };
  }
  if (outcomes.every((outcome) => outcome === 'succeeded')) {
    return { success: true, message: `OpenTofu applied ${segment.addresses.length} change(s) for ${action.resource.name}.`, data };
  }
  return { success: false, status: 'blocked', message: `OpenTofu did not start changes for ${action.resource.name}.`, error: diagnostics, data };
}

export type ActionReceiptStatus =
  | 'succeeded'
  | 'failed'
  | 'pending'
  | 'blocked'
  | 'skipped_noop'
  | 'skipped_requires_confirm'
  | 'aborted';

export interface ActionReceipt {
  actionId: string;
  status: ActionReceiptStatus;
  message?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export interface ConvergeResult {
  success: boolean;
  applyRunId?: string;
  error?: string;
  conflict?: {
    kind: 'already_applied' | 'plan_in_progress' | 'environment_in_progress' | 'resource_in_progress';
    runId: string;
  };
  receipts: ActionReceipt[];
}

export const DEFAULT_MAX_PLAN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Stable fingerprint of observed state, ignoring volatile fields
 * (observedAt, warnings) so two observations of an unchanged world match.
 */
export function fingerprintObservedState(observed: ObservedState): string {
  const essence = {
    ...(observed.databaseTeardownVolume ? { databaseTeardownVolume: {
      volumeId: observed.databaseTeardownVolume.volumeId, state: observed.databaseTeardownVolume.state,
    } } : {}),
    ...(observed.serviceVolumes && Object.keys(observed.serviceVolumes).length > 0 ? {
      serviceVolumes: Object.fromEntries(Object.entries(observed.serviceVolumes).sort(([a], [b]) => a.localeCompare(b))),
    } : {}),
    provider: observed.provider,
    projectExists: observed.projectExists,
    projectId: observed.projectId ?? null,
    environmentId: observed.environmentId ?? null,
    services: [...observed.services]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => ({
        name: s.name,
        externalId: s.externalId,
        status: s.status,
        ...(s.identityOnly !== undefined ? { identityOnly: s.identityOnly } : {}),
        url: s.url ?? null,
        workloadKind: s.workloadKind,
        customDomains: [...s.customDomains].sort(),
        customDomainStatus: Object.fromEntries(
          Object.entries(s.customDomainStatus ?? {})
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([domain, status]) => [domain, {
              providerDomainId: status.providerDomainId ?? null,
              providerVerified: status.providerVerified ?? null,
              certificateStatus: status.certificateStatus ?? null,
              dnsConfigured: status.dnsConfigured ?? null,
              dnsRecords: [...(status.dnsRecords ?? [])]
                .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
            }])
        ),
        config: s.config,
        source: s.source ?? null,
        sourceState: s.sourceState ?? null,
        envVarKeys: [...s.envVarKeys].sort(),
        envVarHashes: Object.fromEntries(Object.entries(s.envVarHashes).sort(([a], [b]) => a.localeCompare(b))),
        deployment: s.deployment ?? null,
        maintenance: s.maintenance ?? null,
      })),
    databases: [...observed.databases]
      .sort((a, b) => a.externalId.localeCompare(b.externalId))
      .map((d) => ({
        provider: d.provider,
        engine: d.engine,
        externalId: d.externalId,
        status: d.status,
        ...(d.persistence ? { persistence: {
          state: d.persistence.state,
          configurationFingerprint: d.persistence.configurationFingerprint ?? null,
        } } : {}),
        ...(d.runtimeReferenceBinding ? { runtimeReferenceBinding: {
          state: d.runtimeReferenceBinding.state,
          evidenceFingerprint: d.runtimeReferenceBinding.evidenceFingerprint ?? null,
        } } : {}),
        providerScope: d.providerScope
          ? Object.fromEntries(Object.entries(d.providerScope).sort(([a], [b]) => a.localeCompare(b)))
          : null,
      })),
    caches: [...(observed.caches ?? [])]
      .sort((a, b) => a.externalId.localeCompare(b.externalId))
      .map((cache) => ({
        provider: cache.provider,
        engine: cache.engine,
        externalId: cache.externalId,
        status: cache.status,
        providerScope: cache.providerScope
          ? Object.fromEntries(Object.entries(cache.providerScope).sort(([a], [b]) => a.localeCompare(b)))
          : null,
        config: cache.config
          ? Object.fromEntries(Object.entries(cache.config).sort(([a], [b]) => a.localeCompare(b)))
          : null,
      })),
    storage: [...(observed.storage ?? [])]
      .sort((a, b) => a.externalId.localeCompare(b.externalId))
      .map((item) => ({
        provider: item.provider,
        kind: item.kind,
        externalId: item.externalId,
        instanceScope: item.instanceScope
          ? Object.fromEntries(Object.entries(item.instanceScope).sort(([a], [b]) => a.localeCompare(b)))
          : null,
        name: item.name,
        region: item.region ?? null,
        status: item.status,
        objectCount: item.objectCount ?? null,
        sizeBytes: item.sizeBytes ?? null,
      })),
    completeness: observed.completeness
      ? {
          ...observed.completeness,
          ...(observed.completeness.storageByProvider
            ? {
                storageByProvider: Object.fromEntries(
                  Object.entries(observed.completeness.storageByProvider)
                    .sort(([left], [right]) => left.localeCompare(right))
                ),
              }
            : {}),
        }
      : null,
    maintenance: observed.maintenance ?? null,
  };
  return createHash('sha256').update(JSON.stringify(essence), 'utf8').digest('hex');
}

/** Topological order by dependsOn; throws on cycles or unknown dependencies. */
export function orderActions(actions: PlanAction[]): PlanAction[] {
  const seen = new Set<string>();
  for (const action of actions) {
    if (seen.has(action.id)) {
      throw new Error(`Duplicate plan action id "${action.id}"`);
    }
    seen.add(action.id);
  }
  const byId = new Map(actions.map((a) => [a.id, a]));
  const ordered: PlanAction[] = [];
  const state = new Map<string, 'visiting' | 'done'>();

  const visit = (action: PlanAction) => {
    const mark = state.get(action.id);
    if (mark === 'done') return;
    if (mark === 'visiting') {
      throw new Error(`Dependency cycle involving "${action.id}"`);
    }
    state.set(action.id, 'visiting');
    for (const dep of action.dependsOn ?? []) {
      const target = byId.get(dep);
      if (!target) {
        throw new Error(
          `Unknown dependency "${dep}" referenced by action "${action.id}"`
        );
      }
      visit(target);
    }
    state.set(action.id, 'done');
    ordered.push(action);
  };

  for (const action of actions) visit(action);
  return ordered;
}

/** Keep DNS publication and hosting-claim release in the same native-zone critical section. */
function dnsZoneLockKey(zone: z.infer<typeof dnsPlanDescriptorSchema>['zone']): string {
  const requiredScope = zone.provider === 'azure' ? [zone.scope.subscriptionId, zone.scope.resourceGroup]
    : zone.provider === 'gcp' ? [zone.scope.projectId] : [zone.scope.accountId];
  if (requiredScope.some(value => typeof value !== 'string' || !value.trim())) throw new Error('Incomplete native DNS zone scope.');
  const identity = zone.provider === 'azure'
    ? [zone.provider, zone.zoneId.toLowerCase(), zone.scope.subscriptionId?.toLowerCase(), zone.scope.resourceGroup?.toLowerCase()]
    : zone.provider === 'gcp' ? [zone.provider, zone.zoneId, zone.scope.projectId]
      : [zone.provider, zone.zoneId, zone.scope.accountId];
  return `dns-zone:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

/** Derive locks only from persisted native scope; arbitrary plan-supplied lock keys are ignored. */
function dnsZoneResourceLocks(document: PlanRunDocument): string[] | undefined {
  if (document.scope === 'test-inbound-retirement') return [dnsZoneLockKey(retirementReview.parse(document.actions[0]?.metadata?.review).original.review.zone)];
  if (document.scope === 'test-inbound-email') return [dnsZoneLockKey(testInboundReview.parse(document.actions[0]?.metadata?.review).zone)];
  if (document.scope === 'domain-handoff') return [dnsZoneLockKey(handoffReviewSchema.parse(document.handoff).zone)];
  if (document.scope === 'dns-engine' && document.dns) return [dnsZoneLockKey(document.dns.descriptor.zone)];
  if (document.scope !== 'infrastructure-engine') return undefined;
  const locks = new Set<string>();
  const domains = new Set<string>();
  for (const action of document.actions) {
    if (action.type === 'noop') continue;
    const segment = engineSegmentOf(action);
    const awsNativeDomain = segment?.addresses.some(address => /^(aws_acm_certificate|aws_cloudfront_distribution)\./.test(address));
    if (awsNativeDomain || action.resource.provider === 'aws' && (action.resource.kind === 'domain' || action.id.startsWith('domain:'))) {
      const claim = z.object({ intent: z.object({ domain: dnsHostnameSchema, additional: z.literal(true).optional() }), dns: dnsSpecSchema,
        retire: z.boolean() });
      const saved = z.object({ domainReview: claim.optional(), domainReviews: z.array(claim).optional(), planId: z.string() }).parse(document.engine);
      const claims = saved.domainReviews ?? (saved.domainReview ? [saved.domainReview] : []);
      if (saved.domainReviews && saved.domainReview || new Set(claims.map(review => review.intent.domain)).size !== claims.length ||
        claims.filter(review => !review.intent.additional).length > 1) throw new Error('Conflicting AWS hostname claims.');
      const forget = action.metadata?.operation === 'awsDomainForget';
      const kind = action.id.startsWith('domain:certificate') ? 'certificate' : 'distribution';
      const review = claims.find(({ intent }) => action.id === (forget ? 'aws-domain-forget:' + intent.domain : awsDomainResource(intent.domain, intent.additional, kind).actionId));
      if (!review || action.resource.provider !== 'aws' || action.resource.kind !== 'domain' || !action.requiresConfirm ||
        !dnsHostnameBelongsToZone(review.intent.domain, review.dns.zone.name)) throw new Error('Invalid AWS custom-domain claim.');
      const expected = awsDomainResource(review.intent.domain, review.intent.additional, kind);
      if (forget ? !review.retire || segment || action.type !== 'update' || action.resource.name !== review.intent.domain
        : action.resource.name !== expected.name || segment?.id !== 'opentofu:' + saved.planId || segment.addresses.length !== 1 || segment.addresses[0] !== expected.address)
        throw new Error('Invalid AWS custom-domain action.');
      locks.add(dnsZoneLockKey(dnsZoneIdentity(review.dns)));
      continue;
    }
    const forget = action.metadata?.operation === 'gcpDomainForget';
    if (!forget && !action.id.startsWith('domain:')) continue;
    const domain = forget ? action.metadata?.domain : action.id.slice('domain:'.length);
    if (typeof domain !== 'string' || !domain || action.resource.kind !== 'domain'
      || action.resource.provider !== 'gcp' || action.resource.name !== domain) throw new Error('Invalid exact domain-claim action.');
    if (!forget) {
      const segment = engineSegmentOf(action);
      if (!segment?.addresses.length || segment.addresses.some(address => !/^google_cloud_run_domain_mapping\.[A-Za-z0-9_]+$/.test(address)))
        throw new Error('Invalid native domain mapping action.');
    }
    domains.add(domain);
  }
  if (!domains.size) return locks.size ? [...locks].sort() : undefined;
  const claims = z.object({ domainClaims: z.record(z.string(), z.object({ zone: dnsPlanDescriptorSchema.shape.zone,
    connectionScope: z.string().min(1).optional(), owner: z.string().optional() }).strict()) }).passthrough().parse(document.engine).domainClaims;
  for (const [domain, claim] of Object.entries(claims)) {
    if (claim.owner !== undefined && claim.owner !== 'gcp-domain' && claim.owner !== additionalGcpDomainDnsOwner(domain)) {
      throw new Error('The DNS owner does not belong to the saved hostname.');
    }
  }
  for (const domain of domains) {
    const claim = claims[domain];
    if (!claim) throw new Error('The exact domain claim has no saved native DNS zone.');
    locks.add(dnsZoneLockKey(claim.zone));
  }
  return [...locks].sort();
}

export function approvalToken(action: PlanAction): string {
  if (action.type === 'replace' || action.type === 'destroy') return `${action.type}:${action.id}`;
  if (action.metadata?.engineAdopt === true) return `adopt:${action.id}`;
  if (action.metadata?.engineMajorUpgrade === true) return `upgrade:${action.id}`;
  return action.id;
}

export class ConvergeExecutor {
  constructor(private runRepo = new RunRepository()) {}

  loadPlan(planRunId: string): { run: Run; document: PlanRunDocument } | { error: string } {
    const run = this.runRepo.findById(planRunId);
    if (!run) return { error: `Plan ${planRunId} not found. Run hv_plan first.` };
    if (run.type === 'plan' && run.status === 'cancelled') return { error: `Plan ${planRunId} was cancelled. Run hv_plan again.` };
    const parsed = planRunDocumentSchema.safeParse(run.plan);
    if (run.type !== 'plan' || !parsed.success) {
      return { error: `Run ${planRunId} is not a valid persisted hv_plan. Re-run hv_plan.` };
    }
    return { run, document: parsed.data };
  }

  async execute(params: ConvergeParams): Promise<ConvergeResult> {
    const loaded = this.loadPlan(params.planRunId);
    if ('error' in loaded) {
      return { success: false, error: loaded.error, receipts: [] };
    }
    const { run: planRun, document } = loaded;

    // --- staleness checks (terraform plan -out handshake) ---
    const maxAge = params.maxPlanAgeMs ?? DEFAULT_MAX_PLAN_AGE_MS;
    if (Date.now() - planRun.createdAt.getTime() > maxAge) {
      return {
        success: false,
        error: `Plan ${params.planRunId} is older than ${Math.round(maxAge / 3600000)}h. Re-run hv_plan.`,
        receipts: [],
      };
    }
    if (document.specRevision !== params.currentSpecRevision) {
      return {
        success: false,
        error: `Spec has changed since this plan (plan revision ${document.specRevision}, current ${params.currentSpecRevision}). Re-run hv_plan.`,
        receipts: [],
      };
    }
    if (params.freshObservedFingerprint !== undefined
      && document.observedFingerprint !== null
      && params.freshObservedFingerprint !== null
      && params.freshObservedFingerprint !== document.observedFingerprint) {
      return {
        success: false,
        error: 'Live infrastructure changed since this plan was created. Re-run hv_plan.',
        receipts: [],
      };
    }
    if (document.integrationFingerprints) {
      const fresh = params.freshIntegrationFingerprints ?? {};
      const staleIntegration = Object.entries(document.integrationFingerprints)
        .find(([name, fingerprint]) => fresh[name] !== fingerprint);
      if (staleIntegration) {
        return {
          success: false,
          error: `${staleIntegration[0]} changed since this plan was created. Re-run hv_plan.`,
          receipts: [],
        };
      }
    }

    const confirmed = new Set(params.confirmActions ?? []);
    let ordered: PlanAction[];
    try {
      ordered = orderActions(document.actions);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), receipts: [] };
    }

    let lockResourceKeys: string[] | undefined;
    try { lockResourceKeys = dnsZoneResourceLocks(document); }
    catch { return { success: false, error: 'The saved domain action has no valid exact DNS zone claim. Re-run hv_plan before changing the domain.', receipts: [] }; }
    const reservation = this.runRepo.reserveApply({
      projectId: planRun.projectId,
      environmentId: planRun.environmentId,
      planRunId: params.planRunId,
      environmentName: document.environmentName,
      specRevision: document.specRevision,
      lockEnvironmentIds: document.lockEnvironmentIds,
      lockResourceKeys,
    });
    if (!reservation.reserved) {
      const error = reservation.reason === 'already_applied'
        ? `Plan ${params.planRunId} was already applied (run ${reservation.conflictingRunId}). Re-run hv_plan.`
        : reservation.reason === 'plan_in_progress'
          ? `Plan ${params.planRunId} is already being applied (run ${reservation.conflictingRunId}). Wait for that apply to finish and inspect its receipts before retrying.`
          : reservation.reason === 'resource_in_progress'
            ? `This DNS zone already has a running apply in another environment (run ${reservation.conflictingRunId}). Wait for it to finish, then refresh the DNS plan before applying changes.`
            : `Environment ${document.environmentName} already has a running apply (run ${reservation.conflictingRunId}). Wait for it to finish and inspect its receipts before applying another plan.`;
      return {
        success: false,
        error,
        conflict: {
          kind: reservation.reason,
          runId: reservation.conflictingRunId,
        },
        receipts: [],
      };
    }
    const applyRun = reservation.run;
    // Whatever goes wrong below, the run must not be left holding its environment.
    try {

    const receipts: ActionReceipt[] = [];
    // The id alone, or the kind-qualified form hv_launch shows, which cannot be reused for a different kind of change.
    const unconfirmed = ordered.find(action => requiresActionConfirmation(action) && !confirmed.has(action.id) && !confirmed.has(approvalToken(action)));
    if (unconfirmed) {
      const message = `Requires explicit confirmation: pass confirmActions: ["${unconfirmed.id}"]`;
      for (const action of ordered) {
        if (action.type === 'noop') {
          receipts.push({ actionId: action.id, status: 'skipped_noop' });
        } else if (action.id === unconfirmed.id) {
          receipts.push({ actionId: action.id, status: 'skipped_requires_confirm', message });
        } else {
          receipts.push({
            actionId: action.id,
            status: 'aborted',
            message: `Apply did not start because "${unconfirmed.id}" requires confirmation`,
          });
        }
      }
      this.runRepo.addReceipt(applyRun.id, {
        step: unconfirmed.id,
        status: 'blocked',
        result: { message },
        timestamp: new Date().toISOString(),
      } as RunReceipt);
      this.runRepo.updateStatus(applyRun.id, 'blocked', message);
      return { success: false, applyRunId: applyRun.id, receipts };
    }

    const completed = new Set<string>();
    const segmentResults = new Map<string, Promise<EngineSegmentResult>>();
    // Background actions still running; dependents and the end of apply wait for them.
    const inFlight = new Map<string, Promise<void>>();
    const backgroundSegments = new Set<string>();
    let failed = false;
    let pending = false;
    let blocked = false;
    let firstError: string | undefined;
    const awaitInFlight = async (ids: string[]) => { await Promise.all(ids.flatMap((id) => inFlight.get(id) ?? [])); };

    const execute = async (action: PlanAction): Promise<void> => {
      const recordReceipt = (status: ActionReceiptStatus, message?: string, error?: string, data?: Record<string, unknown>) => {
        receipts.push({ actionId: action.id, status, message, error, data });
        this.runRepo.addReceipt(applyRun.id, {
          step: action.id,
          status: status === 'succeeded'
            ? 'success'
            : status === 'failed'
              ? 'failure'
              : status === 'pending'
                ? 'pending'
                : status === 'blocked'
                  ? 'blocked'
                  : 'skipped',
          error,
          result: message || data ? { ...(message ? { message } : {}), ...(data ?? {}) } : undefined,
          timestamp: new Date().toISOString(),
        } as RunReceipt);
      };

      try {
        const segment = engineSegmentOf(action);
        let result: ActionResult;
        if (segment) {
          let segmentResult = segmentResults.get(segment.id);
          if (!segmentResult) {
            const members = ordered.filter((candidate) => engineSegmentOf(candidate)?.id === segment.id);
            const memberIds = new Set(members.map((member) => member.id));
            const external = members.flatMap((member) => member.dependsOn ?? []).filter((dep) => !memberIds.has(dep));
            segmentResult = (async (): Promise<EngineSegmentResult> => {
              await awaitInFlight(external);
              const externalDep = external.find((dep) => ordered.some((a) => a.id === dep) && !completed.has(dep));
              if (!params.segmentHandler) return { outcomes: {}, diagnostics: ['This apply path cannot execute infrastructure-engine plans. Re-run hv_plan.'] };
              if (externalDep) return { outcomes: {}, diagnostics: [`Engine plan prerequisite "${externalDep}" has not completed.`] };
              return params.segmentHandler(segment, members, { applyRunId: applyRun.id });
            })();
            segmentResults.set(segment.id, segmentResult);
          }
          result = engineSegmentActionResult(action, segment, await segmentResult);
        } else {
          result = await params.handler(action, { applyRunId: applyRun.id });
        }
        if (result.status === 'pending') {
          pending = true;
          recordReceipt('pending', result.message, result.error, result.data);
        } else if (result.status === 'blocked') {
          blocked = true;
          recordReceipt('blocked', result.message, result.error, result.data);
        } else if (result.success) {
          completed.add(action.id);
          recordReceipt('succeeded', result.message, undefined, result.data);
        } else {
          failed = true;
          firstError ??= result.error ?? result.message;
          recordReceipt('failed', result.message, result.error, result.data);
        }
      } catch (error) {
        failed = true;
        firstError ??= error instanceof Error ? error.message : String(error);
        recordReceipt('failed', undefined, error instanceof Error ? error.message : String(error));
      }
    };

    for (const action of ordered) {
      // Members of an already-executed engine plan report their real outcome,
      // even after an earlier failure: the engine may have changed them.
      const executedSegment = engineSegmentOf(action);
      const alreadyExecuted = executedSegment !== undefined && segmentResults.has(executedSegment.id);
      if (!alreadyExecuted) await awaitInFlight(action.dependsOn ?? []);
      if (!alreadyExecuted && (failed || pending || blocked)) {
        const state = failed ? 'failure' : pending ? 'pending result' : 'blocked result';
        receipts.push({ actionId: action.id, status: 'aborted', message: `Skipped after earlier ${state}` });
        continue;
      }
      if (action.type === 'noop') {
        receipts.push({ actionId: action.id, status: 'skipped_noop' });
        completed.add(action.id);
        continue;
      }
      // A dependency that was skipped (not completed) blocks dependents.
      const unmetDep = alreadyExecuted ? undefined : (action.dependsOn ?? []).find(
        (dep) => ordered.some((a) => a.id === dep) && !completed.has(dep)
      );
      if (unmetDep) {
        receipts.push({
          actionId: action.id,
          status: 'aborted',
          message: `Dependency "${unmetDep}" did not complete`,
        });
        continue;
      }

      // The other members of a background engine plan share its run, so they wait in the background too.
      const background = action.background === true || (executedSegment !== undefined && backgroundSegments.has(executedSegment.id));
      if (background && executedSegment) backgroundSegments.add(executedSegment.id);
      if (background) inFlight.set(action.id, execute(action));
      else await execute(action);
    }
    await Promise.all(inFlight.values());

    const runStatus = failed ? 'failed' : blocked ? 'blocked' : pending ? 'pending' : 'succeeded';
    this.runRepo.updateStatus(applyRun.id, runStatus, firstError);
    return {
      success: !failed && !pending && !blocked,
      applyRunId: applyRun.id,
      ...(firstError ? { error: firstError } : {}),
      receipts,
    };
    } catch (error) {
      if (this.runRepo.findById(applyRun.id)?.status === 'running') {
        this.runRepo.updateStatus(applyRun.id, 'failed', `The apply stopped unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
  }
}
