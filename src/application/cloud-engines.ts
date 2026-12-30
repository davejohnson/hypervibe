import { isDeepStrictEqual } from 'node:util';
import type { FailureDiagnostic } from '../domain/errors/failure-diagnostic.js';
import type { DailyBucketArchive } from '../domain/services/daily-bucket-backup.service.js';
import type { writeEngineCiWorkflow } from './engine-ci-workflow.js';
import { awsCostReview, azureCostReview, gcpCostReview, type EnvironmentCostReview } from './environment-costs.js';
import type { SpendPlanResult, SpendApplyParams, executeSpendPlan } from './spend-plan.js';
import type { SpendReview } from '../domain/plan/billing-read.contract.js';
import type { SpendContext } from './environment-spend.js';
import type { BillingReport } from '../domain/services/billing-report.js';
import type { EngineCiBinding } from '../domain/spec/engine-ci-binding.js';
import type { EngineCiReleaseTarget, GitHubOidcContext } from '../domain/ports/engine-ci.port.js';
import type { EngineRollbackParams, PreparedRollback } from './engine-rollback.js';
import type { StatelessRestoreInput } from './stateless-rollback.js';
import type { ActionResult, ConvergeResult, PlanRunDocument } from '../domain/plan/converge.executor.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { savedEngineTarget } from '../domain/plan/saved-engine-target.js';
import type { DnsSpec } from '../domain/spec/dns.schema.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { gcpProjectSelection } from '../domain/spec/gcp-environment-defaults.js';
import { awsAppDatabaseMembers } from '../domain/spec/database-defaults.js';
import type { CommandContext } from './context.js';
import type { EngineSecretStore, SecretStoreBlocked } from './engine-secrets.js';
import type { DomainReadiness, EngineReleaseResult, InfrastructurePlanResult } from './infrastructure-engine.js';

export interface EnginePlanParams { project: Project; spec: ProjectSpec; specRevision: number; environmentName: string }
export interface EngineApplyParams { project: Project; spec: ProjectSpec; specRevision: number; planId: string; confirmActions: string[] }
export interface ReviewedEngineApply extends EngineApplyParams { document: PlanRunDocument }
export interface EngineReleaseParams {
  project: Project; spec: ProjectSpec; environmentName: string; specRevision: number;
  services?: string[]; revision?: string; sourceDirectory?: string;
  resumeRunId?: string;
  cutoverReleaseId?: string;
  /** Immutable application commit verified at the production command boundary. */
  reviewedCommit?: string;
}
export type EnginePlanOutcome = InfrastructurePlanResult | {
  blocked: string[];
  diagnostics?: FailureDiagnostic[];
  missingOutsideKeys?: string[];
  suggestedDns?: DnsSpec;
  suggestedDnsHostname?: string;
  suggestedDnsEntries?: Array<{ hostname: string; dns: DnsSpec }>;
};
export type EngineApplyOutcome = { kind: 'executed'; envName: string; result: ConvergeResult; warnings?: string[]; customDomains?: DomainReadiness[] }
  | { kind: 'blocked'; reason: string; provider?: string };
export type EngineReleaseOutcome =
  | { results: EngineReleaseResult[]; applyRunId: string; source?: { kind: string; revision: string; commitSha?: string; uncommittedChangesExcluded?: boolean } }
  | { blocked: string };

/**
 * One step of a cloud's guided connection. The interface shows `result` as it is;
 * anything other than connected, invalid or failed asks the person something and
 * is called again with their answer in `input`.
 */
export interface EngineConnectStep {
  status: 'waiting' | 'needs_choice' | 'needs_approval' | 'connected' | 'invalid' | 'failed';
  result: Record<string, unknown>;
  /** For the agent: what to show and how to call again. */
  hint?: string;
  /** For the agent: the one thing to ask the person. */
  ask?: string;
  /** Commands that follow a finished connection. */
  next?: string[];
  /** Why the step is invalid or failed. */
  message?: string;
}

/**
 * One cloud's implementation of the managed OpenTofu lifecycle. Generic code
 * selects an engine here and calls it; it does not branch on a cloud's name.
 * A capability a cloud lacks is an absent optional method, never a silent no-op.
 */
export interface EngineProjectRemoval {
  success: boolean;
  mode: 'preview' | 'confirm';
  /** `blocked`: nothing was deleted. `pending`: a deletion was sent and its outcome is not confirmed. */
  status?: 'blocked' | 'pending';
  error?: string;
  [detail: string]: unknown;
}

export interface CloudEngine {
  id: 'gcp' | 'aws' | 'azure';
  /** `hosting.provider` value this engine serves. */
  hostingProvider: string;
  /** Other environments whose saved identities select the target of an otherwise independent operation. */
  bindingDependencies?(spec: ProjectSpec, name: string, records: ReadonlyMap<string, Record<string, unknown>>): string[];
  /**
   * What hv_migrate can move into this cloud: 'full' copies runtime settings and
   * data; 'settings' copies runtime settings only. Absent: not built yet.
   */
  migration?: 'full' | 'settings';
  prepareRollback(ctx: CommandContext, params: EngineRollbackParams): Promise<PreparedRollback | { blocked: string }>;
  /** Reapply an earlier immutable web release and verify the serving target. */
  statelessRestore?: {
    currentImage(environment: Environment, spec: EnvironmentSpec, service: string): string | undefined;
    pendingImage?(environment: Environment): string | undefined;
    restore(ctx: CommandContext, input: StatelessRestoreInput): Promise<ActionResult>;
  };
  /** OIDC-authenticated, exact-bound image-only release; never provisions infrastructure. */
  ciRelease?(binding: EngineCiBinding, context: GitHubOidcContext, spec: ProjectSpec): Promise<EngineCiReleaseTarget>;
  /**
   * Guided one-time access setup: sign in, preview the exact access Hypervibe will
   * create, and create it once approved. `input` carries the person's answers.
   */
  connect?(params: { project: Project; spec?: ProjectSpec; input: Record<string, unknown> }): Promise<EngineConnectStep>;
  costReview(environment: EnvironmentSpec, environmentName: string, spec?: ProjectSpec): EnvironmentCostReview;
  planSpend?(ctx: CommandContext, params: EnginePlanParams): Promise<SpendPlanResult>;
  planDatabaseImport?: typeof import('./gcp-database-import.js').planDatabaseImport;
  applyDatabaseImport?: typeof import('./gcp-database-import.js').applyDatabaseImport;
  applySpend?(ctx: CommandContext, params: SpendApplyParams, review: SpendReview): ReturnType<typeof executeSpendPlan>;
  readSpend?(context: SpendContext): Promise<BillingReport>;
  /** Current state of the environment's cloud alarms, read on demand. */
  readAlarms?(context: SpendContext): Promise<import('../domain/services/alarm-report.js').AlarmReport>;
  /** Recent CPU, memory, traffic, database and storage metrics, read on demand. */
  readMetrics?(context: SpendContext): Promise<import('../domain/services/runtime-metrics.js').EnvironmentMetricsReport>;
  projectManagement: import('./project-management-state.js').PrepareProjectState;
  plan(ctx: CommandContext, params: EnginePlanParams): Promise<EnginePlanOutcome>;
  observeDomain?(ctx: CommandContext, params: EnginePlanParams, domain: string): Promise<import('./cloud-domain.js').CloudDomainObservation>;
  planBucketBackups(ctx: CommandContext, params: EnginePlanParams): Promise<EnginePlanOutcome>;
  applyBucketBackups(ctx: CommandContext, params: EngineApplyParams): Promise<EngineApplyOutcome>;
  openBucketArchive?(ctx: CommandContext, project: Project, environment: Environment, spec: EnvironmentSpec, storageName: string): Promise<DailyBucketArchive | undefined>;
  observeBucketBackup?(project: Project, environment: Environment, spec: EnvironmentSpec, storageName: string): Promise<
    { source: string; archive: string; latestAt: string; startedAt?: string; archiveLocation?: string; recoveryPoints?: Array<{ date: string; manifestKey: string }> } | undefined>;
  /** Removes the app's shared database server, which belongs to no single environment, as a reviewed plan of its own. */
  planSharedDatabaseRemoval?(ctx: CommandContext, params: { project: Project; specRevision: number; environmentName?: string }): Promise<InfrastructurePlanResult | { blocked: string[]; diagnostics?: FailureDiagnostic[] }>;
  /** Removes a whole environment as one reviewed plan. */
  planTeardown?(ctx: CommandContext, params: EnginePlanParams & { deleteFinalSnapshot?: boolean }): Promise<InfrastructurePlanResult | { blocked: string[]; diagnostics?: FailureDiagnostic[] }>;
  /**
   * Removes what Hypervibe's own setup created in the cloud, once nothing depends on it: the whole
   * project on Google, Hypervibe's account access on AWS. A preview until called again with that
   * preview's id and `confirm`. `cloudProjectId` is the Google project id or the AWS account id.
   */
  removeProject?(params: { project: Project; cloudProjectId: string; previewId?: string; confirm?: boolean }): Promise<EngineProjectRemoval>;
  /** How a command reaches `removeProject`: which input names the target, and the words for it. */
  projectRemoval?: {
    idInput: 'gcpProjectId' | 'awsAccountId' | 'azureSubscriptionId';
    /** The preview finds the target after sign-in, so the id is given only to confirm. */
    idFromPreview?: true;
    /** Removal signs in with the administrator's default Google credentials, so the command must say so. */
    adminAuth?: 'default';
    /** One sentence listing the fields the command takes. */
    usage: string;
    /** What the agent shows and asks the person before confirming. */
    ask: (cloudProjectId: string, projectName: string) => string;
    /** Used when a failed removal gives no reason. */
    failure: string;
  };
  apply(ctx: CommandContext, params: ReviewedEngineApply): Promise<EngineApplyOutcome>;
  release(ctx: CommandContext, params: EngineReleaseParams): Promise<EngineReleaseOutcome>;
  /** Generates a repository workflow only after the exact applied CI binding exists. */
  ciWorkflow?(repositoryRoot: string, binding: unknown): Promise<ReturnType<typeof writeEngineCiWorkflow>>;
  secretStore(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string): Promise<EngineSecretStore | SecretStoreBlocked>;
}

// Engine modules load on first use: they import shared code from each other's
// neighbours, and most commands touch one cloud.
const gcp: CloudEngine = {
  prepareRollback: async (ctx, params) => (await import('./infrastructure-engine.js')).prepareGcpRollback(ctx, params),
  costReview: gcpCostReview,
  id: 'gcp', hostingProvider: 'cloudrun', migration: 'full',
  bindingDependencies(spec, name, records) {
    const source = spec.environments[name]?.database?.hostEnvironment ?? gcpProjectSelection(spec, name, key => records.get(key)).source;
    return source ? [source] : [];
  },
  readSpend: async context => (await import('./gcp-spend.js')).gcpSpend(context),
  readAlarms: async context => (await import('./environment-spend.js')).gcpAlarms(context),
  readMetrics: async context => (await import('./environment-metrics.js')).gcpMetrics(context),
  planSpend: async (ctx, params) => (await import('./gcp-spend.js')).planGcpSpend(ctx, params),
  planDatabaseImport: async (...args) => (await import('./gcp-database-import.js')).planDatabaseImport(...args),
  applyDatabaseImport: async (...args) => (await import('./gcp-database-import.js')).applyDatabaseImport(...args),
  applySpend: async (ctx, params, review) => {
    if (review.operation !== 'gcpBillingExportRead') throw new Error('The billing review belongs to a different provider.');
    return (await import('./gcp-spend.js')).applyGcpSpend(ctx, params, review);
  },
  openBucketArchive: async (...params) => (await import('./gcp-bucket-backups.js')).openGcpBucketArchive(...params),
  planBucketBackups: async (ctx, params) => (await import('./gcp-bucket-backups.js')).planGcpBucketBackups(ctx, params),
  applyBucketBackups: async (ctx, params) => (await import('./gcp-bucket-backups.js')).applyGcpBucketBackups(ctx, params),
  observeBucketBackup: async (...params) => (await import('./gcp-bucket-backups.js')).observeGcpBucketBackups(...params),
  projectManagement: async (...args) => (await import('./gcp-project-management.js')).prepareGoogleProjectState(...args),
  plan: async (ctx, params) => (await import('./infrastructure-engine.js')).planGcpInfrastructureEngine(ctx, params),
  planTeardown: async (ctx, params) => (await import('./infrastructure-engine.js')).planGcpTeardown(ctx, params),
  planSharedDatabaseRemoval: async (ctx, params) => (await import('./gcp-shared-database-removal.js')).planGcpSharedDatabaseRemoval(ctx, params),
  removeProject: async ({ project, cloudProjectId, previewId, confirm }) => ({ ...await (await import('./gcp-project-removal.js')).runGcpProjectRemoval({ project, gcpProjectId: cloudProjectId, previewId, confirm }) }),
  projectRemoval: {
    idInput: 'gcpProjectId', adminAuth: 'default', failure: 'The Google project was not removed.',
    usage: 'action="remove-project" takes provider="cloudrun", project, the exact gcpProjectId and adminAuth="default"; add previewId and confirm=true only after reviewing its preview.',
    ask: (id) => `Show the user this preview for Google project ${id}: what was checked, what was not checked and every warning. Ask whether to delete the whole Google project. Confirm only after they say yes to deleting this exact project.`,
  },
  apply: async (ctx, params) => (await import('./infrastructure-engine.js')).applyGcpInfrastructureEngine(ctx, params),
  release: async (ctx, params) => (await import('./infrastructure-engine.js')).releaseGcpEngineServices(ctx, params),
  secretStore: async (ctx, project, spec, environmentName) => (await import('./infrastructure-engine.js')).gcpSecretStore(ctx, project, spec, environmentName),
};

const aws: CloudEngine = {
  prepareRollback: async (ctx, params) => (await import('./infrastructure-engine-aws-release.js')).prepareAwsRollback(ctx, params),
  costReview: awsCostReview,
  id: 'aws', hostingProvider: 'aws', migration: 'settings',
  bindingDependencies(spec, name, records) {
    const members = awsAppDatabaseMembers(spec, records);
    return members.includes(name) ? members : [];
  },
  statelessRestore: {
    currentImage: (environment, spec, service) => {
      const binding = environment.platformBindings.aws as { imageUri?: string; webImageUri?: string } | undefined;
      return spec.services[service]?.startCommand ? binding?.webImageUri ?? binding?.imageUri : binding?.imageUri;
    },
    pendingImage: environment => (environment.platformBindings.aws as { pendingReleaseImage?: string } | undefined)?.pendingReleaseImage,
    restore: async (ctx, input) => (await import('./infrastructure-engine-aws-release.js')).restoreAwsStatelessImage(ctx, input),
  },
  openBucketArchive: async (...params) => (await import('./aws-azure-bucket-backups.js')).openAwsBucketArchive(...params),
  planBucketBackups: async (ctx, params) => (await import('./aws-azure-bucket-backups.js')).planAwsBucketBackups(ctx, params),
  applyBucketBackups: async (ctx, params) => (await import('./aws-azure-bucket-backups.js')).applyAwsBucketBackups(ctx, params),
  observeBucketBackup: async (...params) => (await import('./aws-azure-bucket-backups.js')).observeAwsAzureBucketBackups(...params),
  ciWorkflow: async (root, binding) => (await import('./engine-ci-workflow.js')).writeEngineCiWorkflow(root, binding),
  ciRelease: async (binding, context, spec) => (await import('../adapters/providers/aws/aws-ci-release.js')).createAwsCiReleaseTarget(binding, context, spec),
  projectManagement: async (...args) => (await import('./aws-project-management.js')).prepareAwsProjectState(...args),
  plan: async (ctx, params) => (await import('./infrastructure-engine-aws.js')).planAwsInfrastructureEngine(ctx, params),
  readSpend: async context => (await import('./environment-spend.js')).awsSpend(context),
  readAlarms: async context => (await import('./environment-spend.js')).awsAlarms(context),
  readMetrics: async context => (await import('./environment-metrics.js')).awsMetrics(context),
  planSpend: async (ctx, params) => (await import('./aws-spend.js')).planAwsSpend(ctx, params),
  applySpend: async (ctx, params, review) => {
    if (review.operation !== 'awsCostExplorerRead') throw new Error('The billing review belongs to a different provider.');
    return (await import('./aws-spend.js')).applyAwsSpend(ctx, params, review);
  },
  observeDomain: async (ctx, params, domain) => (await import('./aws-engine-domain.js')).observeAwsEngineDomain(ctx, params, domain),
  planTeardown: async (ctx, params) => (await import('./infrastructure-engine-aws.js')).planAwsTeardown(ctx, params),
  removeProject: async ({ project, cloudProjectId, previewId, confirm }) => ({ ...await (await import('./aws-setup-removal.js')).runAwsSetupRemoval({ project, awsAccountId: cloudProjectId, previewId, confirm }) }),
  projectRemoval: {
    idInput: 'awsAccountId', failure: 'Hypervibe\'s setup was not removed from the AWS account.',
    usage: 'action="remove-project" takes provider="aws", project and the exact awsAccountId; add previewId and confirm=true only after reviewing its preview.',
    ask: (id) => `Show the user this preview for AWS account ${id}: everything in willDelete, everything left alone or left behind with its link, and every warning. Ask whether to remove Hypervibe's setup from this AWS account. Confirm only after they say yes for this exact account.`,
  },
  apply: async (ctx, params) => (await import('./infrastructure-engine-aws.js')).applyAwsInfrastructureEngine(ctx, params),
  release: async (ctx, params) => (await import('./infrastructure-engine-aws-release.js')).releaseAwsEngineServices(ctx, params),
  secretStore: async (ctx, project, spec, environmentName) => (await import('./infrastructure-engine-aws.js')).awsSecretStore(ctx, project, environmentName, spec),
  connect: async (params) => (await import('./aws-connect.js')).connectAwsStep(params),
};

const azure: CloudEngine = {
  prepareRollback: async (ctx, params) => (await import('./infrastructure-engine-azure-release.js')).prepareAzureRollback(ctx, params),
  costReview: azureCostReview,
  id: 'azure', hostingProvider: 'azure',
  readSpend: async context => (await import('./environment-spend.js')).azureSpend(context),
  readAlarms: async context => (await import('./environment-spend.js')).azureAlarms(context),
  readMetrics: async context => (await import('./environment-metrics.js')).azureMetrics(context),
  openBucketArchive: async (...params) => (await import('./aws-azure-bucket-backups.js')).openAzureBucketArchive(...params),
  planBucketBackups: async (ctx, params) => (await import('./aws-azure-bucket-backups.js')).planAzureBucketBackups(ctx, params),
  applyBucketBackups: async (ctx, params) => (await import('./aws-azure-bucket-backups.js')).applyAzureBucketBackups(ctx, params),
  observeBucketBackup: async (...params) => (await import('./aws-azure-bucket-backups.js')).observeAwsAzureBucketBackups(...params),
  ciWorkflow: async (root, binding) => (await import('./engine-ci-workflow.js')).writeEngineCiWorkflow(root, binding),
  ciRelease: async (binding, context, spec) => (await import('../adapters/providers/azure/azure-ci-release.js')).createAzureCiReleaseTarget(binding, context, spec),
  projectManagement: async (...args) => (await import('./azure-project-management.js')).prepareAzureProjectState(...args),
  plan: async (ctx, params) => (await import('./infrastructure-engine-azure.js')).planAzureInfrastructureEngine(ctx, params),
  observeDomain: async (ctx, params, domain) => (await import('./infrastructure-engine-azure.js')).observeAzureEngineDomain(ctx, params, domain),
  planTeardown: async (ctx, params) => (await import('./infrastructure-engine-azure.js')).planAzureTeardown(ctx, params),
  apply: async (ctx, params) => (await import('./infrastructure-engine-azure.js')).applyAzureInfrastructureEngine(ctx, params),
  release: async (ctx, params) => (await import('./infrastructure-engine-azure-release.js')).releaseAzureEngineServices(ctx, params),
  secretStore: async (ctx, project, spec, environmentName) => (await import('./infrastructure-engine-azure.js')).azureSecretStore(ctx, project, spec, environmentName),
  connect: async (params) => (await import('./azure-connect.js')).connectAzureStep(params),
  // Azure has no project of its own to delete: this removes what one-time setup created. `cloudProjectId` is the subscription id, empty on a first preview.
  removeProject: async ({ project, cloudProjectId, previewId, confirm }) => ({ ...await (await import('./azure-setup-removal.js')).runAzureSetupRemoval({ project, subscriptionId: cloudProjectId, previewId, confirm }) }),
  projectRemoval: {
    idInput: 'azureSubscriptionId', idFromPreview: true, failure: 'Hypervibe\'s Azure setup was not removed.',
    usage: 'action="remove-project" with provider="azure" takes project only; to confirm, add the preview\'s subscriptionId as azureSubscriptionId, its previewId and confirm=true.',
    ask: (_id, name) => `Show the user this preview for ${name}: everything in willDelete, everything in willPurge (permanent), what is left behind and every warning. Ask whether to remove Hypervibe's Azure setup. Confirm only after they say yes to exactly this list.`,
  },
};

export const cloudEngines: readonly CloudEngine[] = [gcp, aws, azure];
export const gcpEngine = gcp;
export const awsEngine = aws;

/** The engine that manages an environment, or undefined when no engine does. */
export function cloudEngineFor(spec: ProjectSpec, environmentName: string): CloudEngine | undefined {
  const provider = spec.environments[environmentName]?.hosting.provider;
  return cloudEngines.find(engine => engine.hostingProvider === provider);
}

/** Only hosting plans depend on today's host. The executor validates the isolated service steps. */
export function cloudEngineForPlan(document: PlanRunDocument, spec: ProjectSpec, environment: Environment): CloudEngine | undefined {
  const action = document.actions[0];
  const review = document.engine as Record<string, unknown>;
  if (document.scope === 'project-engine-state') {
    // This isolated storage action carries the provider. A second target would contradict the review.
    if (Object.keys(review).some(key => key !== 'projectManagement')) return;
    const host = cloudEngineFor(spec, document.environmentName);
    return host?.id === action?.resource.provider ? host : undefined;
  }
  if (document.scope !== 'infrastructure-engine') return;
  const { cloudTarget: target, complete } = savedEngineTarget(review);
  if (!target || !complete) return;
  const cloud = cloudEngines.find(engine => engine.id === target.provider);
  if (!cloud) return;

  // An app-wide server only uses the environment to file its review.
  if (review.serverRemoval === true) {
    if (cloud.planSharedDatabaseRemoval && action?.resource.provider === cloud.id && !review.state) return cloud;
    return;
  }
  if (!isDeepStrictEqual(review.state, { provider: cloud.id, projectId: environment.projectId,
    environmentId: environment.id, partition: 'environment' })) return;

  const host = spec.environments[document.environmentName]?.hosting;
  if (target.provider === 'gcp' && ((host?.gcpProjectId && host.gcpProjectId !== target.projectId)
    || (host?.region && host.region !== review.region))) return;
  if (host?.provider === cloud.hostingProvider) return cloud;
  // The final AWS snapshot can outlive the environment declaration.
  if (!host && cloud === aws && review.teardown === true && document.actions.length === 1
    && action?.metadata?.operation === 'awsSnapshotDelete' && action.resource.provider === cloud.id) return cloud;
}

/** Plans removing the app's shared database server on the cloud that has one. */
export async function planSharedDatabaseRemoval(ctx: CommandContext, params: { project: Project; specRevision: number; environmentName?: string }): Promise<InfrastructurePlanResult | { blocked: string[]; diagnostics?: FailureDiagnostic[] }> {
  const engine = cloudEngines.find((candidate) => candidate.planSharedDatabaseRemoval);
  return engine?.planSharedDatabaseRemoval ? engine.planSharedDatabaseRemoval(ctx, params) : { blocked: ['No cloud has a shared database server to remove.'] };
}

/** The engine that can remove what this connection provider's setup created in the cloud. */
export function cloudEngineForProjectRemoval(provider: string): CloudEngine | undefined {
  return cloudEngines.find((engine) => engine.removeProject && engine.projectRemoval && engine.hostingProvider === provider);
}

/** The engine whose guided connection serves a connection provider name, if it has one. */
export function cloudEngineForConnection(provider: string): CloudEngine | undefined {
  return cloudEngines.find((engine) => engine.connect && engine.hostingProvider === provider);
}
