import { productionSource } from '../lib/production-source.js';
import { resolveGitHeadCommitSha } from '../lib/git-remote.js';
import { repositorySourceArchive } from './repository-source.js';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { checkoutPreview } from '../lib/workspace-context.js';
import { declaresSharedCloudSql } from '../domain/services/infrastructure-engine-selection.js';
import { chooseCloudSqlVersion, newCloudSqlSettings, sharedServerOldestMajor, unrecordedCloudSqlMajor } from '../domain/spec/database-defaults.js';
import { browserApprovedRunActions } from './browser-approved-run.js';
import { acquireMigrationTargetLease, type MigrationTargetLease } from '../adapters/db/migration-target-lease.js';
import { cloudEngineFor } from './cloud-engines.js';
import { infrastructurePlanCall } from './command-environment.js';
import { engineSecretStore } from './engine-secrets.js';
import { federatedConflictingRuntimeSecretKeys } from '../domain/services/workload-identity-federation.js';
import { ConvergeExecutor, type ActionReceipt } from '../domain/plan/converge.executor.js';
import { createCommandRegistry } from './commands.js';
import { MAINTENANCE_OPERATIONS } from '../domain/services/maintenance-plan.service.js';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { CommandContext } from './context.js';
import { gcpDatabaseConnectionName, gcpDatabaseLocation, gcpDatabaseOnSharedServer, type GcpDatabaseLocation } from './gcp-database-location.js';
import { sharedDatabase } from './shared-database/index.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { isOnDemandWorker } from '../domain/spec/worker-mode.js';
import { issuedPairSlots } from '../domain/spec/turnstile.js';
import { BUILD_TOKEN_KEYS } from '../domain/services/runtime-env-policy.js';
import { normalizedEngineSecretId } from '../domain/services/engine-secret-id.js';
import { deepMergeSpec, SpecStore, type SpecResult } from '../domain/spec/spec.store.js';
import { adapterFactory } from '../domain/services/adapter.factory.js';
import { acquireManagedDatabaseAccess, type DatabaseAccessLease } from '../domain/services/database-access.service.js';
import { retainedAliasMatcher } from './engine-database-alias-imports.js';
import { gcpEnvironmentBindingConflict, recordedGcpProjectId } from '../domain/services/gcp-environment-target.js';
import { databaseEnvAliasKeys } from '../domain/services/database-env.js';
import { parsePostgresDatabaseIdentity } from '../domain/services/postgres-database-identity.js';
import { committedPrimaryDatabase } from '../domain/services/database-scope-binding.service.js';
import { currentCutoverCopy, finalCopyReceipt, forwardedCutover, migrationCutoverReadiness, protectForwardingTarget, reviewCutover, targetWriteRecovery, verifiedFinalCopy } from './migration-cutover-readiness.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { desiredDomainServiceName } from '../domain/services/domain-attach-policy.js';
import { observeDomainTarget } from '../domain/services/domain-target.service.js';
import { migrationVersionReceiptSchema, type MigrationSourceInventory } from '../domain/plan/migration-version.contract.js';
import { planMigrationSourceVersion } from './migration-version-inspection.js';
import { migrationDatabaseBindingConflict } from './migration-database-binding.js';
import { readHostingEnvVars } from '../domain/services/hosting-env.service.js';
import { bucketSummaries, compareMigrationBucket, hasVerifiedBuckets, missingDeployedBucket, prepareMigrationBuckets, selectMigrationBuckets } from './migration-storage.js';
import { launchEnvironment, type LaunchResult } from './launch.js';
import {
  ENGINE_DATABASE_URL_KEY,
  engineSecretId,
  observeSecret,
  planInfrastructureEngine,
  reconcileCutoverReleaseCommand,
  resolveEngineContext,
  writeSecretVersion,
  type EngineBinding,
  type EngineContext,
  type MigrationCopyEvidence,
} from './infrastructure-engine.js';
import { RailwayAdapter } from '../adapters/providers/railway/railway.adapter.js';
import { railwayExportPrefix } from '../domain/services/railway-export-prefix.js';
import { buildSourceBucketName } from '../domain/services/cloud-prepare.execute.js';
import { deleteBucketObject, listBucketObjects } from '../adapters/providers/gcp/gcp-data.client.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import {
  databaseExportScript,
  verifyTransferResourcesAbsent,
  transferSettleMinutes,
  recoverTerminalTransferResources,
  databaseManifestScript,
  storageCheckScript,
  databaseRestoreScript,
  parseTransferResult,
  signedObjectUrl,
  signedObjectUrlWithIam,
  type DatabaseManifest,
  manifestsMatch,
  runTransferJob,
  TRANSFER_SECRET_NOTICE,
  databaseCopyTools,
  sharedTargetExpectation,
  postgresToolsImage,
  databaseTransferScript,
  storageTransferScript,
  type DatabaseTransferResult,
  type StorageTransferResult,
  type TransferContext,
} from './migration-transfer-gcp.js';

/**
 * Moves an app from one environment (any provider Hypervibe can read) to a new
 * OpenTofu-managed environment, in one guided command.
 *
 * The source is only read. Hypervibe proposes the target from the source,
 * builds it with hv_launch, copies runtime secrets, the database and files
 * inside the target cloud, verifies the copy, then releases the app. Each step
 * that copies or replaces something stops for explicit approval first. Pausing
 * the source and moving its existing hostname (the final cutover) is a
 * separate, explicit step.
 */
export type MigrateResult = (
  | LaunchResult
  | { status: 'needs_setup_approval'; confirmSetup: string; message: string }
  | { status: 'needs_release_approval'; confirmRelease: string; message: string }
  | { status: 'setup_saved'; message: string }
  | { status: 'source_inspected'; source: string; inventory: MigrationSourceInventory }
  | { status: 'needs_secret_import'; keys: string[]; message: string }
  | { status: 'settings_ready'; secretsImported: number; message: string }
  | { status: 'copied'; target: string; database?: MigrationCopyEvidence['database']; storage: ReturnType<typeof bucketSummaries>; dataCopiedAt: string; message: string }
  | { status: 'needs_copy_approval'; database?: { tables: number; rows: string; version: string }; storage: string[]; message: string; confirmCopyOnly?: string }
  | {
      status: 'migrated';
      target: string;
      urls: Record<string, string>;
      secretsImported: number;
      database?: { tables: number; rows: string; match: boolean; differences: string[]; restoreWarnings: number };
      storage: Array<{ name: string; files: number; bytes: number; match: boolean }>;
      /** Set when this run released an earlier verified copy instead of copying again. */
      dataCopiedAt?: string;
      next: string;
    }
  | ReturnType<typeof reviewCutover>
  | { status: 'cut_over'; domain: string; target: string; database?: { tables: number; rows: string; match: boolean; differences: string[] }; message: string }
  | {
      status: 'verified' | 'differs';
      target: string;
      /** Same tables, row counts and per-table content checksums. */
      database?: { tables: number; rows: string; match: boolean; differences: string[] };
      /** Same keys and file contents, verified by reading both copies. */
      storage: Array<{ name: string; files: number; bytes: number; match: boolean; differences: number }>;
      dataCopiedAt?: string;
      message: string;
    }) & { warnings?: string[] };

/** Settings providers manage themselves; these are regenerated on the target, never copied. */
const MANAGED_KEY = /^(DATABASE_URL|DATABASE_PUBLIC_URL|DATABASE_PRIVATE_URL|PG[A-Z0-9_]*|POSTGRES_[A-Z0-9_]*|PORT|HOSTNAME|RAILWAY_[A-Z0-9_]*|REDIS_URL|REDIS_[A-Z0-9_]*|QUEUE_[A-Z0-9_]*|OBJECT_STORAGE_[A-Z0-9_]*|GOOGLE_CLOUD_[A-Z0-9_]*|AWS_[A-Z0-9_]*|BUCKET[A-Z0-9_]*|HYPERVIBE_[A-Z0-9_]*|K_SERVICE|K_REVISION|K_CONFIGURATION|CLOUD_SQL_CONNECTION_NAME)$/;

/**
 * A value that points at the source's own data services (any name, for example
 * DIRECT_URL). Copying it would connect the target app back to the source.
 */
export function pointsAtSourceData(value: string): boolean {
  return /^(postgres(ql)?|mysql|redis|rediss|mongodb(\+srv)?|amqps?):\/\//i.test(value.trim());
}

/** A target environment equivalent to the source on OpenTofu-managed Google Cloud. */
export function proposeTargetEnvironment(source: EnvironmentSpec, options: { region?: string; domain?: string; gcpProjectId?: string; existingDatabase?: boolean;
  /** The app already has a shared database server where the target is going: its database joins it, so the app keeps one server and one PostgreSQL version. */
  joinSharedServer?: boolean;
  /** The target's saved record, or a sibling in the same Google project, keeps its infrastructure records in the project's shared store. */
  projectState?: boolean }): EnvironmentSpec {
  // Declared settings follow the same rule as settings read from the running source: nothing the
  // provider manages, and nothing that points back at the source's own data, is carried over.
  const envVars = Object.fromEntries(Object.entries(source.envVars).filter(([key, value]) => !MANAGED_KEY.test(key) && !pointsAtSourceData(value)));
  if (options.domain) {
    for (const [key, value] of Object.entries(envVars)) {
      // Keep URL settings consistent with the new hostname; anything else is copied as-is.
      if (/_URL$/.test(key) && source.domain && value.includes(source.domain)) envVars[key] = value.replaceAll(source.domain, options.domain);
    }
  }
  const target: Record<string, unknown> = {
    ...(source.production !== undefined && { production: source.production }),
    hosting: { provider: 'cloudrun', region: options.region ?? 'us-central1', ...(options.projectState ? { managementState: 'project' } : {}), ...(options.gcpProjectId ? { gcpProjectId: options.gcpProjectId } : {}) },
    services: Object.fromEntries(Object.entries(source.services).map(([name, service]) => [name, {
      workloadKind: service.workloadKind,
      ...(service.databaseEnvAliases ? { databaseEnvAliases: { ...service.databaseEnvAliases } } : {}),
      ...(service.startCommand ? { startCommand: service.startCommand } : {}),
      ...(service.healthCheckPath ? { healthCheckPath: service.healthCheckPath } : {}),
      ...(service.cronSchedule ? { cronSchedule: service.cronSchedule } : {}),
      ...(service.timeZone ? { timeZone: service.timeZone } : {}),
      ...(service.public !== undefined ? { public: service.public } : {}),
    }])),
    envVars,
    ...(source.database ? { database: { provider: 'cloudsql', ...(options.existingDatabase ? {} : options.joinSharedServer ? { placement: 'app' } : newCloudSqlSettings),
      ...(source.backups?.mode === 'daily' || source.database.automatedBackups ? { automatedBackups: true } : {}) } } : {}),
    ...(source.cache ? { cache: { provider: 'memorystore', region: options.region ?? 'us-central1' } } : {}),
    ...(source.queues ? { queues: source.queues } : {}),
    ...(source.storage ? { storage: Object.fromEntries(Object.entries(source.storage).filter(([, storage]) => storage.purpose !== 'backup').map(([name, storage]) => [name, {
      provider: 'gcs', type: 'bucket', region: options.region ?? 'us-central1', injectInto: storage.injectInto,
      ...(source.backups?.mode === 'daily' || storage.automatedBackups ? { automatedBackups: true } : {}),
      // Apps written for S3-style buckets (Railway, AWS) keep working unchanged.
      ...(['railway', 's3'].includes(storage.provider) ? { access: 's3' } : {}),
    }])) } : {}),
    // The engine runs schema migrations as a release step. A source that ran them through the
    // migration tool keeps its command in that form, so the move does not drop them.
    ...(source.migrations?.mode === 'releaseCommand' ? { migrations: source.migrations }
      : source.migrations?.mode === 'tool' && source.migrations.command ? { migrations: { mode: 'releaseCommand', command: source.migrations.command } } : {}),
    ...(options.domain ? { domain: options.domain } : {}),
  };
  return target as EnvironmentSpec;
}

/**
 * One environment-wide value per setting name, from settings read service by service.
 * A name whose value differs between services has no single correct value, and a value the
 * provider could not resolve is not the real value; neither is copied. Both are reported.
 */
export function mergeServiceSettings(reads: Array<{ service: string; variables: Record<string, string>; unresolvedKeys?: string[] }>): { values: Record<string, string>; conflicting: string[]; unresolved: string[] } {
  const unresolved = new Set(reads.flatMap((read) => read.unresolvedKeys ?? []));
  const seen = new Map<string, Set<string>>();
  for (const read of reads) {
    for (const [key, value] of Object.entries(read.variables)) {
      if (!value || unresolved.has(key)) continue;
      seen.set(key, (seen.get(key) ?? new Set()).add(value));
    }
  }
  const conflicting = [...seen].filter(([, values]) => values.size > 1).map(([key]) => key).sort();
  const values = Object.fromEntries([...seen].filter(([, found]) => found.size === 1).map(([key, found]) => [key, [...found][0]!]));
  return { values, conflicting, unresolved: [...unresolved].sort() };
}

/** Explain skipped names without disclosing their runtime values. */
function skippedSettingsNote(notCopied: { conflicting: string[]; unresolved: string[] }): string {
  return (notCopied.conflicting.length ? ` Not copied because services use different values: ${notCopied.conflicting.join(', ')}. Set ${notCopied.conflicting.length === 1 ? 'it' : 'them'} on the target yourself.` : '')
    + (notCopied.unresolved.length ? ` Not copied because the source could not provide the real value: ${notCopied.unresolved.join(', ')}.` : '');
}

/**
 * The runtime settings worth copying from a running source: not managed and not pointing at its data.
 * A setting named after the source (STAGING_* when moving staging) is copied too: the target takes its place.
 */
async function sourceSettings(ctx: CommandContext, params: { project: Project; from: string; to: string; spec: ProjectSpec; sourceSpec: EnvironmentSpec; sourceEnvironment: Environment; retainedDatabaseAliasImports?: string[]; secretId?: (key: string) => string }):
Promise<{ values: Record<string, string>; keys: string[]; notCopied: { conflicting: string[]; unresolved: string[] } } | { blocked: string }> {
  const reads: Parameters<typeof mergeServiceSettings>[0] = [];
  for (const serviceName of Object.keys(params.sourceSpec.services)) {
    const service = ctx.repos.services.findByProjectAndName(params.project.id, serviceName);
    if (!service) return { blocked: `Could not read ${serviceName}'s settings. Hypervibe has no service record for it in ${params.from}.` };
    const read = await readHostingEnvVars({ project: params.project, environment: params.sourceEnvironment, service });
    if (!read.success) return { blocked: `Could not read ${serviceName}'s settings on ${read.provider}: ${read.error}` };
    reads.push({ service: serviceName, variables: read.variables, ...(read.unresolvedKeys ? { unresolvedKeys: read.unresolvedKeys } : {}) });
  }
  const { values, conflicting, unresolved } = mergeServiceSettings(reads);
  const targetSpec = params.spec.environments[params.to]!;
  const declared = new Set([
    ...Object.keys(targetSpec.envVars),
    ...(targetSpec.removeEnvVars ?? []),
    ...Object.entries(params.spec.secrets)
      .filter(([, secret]) => secret.ownership === 'hypervibe' && secret.environments.includes(params.to)).map(([key]) => key),
    ...databaseEnvAliasKeys(params.sourceSpec),
    ...databaseEnvAliasKeys(targetSpec),
  ]);
  // A native Google destination must not import the old installation's server secret.
  const siteOnly = targetSpec.recaptcha && !targetSpec.recaptcha.legacySecretSlot;
  // Provider-issued keys and build credentials have their own installation flows.
  // Compare native secret IDs too: distinct variable names can share a destination.
  const reserved = retainedAliasMatcher([
    ...(params.retainedDatabaseAliasImports ?? []), ...BUILD_TOKEN_KEYS,
    ...federatedConflictingRuntimeSecretKeys(params.spec, params.to).map(conflict => conflict.secretKey),
    ...Object.values(issuedPairSlots(targetSpec, 'recaptcha') ?? {}),
    ...(siteOnly ? ['RECAPTCHA_SITE_KEY', 'RECAPTCHA_SECRET_KEY', ...Object.values(issuedPairSlots(params.sourceSpec, 'recaptcha') ?? {})] : []),
    ...Object.values(issuedPairSlots(targetSpec, 'turnstile') ?? {}),
  ], params.secretId);
  const canImport = (key: string) => !declared.has(key) && !MANAGED_KEY.test(key) && !reserved(key);
  const candidates = Object.keys(values).filter((key) => canImport(key) && !pointsAtSourceData(values[key]!)).sort();
  return { values, keys: candidates, notCopied: { conflicting: conflicting.filter(canImport), unresolved: unresolved.filter(canImport) } };
}

/**
 * Migration into an engine that copies runtime settings only. The settings go
 * into the cloud's secret store after the user sees their names; the services
 * read them on the next infrastructure apply.
 */
async function migrateSettingsOnly(ctx: CommandContext, params: {
  project: Project; from: string; to: string; importSecrets?: boolean;
  spec: ProjectSpec; sourceSpec: EnvironmentSpec; sourceEnvironment: Environment;
}): Promise<MigrateResult> {
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.to);
  if (!target) return { status: 'blocked', message: `Environment ${params.to} needs an infrastructure plan before settings can be imported.`,
    nextCall: infrastructurePlanCall(params.project.name, params.spec, params.to) };
  const environment = () => ctx.repos.environments.findById(target.id) ?? target;
  const engine = () => (environment().platformBindings as { engine?: EngineBinding }).engine ?? {};
  const { importedSecrets: alreadyImported, retainedDatabaseAliasImports } = engine();
  const settings = alreadyImported ? undefined : await sourceSettings(ctx, { ...params, retainedDatabaseAliasImports });
  if (settings && 'blocked' in settings) return { status: 'blocked', message: settings.blocked };
  const note = settings && skippedSettingsNote(settings.notCopied).trim();
  if ((settings?.keys ?? alreadyImported)?.length === 0) {
    if (note) return { status: 'blocked', warnings: [note],
      message: `No settings were copied. Resolve the skipped settings for ${params.to}, then review the infrastructure with hv_plan. Get approval before hv_apply and use hv_deploy to release.` };
    return { status: 'settings_ready', secretsImported: 0,
      message: `There are no runtime settings to import into ${params.to}. This migration only handles settings. Data and traffic are unchanged.` };
  }
  const store = await engineSecretStore(ctx, params.project, params.spec, params.to);
  if ('blocked' in store) return { status: 'blocked', message: store.blocked, nextCall: store.nextCall };
  if (settings) {
    const { values, keys, notCopied } = settings;
    if (!params.importSecrets) {
      return {
        status: 'needs_secret_import', keys,
        message: `Hypervibe will copy ${keys.length} runtime setting(s) from ${params.from} into ${store.name} for ${params.to}. Values are copied directly and never shown.`
          + skippedSettingsNote(notCopied),
      };
    }
    for (const key of keys) {
      const failure = await store.write(key, values[key]!);
      if (failure) return { status: 'blocked', message: `${failure} Some settings may already be saved. A retry writes all selected settings again and needs your approval.` };
    }
    ctx.repos.environments.updatePlatformBindings(target.id, { engine: { ...engine(), kind: 'opentofu', importedSecrets: keys } });
  }
  const imported = engine().importedSecrets ?? [];
  return { status: 'settings_ready', secretsImported: imported.length,
    message: `${imported.length} runtime ${imported.length === 1 ? 'setting is' : 'settings are'} in ${store.name} for ${params.to}. Services will use them after the reviewed plan is applied. Data and traffic are unchanged.`,
    ...(note && { warnings: [note] }) };
}

interface MigrateParams {
  project: Project;
  from: string;
  to: string;
  backupReviewId?: string;
  gcpProjectId?: string;
  region?: string;
  domain?: string;
  billingAccountName?: string;
  gcpSetupPlanId?: string;
  browserAccess?: string;
  approveAccess?: string[];
  confirmActions?: string[];
  planId?: string;
  confirmSetup?: string;
  confirmRelease?: string;
  inspectSource?: boolean;
  importSecrets?: boolean;
  copyOnly?: string;
  copyData?: boolean;
  /** Copy the data again even though a verified copy exists (refresh before cutover). */
  refreshData?: boolean;
  /** Read-only: compare the source and target data (row counts and content checksums, downloaded file contents) without copying. */
  verifyOnly?: boolean;
  /**
   * Final move: pause the source behind its maintenance page, copy the data
   * again and verify it, then send the source's domain to the target.
   * Requires confirmCutover after the user approves the listed steps.
   */
  cutover?: boolean;
  confirmCutover?: boolean;
  sourceDirectory?: string;
}

function selectMigrationSource(ctx: CommandContext, params: MigrateParams, store: SpecStore):
  { blocked: string } | { specResult: SpecResult; sourceEnvironment: Environment } {
  const specResult = store.getForInspection(params.project);
  if (!specResult) return { blocked: 'This project has no spec yet.' };
  if (!specResult.spec.environments[params.from]) return { blocked: `The spec has no source environment "${params.from}".` };
  const sourceEnvironment = ctx.repos.environments.findByProjectAndName(params.project.id, params.from);
  if (!sourceEnvironment) return { blocked: `Environment ${params.from} has never been deployed by Hypervibe.` };
  return { specResult, sourceEnvironment };
}

const copyOnlyInputs = new Set(['project', 'from', 'to', 'sourceDirectory', 'copyOnly']);

export async function migrateEnvironment(ctx: CommandContext, params: MigrateParams): Promise<MigrateResult> {
  // Reject before even proposing or preparing a target. This applies equally
  // to every provider and to copy, refresh, verification and cutover resumes.
  if (params.from.trim() === params.to.trim()) {
    return { status: 'blocked', message: 'The migration source and target must be different environments. Migrating an environment into itself can erase its source data.' };
  }
  if (params.copyOnly) {
    if (Object.entries(params).some(([key, value]) => !copyOnlyInputs.has(key) && value !== undefined)) {
      return { status: 'blocked', message: 'Use copyOnly with just the project, from and to. Review other migration steps separately.' };
    }
    // A rehearsal always reviews a fresh replacement, never a continuation of an app release.
    params = { ...params, copyData: params.copyOnly !== 'preview', refreshData: true };
  }
  if ((params.confirmSetup || params.confirmRelease) && (params.verifyOnly || params.inspectSource || (params.confirmRelease && params.confirmSetup) || params.planId || params.confirmActions
    || params.browserAccess || params.approveAccess || params.billingAccountName || params.gcpSetupPlanId
    || params.copyData || params.importSecrets || params.cutover || params.confirmCutover)) {
    return { status: 'blocked', message: 'Confirm the reviewed setup or release separately from cloud access, data copying and cutover: run hv_migrate again with only from, to and confirmSetup (or confirmRelease).' };
  }
  if (params.verifyOnly && (params.copyData || params.refreshData || params.cutover || params.confirmCutover
    || params.inspectSource || params.importSecrets || params.confirmRelease || params.planId || params.confirmActions?.length || params.browserAccess
    || params.approveAccess?.length || params.gcpSetupPlanId || params.billingAccountName)) {
    return { status: 'blocked', message: 'Run the read-only comparison separately from migration changes and approvals.' };
  }
  const suppliedPlan = params.planId ? new ConvergeExecutor().loadPlan(params.planId) : undefined;
  if (suppliedPlan && 'error' in suppliedPlan) return { status: 'blocked', message: suppliedPlan.error };
  if (params.inspectSource || suppliedPlan?.document.scope === 'migration-source-version') {
    const source = selectMigrationSource(ctx, params, new SpecStore());
    if ('blocked' in source) return { status: 'blocked', message: source.blocked };
    const { specResult, sourceEnvironment } = source;
    if (params.copyData || params.refreshData || params.cutover || params.confirmCutover || params.verifyOnly
      || params.importSecrets || params.confirmRelease || params.approveAccess?.length || params.browserAccess || params.gcpSetupPlanId || params.billingAccountName || params.domain || params.region || params.gcpProjectId) {
      return { status: 'blocked', message: 'Review the source inspection separately from target changes, data transfer and cutover: run hv_migrate again with only from, to and inspectSource, adding its planId and confirmActions to approve it.' };
    }
    if (suppliedPlan && params.planId) {
      const action = suppliedPlan.document.actions[0];
      if (suppliedPlan.document.scope !== 'migration-source-version' || suppliedPlan.run.projectId !== params.project.id
        || suppliedPlan.run.environmentId !== sourceEnvironment.id || suppliedPlan.document.environmentName !== params.from || action?.metadata?.targetEnvironment !== params.to) {
        return { status: 'blocked', message: 'This saved plan belongs to a different migration or operation.' };
      }
      const applied = await createCommandRegistry(ctx).get('hv_apply')!.execute({
        project: params.project.id, planId: params.planId,
        ...(params.confirmActions === undefined ? { useBrowserApproval: true } : { confirmActions: params.confirmActions }),
      });
      const outcome = applied.data as { applied?: boolean; error?: string; receipts?: Array<{ actionId: string; message?: string; data?: Record<string, unknown> }> } | undefined;
      const receipt = migrationVersionReceiptSchema.safeParse(outcome?.receipts?.find(item => item.actionId === action.id)?.data?.sourceVersion);
      if (!applied.ok || !outcome?.applied || !receipt.success || receipt.data.planId !== params.planId || receipt.data.actionId !== action.id) {
        return { status: 'blocked', message: applied.error?.message ?? outcome?.error ?? outcome?.receipts?.find(item => item.actionId === action.id)?.message ?? 'The private source inspection did not produce a verified receipt. Review the saved apply result.' };
      }
      return { status: 'source_inspected', source: params.from, inventory: receipt.data.inventory };
    }
    if (params.confirmActions?.length) return { status: 'blocked', message: 'Review a saved source inspection plan before confirming its action.' };
    return planMigrationSourceVersion(ctx, { project: params.project, source: sourceEnvironment, targetName: params.to,
      spec: specResult.spec, revision: specResult.revision, fresh: true });
  }
  const lease = acquireMigrationTargetLease(params.project.id, params.to.trim());
  if (!lease) return { status: 'blocked', message: `A migration to ${params.to} is already running. Wait for it to finish before retrying.` };
  try {
    const warnings: string[] = [];
    const result = await runMigration(ctx, { ...params, warnings }, lease, suppliedPlan);
    if (params.copyOnly && params.copyData && result.status === 'blocked') {
      const destination = ctx.repos.environments.findByProjectAndName(params.project.id, params.to);
      const transfer = (destination?.platformBindings.engine as EngineBinding | undefined)?.migration;
      if (transfer?.from === params.from && transfer.copyAttempt?.status === 'incomplete') {
        result.message += ` ${params.to} may contain partial data. Keep traffic on ${params.from}. Run hv_migrate with copyOnly="preview" and approve a new copy before retrying.`;
      }
    }
    return warnings.length ? { ...result, warnings: [...new Set([...warnings, ...(result.warnings ?? [])])] } : result;
  } finally {
    lease.close();
  }
}

type MigrationRunParams = MigrateParams & { warnings: string[] };
const settingsOnlyInputs = new Set(['project', 'from', 'to', 'sourceDirectory', 'warnings', 'importSecrets']);

async function runMigration(ctx: CommandContext, params: MigrationRunParams, lease: MigrationTargetLease,
  suppliedPlan = params.planId ? new ConvergeExecutor().loadPlan(params.planId) : undefined,
  finalPause?: { domain: string; web: string; fingerprint: string; resources: string; check: () => Promise<MigrateResult | undefined> }): Promise<MigrateResult> {
  if (suppliedPlan && 'error' in suppliedPlan) return { status: 'blocked', message: suppliedPlan.error };
  const store = new SpecStore();
  const source = selectMigrationSource(ctx, params, store);
  if ('blocked' in source) return { status: 'blocked', message: source.blocked };
  const { specResult } = source;
  const { sourceEnvironment } = source;
  const sourceSpec = specResult.spec.environments[params.from]!;
  const declaredTarget = specResult.spec.environments[params.to];
  const migrationMode = cloudEngineFor(specResult.spec, params.to)?.migration;
  if (declaredTarget && params.verifyOnly && migrationMode !== 'full') {
    return { status: 'blocked', message: 'Data comparisons are available only for copies made to Google Cloud.' };
  }
  if (declaredTarget && !migrationMode) {
    return { status: 'blocked', message: `Migration into ${params.to} is unavailable for its hosting provider (${declaredTarget.hosting.provider}).` };
  }
  if (migrationMode === 'settings' && Object.entries(params).some(([key, value]) =>
    !settingsOnlyInputs.has(key) && value !== undefined && value !== false)) {
    return { status: 'blocked', message: `Migration into ${params.to} supports runtime settings only. Review the settings transfer separately.` };
  }
  // Reading a source, the direct copy and the comparison identify a database by its server; two databases on one server look the same to them.
  // The saved binding counts as much as the spec: removing "placement" from the spec does not move the database.
  const targetEnvironment = ctx.repos.environments.findByProjectAndName(params.project.id, params.to);
  const targetBinding = targetEnvironment?.platformBindings.engine as EngineBinding | undefined;
  if (params.copyOnly && (!declaredTarget || !targetEnvironment || migrationMode !== 'full' || (sourceSpec.database && !targetBinding?.database))) {
    return { status: 'blocked', message: `Prepare the Google Cloud destination ${params.to} before copying data.` };
  }
  const activeCopy = targetBinding?.migration;
  if (!params.verifyOnly && activeCopy?.finalCopy && specResult.spec.environments[activeCopy.from]?.maintenance?.enabled
    && (activeCopy.from !== params.from || (!params.cutover && !finalPause))) {
    return { status: 'blocked', message: `This copy belongs to the cutover from ${activeCopy.from} to ${params.to}. Resume that hv_migrate with cutover=true to continue its release and traffic move.` };
  }
  const onSharedServer = (environment: typeof sourceEnvironment | null, declared: typeof declaredTarget) => declaresSharedCloudSql(declared)
    || gcpDatabaseOnSharedServer((environment?.platformBindings as { engine?: EngineBinding } | undefined)?.engine);
  // A Railway database can be copied into one environment's database on the app's own shared server: the copy is then
  // told which database and owner role to expect, and its job refuses any other. Every other combination stays refused.
  const targetShared = onSharedServer(targetEnvironment, declaredTarget);
  const sharedTargetAccepted = sourceSpec.database?.provider === 'railway' && !declaredTarget?.database?.hostEnvironment
    && !(targetBinding?.database as { hostEnvironment?: unknown } | undefined)?.hostEnvironment;
  const sharedSide = onSharedServer(sourceEnvironment, sourceSpec) ? params.from : targetShared && !sharedTargetAccepted ? params.to : undefined;
  if (sharedSide) {
    return { status: 'blocked', message: `Migration is not available yet for a database on the app's shared database server (${sharedSide}). Nothing was changed.` };
  }
  const selectedProject = declaredTarget?.hosting.provider === 'cloudrun'
    ? declaredTarget.hosting.gcpProjectId ?? recordedGcpProjectId(targetEnvironment?.platformBindings) : undefined;
  if (params.gcpProjectId && declaredTarget && selectedProject !== params.gcpProjectId) {
    return { status: 'blocked', message: `Migration target ${params.to} already selects ${selectedProject ?? 'the repository default'}. Choose a new target environment to migrate to ${params.gcpProjectId}.` };
  }
  if (params.verifyOnly && (!declaredTarget || !targetEnvironment)) {
    return { status: 'blocked', message: `Nothing has been copied from ${params.from} to ${params.to} yet; run hv_migrate first.` };
  }
  if (!params.verifyOnly && declaredTarget?.hosting.provider === 'cloudrun' && targetEnvironment) {
    const sourceAliases = databaseEnvAliasKeys(sourceSpec);
    const targetAliases = databaseEnvAliasKeys(declaredTarget);
    const savedImports = [...(targetBinding?.importedSecrets ?? []), ...(targetBinding?.pendingImportedSecrets ?? [])];
    const staleAliases = [...new Set(savedImports.filter(key => sourceAliases.has(key) && !targetAliases.has(key)))].sort();
    if (staleAliases.length) {
      return { status: 'blocked', message: `An earlier migration saved ${staleAliases.join(', ')} as source settings. Add these names to databaseEnvAliases on the services that read them in ${params.to}, then resume the migration. Hypervibe will use the target database connection.` };
    }
  }
  const routeCheck = !params.verifyOnly && protectForwardingTarget(params.project, specResult.spec, sourceEnvironment, targetEnvironment, params.to, params);
  if (routeCheck) {
    const liveTarget = await routeCheck;
    if (store.getForInspection(params.project)?.revision !== specResult.revision) return { status: 'blocked', message: `The routing configuration changed during the migration check. Verify the current route first. ${targetWriteRecovery}` };
    if (liveTarget) return liveTarget;
  }
  const bindingConflict = () => migrationDatabaseBindingConflict(ctx, params.project, specResult.spec,
    ctx.repos.environments.findById(sourceEnvironment.id) ?? sourceEnvironment,
    ctx.repos.environments.findByProjectAndName(params.project.id, params.to) ?? undefined);
  const initialConflict = bindingConflict();
  if (initialConflict) return { status: 'blocked', message: initialConflict };
  if (params.verifyOnly && sourceSpec.database?.provider === 'railway'
    && (!declaredTarget || declaredTarget.hosting.provider === 'cloudrun')) {
    return { status: 'blocked', message: 'Comparing private Railway PostgreSQL with Cloud SQL requires reviewed verification tasks on both providers. Hypervibe does not yet plan these tasks. Any saved copy receipt records the comparison at copy time.' };
  }


  const reviewSetup = (change: string, propose: () => { patch: unknown; message: string } | { blocked: string }): MigrateResult => {
    const review = (): MigrateResult => {
      const proposal = propose();
      if ('blocked' in proposal) return { status: 'blocked', message: proposal.blocked };
      const targetPatch = proposal.patch;
      const digest = canonicalJsonSha256({ project: params.project.id, from: params.from, to: params.to,
        revision: specResult.revision, targetPatch });
      const confirmSetup = change + ':' + digest;
      if (!params.confirmSetup) return { status: 'needs_setup_approval', confirmSetup, message: proposal.message };
      if (params.confirmSetup !== confirmSetup || store.getForInspection(params.project)?.revision !== specResult.revision) {
        return { status: 'blocked', message: 'The proposed setup changed. Preview the migration again before saving it.' };
      }
      store.replace(params.project, deepMergeSpec(specResult.spec, { environments: { [params.to]: targetPatch } }));
      return { status: 'setup_saved', message: `Saved the reviewed setup for ${params.to}. Continue the migration to review the next step.` };
    };
    // Confirmation reads the target binding and saves the settings in the same transaction.
    return params.confirmSetup ? getDb().transaction(review).immediate() : review();
  };
  if (!declaredTarget) return reviewSetup('target', () => {
    const bindings = ctx.repos.environments.findByProjectAndName(params.project.id, params.to)?.platformBindings;
    const boundProject = recordedGcpProjectId(bindings);
    const gcpProjectId = params.gcpProjectId ?? boundProject;
    const boundRegion = bindings?.region ?? bindings?.environmentId;
    const region = params.region ?? (typeof boundRegion === 'string' && boundRegion.trim() ? boundRegion.trim() : 'us-central1');
    const conflict = gcpEnvironmentBindingConflict(bindings, gcpProjectId, region);
    if (conflict) return { blocked: conflict };
    if (bindings?.projectId !== undefined && !boundProject) {
      return { blocked: `Restore the hosting settings for ${params.to} with hv_spec before continuing. Its existing binding does not identify a Google Cloud project.` };
    }
    // One database server per app: where the app already has a shared one, the new environment's database joins it.
    const boundGcpProject = (name: string) => {
      const bound = (ctx.repos.environments.findByProjectAndName(params.project.id, name)?.platformBindings as { projectId?: unknown } | undefined)?.projectId;
      return typeof bound === 'string' && bound ? bound : undefined;
    };
    const sharing = Object.entries(specResult.spec.environments).filter(([name, environment]) => name !== params.to && environment.hosting.provider === 'cloudrun'
      && environment.database?.provider === 'cloudsql' && environment.database.placement === 'app' && !environment.database.hostEnvironment
      // An environment set up through the repository's connection names its Google project only in its saved record.
      && (environment.hosting.gcpProjectId ?? boundGcpProject(name) ?? '') === (gcpProjectId ?? '') && (environment.hosting.region ?? 'us-central1') === region).map(([name]) => name);
    const proposed = proposeTargetEnvironment(sourceSpec, { region, domain: params.domain, gcpProjectId,
      existingDatabase: Boolean((bindings?.engine as EngineBinding | undefined)?.database), joinSharedServer: sharing.length > 0,
      // Teammates find an environment's records in the project's store; a new environment beside one that uses it, or re-created under a name that did, uses it too.
      projectState: Boolean((bindings as { projectState?: unknown } | undefined)?.projectState) || Object.entries(specResult.spec.environments).some(([name, environment]) => name !== params.to
        && environment.hosting.provider === 'cloudrun' && environment.hosting.managementState === 'project' && (environment.hosting.gcpProjectId ?? boundGcpProject(name) ?? '') === (gcpProjectId ?? '')) });
    return { patch: proposed, message: `Save ${params.to} as a Google Cloud environment in ${proposed.hosting.region}`
      + (gcpProjectId ? ` in project ${gcpProjectId}` : ' using the repository connection')
      + (params.domain ? ` with hostname ${params.domain}` : '')
      + (sharing.length && proposed.database?.placement === 'app' ? `, with its database on the app's shared database server alongside ${sharing.join(', ')}` : '')
      + `, using the workloads and settings derived from ${params.from}. This updates the saved setup and prepares its local dotenv files.` };
  });
  // What the target's server runs: its recorded version; for a server that exists without one, what such servers run;
  // for a database joining the app's existing shared server, that server's recorded version. Undefined only for a server not created yet.
  const knownTargetMajor = (target: EnvironmentSpec): number | undefined => {
    if (target.database?.version !== undefined) return target.database.version;
    if (targetBinding?.database) return unrecordedCloudSqlMajor;
    if (target.database?.placement !== 'app') return undefined;
    const siblings = Object.entries(specResult.spec.environments).filter(([name, environment]) => name !== params.to && environment.hosting.provider === 'cloudrun'
      && environment.database?.provider === 'cloudsql' && environment.database.placement === 'app' && !environment.database.hostEnvironment
      && (ctx.repos.environments.findByProjectAndName(params.project.id, name)?.platformBindings.engine as EngineBinding | undefined)?.database);
    return siblings.length ? Math.max(...siblings.map(([, environment]) => environment.database!.version ?? unrecordedCloudSqlMajor)) : undefined;
  };
  const reviewDatabaseVersion = (version: number) => reviewSetup(`postgres-${version}`, () => ({
    patch: { database: { version } },
    message: `Save PostgreSQL ${version} in the setup for ${params.to} so it can receive the source database (${declaredTarget.database?.version ? `currently configured for ${declaredTarget.database.version}` : 'it has no version yet'}).${databaseVersionConsequence(specResult.spec, params.to, version, targetShared)}`,
  }));
  if (params.confirmSetup) {
    // Saving a reviewed local declaration never prepares cloud infrastructure or starts a source inspection.
    // The migration will inspect the source again before using this database version.
    const version = Number(/^postgres-(\d+):/.exec(params.confirmSetup)?.[1]);
    if (sourceSpec.database && declaredTarget.database?.provider === 'cloudsql'
      && version > (knownTargetMajor(declaredTarget) ?? 0)) return reviewDatabaseVersion(version);
    return { status: 'blocked', message: 'This setup change is no longer needed. Preview the current migration.' };
  }
  const pendingTransfer = lease.pending();
  let sourcePlanApproval = false;
  if (suppliedPlan) {
    if (suppliedPlan.run.projectId !== params.project.id || ![params.from, params.to].includes(suppliedPlan.document.environmentName)) {
      return { status: 'blocked', message: 'The saved migration plan belongs to another project or environment.' };
    }
    sourcePlanApproval = suppliedPlan.document.environmentName === params.from;
    if (sourcePlanApproval && !params.cutover) return { status: 'blocked', message: 'A source-environment plan can be confirmed only during the reviewed cutover.' };
  }
  const spec = specResult.spec;
  if (migrationMode === 'settings') {
    if (pendingTransfer) return { status: 'blocked', message: 'The previous Google Cloud transfer must finish cleanup before changing destinations.' };
    return migrateSettingsOnly(ctx, { ...params, spec, sourceSpec, sourceEnvironment });
  }
  const preview = !(params.importSecrets || params.copyData || params.confirmCutover || params.approveAccess?.length
    || params.gcpSetupPlanId || suppliedPlan);
  const prepare = <T>(operation: () => Promise<T>) => preview ? checkoutPreview.run(true, operation) : operation();
  const launchParams = {
    reviewBeforeApply: true,
    project: params.project, spec, specRevision: specResult.revision, environmentName: params.to,
    ...(params.billingAccountName ? { billingAccountName: params.billingAccountName } : {}),
    ...(params.gcpSetupPlanId ? { gcpSetupPlanId: params.gcpSetupPlanId } : {}),
    ...(params.browserAccess && { browserAccess: params.browserAccess }),
    ...(params.approveAccess ? { approveAccess: params.approveAccess } : {}),
    ...(!sourcePlanApproval && params.planId ? { planId: params.planId } : {}),
    ...(!sourcePlanApproval && params.confirmActions ? { confirmActions: params.confirmActions } : {}),
    ...(params.sourceDirectory ? { sourceDirectory: params.sourceDirectory } : {}),
  };

  // 2. Connect the target cloud and grant access (stop points pass through).
  if (!params.verifyOnly && !params.copyOnly) {
    const prepared = await prepare(() => launchEnvironment(ctx, { ...launchParams, stopAfter: 'prepare' }));
    if (prepared.status !== 'ready') return prepared;
  }
  const context = await prepare(() => resolveEngineContext(ctx, params.project, spec, params.to));
  if ('blocked' in context) return { status: 'blocked', message: context.blocked };
  const environmentLabel = context.environment.id.toLowerCase();
  const scope = { token: () => context.adapter.engineAccessToken(), gcpProjectId: context.gcpProjectId, region: context.region };
  const transfer: TransferContext = {
    ...scope, runtimeServiceAccountEmail: context.runtimeServiceAccountEmail, environmentLabel, recordTransferResources: lease.record,
  };

  const targetSpec = spec.environments[params.to]!;
  if (sourceSpec.database && targetSpec.database?.provider !== 'cloudsql') {
    return { status: 'blocked', message: 'The source database needs a matching Cloud SQL database in the target environment.' };
  }
  const selected = selectMigrationBuckets(sourceSpec, targetSpec, sourceEnvironment, context.gcpProjectId, params.to);
  if (!selected.buckets) return { status: 'blocked', message: selected.blocked };
  const buckets = selected.buckets;
  if (params.copyOnly && !sourceSpec.database && !buckets.length) {
    return { status: 'blocked', message: `${params.from} has no database or application files to copy.` };
  }

  // 3. Review runtime-secret names. Containers are prepared through the engine before values move.
  let pendingSecretValues: Record<string, string> | undefined;
  if (pendingTransfer && params.copyOnly !== 'preview') {
    const wait = transferSettleMinutes(pendingTransfer);
    // A copy job that is not there yet may still appear while its creation is in flight: its record is kept until that time has passed.
    const inFlight = !pendingTransfer.jobUid && wait > 0;
    // Finishing a copy job's cleanup removes only what carries that transfer's own mark and has ended or never ran, so any run may do it.
    const cleared = (!inFlight && await verifyTransferResourcesAbsent(scope, pendingTransfer))
      || await recoverTerminalTransferResources(scope, pendingTransfer);
    if (!cleared && wait > 0) {
      return { status: 'blocked', message: `The previous transfer into ${params.to} (job ${pendingTransfer.jobId}) was interrupted and may still be settling. Try again in ${wait} minute${wait === 1 ? '' : 's'}; what it left is then removed first. Nothing new was started.` };
    }
    if (!cleared) {
      return { status: 'blocked', message: `Cleanup of the previous transfer into ${params.to} is unverified for job ${pendingTransfer.jobId}. A reviewed refresh can finish cleanup once its recorded execution is terminal. No replacement copy was started.` };
    }
    lease.record(null);
  }
  // A copy that died may have left its database export file behind. Whatever is run next removes it; a new copy insists on it.
  if (params.copyData && !params.copyOnly && sourceSpec.database?.provider === 'railway') {
    await removeRailwayExports(() => context.adapter.engineAccessToken(), buildSourceBucketName(context.gcpProjectId), params.to);
  }
  const environment = () => ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const migration = () => {
    const recorded = (environment().platformBindings as { engine?: EngineBinding }).engine?.migration;
    return recorded?.from === params.from ? recorded : undefined;
  };
  const deployedBuckets = () => (environment().platformBindings as { engine?: EngineBinding }).engine?.storage;
  const selectionProblem = () => {
    const latest = store.getForInspection(params.project)?.spec.environments;
    const sourceNow = ctx.repos.environments.findById(sourceEnvironment.id);
    const currentSource = latest?.[params.from];
    const currentTarget = latest?.[params.to];
    if (!sourceNow || !currentSource || !currentTarget || currentSource.database?.provider !== sourceSpec.database?.provider
      || (currentSource.database && currentTarget.database?.provider !== 'cloudsql')) return 'The migration environments or database selection changed. Review the migration again.';
    const selectedNow = selectMigrationBuckets(currentSource, currentTarget, sourceNow, context.gcpProjectId, params.to);
    if (!selectedNow.buckets) return selectedNow.blocked;
    const current = selectedNow.buckets;
    if (current.length !== buckets.length || !buckets.every(bucket => current.some(other => other.name === bucket.name && other.identity === bucket.identity))) {
      return 'The selected file buckets changed during migration. Review the migration again.';
    }
    return missingDeployedBucket(current, deployedBuckets());
  };
  const sameAttempt = (copy: NonNullable<EngineBinding['migration']>, current = migration()) => Boolean(
    copy.copiedAt && current?.copiedAt === copy.copiedAt && current.copyAttempt?.id === copy.copyAttempt?.id
    && (!current.copyAttempt || current.copyAttempt.status === 'complete'));
  const supersededResult = { status: 'blocked' as const, message: 'Another copy attempt changed this migration. This attempt cannot authorize release; review the latest copy state before retrying.' };
  if (params.verifyOnly) {
    const copy = migration();
    if (copy?.copyAttempt && copy.copyAttempt.status !== 'complete') return { status: 'blocked', message: `The latest copy into ${params.to} did not complete. A fresh comparison needs a completed copy.` };
    if (!copy?.copiedAt) return { status: 'blocked', message: `Nothing has been copied from ${params.from} to ${params.to} yet; run hv_migrate first.` };
    const missing = selectionProblem();
    if (missing) return { status: 'blocked', message: missing };
    const prepared = await prepareMigrationBuckets(params.project, sourceEnvironment, buckets);
    if (!prepared.prepared) return { status: 'blocked', message: prepared.blocked };
    const result = await verifyMigratedCopy({ transfer, buckets: prepared.prepared, project: params.project, from: params.from, to: params.to, sourceEnvironment,
      includeDatabase: !!sourceSpec.database, database: gcpDatabaseLocation(context.gcpProjectId, environment().platformBindings.engine as EngineBinding), copiedAt: copy.copiedAt,
      targetMajor: knownTargetMajor(spec.environments[params.to]!) ?? unrecordedCloudSqlMajor });
    if (!sameAttempt(copy)) return supersededResult;
    const change = selectionProblem();
    return change ? { status: 'blocked', message: change } : result;
  }

  const recorded = (environment().platformBindings as { engine?: EngineBinding }).engine;
  const aliasKeys = databaseEnvAliasKeys(spec.environments[params.to]!);
  // Keep superseded imports in the saved plan until its reviewed action retires them.
  const pendingAliases = (binding: EngineBinding) => (binding.pendingImportedSecrets ?? []).filter(key => aliasKeys.has(key));
  const reviewRetiredSettings = (keys: string[]): MigrateResult => ({ status: 'needs_secret_import', keys,
    message: `Remove these obsolete setting names from the saved import list for ${params.to}: ${keys.join(', ')}.` });
  if (!params.copyOnly && !(environment().platformBindings as { engine?: EngineBinding }).engine?.importedSecrets) {
    const settings = await sourceSettings(ctx, { project: params.project, from: params.from, to: params.to, spec, sourceSpec, sourceEnvironment,
      retainedDatabaseAliasImports: recorded?.retainedDatabaseAliasImports, secretId: key => normalizedEngineSecretId(params.to, key) });
    if ('blocked' in settings) return { status: 'blocked', message: settings.blocked };
    const { values, keys, notCopied } = settings;
    const note = skippedSettingsNote(notCopied);
    if (keys.length && !params.importSecrets) {
      return {
        status: 'needs_secret_import', keys,
        message: `Hypervibe will copy ${keys.length} runtime setting(s) from ${params.from} into Google Secret Manager for ${params.to}. Values are copied directly and never shown.` + note,
      };
    }
    if (note) params.warnings.push(note.trim());
    const engine = (environment().platformBindings as { engine?: EngineBinding }).engine ?? {};
    if (keys.length) {
      pendingSecretValues = Object.fromEntries(keys.map((key) => [key, values[key]!]));
      ctx.repos.environments.updatePlatformBindings(context.environment.id, { engine: { ...engine, kind: 'opentofu', pendingImportedSecrets: [...keys, ...pendingAliases(engine)] } });
    } else if (engine.pendingImportedSecrets?.some(key => !aliasKeys.has(key))) {
      if (!params.importSecrets) return reviewRetiredSettings(engine.pendingImportedSecrets.filter(key => !aliasKeys.has(key)));
      ctx.repos.environments.updatePlatformBindings(context.environment.id, { engine: { ...engine, pendingImportedSecrets: pendingAliases(engine) } });
    }
  }

  const persistCopy = (expected: Environment, next: NonNullable<EngineBinding['migration']>) => {
    const engine = (expected.platformBindings as { engine?: EngineBinding }).engine ?? {};
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(expected,
      { ...expected.platformBindings, engine: { ...engine, migration: next } })) return false;
    ctx.repos.environments.syncRepoBindingsForId(expected.id);
    return true;
  };
  const evidenceMatchesSelection = (evidence: MigrationCopyEvidence) => !selectionProblem()
    && (!sourceSpec.database || evidence.database?.match === true) && hasVerifiedBuckets(evidence, buckets);
  const copyIsCurrent = (copy: NonNullable<EngineBinding['migration']>) => {
    const current = migration();
    return !!current && sameAttempt(copy, current) && evidenceMatchesSelection(current);
  };
  const incomplete = migration()?.copyAttempt && migration()?.copyAttempt?.status !== 'complete';
  if (incomplete && !params.copyOnly && (params.cutover || !params.copyData || !params.refreshData)) {
    if (sourceSpec.domainTarget?.environment === params.to) return { status: 'blocked', message: `The current copy is incomplete and traffic may reach ${params.to}. ${targetWriteRecovery}` };
    return { status: 'blocked', message: `The latest copy into ${params.to} did not complete. Earlier copy evidence is historical and cannot authorize release or cutover. Run hv_migrate with copyData=true and refreshData=true to replace the target data with a fresh verified copy. If a cutover paused ${params.from}, it remains paused.` };
  }
  const completedCopy = Boolean(migration()?.copiedAt) && !incomplete;
  const reuseCopy = completedCopy && !params.refreshData;

  // After an earlier copy the app on the target may be running. Its fixed worker writes to the database
  // (queue bookkeeping at least) while a replacement copy is restored and checked, so that check cannot pass.
  // Say so before the source is paused, not after.
  const replacesCopy = Boolean(migration()?.copiedAt || migration()?.copyAttempt)
    && (params.cutover ? sourceSpec.domainTarget?.environment !== params.to : Boolean(params.copyData && params.refreshData));
  const runningWorkers = sourceSpec.database && (replacesCopy || params.copyOnly) && ['cloudrun', 'aws'].includes(targetSpec.hosting.provider)
    ? Object.entries(targetSpec.services).filter(([, service]) => service.workloadKind === 'worker' && !isOnDemandWorker(service) && service.workerPaused !== true).map(([name]) => name)
    : [];
  if (runningWorkers.length) {
    return { status: 'blocked', message: `${params.to}'s worker (${runningWorkers.join(', ')}) would write to the database while the new copy is restored and checked, and the check would fail. `
      + `Hold it first: set services.${runningWorkers[0]}.workerPaused to true for ${params.to}, apply and publish that change, then run this again. `
      + `Set it back to false once the move is done. Nothing was paused or copied.` };
  }

  if (completedCopy && (params.cutover || reuseCopy) && !evidenceMatchesSelection(migration()!)) {
    if (sourceSpec.domainTarget?.environment === params.to) return { status: 'blocked', message: `Current transfer evidence for the routed target is incomplete. ${targetWriteRecovery}` };
    if (!params.cutover || !migration()?.finalCopy?.continuation) return { status: 'blocked', message: 'The saved copy does not prove that every requested database and file bucket matched. Run hv_migrate with copyData=true and refreshData=true to make a verified copy before releasing or moving traffic.' };
  }

  // A Railway export hands the target job its signed download URL, other databases their source URL, and bucket
  // transfers the source's access keys: each in a temporary secret that exists only while its job does.
  const needsSourceValue = !!sourceSpec.database || buckets.length > 0;
  const resources = (web?: string) => {
    if (selectionProblem()) return undefined;
    const from = ctx.repos.environments.findById(sourceEnvironment.id)!;
    const to = environment();
    const service = web ? (to.platformBindings.services as Record<string, { serviceId?: string }> | undefined)?.[web] : undefined;
    return canonicalJsonSha256({
      project: context.gcpProjectId, region: context.region, service: service?.serviceId,
      ...(sourceSpec.database && {
        source: [from.platformBindings.projectId, from.platformBindings.environmentId, committedPrimaryDatabase(from.platformBindings),
          gcpDatabaseLocation(String(from.platformBindings.projectId ?? ''), from.platformBindings.engine as EngineBinding),
          ctx.repos.components.findByEnvironmentId(from.id).filter(c => c.type === 'postgres').map(c => c.externalId).sort()],
        target: gcpDatabaseLocation(context.gcpProjectId, to.platformBindings.engine as EngineBinding),
      }),
      buckets: buckets.map(bucket => bucket.identity).sort(),
    });
  };
  if (params.cutover) {
    if (!completedCopy) return { status: 'blocked', message: `Migrate ${params.from} to ${params.to} and check the app there before the cutover.` };
    return cutoverEnvironment(ctx, params, lease, needsSourceValue, sourcePlanApproval, resources);
  }

  // 3b. The target database runs at least the source's PostgreSQL major version.
  let copySourceMajor: number | undefined;
  if (sourceSpec.database && spec.environments[params.to]!.database) {
    // Trust a Railway source's declared major version when recorded in the spec;
    // otherwise require a reviewed SSH inspection rather than reusing an earlier observation.
    const declaredRailwayMajor = sourceSpec.database.provider === 'railway' ? sourceSpec.database.version : undefined;
    const known = (reuseCopy ? migration()?.sourceMajor : undefined) ?? declaredRailwayMajor;
    const hasKnownMajor = typeof known === 'number' && Number.isSafeInteger(known) && known > 0;
    const privateInspection = sourceSpec.database.provider === 'railway' && !hasKnownMajor;
    const sourceMajor = hasKnownMajor ? { major: known } : privateInspection
      ? await planMigrationSourceVersion(ctx, { project: params.project, source: sourceEnvironment, targetName: params.to, spec, revision: specResult.revision })
      : await sourceDatabaseMajor(params.project, sourceEnvironment);
    if ('status' in sourceMajor) return sourceMajor;
    if ('blocked' in sourceMajor) return { status: 'blocked', message: sourceMajor.blocked };

    copySourceMajor = sourceMajor.major;
    const targetMajor = knownTargetMajor(spec.environments[params.to]!);
    if (targetMajor === undefined) {
      // A brand-new server with no version takes the source's, so the app keeps the version it runs; one too old to create is the agent's to choose.
      if (sourceMajor.major < (targetShared ? sharedServerOldestMajor : 13)) return { status: 'blocked', message: chooseCloudSqlVersion(params.to) };
      return reviewDatabaseVersion(sourceMajor.major);
    }
    if (sourceMajor.major > targetMajor) {
      // On the shared server the whole server is upgraded: the next plan shows that step, naming every environment on it.
      return reviewDatabaseVersion(sourceMajor.major);
    }
  }


  // 4. Infrastructure for the target, without releasing code yet.
  if (params.copyOnly) {
    // Check the existing destination without collecting app settings or applying an infrastructure plan.
    const planned = await planInfrastructureEngine(ctx, launchParams);
    if ('blocked' in planned && planned.missingOutsideKeys?.length) {
      return { status: 'blocked', message: `Hypervibe cannot verify the infrastructure for ${params.to} while its app settings are incomplete. No settings were imported or data copied.` };
    }
    if ('blocked' in planned) return { status: 'blocked', message: planned.blocked.join('\n') };
    if (planned.actions.some(action => action.type !== 'noop')) {
      return { status: 'blocked', message: `Review the pending infrastructure changes for ${params.to} separately before copying data.` };
    }
  } else {
    const built = await prepare(() => launchEnvironment(ctx, { ...launchParams, stopAfter: 'infrastructure' }));
    if (built.status !== 'ready') return built;
  }
  const preparedConflict = bindingConflict();
  if (preparedConflict) return { status: 'blocked', message: preparedConflict };
  // This phase consumed its exact artifact approval; later rounds need their own review.
  delete launchParams.planId;
  delete launchParams.confirmActions;

  // Containers now exist under an approved saved engine plan. Values stay outside engine state.
  if (pendingSecretValues) {
    const token = await context.adapter.engineAccessToken();
    for (const [key, value] of Object.entries(pendingSecretValues)) {
      const failure = await writeSecretVersion(token, context.gcpProjectId, engineSecretId(params.to, key),
        { 'managed-by': 'hypervibe', 'hv-environment': environmentLabel, 'hv-imported': 'true' }, value);
      if (failure) return { status: 'blocked', message: failure.message };
    }
    const engine = (environment().platformBindings as { engine?: EngineBinding }).engine ?? {};
    ctx.repos.environments.updatePlatformBindings(context.environment.id, { engine: { ...engine, importedSecrets: Object.keys(pendingSecretValues), pendingImportedSecrets: pendingAliases(engine) } });
    const wired = await launchEnvironment(ctx, { ...launchParams, stopAfter: 'infrastructure' });
    if (wired.status !== 'ready') return wired;
  }


  // 5. Copy the data inside the target cloud, after the user approves replacing target data.
  const missing = selectionProblem();
  if (missing) return { status: 'blocked', message: missing };
  if (finalPause && finalPause.resources !== resources(finalPause.web)) return supersededResult;
  const storageNames = buckets.map(({ name }) => name);
  const selectedResources = params.copyOnly ? resources() : undefined;
  const copyReview = () => {
    const selected = resources();
    if (!selected || store.getForInspection(params.project)?.revision !== specResult.revision) return undefined;
    const previous = (environment().platformBindings.engine as EngineBinding | undefined)?.migration;
    return canonicalJsonSha256({ operation: 'copy-only', project: params.project.id, revision: specResult.revision,
      source: sourceEnvironment.id, target: context.environment.id, selected, from: params.from, to: params.to,
      prior: previous?.copyAttempt?.id, copiedAt: previous?.copiedAt });
  };
  const changedReview = { status: 'blocked' as const, message: 'The selection or prior copy changed. Run hv_migrate with copyOnly="preview" and review the replacement again.' };
  const confirmCopyOnly = params.copyOnly ? copyReview() : undefined;
  if (params.copyOnly && (!confirmCopyOnly || (params.copyData && params.copyOnly !== confirmCopyOnly))) return changedReview;
  // Railway databases are private: export from inside Railway rather than opening a public port.
  const privateRailwaySource = sourceSpec.database?.provider === 'railway';
  const migrated = (copy: NonNullable<EngineBinding['migration']>, urls: Record<string, string>): MigrateResult => {
    return {
      status: 'migrated', target: params.to, urls: urls,
      secretsImported: ((environment().platformBindings as { engine?: EngineBinding }).engine?.importedSecrets ?? []).length,
      ...(copy.database ? { database: copy.database } : {}), storage: bucketSummaries(copy.storage ?? []), ...(reuseCopy && { dataCopiedAt: copy.copiedAt }),
      next: `${params.from} is unchanged and still serving. Check the app at ${Object.values(urls)[0] ?? 'its URL'}.` + (needsSourceValue
        ? ` The data was copied at ${copy.copiedAt}; run hv_migrate again with refreshData=true to copy it again before the final cutover.` : ''),
    };
  };
  const releaseCopy = async (copy: NonNullable<EngineBinding['migration']>): Promise<MigrateResult> => {
    const pauseChanged = await finalPause?.check();
    if (pauseChanged) return pauseChanged;
    if (!copyIsCurrent(copy)) return supersededResult;
    if (finalPause) {
      const checkpoint = currentCutoverCopy(sourceEnvironment, environment(), finalPause.domain, finalPause.web, finalPause.fingerprint);
      if (checkpoint?.continuation?.next !== 'release' || checkpoint.continuation.resources !== resources(finalPause.web)) return supersededResult;
    }
    const released = await launchEnvironment(ctx, { ...launchParams, ...(finalPause ? { cutoverReleaseId: copy.copyAttempt!.id } : { releaseCommit: copy.release?.commit }) });
    if (!copyIsCurrent(copy)) return supersededResult;
    if (released.status !== 'live') return released;
    if (copy.release && !finalPause) {
      const current = environment();
      const active = (current.platformBindings.engine as EngineBinding).migration!;
      if (!sameAttempt(copy, active) || !persistCopy(current, { ...active, release: {
        status: 'complete', commit: copy.release.commit, specRevision: specResult.revision, urls: released.urls,
      } })) return supersededResult;
    }
    if (finalPause) {
      const destination = environment();
      const active = (destination.platformBindings.engine as EngineBinding).migration!;
      const receipt = active.finalCopy;
      if (receipt?.continuation?.next !== 'release' || receipt.copyAttemptId !== copy.copyAttempt!.id
        || receipt.continuation.resources !== resources(finalPause.web)
        || !persistCopy(destination, { ...active, finalCopy: { ...receipt, continuation: { ...receipt.continuation, next: 'route' } } })) return supersededResult;
    }
    return migrated(copy, released.urls);
  };
  const previous = reuseCopy ? migration() : undefined;
  if (previous?.release?.status === 'complete' && !finalPause) return migrated(previous, previous.release.urls);
  const admitted = productionSource.getStore();
  const savedRelease = previous?.release;
  const pendingCommit = savedRelease?.status === 'pending' && savedRelease.specRevision === specResult.revision && (!admitted || admitted.commit === savedRelease.commit)
    ? savedRelease.commit : undefined;
  const needsReleaseApproval = !finalPause && (reuseCopy ? !pendingCommit : !needsSourceValue && !params.copyData && !pendingSecretValues && !suppliedPlan);
  let releaseCommit = pendingCommit;
  if (!params.copyOnly && !releaseCommit && !finalPause && (needsReleaseApproval || params.copyData || !needsSourceValue)) {
    releaseCommit = admitted?.commit ?? (params.sourceDirectory && resolveGitHeadCommitSha(params.sourceDirectory)) ?? undefined;
    if (!releaseCommit) {
      const source = await repositorySourceArchive({ projectRemote: params.project.gitRemoteUrl, specRemote: spec.gitRemoteUrl,
        revision: targetSpec.deploy?.branch ?? 'main' });
      if ('blocked' in source) return { status: 'blocked', message: source.blocked };
      releaseCommit = source.commitSha;
    }
  }
  if (params.confirmRelease && !needsReleaseApproval) {
    return { status: 'blocked', message: 'The release selection changed. Preview this migration again.' };
  }
  if (needsReleaseApproval) {
    const confirmRelease = canonicalJsonSha256({ project: params.project.id, from: params.from, to: params.to, releaseCommit,
      revision: specResult.revision, environment: context.environment.id, projectId: context.gcpProjectId, region: context.region,
      copy: previous?.copiedAt ?? null, attempt: previous?.copyAttempt?.id ?? null });
    if (store.getForInspection(params.project)?.revision !== specResult.revision) {
      return { status: 'blocked', message: 'The setup changed during the release review. Preview this migration again.' };
    }
    if (params.confirmRelease !== confirmRelease) return { status: 'needs_release_approval', confirmRelease,
      message: `Release commit ${releaseCommit} in ${params.to}.` + (previous ? ` Use the verified copy from ${previous.copiedAt}.` : ' There is no database or file data to copy.') };
  }
  if (previous) {
    if (pendingCommit || finalPause) return releaseCopy(previous);
    const updated = { ...previous, release: { status: 'pending' as const, commit: releaseCommit!, specRevision: specResult.revision } };
    if (!copyIsCurrent(previous) || !persistCopy(environment(), updated)) return supersededResult;
    return releaseCopy(updated);
  }
  const sourceAccess = sourceSpec.database && !privateRailwaySource ? await acquireManagedDatabaseAccess(params.project, sourceEnvironment) : undefined;
  if (sourceAccess && !sourceAccess.ok) return { status: 'blocked', message: `Could not open the source database: ${sourceAccess.error}` };
  try {
    const summary = sourceAccess ? await summarizeDatabaseAccess(sourceAccess.lease) : undefined;
    if (params.copyData && sourceAccess?.lease.mode === 'data_api') return { status: 'blocked', message: 'Aurora Data API supports source inspection, but this migration requires a managed PostgreSQL private connector for data transfer. Hypervibe does not yet provide that connector.' };
    if (needsSourceValue && !params.copyData) {
      const database = summary ? `the ${params.from} database (${summary.tables} tables, about ${summary.rows} rows)`
        : privateRailwaySource ? `the whole ${params.from} database (exported privately inside Railway by a temporary task that is deleted afterwards)` : undefined;
      const what = [database, storageNames.length ? `every file in ${storageNames.join(', ')}` : undefined].filter(Boolean).join(' and ');
      return {
        status: 'needs_copy_approval',
        ...(summary ? { database: { tables: summary.tables, rows: summary.rows, version: summary.version } } : {}),
        storage: storageNames, ...(confirmCopyOnly && { confirmCopyOnly }),
        message: params.copyOnly
          ? `Copy ${what} into ${params.to} and replace the destination data. Verify the copy without releasing the app, importing settings or moving traffic. ${params.from} keeps serving. Transfer and storage charges may apply. ${TRANSFER_SECRET_NOTICE}`
          : `Hypervibe will copy ${what} into ${params.to}, replacing anything there now. ${params.from}'s app, data and settings are not changed. ${TRANSFER_SECRET_NOTICE}`,
      };
    }
    const prepared = await prepareMigrationBuckets(params.project, sourceEnvironment, buckets);
    if (!prepared.prepared) return { status: 'blocked', message: prepared.blocked };
    const change = selectionProblem();
    if (change) return { status: 'blocked', message: change };
    if ((environment().platformBindings.engine as EngineBinding | undefined)?.releaseRun?.cutoverReleaseId) {
      const priorCommand = await reconcileCutoverReleaseCommand(context);
      if ('pending' in priorCommand) return { status: 'pending', message: priorCommand.pending, receipts: [] };
    }
    if (finalPause && resources(finalPause.web) !== finalPause.resources) return supersededResult;
    const expected = environment();
    // Where the target database really is now, read again: this is what the copy will clear.
    let sharedTarget: { databaseName: string; owner: string } | undefined;
    if (sourceSpec.database && onSharedServer(expected, spec.environments[params.to])) {
      const found = privateRailwaySource
        ? sharedDatabase.migrationTarget({ environment: expected, gcpProjectId: context.gcpProjectId, binding: expected.platformBindings.engine as EngineBinding | undefined })
        : { blocked: `Migration is not available yet for a database on the app's shared database server (${params.to}). Nothing was changed.` };
      if ('blocked' in found) return { status: 'blocked', message: found.blocked };
      sharedTarget = found;
    }
    const prior = migration();
    if (params.copyOnly && copyReview() !== params.copyOnly) return changedReview;
    const previousCopy = prior?.copiedAt
      ? { copiedAt: prior.copiedAt, ...(prior.database ? { database: prior.database } : {}), ...(prior.storage ? { storage: prior.storage } : {}) }
      : prior?.previousCopy;
    const copyAttempt = { id: randomUUID(), startedAt: new Date().toISOString(), status: 'incomplete' as const };
    if (!persistCopy(expected, { ...prior, from: params.from, copyAttempt,
      release: releaseCommit ? { status: 'pending', commit: releaseCommit, specRevision: specResult.revision } : undefined,
      ...(copySourceMajor && !privateRailwaySource && { sourceMajor: copySourceMajor }),
      copiedAt: undefined, finalCopy: undefined, database: undefined, storage: undefined, ...(previousCopy ? { previousCopy } : {}) })) {
      return { status: 'blocked', message: 'Migration state changed before copying started. Review the latest migration state before retrying.' };
    }
    const superseded = () => migration()?.copyAttempt?.id !== copyAttempt.id || migration()?.copyAttempt?.status !== 'incomplete'
      || (params.copyOnly && (resources() !== selectedResources || store.getForInspection(params.project)?.revision !== specResult.revision))
      || (finalPause ? resources(finalPause.web) !== finalPause.resources : !!selectionProblem());
    let database: Extract<MigrateResult, { status: 'migrated' }>['database'];
    if (privateRailwaySource) {
      const copied = await copyPrivateRailwayDatabase(ctx, { project: params.project, sourceEnvironment, to: params.to, context, transfer,
        sourceMajor: copySourceMajor, targetMajor: knownTargetMajor(spec.environments[params.to]!) ?? unrecordedCloudSqlMajor,
        database: gcpDatabaseLocation(context.gcpProjectId, expected.platformBindings.engine as EngineBinding),
        ...(params.copyOnly && { superseded }),
        ...(sharedTarget && { sharedTarget }) });
      if ('blocked' in copied) return { status: 'blocked', message: copied.blocked, ...(copied.details ? { details: copied.details } : {}) };
      database = copied;
    } else if (sourceAccess && summary) {
      // Tools match the server they write to: newer ones can send it settings it does not know.
      const major = Math.max(spec.environments[params.to]!.database?.version ?? unrecordedCloudSqlMajor, Math.floor(Number(summary.version) / 10000));
      const target = await transferDatabaseTarget(transfer, params.to, gcpDatabaseLocation(context.gcpProjectId, expected.platformBindings.engine as EngineBinding));
      if (!target) return { status: 'blocked', message: 'The target database is not ready yet. Run hv_migrate again.' };
      if (superseded()) return supersededResult;
      const result = await sourceAccess.lease.withConnection((sourceUrl) => runTransferJob<DatabaseTransferResult>(transfer, {
        purpose: 'database', image: postgresToolsImage(major), script: databaseTransferScript(), env: {},
        sourceSecrets: { SOURCE_DATABASE_URL: sourceUrl },
        ...target, timeoutSeconds: 3600,
      }));
      if (!result.ok) return { status: 'blocked', message: result.error ?? 'The database copy failed.' };
      const checked = checkedCopy(result.source, result.target, result.restoreWarnings);
      if ('blocked' in checked) return { status: 'blocked', message: checked.blocked, details: checked.details };
      database = checked;
    }
    const storage: NonNullable<MigrationCopyEvidence['storage']> = [];
    for (const bucket of prepared.prepared) {
      if (superseded()) return supersededResult;
      const result = await runTransferJob<StorageTransferResult>(transfer, {
        purpose: 'storage', image: 'rclone/rclone:1.68.2', script: storageTransferScript(),
        env: bucket.env, sourceSecrets: bucket.sourceSecrets, timeoutSeconds: 3600,
      });
      const checked = compareMigrationBucket(bucket.name, result);
      if (checked.blocked !== undefined) return { status: 'blocked', message: checked.blocked };
      if (!checked.match) return { status: 'blocked', message: `The copied files in ${bucket.name} do not match the source.`, details: checked };
      storage.push({ name: bucket.name, files: checked.files, bytes: checked.bytes, match: true, downloadVerifiedFor: bucket.identity });
    }

    if (params.copyOnly && superseded()) return supersededResult;
    const current = environment();
    const currentMigration = (current.platformBindings as { engine?: EngineBinding }).engine?.migration;
    if (currentMigration?.from !== params.from || currentMigration.copyAttempt?.id !== copyAttempt.id
      || currentMigration.copyAttempt.status !== 'incomplete') return supersededResult;
    const completed = { ...currentMigration, copyAttempt: { ...copyAttempt, status: 'complete' as const },
      copiedAt: new Date().toISOString(), ...(database ? { database } : {}), storage };
    if (!evidenceMatchesSelection(completed)) return supersededResult;
    if (finalPause) {
      const receipt = finalCopyReceipt(sourceEnvironment, current, finalPause.domain, finalPause.web, finalPause.fingerprint, completed);
      if (!receipt || resources(finalPause.web) !== finalPause.resources) return supersededResult;
      completed.finalCopy = { ...receipt, continuation: { next: 'release', resources: finalPause.resources } };
    }
    // Commit the verified copy and its next step together, before starting the release.
    if (!persistCopy(current, completed)) return supersededResult;
    if (params.copyOnly) return {
      status: 'copied', target: params.to, dataCopiedAt: completed.copiedAt, database, storage: bucketSummaries(storage),
      message: `Verified the copy from ${params.from} to ${params.to} at ${completed.copiedAt}. App settings, releases and traffic are unchanged.`,
    };
    return await releaseCopy(completed);
  } finally {
    if (sourceAccess?.ok) await sourceAccess.lease.release().catch(() => undefined);
  }
}

/**
 * Private-network database copy for Railway: a temporary task inside the
 * source environment dumps over Railway's private network and uploads one
 * object through a single-use signed URL; a Google Cloud job restores it next
 * to the target database. No public database port is opened and no Google
 * credential enters Railway.
 */
async function copyPrivateRailwayDatabase(ctx: CommandContext, params: {
  project: Project; sourceEnvironment: Environment; to: string;
  context: EngineContext;
  transfer: TransferContext; database?: GcpDatabaseLocation;
  superseded?: () => boolean;
  /** Set when the target is one of several databases on the app's shared server: the database and owner role the restore must find. */
  sharedTarget?: { databaseName: string; owner: string };
  /** PostgreSQL major versions of the two servers: the source's from its reviewed inspection, the target's as it was created. */
  sourceMajor?: number; targetMajor?: number;
}): Promise<NonNullable<Extract<MigrateResult, { status: 'migrated' }>['database']> | { blocked: string; details?: unknown }> {
  const { context, transfer } = params;
  const tools = databaseCopyTools(params.sourceMajor, params.targetMajor);
  if ('problem' in tools) return { blocked: tools.problem };
  const component = ctx.repos.components.findByEnvironmentAndType(params.sourceEnvironment.id, 'postgres');
  const bindings = params.sourceEnvironment.platformBindings as { projectId?: string; environmentId?: string };
  if (!component?.externalId || !bindings.projectId || !bindings.environmentId) return { blocked: 'The source Railway database is not tracked by Hypervibe.' };
  const railway = await adapterFactory.getProviderAdapter('railway', params.project);
  if (!railway.success || !(railway.adapter instanceof RailwayAdapter)) return { blocked: 'Hypervibe needs its Railway connection to export the database.' };
  const databaseServiceName = await railway.adapter.serviceName(component.externalId);
  if (!databaseServiceName) return { blocked: 'The source Railway database service could not be found.' };
  const target = await transferDatabaseTarget(transfer, params.to, params.database);
  if (!target) return { blocked: 'The target database is not ready yet. Run hv_migrate again.' };
  const shared = params.sharedTarget;
  if (shared && params.database?.databaseName !== shared.databaseName) return { blocked: 'The target database changed while the copy was being prepared. Nothing was exported or changed; run hv_migrate again.' };

  const key = JSON.parse(context.adapter.engineConnection().credentials) as { client_email: string; private_key?: string };
  const bucket = buildSourceBucketName(context.gcpProjectId);
  const object = `${railwayExportPrefix(params.to)}${Date.now()}.dump`;
  const useIamSignBlob = Boolean(context.adapter.usesProjectOperator) && !key.private_key;
  const sign = async (method: 'PUT' | 'GET') => useIamSignBlob
    ? signedObjectUrlWithIam({ token: await context.adapter.engineAccessToken(), clientEmail: key.client_email, bucket, object, method, expiresSeconds: 3600 })
    : signedObjectUrl({ clientEmail: key.client_email, privateKey: key.private_key ?? '', bucket, object, method, expiresSeconds: 3600 });
  // The export file is a copy of the whole database. None is left in the bucket: not from an earlier attempt, and not from this one, however it ends.
  const exportsLeft = `A database export file may remain under ${railwayExportPrefix(params.to)} in bucket ${bucket} and could not be deleted. Run the copy again to remove it, or delete it there.`;
  const noExports = () => removeRailwayExports(() => context.adapter.engineAccessToken(), bucket, params.to);
  if (!await noExports()) return { blocked: `${exportsLeft} Nothing was exported or changed.` };
  const source = railway.adapter;
  const railwayScope = { projectId: bindings.projectId, environmentId: bindings.environmentId };
  const exportAndRestore = async (): Promise<NonNullable<Extract<MigrateResult, { status: 'migrated' }>['database']> | { blocked: string; details?: unknown }> => {
  const links = await Promise.all([sign('PUT'), sign('GET')]);
  // What Railway or the task reports may quote the request it was given, links included.
  const safe = (text: string) => links.reduce((kept, link) => kept.split(link).join('[redacted]'), redactSensitiveString(text)).slice(0, 300);
  // The export runs with the source server's own version of the tools.
  if (params.superseded?.()) return { blocked: 'The selected resources changed before export.' };
  const exported = await source.runPrivateTask({
    ...railwayScope, image: tools.exportImage, command: databaseExportScript({ sharedTarget: !!shared }),
    variables: { SOURCE_DATABASE_URL: `\${{${databaseServiceName}.DATABASE_URL}}`, UPLOAD_URL: links[0]! }, timeoutMs: 30 * 60 * 1000,
  });
  const cleanedUp = source.lastPrivateTaskCleanup;
  const exportResult = parseTransferResult(exported.output) as { ok?: boolean; error?: unknown; source?: DatabaseManifest; sourceIdentity?: unknown } | undefined;
  if (exported.exitCode !== 0 || !exportResult?.ok || !exportResult.source) {
    // A refusal ends the task normally and gives its reason in the result line, as the copy job in Google Cloud does.
    const refusal = exported.exitCode === 0 && exportResult?.ok === false && typeof exportResult.error === 'string' ? exportResult.error : undefined;
    return { blocked: `The private export inside Railway did not complete${refusal ? `: ${safe(refusal)}` : ` (${exported.error ? safe(exported.error) : `exit ${exported.exitCode ?? 'unknown'}`}).`}${cleanedUp ? '' : ' Its temporary task may still exist in Railway; Hypervibe will report it in hv_status.'}` };
  }
  // The temporary task can read the source database. Nothing is restored while it may still exist.
  if (!cleanedUp) return { blocked: 'The private export finished, but its temporary task could not be removed from Railway, and that task can read the source database. Remove the temporary Hypervibe task service in Railway (hv_status lists it), then run the migration again. The target was not changed.' };
  const sourceIdentity = parsePostgresDatabaseIdentity(exportResult.sourceIdentity);
  if (!sourceIdentity) return { blocked: 'The private export did not verify the source database identity; the target was not changed.' };
  if (params.superseded?.()) return { blocked: 'The selected resources changed before restore.' };
  const restored = await runTransferJob<{ ok: boolean; error?: string; target?: DatabaseManifest; restoreWarnings?: number }>(transfer, {
    purpose: 'database', image: tools.restoreImage, script: databaseRestoreScript({ sharedTarget: !!shared }), env: { SOURCE_DATABASE_IDENTITY: sourceIdentity, ...(shared && sharedTargetExpectation(shared)) },
    sourceSecrets: { DUMP_URL: links[1]! },
    ...target, timeoutSeconds: 3600,
  });
  if (!restored.ok) return { blocked: restored.error ?? 'Restoring the database in Google Cloud failed.' };
  return checkedCopy(exportResult.source, restored.target, restored.restoreWarnings);
  };
  let outcome: Awaited<ReturnType<typeof exportAndRestore>>;
  try { outcome = await exportAndRestore(); }
  catch (error) { await noExports(); throw error; }
  if (!await noExports()) return { blocked: 'blocked' in outcome ? `${outcome.blocked} ${exportsLeft}` : `The database was copied and matched, but the copy does not count yet. ${exportsLeft}` };
  return outcome;
}

/**
 * Deletes every database export file that copies into this target left in the project's bucket, every stored version of
 * each. False when one may remain. Only one copy into a target runs at a time, so none of them is in use.
 */
async function removeRailwayExports(token: () => Promise<string>, bucket: string, to: string): Promise<boolean> {
  const prefix = railwayExportPrefix(to);
  try {
    let pageToken: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await listBucketObjects(await token(), bucket, pageToken, prefix);
      if (!listed.ok) return false;
      const body = await listed.json() as { items?: Array<{ name?: string; generation?: string }>; nextPageToken?: string };
      for (const item of body.items ?? []) {
        if (typeof item.name !== 'string' || !item.name.startsWith(prefix) || !/^[0-9]+\.dump$/.test(item.name.slice(prefix.length))) continue;
        if (typeof item.generation !== 'string') return false;
        const deleted = await deleteBucketObject(await token(), bucket, item.name, item.generation);
        if (!deleted.ok && deleted.status !== 404) return false;
      }
      if (!body.nextPageToken) return true;
      pageToken = body.nextPageToken;
    }
    return false;
  } catch { return false; }
}

/** Plans and applies the source environment, accepting only pause and traffic changes. */
async function applySourceStage(ctx: CommandContext, project: Project, environmentName: string, confirmActions: string[] | undefined,
  stage: string, revision: number, planId?: string): Promise<'done' | MigrateResult> {
  const registry = createCommandRegistry(ctx);
  type SourcePlan = { planId: string; blocked?: unknown[]; actions: Array<{ id: string; type: string; reason?: string; requiresConfirm?: boolean; billable?: boolean; dataBearing?: boolean; metadata?: { operation?: string } }> };
  let reviewed: SourcePlan | undefined;
  if (planId) {
    const loaded = new ConvergeExecutor().loadPlan(planId);
    if ('error' in loaded) return { status: 'blocked', message: loaded.error };
    if (loaded.document.environmentName === environmentName) {
      const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
      if (loaded.run.projectId !== project.id || !environment || loaded.run.environmentId !== environment.id
        || loaded.document.specRevision !== new SpecStore().get(project)?.revision) {
        return { status: 'blocked', message: 'The saved source plan no longer matches this project, environment and spec. Review a new cutover plan.' };
      }
      reviewed = { planId, actions: loaded.document.actions };
      if (confirmActions === undefined) confirmActions = browserApprovedRunActions(loaded.run, project.id);
    }
  }

  for (let round = 0; round < 4; round++) {
    const usingReviewedPlan = reviewed !== undefined;
    let plan = reviewed;
    reviewed = undefined;
    if (!plan) {
      const planned = await registry.get('hv_plan')!.execute({ project: project.id, env: environmentName });
      if (!planned.ok) return { status: 'blocked', message: `Planning the ${stage} of ${environmentName} failed: ${planned.error?.message ?? 'unknown error'}` };
      plan = planned.data as SourcePlan;
    }
    if (new SpecStore().get(project)?.revision !== revision) return { status: 'blocked', message: `The cutover configuration changed while planning the ${stage}. Review the current cutover again.` };
    if (plan.blocked?.length) return { status: 'blocked', message: `The ${stage} of ${environmentName} is blocked: ${JSON.stringify(plan.blocked).slice(0, 500)}` };
    const changes = plan.actions.filter((action) => action.type !== 'noop');
    if (!changes.length) return 'done';
    // Command output omits action metadata; pause and traffic actions are identified by their maintenance ids.
    const unrelated = changes.filter((action) => !action.id.startsWith(`maintenance:${environmentName}:`)
      && !Object.values(MAINTENANCE_OPERATIONS).includes(String(action.metadata?.operation) as never));
    if (unrelated.length) {
      return { status: 'blocked', message: `${environmentName} has other pending changes (${unrelated.map((action) => action.id).join(', ')}). Apply or undo them first; the cutover changes only the pause and the traffic route.` };
    }
    const required = changes.filter((action) => action.requiresConfirm || action.billable || action.dataBearing).map((action) => action.id);
    const exactApproval = usingReviewedPlan && JSON.stringify([...(confirmActions ?? [])].sort()) === JSON.stringify([...required].sort());
    if (required.length && !exactApproval) {
      return { status: 'needs_confirmation', planId: plan.planId, confirmActions: required, changes: changes.map((action) => ({ id: action.id, change: action.reason ?? action.type })), estimatedMonthlyCost: [] };
    }
    const applied = await registry.get('hv_apply')!.execute({ project: project.id, planId: plan.planId, ...(required.length ? { confirmActions: required } : {}) });
    const result = applied.data as { applied?: boolean; error?: string; receipts?: ActionReceipt[] } | undefined;
    if (!applied.ok || !result?.applied) {
      const failed = result?.receipts?.find(receipt => receipt.status === 'blocked' || receipt.status === 'failed');
      const reason = applied.error?.message ?? result?.error ?? failed?.error ?? failed?.message ?? 'Inspect the apply run for details.';
      return { status: 'blocked', message: `The ${stage} of ${environmentName} did not complete. ${reason} Check hv_status before continuing the cutover.` };
    }
  }
  return { status: 'pending', message: `The ${stage} of ${environmentName} is still settling. Run hv_migrate with cutover=true again.`, receipts: [] };
}

/**
 * The final move. The source shows its maintenance page and its workloads are
 * suspended, so nothing writes while the data is copied again and verified;
 * then its existing domain forwards to the target. The source's resources and
 * DNS stay in place. Recovery after target writes needs the newer data.
 */
async function cutoverEnvironment(ctx: CommandContext, params: MigrationRunParams, lease: MigrationTargetLease, needsSourceValue: boolean,
  sourcePlanApproval: boolean, resources: (web: string) => string | undefined): Promise<MigrateResult> {
  const store = new SpecStore();
  const { spec, revision } = store.getForInspection(params.project)!;
  const source = spec.environments[params.from]!;
  const target = spec.environments[params.to]!;
  const web = source.domainTarget?.environment === params.to ? source.domainTarget.service : desiredDomainServiceName(target);
  const environment = (name: string) => ctx.repos.environments.findByProjectAndName(params.project.id, name)!;
  const initialDestination = environment(params.to);
  const readiness = await migrationCutoverReadiness(params.project, environment(params.from), source, initialDestination, target, web);
  if (store.getForInspection(params.project)?.revision !== revision) return { status: 'blocked', message: 'The cutover configuration changed during the source check. Review the current cutover again.' };
  const { domain } = readiness;
  const forwarding = forwardedCutover(readiness, initialDestination);
  if (forwarding) return forwarding;
  if (readiness.problems.length || !domain || !web) return { status: 'blocked', message: readiness.problems.join(' ') };
  // Settings that name the target's own public URL move to the source domain, which visitors keep using.
  const sourceOrigin = `https://${domain}`;
  const settings = Object.entries(target.envVars ?? {});
  let targetOrigin = target.domain ? `https://${target.domain.trim()}` : undefined;
  // Without a declared target hostname, the source identifies which settings name the app itself.
  const candidates = targetOrigin ? settings : settings.filter(([key, value]) =>
    source.envVars?.[key]?.replace(/\/$/, '') === sourceOrigin && value.replace(/\/$/, '') !== sourceOrigin
    && /^https:\/\/[^/?#@]+\/?$/.test(value));
  if (!targetOrigin && candidates.length) {
    const origin = await observeDomainTarget({ project: params.project, environment: environment(params.from),
      environmentSpec: { ...source, domainTarget: { environment: params.to, service: web } } });
    if (origin.state !== 'ready' || !origin.target) return { status: 'blocked',
      message: `The target service address for ${candidates.map(([key]) => key).join(', ')} could not be verified. ${origin.reason ?? 'Check the target and review the cutover again.'}` };
    if (store.getForInspection(params.project)?.revision !== revision) return { status: 'blocked', message: 'The cutover settings changed while verifying the target address. Review the current cutover again.' };
    targetOrigin = origin.target.origin;
  }
  const retarget = Object.fromEntries(candidates.filter(([, value]) => value.replace(/\/$/, '') === targetOrigin)
    .map(([key]) => [key, sourceOrigin]));
  if (target.deploy?.promoteFrom && Object.keys(retarget).length) {
    return { status: 'blocked', message: `Set ${Object.keys(retarget).join(', ')} on ${params.to} to ${sourceOrigin} before the cutover, apply those settings, and promote the verified release from ${target.deploy.promoteFrom}. Changing the target settings requires a new promotion. Review the cutover again when that release is running.` };
  }
  const routed = source.domainTarget?.environment === params.to && source.maintenance?.page === 'off';
  const moveTraffic = async (): Promise<MigrateResult> => {
    const routeRevision = routed ? revision : store.merge(params.project, { environments: { [params.from]: {
      domainTarget: { environment: params.to, service: web }, maintenance: { enabled: true, mode: 'application', page: 'off' },
    } } }).revision;
    const moved = await applySourceStage(ctx, params.project, params.from, routed ? params.confirmActions : undefined,
      'traffic move', routeRevision, routed ? params.planId : undefined);
    if (moved !== 'done') return moved;
    const latest = store.getForInspection(params.project)!.spec;
    const destinationNow = environment(params.to);
    const observed = await migrationCutoverReadiness(params.project, environment(params.from), latest.environments[params.from]!,
      destinationNow, latest.environments[params.to]!, web);
    const forwarded = observed.domain === domain && forwardedCutover(observed, destinationNow, true);
    return forwarded || { status: 'pending', receipts: [],
      message: `Forwarding ${domain} to ${params.to} has not been verified. Keep the source paused and check the current route before another move. ${observed.problems.join(' ')}`.trim() };
  };
  const saved = currentCutoverCopy(environment(params.from), initialDestination, domain, web, readiness.pauseFingerprint);
  const selectedResources = resources(web);
  if (!selectedResources) return { status: 'blocked', message: 'The selected source or target resources changed. Review the current migration before continuing.' };
  const sameResources = saved && (!saved.continuation || saved.continuation.resources === selectedResources);
  // The final refresh replaces the destination's database and files. Messages accepted
  // directly by the target are target writes even while its public web route is on Railway.
  const mailDuringCopy = (current: typeof readiness) => !sameResources && !routed && needsSourceValue && current.inbound?.state === 'target'
    ? { status: 'blocked' as const, message: `SendGrid already sends @${current.inbound.hostname} to ${params.to}. The final copy can erase writes from those messages. Preserve messages already received and arrange for incoming mail to wait during the copy before retrying.` } : undefined;
  const activeMail = mailDuringCopy(readiness);
  if (activeMail) return activeMail;
  if (sameResources && saved.continuation?.next !== 'release') {
    if (params.confirmCutover || (routed && sourcePlanApproval)) return moveTraffic();
    return reviewCutover(params.from, params.to, domain, web, readiness.inbound);
  }
  if (routed) return { status: 'blocked', message: `Traffic to ${params.to} needs a verified final copy made during the current source pause. Keep the source paused. Reconcile any writes accepted on the target before reviewing a new final copy under the maintenance page.` };
  const changedCopy = !sameResources && (initialDestination.platformBindings.engine as EngineBinding | undefined)?.migration?.finalCopy;
  const replacement = 'The pause or the resources selected for the final copy changed. Review the new cutover and include refreshData=true when approving the replacement copy.';
  if (changedCopy && params.confirmCutover && !params.refreshData) return { status: 'blocked', message: replacement };
  if (sameResources && !params.confirmCutover) return reviewCutover(params.from, params.to, domain, web, readiness.inbound,
    [`Keep ${params.from} paused and finish the release on ${params.to}. Its final copy has already matched.`]);
  if (!params.confirmCutover) return reviewCutover(params.from, params.to, domain, web, readiness.inbound, [
    ...(changedCopy ? [replacement] : []),
    readiness.pauseFingerprint ? `Keep ${params.from} paused behind its maintenance page while making the final copy.`
      : `Pause ${params.from} so ${domain} shows a maintenance page (HTTP 503) and its web and worker services are suspended. Let running jobs and uploads finish first.`,
    ...(needsSourceValue ? [`Copy the selected database and files from ${params.from} to ${params.to} again, replacing the earlier copy, and verify their contents. ${TRANSFER_SECRET_NOTICE}`] : []),
    ...(Object.keys(retarget).length ? [`Set ${Object.keys(retarget).join(', ')} on ${params.to} to ${sourceOrigin}, so links and logins use ${domain}.`] : []),
  ]);
  // 1. Pause the source so nothing writes during the final copy.
  let pausedReadiness = readiness;
  if (!readiness.pauseFingerprint) {
    // Verify target Google Cloud credentials are valid BEFORE pausing the live source.
    if (target.hosting.provider === 'cloudrun') {
      const targetContext = await resolveEngineContext(ctx, params.project, spec, params.to);
      if ('blocked' in targetContext) return { status: 'blocked', message: targetContext.blocked };
      if (typeof targetContext.adapter?.engineAccessToken === 'function') {
        try {
          await targetContext.adapter.engineAccessToken();
        } catch (error) {
          return {
            status: 'blocked',
            message: `Verify Google Cloud sign-in before pausing ${params.from}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        if (store.getForInspection(params.project)?.revision !== revision) {
          return { status: 'blocked', message: 'The cutover configuration changed while verifying Google Cloud sign-in. Review the current cutover again.' };
        }
      }
    }
    const pauseRevision = source.maintenance?.enabled && source.maintenance.mode === 'application' ? revision
      : store.merge(params.project, { environments: { [params.from]: { maintenance: { enabled: true, mode: 'application', page: 'active' } } } }).revision;
    const paused = await applySourceStage(ctx, params.project, params.from, params.confirmActions, 'pause', pauseRevision, params.planId);
    if (paused !== 'done') return paused;
    const { spec: pausedSpec, revision: pausedRevision } = store.getForInspection(params.project)!;
    pausedReadiness = await migrationCutoverReadiness(params.project, environment(params.from), pausedSpec.environments[params.from]!,
      environment(params.to), pausedSpec.environments[params.to]!, web);
    if (store.getForInspection(params.project)?.revision !== pausedRevision) return { status: 'blocked', message: 'The cutover configuration changed during the pause check. Review the current cutover again.' };
    const forwardedWhilePausing = forwardedCutover(pausedReadiness, environment(params.to));
    if (forwardedWhilePausing) return forwardedWhilePausing;
  }
  if (pausedReadiness.problems.length || !pausedReadiness.pauseFingerprint) return {
    status: 'blocked', message: [`The final copy requires a verified pause for ${domain} and every source workload.`, ...pausedReadiness.problems].join(' '),
  };
  const changedMail = mailDuringCopy(pausedReadiness);
  if (changedMail) return changedMail;
  // 2. Point the target at the source domain (released with the copy), copy again and prove it matches.
  if (Object.keys(retarget).length) store.merge(params.project, { environments: { [params.to]: { envVars: retarget } } });
  const fingerprint = pausedReadiness.pauseFingerprint;
  const check = async (): Promise<MigrateResult | undefined> => {
    const current = store.getForInspection(params.project)!;
    const currentSource = current.spec.environments[params.from];
    const currentTarget = current.spec.environments[params.to];
    if (!currentSource || !currentTarget || currentSource.domain !== domain || desiredDomainServiceName(currentTarget) !== web)
      return { status: 'blocked', message: 'The cutover domain or target service changed. Review the current cutover again.' };
    const destination = environment(params.to);
    const latest = await migrationCutoverReadiness(params.project, environment(params.from), currentSource, destination, currentTarget, web);
    const moved = forwardedCutover(latest, destination);
    if (moved) return moved;
    if (latest.problems.length) return { status: 'blocked', message: latest.problems.join(' ') };
    if (latest.pauseFingerprint !== fingerprint || store.getForInspection(params.project)?.revision !== current.revision)
      return { status: 'blocked', message: 'The source pause or cutover configuration changed. Review the current cutover again.' };
  };
  const copied = await runMigration(ctx, { ...params, ...(sourcePlanApproval ? { planId: undefined, confirmActions: undefined } : {}),
    cutover: false, confirmCutover: false, copyData: true, refreshData: !sameResources }, lease, undefined,
    { domain, web, fingerprint, resources: selectedResources, check });
  if (copied.status !== 'migrated') return copied;
  const changed = await check();
  if (changed) return changed;
  const destination = environment(params.to);
  const receipt = verifiedFinalCopy(environment(params.from), destination, domain, web, fingerprint);
  if (!receipt || receipt.continuation?.resources !== resources(web)) return { status: 'blocked', message: 'The final copy or source pause changed before traffic moved. Keep the source paused and verify the current copy.' };
  const observed = await moveTraffic();
  return observed.status === 'cut_over' && copied.database ? { ...observed, database: copied.database } : observed;
}

/**
 * Read-only comparison of a migrated copy with its source. Nothing is copied
 * or changed: each side reports per-table row counts and content checksums
 * from where its data lives, and file stores are compared object by object.
 * A target app that has been used since the copy differs by design.
 */
async function verifyMigratedCopy(params: {
  transfer: TransferContext; project: Project; from: string; to: string; sourceEnvironment: Environment;
  buckets: NonNullable<Awaited<ReturnType<typeof prepareMigrationBuckets>>['prepared']>;
  includeDatabase: boolean; database?: GcpDatabaseLocation; copiedAt?: string;
  /** The new database's PostgreSQL version. The check reads both databases with its tools: it is the same as the source or newer. */
  targetMajor: number;
}): Promise<MigrateResult> {
  const { transfer } = params;
  let database: Extract<MigrateResult, { status: 'verified' | 'differs' }>['database'];
  if (params.includeDatabase) {
    const target = await transferDatabaseTarget(transfer, params.to, params.database);
    if (!target) return { status: 'blocked', message: 'The target database is not ready.' };
    const access = await acquireManagedDatabaseAccess(params.project, params.sourceEnvironment);
    if (!access.ok) return { status: 'blocked', message: `Could not open the source database: ${access.error}` };
    let checked: DatabaseTransferResult;
    try {
      checked = await access.lease.withConnection((sourceUrl) => runTransferJob<DatabaseTransferResult>(transfer, {
        purpose: 'database', image: postgresToolsImage(params.targetMajor), script: databaseManifestScript(), env: {}, sourceSecrets: { SOURCE_DATABASE_URL: sourceUrl },
        ...target, timeoutSeconds: 1800,
      }));
    } finally {
      await access.lease.release().catch(() => undefined);
    }
    if (!checked.ok) return { status: 'blocked', message: checked.error ?? 'Comparing the databases failed.' };
    database = compareDatabase(checked.source, checked.target);
  }
  const storage: Extract<MigrateResult, { status: 'verified' | 'differs' }>['storage'] = [];
  for (const bucket of params.buckets) {
    const result = await runTransferJob<StorageTransferResult>(transfer, {
      purpose: 'storage', image: 'rclone/rclone:1.68.2', script: storageCheckScript(),
      env: bucket.env, sourceSecrets: bucket.sourceSecrets, timeoutSeconds: 1800,
    });
    const checked = compareMigrationBucket(bucket.name, result);
    if (checked.blocked !== undefined) return { status: 'blocked', message: checked.blocked };
    storage.push(checked);
  }
  const same = (database?.match ?? true) && storage.every((entry) => entry.match);
  return {
    status: same ? 'verified' : 'differs', target: params.to, ...(database ? { database } : {}), storage,
    ...(params.copiedAt ? { dataCopiedAt: params.copiedAt } : {}),
    message: same
      ? `${params.to} holds the same data as ${params.from}: every table has the same rows and content checksum, and every file matches.`
      : `${params.to} differs from ${params.from}. Writes to either environment since the copy${params.copiedAt ? ` at ${params.copiedAt}` : ''} can account for these differences.`,
  };
}

async function transferDatabaseTarget(transfer: TransferContext, to: string, database?: GcpDatabaseLocation) {
  if (!database) return;
  const secretId = engineSecretId(to, ENGINE_DATABASE_URL_KEY);
  const secret = await observeSecret(await transfer.token(), transfer.gcpProjectId, secretId);
  if (secret.state === 'present' && secret.value.latestVersion) return {
    secretRefs: { DATABASE_URL: { secretId, version: secret.value.latestVersion } },
    cloudSqlConnectionName: gcpDatabaseConnectionName(database, transfer.region),
  };
}

function compareDatabase(source?: DatabaseManifest, target?: DatabaseManifest) {
  return { tables: Object.keys(source?.tables ?? {}).length, rows: source?.totalRows ?? '0', ...manifestsMatch(source, target) };
}

function checkedCopy(source?: DatabaseManifest, target?: DatabaseManifest, restoreWarnings = 0) {
  const data = { ...compareDatabase(source, target), restoreWarnings };
  return data.match ? data : { blocked: `The copied database does not match the source: ${data.differences.slice(0, 5).join('; ')}`, details: data };
}

/** Inspect the PostgreSQL major through the source's managed database connection. */
async function sourceDatabaseMajor(project: Project, sourceEnvironment: Environment): Promise<{ major: number } | { blocked: string }> {
  const access = await acquireManagedDatabaseAccess(project, sourceEnvironment);
  if (!access.ok) return { blocked: `Could not open the source database: ${access.error}` };
  try {
    const summary = await summarizeDatabaseAccess(access.lease);
    return { major: Math.floor(Number(summary.version) / 10000) };
  } finally {
    await access.lease.release().catch(() => undefined);
  }
}

async function summarizeDatabaseAccess(lease: DatabaseAccessLease): Promise<{ tables: number; rows: string; version: string }> {
  if (!lease.query) return lease.withConnection(summarizeDatabase);
  const result = await lease.query("SELECT current_setting('server_version_num') AS version, count(*)::text AS tables, COALESCE(sum(n_live_tup), 0)::text AS rows FROM pg_stat_user_tables", [], { readOnly: true });
  const row = result.rows?.[0];
  if (!result.success || !row || !/^\d+$/.test(String(row.version)) || !/^\d+$/.test(String(row.tables)) || !/^\d+$/.test(String(row.rows))) throw new Error('The source database summary could not be verified.');
  return { tables: Number(row.tables), rows: String(row.rows), version: String(row.version) };
}

async function summarizeDatabase(url: string): Promise<{ tables: number; rows: string; version: string }> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 30_000, ssl: /sslmode=disable/.test(url) ? undefined : { rejectUnauthorized: false } });
  await client.connect();
  try {
    const version = (await client.query<{ v: string }>('SHOW server_version_num')).rows[0]?.v ?? '0';
    const { rows } = await client.query<{ tables: string; rows: string }>(`SELECT count(*)::text AS tables, COALESCE(sum(n_live_tup), 0)::text AS rows FROM pg_stat_user_tables`);
    return { tables: Number(rows[0]?.tables ?? 0), rows: rows[0]?.rows ?? '0', version };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** What a newer PostgreSQL version on one environment means for the app's others: said before the setup is saved. */
export function databaseVersionConsequence(spec: ProjectSpec, target: string, version: number, shared: boolean): string {
  const own = spec.environments[target]!;
  const sharing = Object.entries(spec.environments).filter(([name, environment]) => name !== target && environment.hosting.provider === 'cloudrun' && environment.database?.provider === 'cloudsql'
    && environment.database.placement === 'app' && !environment.database.hostEnvironment
    && (environment.hosting.gcpProjectId ?? '') === (own.hosting.gcpProjectId ?? '') && (environment.hosting.region ?? 'us-central1') === (own.hosting.region ?? 'us-central1')).map(([name]) => name);
  if (shared) {
    return ` Its database is on the app's shared database server, so the whole server is upgraded in place${sharing.length ? ` and ${sharing.join(', ')} ${sharing.length === 1 ? 'moves' : 'move'} to PostgreSQL ${version} with it` : ''}, unless it already runs that version. The next plan shows that step for confirmation; nothing is upgraded by saving this.`;
  }
  return sharing.length ? ` Warning: ${target} has a database server of its own, so it can run a different PostgreSQL version from ${sharing.join(', ')} on the app's shared server, and they would no longer test the same database. Put ${target} on the shared server instead ("placement": "app") to keep one version.` : '';
}
