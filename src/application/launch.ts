import type { ReportCloudTarget } from '../domain/plan/plan-report.js';
import { googleHostingRegion, reviewRegions } from '../domain/services/scaling-availability.service.js';
import { hostingWorkloadTarget, type WorkloadAddress } from '../domain/ports/hosting.port.js';
import { infrastructurePlanCall } from './command-environment.js';
import type { SafeNextCall } from './results.js';
import { InvalidCloudRunCredentials } from '../adapters/providers/gcp/cloudrun.adapter.js';
import { RejectedCloudCredential } from '../domain/errors/rejected-cloud-credential.js';
import { verifyPublishedGcpWorkflows } from './gcp-ci-published-workflows.js';
import { approvalToken } from '../domain/plan/converge.executor.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { retainedEngineWorkflow, runnerNeedsLegacyHash } from './engine-ci-workflow.js';
import { releaseWorkflowRecord } from '../domain/spec/release-workflow-record.js';
import { monitorsEnvironment } from '../domain/spec/runtime-observation.js';
import { desiredDomainServiceName } from '../domain/services/domain-attach-policy.js';
import type { OrgPolicyPreflightReport } from '../domain/ports/org-policy.port.js';
import type { CostLine, EnvironmentCostReview } from './environment-costs.js';
/** True for a step whose engine apply ended without a known result for at least one of its resources. */
export function unknownEngineOutcome(receipt: { status: string; data?: unknown }): boolean {
  const outcomes = (receipt.data as { outcomes?: Record<string, string> } | undefined)?.outcomes;
  return receipt.status === 'pending' && !!outcomes && Object.values(outcomes).includes('unknown');
}

export { estimateMonthlyCost, estimateAwsMonthlyCost, estimateAzureMonthlyCost, type CostLine } from './environment-costs.js';
import { browserApprovedRunActions } from './browser-approved-run.js';
import { environmentDomains, environmentHttpsRoutes, sharedDatabaseSpecProblems } from '../domain/services/infrastructure-engine-selection.js';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { cloudRunHealthProbe } from '../domain/services/release-health.js';
import { getPluginConnectHandler } from '../plugin/registry.js';
import { createPluginConnectContext } from '../plugin/runtime-context.js';
import { environmentUsesCloudflare, missingCloudflarePluginMessage } from '../domain/plan/cloudflare-plugin.contract.js';
import { hasActiveCloudflareIntegration } from '../domain/registry/cloudflare-integration.registry.js';
import { missingSendGridPluginMessage, sendgridUsageReasonsForEnvironment } from '../domain/plan/sendgrid-plugin.contract.js';
import { hasActiveSendGridIntegration } from '../domain/registry/sendgrid-integration.registry.js';
import { environmentUsesStripe, missingStripePluginMessage } from '../domain/plan/stripe-plugin.contract.js';
import { hasActiveStripeIntegration } from '../domain/registry/stripe-integration.registry.js';
import { firstProviderSpecValidationFailure } from '../domain/services/provider-spec-validation.js';
import type { CommandContext } from './context.js';
import { buildTokenKey, collectOutsideKeys, type CollectResult } from './engine-secrets.js';
import { accessChangesForApproval, ownerAccessReview } from './owner-access-review.js';
import { isNetworkError } from '../utils/fetch-retry.js';
import type { Project } from '../domain/entities/project.entity.js';
import { effectiveBranchCiAutoDeploy, type ProjectSpec, type EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
import { ConvergeExecutor, type ActionReceipt } from '../domain/plan/converge.executor.js';
import { isConfirmedAuthorization } from '../domain/plan/setup-authorization.js';
import { resolveLaunchSetupAuthorization } from './setup-authorization.js';
import { runGcpBootstrap } from '../domain/services/gcp-bootstrap.service.js';
import { runCloudPrepare } from '../domain/services/cloud-prepare.execute.js';
import type { LocalConnectResult } from './local-connect-page.js';
import { publicEdgeStatus, type PublicEdgeStatus } from './domain-handoff.js';
import { domainHandoffBlocker } from '../domain/services/domain-handoff-guard.js';
import { projectStateCostEstimate } from './project-management-state.js';
import { syncMovedDomainRecord } from './moved-domain-record.js';
import type { DnsSpec } from '../domain/spec/dns.schema.js';
import { discoverDnsZone } from '../adapters/dns-observation/discover-zone.js';
import { DNS_CONNECTION_PROVIDERS, resolveDnsConnection } from '../adapters/dns-observation/connections.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import { applyDnsPlan } from './dns-hosting.js';
import { gcpCiReleaseScopes, gcpReleaseTrust, recordTransferredRelease, reviewedReleaseOwners } from './gcp-ci-release-scope.js';
import { matchesAppliedCiReleaseAccess, grantCiReleaseAccess, previewCiReleaseAccess, renderReleaseWorkflow, savedSecretScopeIdentities, writeReleaseWorkflow } from './infrastructure-engine-ci.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { isSignInWaitingError } from '../lib/operator-login.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { gcpRuntimeSecretScopeBlocker, needsGcpRuntime, prepareGcpEnvironmentRuntime } from './gcp-environment-runtime.js';
import { GCP_ARTIFACT_REPOSITORY } from '../adapters/providers/gcp/tofu/gcp-project.backend.js';
import { ensureGcpRuntimeObserver } from './gcp-runtime-observer.js';
import { connectAzure } from './azure-connect.js';
import { connectAws } from './aws-connect.js';
import { resolveAwsEngineContext } from './infrastructure-engine-aws.js';
import { resolveAzureConnection } from './infrastructure-engine-azure.js';
import { awsAccessCurrent } from '../adapters/providers/aws/aws-setup.client.js';
import { federatedAwsOutboundAudiences } from '../domain/services/workload-identity-federation.js';
import { azureCiSetupReady, azureMonitoringSetupReady } from '../adapters/providers/azure/azure-setup.client.js';
import { cloudDomainProblem } from './cloud-domain.js';
import { cloudEngineFor } from './cloud-engines.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import { parseEngineCiBinding } from '../domain/spec/engine-ci-binding.js';
import {
  environmentDeploymentContractHashForApply,
  legacyEnvironmentDeploymentContractHashForApply,
  matchesEnvironmentDeploymentContractHashForApply,
} from '../domain/services/deployment-contract.service.js';
import { generatedContainerDockerfile } from '../domain/services/generated-container.js';
import { gcpCredentialsMatchProject, gcpEnvironmentBindingConflict } from '../domain/services/gcp-environment-target.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { ProjectRuntime } from '../domain/spec/project-runtime.js';
import { gcpPreparationProjectId, declaredGcpBootstrapAddons, isCloudPreparedForBudgets, isCloudPreparedForRegion, isCloudPreparedForCache, isCloudPreparedForQueues, isCloudPreparedForQueueWorker, isCloudPreparedForStorage, isCloudPreparedForVertexAi, isCloudPreparedForWorkerWake } from '../domain/services/cloud-prepare.js';
import { hasGcpNativeFederatedGemini } from '../domain/services/workload-identity-federation.js';
import { isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import {
  applyInfrastructureEngine,
  gcpUnboundStateConflict,
  observeStorageS3Access,
  ENGINE_PLAN_SCOPE,
  type InfrastructurePlanResult,
  planInfrastructureEngine,
  releaseCommandFor,
  releaseEngineServices,
  resolveEngineContext,
  engineGcpAdapter,
  type EngineBinding,
  type EngineReleaseResult,
  type DomainReadiness,
} from './infrastructure-engine.js';

type LaunchWorkflow = ReturnType<typeof writeReleaseWorkflow> & { branch: string; filesToCommit?: string[] };

/**
 * One guided path from a desired spec to a working app on an OpenTofu-managed
 * environment. It stops only where a person must decide: choosing a billing
 * account, and approving actions that cost money or delete data. Everything
 * else (connection setup, staged infrastructure rounds, release, health and
 * certificate checks) runs without further input.
 */
export type LaunchResult =
  | { status: 'needs_billing_choice'; gcpProjectId: string; cloudTarget?: ReportCloudTarget; openBillingAccounts: Array<{ name: string; displayName?: string }>; plannedSteps: string[]; includedAccess: string[]; orgPolicyPreflight?: OrgPolicyPreflightReport }
  | { status: 'needs_access'; accessId: LaunchAccessId; access: string; grants: Record<string, unknown>; cloudTarget?: ReportCloudTarget; confirmationHint?: string }
  | { status: 'needs_subscription'; subscriptions: Array<{ subscriptionId: string; displayName: string }>; message: string }
  | { status: 'needs_connection'; provider: string; url?: string; message: string; dnsZone?: string; connectionSetup?: LocalConnectResult['connectionSetup'] }
  | { status: 'needs_dns'; hostname: string; dns?: DnsSpec; hostnames?: Array<{ hostname: string; dns: DnsSpec }>; provider?: string; message: string }
  | { status: 'needs_confirmation'; planId: string; htmlPath?: string; confirmActions: string[]; changes: Array<{ id: string; change: string }>; estimatedMonthlyCost: CostLine[]; costReview?: EnvironmentCostReview }
    & ReturnType<typeof accessChangesForApproval>
  | { status: 'blocked'; message: string; details?: unknown; next?: ['hv_connections']; nextCall?: SafeNextCall }
  | Extract<CollectResult, { status: 'needs_secrets' }>
  /** Returned only when a caller asked to stop after a phase (for example migration). */
  | { status: 'ready'; phase: 'prepare' | 'infrastructure' | 'ci-workflow'; infrastructureRounds: number; customDomain?: DomainReadiness; customDomains?: DomainReadiness[]; ciWorkflow?: LaunchWorkflow }
  | { status: 'pending'; message: string; receipts: ActionReceipt[]; planId?: string; htmlPath?: string; confirmActions?: string[] }
  | { status: 'live'; primaryUrl?: string; urls: Record<string, string>; releases: EngineReleaseResult[]; domain?: { name: string; status: 'serving' | 'certificate_pending' }; domains?: Array<{ name: string; status: 'serving' | 'certificate_pending' }>; edgeDomain?: PublicEdgeStatus; infrastructureRounds: number;
      ciWorkflow?: LaunchWorkflow };

export const GCP_REVIEWED_ACCESS = ['gcp-setup', 'gcp-region', 'gcp-runtime', 'budgets', 'storage', 'storage-s3', 'memorystore', 'queues', 'vertex-ai', 'workers', 'worker-queue', 'ci-release', 'runtime-observer'] as const;
export const LAUNCH_ACCESS_IDS = [...GCP_REVIEWED_ACCESS, 'azure-setup', 'aws-setup'] as const;
export type LaunchAccessId = typeof LAUNCH_ACCESS_IDS[number];

/**
 * What a person approves. Creating something is approved by its id; replacing,
 * deleting or adopting needs a token naming that kind of change, so approval to
 * create a database never authorizes replacing or deleting it later.
 */
export { approvalToken };

function summarize(action: PlanAction): { id: string; change: string } {
  return { id: action.id, change: action.id === 'billing:monthly-warning' ? action.resource.name + '. ' + action.reason : action.reason };
}

/** Add-on access the environment's resources need, in the order hv_launch grants it. */
export function neededResourceAccess(environment: EnvironmentSpec): Array<{ id: string; label: string }> {
  const needed: Array<{ id: string; label: string }> = [];
  if (Object.keys(environment.storage ?? {}).length) needed.push({ id: 'storage', label: 'create and manage the app\'s storage buckets' });
  if (Object.values(environment.storage ?? {}).some((storage) => storage.access === 's3')) needed.push({ id: 'storage-s3', label: 'create S3-style access keys for the app' });
  if (environment.spendWarning) needed.push({ id: 'budgets', label: 'manage budget warnings and their recipients for this Google project' });
  if (environment.cache) needed.push({ id: 'memorystore', label: 'create a private Redis cache' });
  if (Object.values(environment.services).some((service) => isQueueOnDemandWorker(service))) {
    needed.push({ id: 'worker-queue', label: 'manage Cloud Tasks wake queues for on-demand background workers' });
  }
  if (Object.values(environment.services).some((service) => service.onDemand)) needed.push({ id: 'workers', label: 'start and stop background workers when they have work' });
  if (Object.keys(environment.queues ?? {}).length) needed.push({ id: 'queues', label: 'create Pub/Sub queues the app can use' });
  return needed;
}

export async function launchEnvironment(ctx: CommandContext, params: Parameters<typeof runLaunch>[1]): Promise<LaunchResult> {
  try {
    return await runLaunch(ctx, params);
  } catch (error) {
    if (error instanceof InvalidCloudRunCredentials) return { status: 'blocked', message: error.message };
    if (!isNetworkError(error)) throw error;
    // Saved infrastructure applies retain their exact continuation identity below.
    // A failure elsewhere stops the journey without asserting a write's outcome.
    return { status: 'pending', message: 'The connection dropped while talking to the cloud provider or Cloudflare. Check hv_status before continuing the launch.', receipts: [] };
  }
}

async function runLaunch(ctx: CommandContext, params: {
  project: Project;
  /** Internal identity of the matched, paused-source copy for a cutover release. */
  cutoverReleaseId?: string;
  spec: ProjectSpec;
  specRevision: number;
  environmentName: string;
  billingAccountName?: string;
  gcpSetupPlanId?: string;
  browserAccess?: string;
  /** Azure: the subscription the person chose after needs_subscription. */
  azureSubscriptionId?: string;
  /** AWS: the account a needs_access "aws-setup" result was shown for. */
  awsAccountId?: string;
  setupPreviewId?: string;
  confirmActions?: string[];
  /** Exact persisted plan returned for review; its approval never transfers to another plan. */
  planId?: string;
  /** Access ids from needs_access results the user approved (for example "storage", "ci-release"). */
  approveAccess?: string[];
  /** A migration preview presents every infrastructure change before applying. */
  reviewBeforeApply?: boolean;
  releaseCommit?: string;
  /** Prepare the requested phase without a new release. The CI workflow phase uses existing infrastructure. */
  stopAfter?: 'prepare' | 'infrastructure' | 'ci-workflow';
  revision?: string;
  sourceDirectory?: string;
}): Promise<LaunchResult> {
  const environmentSpec = params.spec.environments[params.environmentName];
  if (!environmentSpec) return { status: 'blocked', message: `The spec has no environment "${params.environmentName}".` };
  if (params.stopAfter === 'ci-workflow') {
    if (params.browserAccess === 'ci-release' && environmentSpec.hosting.provider !== 'cloudrun') {
      return { status: 'blocked', message: 'This CI browser approval is only for the reviewed Google Cloud environment.' };
    }
    if (!cloudEngineFor(params.spec, params.environmentName) || environmentSpec.deploy?.strategy !== 'branch'
      || environmentSpec.deploy.trigger === 'native') {
      return { status: 'blocked', message: 'Preparing a release workflow requires an existing cloud environment with managed branch releases.' };
    }
    if (params.planId || params.confirmActions?.length || params.reviewBeforeApply || params.cutoverReleaseId
      || params.approveAccess?.length || (params.browserAccess && params.browserAccess !== 'ci-release')
      || Boolean(params.gcpSetupPlanId) !== (params.browserAccess === 'ci-release')) {
      return { status: 'blocked', message: 'Review the release workflow separately. Continue Google access setup using the exact CI review’s browser approval.' };
    }
    if (!ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName)) {
      return { status: 'blocked', message: 'Apply infrastructure for this environment before preparing its release workflow.',
        nextCall: infrastructurePlanCall(params.project.name, params.spec, params.environmentName) };
    }
    const ciWorkflow = await prepareCiWorkflow(ctx, params);
    if ('status' in ciWorkflow) return ciWorkflow;
    return { status: 'ready', phase: 'ci-workflow', infrastructureRounds: 0, ciWorkflow };
  }

  const sharedRecord = await syncMovedDomainRecord(ctx, params);
  if (sharedRecord.blocked) return { status: 'blocked', message: sharedRecord.blocked };
  const existing = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const handoff = domainHandoffBlocker(params.spec, params.environmentName, existing);
  if (handoff) return { status: 'blocked', message: handoff };
  const engine = cloudEngineFor(params.spec, params.environmentName);
  if (!engine) {
    return { status: 'blocked', message: 'Guided launch supports Google Cloud, AWS and Azure. Select the requested cloud in the project spec.' };
  }
  // Each cloud has its own access; never fall through to Google Cloud setup.
  const cloud = environmentSpec.hosting.provider === 'azure' ? 'Azure' : environmentSpec.hosting.provider === 'aws' ? 'AWS' : undefined;
  if (cloud) {
    try { engineCiIntent(params.spec, params.environmentName); }
    catch (error) { return { status: 'blocked', message: error instanceof Error ? error.message : 'CI release intent is invalid.' }; }
  }

  const routes = environmentHttpsRoutes(environmentSpec);
  const registrationDomain = environmentSpec.domainRegistration?.register && routes[0]?.domain;
  const external = environmentSpec.googleHttpsLoadBalancer?.externalHostnames;
  const missingDns = routes.filter(route => !route.dns && route.domain !== registrationDomain && !external?.includes(route.domain));
  if (missingDns.length) {
    const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl ?? params.spec.gitRemoteUrl);
    const discovered: Array<{ hostname: string; dns: DnsSpec }> = [];
    for (const { domain: hostname } of missingDns) {
      const found = await discoverDnsZone(ctx, hostname, repository ?? undefined);
      if (!('dns' in found)) return { status: 'needs_dns', hostname, ...found };
      discovered.push({ hostname, dns: found.dns });
    }
    const first = discovered[0]!;
    return {
      status: 'needs_dns',
      hostname: first.hostname,
      dns: first.dns,
      ...(discovered.length > 1 && { hostnames: discovered }),
      message: discovered.length > 1
        ? `The connected DNS zones match the public delegation for ${discovered.map(item => item.hostname).join(', ')}. Save these zones in one hv_spec update and continue launch.`
        : `The connected DNS zone matches the public delegation for ${first.hostname}. Save this zone for that hostname and continue launch.`,
    };
  }
  const domainProblem = cloudDomainProblem(environmentSpec);
  if (domainProblem) return { status: 'blocked', message: domainProblem };
  const validation = firstProviderSpecValidationFailure(params.spec, params.environmentName);
  if (validation) return { status: 'blocked', message: validation.message, details: validation.details };
  if (environmentUsesCloudflare(environmentSpec, existing) && !hasActiveCloudflareIntegration()) {
    return { status: 'blocked', message: missingCloudflarePluginMessage('Launching an environment with Cloudflare') };
  }
  const sendgridReasons = sendgridUsageReasonsForEnvironment(environmentSpec, existing);
  if (sendgridReasons.some((reason) => reason !== 'runtime_api_key') && !hasActiveSendGridIntegration()) {
    return { status: 'blocked', message: missingSendGridPluginMessage('Launching an environment with SendGrid') };
  }
  if (environmentUsesStripe(environmentSpec, existing) && !hasActiveStripeIntegration()) {
    return { status: 'blocked', message: missingStripePluginMessage('Launching an environment with Stripe') };
  }

  if (params.confirmActions?.length && !params.planId) {
    return { status: 'blocked', message: 'Infrastructure approval requires the planId returned with those confirmActions. Run hv_launch without confirmation inputs to review a plan.' };
  }
  let reviewedPlan: InfrastructurePlanResult | undefined;
  if (params.planId) {
    const loaded = new ConvergeExecutor().loadPlan(params.planId);
    if ('error' in loaded) return { status: 'blocked', message: loaded.error };
    const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
    if (![ENGINE_PLAN_SCOPE, 'dns-engine', 'domain-registration', 'project-engine-state'].includes(loaded.document.scope ?? '') || loaded.run.projectId !== params.project.id
      || loaded.document.environmentName !== params.environmentName || !environment || loaded.run.environmentId !== environment.id) {
      return { status: 'blocked', message: 'The saved plan belongs to a different project, environment or lifecycle scope. Review a new hv_launch plan.' };
    }
    if (loaded.document.specRevision !== params.specRevision) return { status: 'blocked', message: 'The spec changed after this plan was reviewed. Run hv_launch without confirmation inputs to review the current changes.' };
    reviewedPlan = { planRunId: params.planId, environmentName: loaded.document.environmentName,
      specRevision: loaded.document.specRevision, actions: loaded.document.actions,
      confirmActions: loaded.document.actions.filter(requiresActionConfirmation).map(action => action.id),
      warnings: loaded.document.warnings ?? [] };
    if (params.confirmActions === undefined && browserApprovedRunActions(loaded.run, params.project.id)) {
      params = { ...params, confirmActions: reviewedPlan.actions.filter(action => reviewedPlan!.confirmActions.includes(action.id)).map(approvalToken) };
    }
    if (params.confirmActions?.length) {
      const expected = reviewedPlan.actions.filter((action) => reviewedPlan!.confirmActions.includes(action.id)).map(approvalToken).sort();
      if (JSON.stringify([...params.confirmActions].sort()) !== JSON.stringify(expected)) {
        return { status: 'blocked', message: `confirmActions must match the exact actions returned for this saved planId. ${expected.length ? `It asks for: ${expected.join(', ')}.` : 'It asks for none: pass the planId alone.'} Review that plan before applying it.` };
      }
    }
  }

  // A first launch cannot be retaining a legacy container or cache.
  const region = environmentSpec.hosting.provider === 'cloudrun' ? googleHostingRegion(environmentSpec) : environmentSpec.hosting.region;
  if (!existing && region) {
    const { blocked, warnings } = reviewRegions(environmentSpec, region);
    if (blocked.length || warnings.length) return { status: 'blocked', message: [...blocked, ...warnings].join(' ') };
  }

  // Account selection and infrastructure/access approval are separate authorities.
  const resourceAccess = neededResourceAccess(environmentSpec);
  const approvedAccess = new Set<string>(params.approveAccess ?? []);

  const prepared = environmentSpec.hosting.provider === 'azure' ? await prepareAzureLaunch(params, approvedAccess)
    : environmentSpec.hosting.provider === 'aws' ? await prepareAwsLaunch(ctx, params, approvedAccess)
      : await prepareGcpLaunch(ctx, params, environmentSpec, resourceAccess);
  if (prepared) return prepared;
  if (cloud) {
    const dnsAccess = await prepareLaunchDns(ctx, params, environmentSpec);
    if (dnsAccess) return dnsAccess;
  }

  if (params.stopAfter === 'prepare') return { status: 'ready', phase: 'prepare', infrastructureRounds: 0 };

  // Accept an existing native setup review opened before monitoring joined the normal infrastructure plan.
  if (environmentSpec.hosting.provider === 'cloudrun' && params.gcpSetupPlanId
    && (params.browserAccess === 'runtime-observer' || approvedAccess.has('runtime-observer'))) {
    const observation = await ensureGcpRuntimeObserver(ctx, params);
    if (observation) return observation;
  }

  // 2. Infrastructure, in as many reviewed rounds as staging requires.
  let rounds = 0;
  let certificateAttemptPending = false;
  let readiness: DomainReadiness[] = [];
  const limit = 6 + 2 * (environmentSpec.domains?.length ?? 0);
  for (; rounds < limit; rounds++) {
    const usingReviewedPlan = reviewedPlan !== undefined;
    let planned = reviewedPlan ?? await planInfrastructureEngine(ctx, params);
    reviewedPlan = undefined;
    // Collect only after planning has verified the owned containers. A saved
    // container plan must finish before its values or dependent work can begin.
    if ('blocked' in planned && planned.missingOutsideKeys?.length) {
      const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
      const imported = (environment?.platformBindings as { engine?: EngineBinding } | undefined)?.engine?.importedSecrets;
      const collected = await collectOutsideKeys(ctx, { project: params.project, spec: params.spec, environmentName: params.environmentName,
        keys: planned.missingOutsideKeys, missingOnly: true, ...(imported ? { importedSecrets: imported } : {}),
        ...(params.sourceDirectory ? { sourceDirectory: params.sourceDirectory } : {}), purpose: `launch ${params.environmentName}` });
      if (collected.status !== 'collected') return collected;
      planned = await planInfrastructureEngine(ctx, params);
    }
    if ('blocked' in planned) {
      const hostname = planned.suggestedDnsHostname ?? environmentSpec.domain;
      if (planned.suggestedDns && hostname) return { status: 'needs_dns', hostname,
        dns: planned.suggestedDns, ...(planned.suggestedDnsEntries && { hostnames: planned.suggestedDnsEntries }),
        message: planned.blocked.join(' ') };
      return {
        status: 'blocked',
        message: planned.blocked.join('\n'),
        ...(planned.diagnostics?.length ? { details: { diagnostics: planned.diagnostics } } : {}),
      };
    }
    const pending = planned.actions.filter(action => action.type !== 'noop');
    const onlyCertificate = pending.length > 0 && pending.every(action => action.metadata?.operation === 'gcpDomainReady');
    if (!pending.length || (onlyCertificate && certificateAttemptPending)) {
      // A saved no-change plan carries no fresh evidence about the public hostname.
      if (usingReviewedPlan && routes.length && !pending.length) continue;
      const observed = planned.customDomains ?? (planned.customDomain ? [planned.customDomain] : []);
      readiness = routes.map(({ domain }) => observed.find(item => item.name === domain) ?? { name: domain, status: 'pending' });
      break;
    }
    const tokens = planned.actions.filter((action) => planned.confirmActions.includes(action.id)).map(approvalToken);
    const approvedExactly = usingReviewedPlan && JSON.stringify([...(params.confirmActions ?? [])].sort()) === JSON.stringify([...tokens].sort());
    if ((tokens.length || params.reviewBeforeApply) && !approvedExactly) {
      const isProjectStateStage = pending.length > 0 && pending.every((action) => action.id.startsWith('project-state:'));
      const stateCost = isProjectStateStage ? projectStateCostEstimate(pending[0]!.resource.provider, pending[0]!) : undefined;
      const costReview = isProjectStateStage ? undefined : engine.costReview(environmentSpec, params.environmentName, params.spec);
      return {
        status: 'needs_confirmation',
        planId: planned.planRunId, ...ctx.repos.runs.planReport(planned.planRunId),
        ...accessChangesForApproval(ownerAccessReview(ctx, params.project.id,
          ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName), params.spec, params.environmentName, pending)),
        confirmActions: tokens,
        changes: pending.map(summarize),
        estimatedMonthlyCost: costReview
          ? costReview.items
          : stateCost
            ? [{ item: stateCost.item, estimate: stateCost.estimate }]
            : [],
        ...(costReview ? { costReview } : {}),
      };
    }
    let applied: Awaited<ReturnType<typeof applyInfrastructureEngine>>;
    try {
      const loaded = new ConvergeExecutor().loadPlan(planned.planRunId);
      if ('error' in loaded) return { status: 'blocked', message: loaded.error };
      const input = { project: params.project, spec: params.spec, specRevision: params.specRevision,
        planId: planned.planRunId, confirmActions: planned.confirmActions };
      applied = loaded.document.scope === 'dns-engine' ? await applyDnsPlan(ctx, input) : await applyInfrastructureEngine(ctx, input, loaded);
    } catch (error) {
      if (!isNetworkError(error)) throw error;
      return { status: 'pending', planId: planned.planRunId, ...ctx.repos.runs.planReport(planned.planRunId), confirmActions: tokens,
        message: 'The infrastructure apply lost its connection. Continue with this same planId and its approved confirmActions so the saved operation can be checked.', receipts: [] };
    }
    if (applied.kind === 'blocked') return { status: 'blocked', message: applied.reason };
    if (applied.result.error) {
      const diagnostics = applied.result.receipts.flatMap((receipt) => {
        const list = (receipt.data as { diagnostics?: unknown } | undefined)?.diagnostics;
        return Array.isArray(list) ? list : [];
      });
      return {
        status: 'blocked',
        message: applied.result.error,
        ...(applied.result.receipts.length || diagnostics.length
          ? { details: { receipts: applied.result.receipts, ...(diagnostics.length ? { diagnostics } : {}) } }
          : {}),
      };
    }
    const receipts = applied.result.receipts;
    const failed = receipts.find((receipt) => receipt.status === 'failed' || receipt.status === 'blocked');
    if (failed) return { status: 'blocked', message: failed.error ?? failed.message ?? `${failed.actionId} did not complete.`, details: receipts };
    const stillPending = receipts.filter((receipt) => receipt.status === 'pending');
    if (!applied.result.success && !stillPending.length) return { status: 'blocked', message: 'The saved infrastructure plan did not complete. Inspect its results before continuing.', details: receipts };
    // A slow certificate must not hold back the app itself; anything else stops here.
    if (stillPending.some((receipt) => !receipt.actionId.startsWith('domain-ready:'))) {
      // A step the engine lost track of cannot be continued from this plan: once anything in the plan has been
      // applied, the plan no longer describes the environment (observed live on 2026-12-01). A fresh preview does.
      const lost = stillPending.filter(unknownEngineOutcome).map((receipt) => receipt.actionId);
      if (lost.length) {
        return { status: 'pending', receipts, message: `The connection dropped before ${lost.join(', ')} finished, so the outcome is not known yet. Nothing was duplicated. `
          + 'Call hv_launch again in a few minutes without a planId: it checks what now exists and previews only what remains.' };
      }
      return { status: 'pending', planId: planned.planRunId, ...ctx.repos.runs.planReport(planned.planRunId), confirmActions: tokens, message: 'Some changes are still settling. Continue with this same planId and its approved confirmActions.', receipts };
    }
    certificateAttemptPending = stillPending.length > 0;
  }

  if (rounds === limit) return { status: 'blocked', message: 'Further infrastructure stages remain unverified. Run hv_launch again to review the next stage.' };
  if (params.stopAfter === 'infrastructure') {
    return { status: 'ready', phase: 'infrastructure', infrastructureRounds: rounds,
      ...(readiness.length && { customDomains: readiness }), ...(environmentSpec.domain && readiness[0] && { customDomain: readiness[0] }) };
  }

  // 3. Release the current code and verify it.
  const released = await releaseEngineServices(ctx, {
    project: params.project, spec: params.spec, specRevision: params.specRevision,
    ...(params.cutoverReleaseId && { cutoverReleaseId: params.cutoverReleaseId }),
    environmentName: params.environmentName, ...(params.revision ? { revision: params.revision } : {}),
    ...(params.sourceDirectory ? { sourceDirectory: params.sourceDirectory } : {}),
  }, params.releaseCommit);
  if ('blocked' in released) return { status: 'blocked', message: released.blocked };
  const failedRelease = released.results.find((result) => result.status !== 'released');
  if (params.cutoverReleaseId && failedRelease?.status === 'unknown') {
    return { status: 'pending', receipts: [], message: 'The target release is still unverified. Resume the cutover to check the same release.' };
  }
  if (failedRelease) return { status: 'blocked', message: failedRelease.message, details: released.results };
  const urls: Record<string, string> = Object.fromEntries(released.results.filter((r) => r.url).map((r) => [r.service, r.url!]));

  // 4. Keyless CI releases on push, when the spec asks for branch deploys.
  let ciWorkflow: LaunchWorkflow | undefined;
  if (environmentSpec.deploy?.strategy === 'branch') {
    const ci = await prepareCiWorkflow(ctx, params);
    if ('status' in ci) return ci;
    ciWorkflow = ci;
  }
  const domains = readiness.map(({ name, status }) => ({ name, status: status === 'serving' ? 'serving' as const : 'certificate_pending' as const }));
  const primary = environmentSpec.domain ? domains[0] : undefined;
  const publicService = desiredDomainServiceName(environmentSpec);
  const serviceUrl = publicService && urls[publicService];
  const preferred = primary ?? (publicService && routes.length === 1 + (external?.length ?? 0)
    && routes[0]?.service === publicService ? domains[0] : undefined);
  const customUrl = preferred?.status === 'serving' ? `https://${preferred.name}` : undefined;
  if (customUrl && !Object.hasOwn(environmentSpec.services, 'custom')) urls.custom = customUrl;
  const edge = environmentSpec.edgeDomain ? await publicEdgeStatus(ctx, params) : undefined;
  if (edge?.state === 'serving' && !Object.hasOwn(environmentSpec.services, 'edge')) urls.edge = edge.publicUrl;
  const primaryUrl = edge?.state === 'serving' ? edge.publicUrl : customUrl ?? serviceUrl;
  return {
    status: 'live',
    ...(primaryUrl && { primaryUrl }),
    urls,
    releases: released.results,
    ...(primary ? { domain: primary } : {}),
    ...(environmentSpec.domains?.length || environmentSpec.googleHttpsLoadBalancer ? { domains } : {}),
    ...(edge && { edgeDomain: edge }),
    infrastructureRounds: rounds,
    ...(ciWorkflow ? { ciWorkflow } : {}),
  };
}

async function prepareLaunchDns(ctx: CommandContext, params: Parameters<typeof runLaunch>[1], environmentSpec: EnvironmentSpec): Promise<LaunchResult | undefined> {
  // DNS access is scoped independently from the hosting project.
  for (const { domain: domainName, dns } of environmentDomains(environmentSpec)) {
    if (!dns) return { status: 'blocked', message: 'Set environment.dns to the exact DNS provider and zone for this domain. Hosting does not select DNS.' };
    const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl ?? params.spec.gitRemoteUrl);
    const connection = await resolveDnsConnection({ context: ctx, zone: dnsZoneIdentity(dns),
      connectionScope: dns.connectionScope, scopeHints: [repository, domainName, dns.zone.name].filter((value): value is string => Boolean(value)) });
    if ('blocked' in connection) {
      if (dns.provider !== 'cloudflare') return { status: 'needs_connection', provider: DNS_CONNECTION_PROVIDERS[dns.provider][0]!, dnsZone: dns.zone.name, message: connection.blocked };
      const pluginConnect = getPluginConnectHandler('cloudflare');
      if (!pluginConnect?.provider.connect || !hasActiveCloudflareIntegration()) {
        return { status: 'blocked', message: missingCloudflarePluginMessage('Managing Cloudflare DNS') };
      }
      const connected = await pluginConnect.provider.connect(
        createPluginConnectContext(ctx, pluginConnect.pluginName, pluginConnect.allowedProviders),
        {
          scope: domainName,
          waitMs: 3 * 60 * 1000,
          context: {
            project: params.project.name,
            ...(repository ? { repository } : {}),
            environment: params.environmentName,
            purpose: `serve the ${params.environmentName} environment at ${domainName}`,
          },
        }
      );
      if (connected.status !== 'connected') return { ...connected, status: 'needs_connection', dnsZone: dns.zone.name };
    }
  }
}

/** Google Cloud project, region, DNS and add-on access. Returns a stop point, or undefined once everything is in place. */
async function prepareGcpLaunch(ctx: CommandContext, params: Parameters<typeof runLaunch>[1], environmentSpec: EnvironmentSpec,
  resourceAccess: Array<{ id: string; label: string }>): Promise<LaunchResult | undefined> {
  // 1. Select billing, then review and approve the exact project setup plan.
  const targetProjectId = gcpEnvironmentProject(params.spec, params.environmentName,
    name => ctx.repos.environments.findByProjectAndName(params.project.id, name)?.platformBindings);
  const environmentProjectId = gcpPreparationProjectId(params.project, targetProjectId, environmentSpec.hosting.gcpProjectId);
  const region = googleHostingRegion(environmentSpec);
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const binding = environment?.platformBindings;
  const boundConflict = gcpEnvironmentBindingConflict(binding, targetProjectId, region)
    ?? gcpUnboundStateConflict(environment, targetProjectId);
  if (boundConflict) return { status: 'blocked', message: boundConflict };
  const bootstrapTarget = environmentProjectId ? { environment: params.environmentName, environmentProjectId } : {};
  const targetHosting = { ...environmentSpec.hosting, gcpProjectId: targetProjectId };
  let adapter = await engineGcpAdapter(params.project, targetHosting, targetProjectId ? environment : undefined);
  const preparationTarget = environmentProjectId ? { environmentName: params.environmentName, environmentProjectId,
    ...(adapter?.usesProjectOperator && { allowRepositoryDefault: false }),
  } : {};
  const repositoryDefault = targetProjectId ? undefined : { project: params.project.name, environment: params.environmentName };
  if (binding?.projectId && adapter && !targetProjectId) {
    const conflict = gcpEnvironmentBindingConflict(binding, adapter.engineConnection().projectId, region, repositoryDefault);
    if (conflict) return { status: 'blocked', message: conflict };
  }
  if (!adapter) {
    const bootstrapAddons = declaredGcpBootstrapAddons(params.spec, params.environmentName, environmentProjectId);
    const preview = await runGcpBootstrap({ ...bootstrapTarget, ...(targetProjectId && { gcpProjectId: targetProjectId }), region, project: params.project, spec: params.spec, preflightEnvironment: params.environmentName, addons: bootstrapAddons });
    if (!preview.success) return { status: 'blocked', message: String(preview.error ?? 'GCP setup preview failed.'), details: preview };
    const target = (preview as { target?: { projectId?: string } }).target?.projectId;
    const accounts = ((preview as { openBillingAccounts?: Array<{ name: string; displayName?: string }> }).openBillingAccounts ?? []);
    if (!target) return { status: 'blocked', message: 'GCP setup could not choose a project id.', details: preview };
    const conflict = gcpEnvironmentBindingConflict(binding, target, region, repositoryDefault);
    if (conflict) return { status: 'blocked', message: conflict };
    if (!params.billingAccountName) {
      if (accounts.length === 0) {
        return { status: 'blocked', message: 'Your Google login cannot see any open billing account. Share https://console.cloud.google.com/billing with the owner. Once they create an account or get access, run hv_launch again.' };
      }
      const bundledIds = new Set(bootstrapAddons.map((addon) => addon.id === 'cache' ? 'memorystore' : addon.id));
      const remainingResourceAccess = resourceAccess.filter((entry) => !bundledIds.has(entry.id as never));
      return {
        status: 'needs_billing_choice', gcpProjectId: target, cloudTarget: { provider: 'gcp', projectId: target }, openBillingAccounts: accounts,
        plannedSteps: [...((preview as { plannedSteps?: string[] }).plannedSteps ?? []),
          ...(remainingResourceAccess.length ? [`Grant the access the app's resources need: ${remainingResourceAccess.map((entry) => entry.label).join('; ')}`] : [])],
        includedAccess: resourceAccess.map((entry) => entry.id),
        ...(preview.orgPolicyPreflight ? { orgPolicyPreflight: preview.orgPolicyPreflight } : {}),
      };
    }
    const setupAuth = resolveLaunchSetupAuthorization(params, 'gcp-setup');
    const setupApproved = isConfirmedAuthorization(setupAuth);
    const setup = await runGcpBootstrap({
      ...bootstrapTarget,
      region,
      project: params.project,
      spec: params.spec,
      preflightEnvironment: params.environmentName,
      gcpProjectId: target,
      billingAccountName: params.billingAccountName,
      addons: bootstrapAddons,
      authorization: setupAuth,
    });
    if (!setup.success) return {
      status: 'blocked', message: String(setup.error ?? 'GCP setup failed.'), details: setup,
      next: setup.projectRecovery ? ['hv_connections'] : undefined,
    };
    if (!setupApproved) {
      const addonSummary = bootstrapAddons.length > 0
        ? ` plus initial permissions for declared capabilities (${bootstrapAddons.map((addon) => addon.label).join(', ')})`
        : '';
      return {
        status: 'needs_access', accessId: 'gcp-setup', cloudTarget: { provider: 'gcp', projectId: target },
        access: `Create the Google Cloud project prerequisites, attach the selected billing account${addonSummary} through this reviewed OpenTofu plan. Billing selection does not approve infrastructure or permissions.`,
        grants: setup,
        ...((setup.requiresPlanId === true || bootstrapAddons.length > 0) && typeof setup.planId === 'string' ? {
          confirmationHint: `Review the setup plan. After approval, pass gcpSetupPlanId ${JSON.stringify(setup.planId)} with approveAccess including "gcp-setup".`,
        } : {}),
      };
    }
    adapter = await engineGcpAdapter(params.project, targetHosting, targetProjectId ? environment : undefined);
  }

  const connection = adapter?.engineConnection();
  const needsRuntime = connection && needsGcpRuntime(ctx, params.project, params.spec, params.environmentName, connection.projectId, environment);

  if (needsRuntime && !gcpCredentialsMatchProject(connection, connection.projectId)) {
    return { status: 'blocked', message: 'Reconnect Cloud Run with a verified deployment account for this Google project before setting up the environment.' };
  }

  // A connected project can host several environments in different regions.
  // Each regional repository belongs to retained project-shared engine state.
  if (!isCloudPreparedForRegion(ctx.repos.projects.findById(params.project.id) ?? params.project, region, environmentProjectId)) {
    const regionAuth = resolveLaunchSetupAuthorization(params, 'gcp-region');
    const confirm = isConfirmedAuthorization(regionAuth);
    const preparedProjectId = targetProjectId ?? await scopedGcpProjectId(params.project);
    const prepared = await runCloudPrepare({ ...preparationTarget, project: params.project, provider: 'cloudrun',
      gcpProjectId: preparedProjectId, region, adminAuth: 'default', authorization: regionAuth });
    if (!prepared.success) return { status: 'blocked', message: String(prepared.error ?? 'Regional Google Cloud setup failed.'), details: prepared };
    if (!confirm) return { status: 'needs_access', accessId: 'gcp-region',
      ...(preparedProjectId ? { cloudTarget: { provider: 'gcp' as const, projectId: preparedProjectId } } : {}),
      access: `Prepare build resources in ${region} using this saved OpenTofu plan. Shared resources in other regions are retained.`, grants: prepared };
  }

  if (adapter && connection && needsRuntime) {
    const secretScopeBlocker = gcpRuntimeSecretScopeBlocker(params.spec, params.environmentName);
    if (secretScopeBlocker) return { status: 'blocked', message: secretScopeBlocker };
    const deploy = adapter.engineDeploymentIdentity();
    const accountEnvironment = environment ?? ctx.repos.environments.create({ projectId: params.project.id, name: params.environmentName });
    const runtimeAuth = resolveLaunchSetupAuthorization(params, 'gcp-runtime');
    const setup = await prepareGcpEnvironmentRuntime(ctx, params.project, accountEnvironment, environmentSpec, connection.projectId, deploy,
      runtimeAuth.mode === 'browser_approval' ? runtimeAuth : undefined);
    if (!setup.success) return { status: 'blocked', message: setup.error ?? 'Google Cloud runtime setup failed.' };
    if (!('ready' in setup)) return { status: 'needs_access', accessId: 'gcp-runtime', cloudTarget: { provider: 'gcp', projectId: connection.projectId },
      access: `Give ${params.environmentName} its own Google Cloud account for running the app.`, grants: { ...setup },
      confirmationHint: `After the user approves the Google access review in their browser, continue with browserAccess "gcp-runtime" and gcpSetupPlanId ${JSON.stringify(setup.planId)}.` };
  }

  const dnsAccess = await prepareLaunchDns(ctx, params, environmentSpec);
  if (dnsAccess) return dnsAccess;

  // Refused before any access is requested: a grant must never be approved for something the plan will then turn down.
  const sharedDatabaseProblems = sharedDatabaseSpecProblems(params.spec, params.environmentName);
  if (sharedDatabaseProblems.length) return { status: 'blocked', message: sharedDatabaseProblems.join(' ') };

  const hasFederatedGemini = Object.values(params.spec.secrets ?? {}).some(
    (secret) => secret?.ownership === 'federated' && secret.provider === 'gemini' && secret.environments.includes(params.environmentName)
  );
  const hostingProjectId = hasFederatedGemini ? (environmentProjectId ?? await scopedGcpProjectId(params.project)) : environmentProjectId;
  // Each access approval applies its saved engine preview; never refresh that
  // preview between the user's approval and application.
  const accessRequests = [
    { id: 'budgets' as const, needed: Boolean(environmentSpec.spendWarning),
      ready: isCloudPreparedForBudgets, options: { budgetAccess: true as const },
      description: 'Let the deployment identity manage monthly warnings and email channels for this Google project.' },
    { id: 'storage' as const, needed: Object.keys(environmentSpec.storage ?? {}).length > 0,
      ready: isCloudPreparedForStorage, options: { gcsAccess: 'lifecycle' as const },
      description: 'Let Hypervibe manage the app storage buckets and let the app read and write its files.' },
    { id: 'storage-s3' as const, needed: Object.values(environmentSpec.storage ?? {}).some((storage) => storage.access === 's3'),
      options: { gcsAccess: 's3' as const },
      description: 'Let Hypervibe manage S3-compatible credentials for the app storage.' },
    { id: 'memorystore' as const, needed: Boolean(environmentSpec.cache),
      ready: isCloudPreparedForCache, options: { memorystoreAccess: 'lifecycle' as const },
      description: 'Let Hypervibe manage a private Redis cache and connect the app to it.' },
    { id: 'worker-queue' as const, needed: Object.values(environmentSpec.services).some((service) => isQueueOnDemandWorker(service)),
      ready: isCloudPreparedForQueueWorker, options: { workerAccess: 'queue' as const },
      description: 'Let Hypervibe manage Cloud Tasks wake queues for on-demand background workers.' },
    { id: 'workers' as const, needed: Object.values(environmentSpec.services).some((service) => service.onDemand),
      ready: isCloudPreparedForWorkerWake, options: { workerAccess: 'lifecycle' as const },
      description: 'Let Hypervibe manage the scheduled checks and permissions for workers that run only while they have work.' },
    { id: 'queues' as const, needed: Object.keys(environmentSpec.queues ?? {}).length > 0,
      ready: (project: Project, projectId?: string) => isCloudPreparedForQueues(project, 'cloudrun', projectId), options: { queueAccess: 'lifecycle' as const },
      description: 'Let Hypervibe manage Pub/Sub queues and let the app send and receive messages.' },
    { id: 'vertex-ai' as const, needed: hasGcpNativeFederatedGemini(params.spec, params.environmentName, hostingProjectId),
      ready: isCloudPreparedForVertexAi, options: { vertexAiAccess: 'user' as const },
      description: 'Enable Vertex AI and let this environment’s Cloud Run runtime identity call Gemini models without an API key.' },
  ];
  const storageS3Access = async () => {
    const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
    if ('blocked' in context) return { state: 'blocked' as const, message: context.blocked };
    return observeStorageS3Access(await context.adapter.engineAccessToken(), context, params.environmentName, environmentSpec);
  };
  for (const request of accessRequests) {
    if (!request.needed) continue;
    if (request.id === 'storage-s3') {
      const access = await storageS3Access();
      if (access.state === 'ready') continue;
      if (access.state === 'blocked') return { status: 'blocked', message: access.message };
    } else if (request.ready(ctx.repos.projects.findById(params.project.id) ?? params.project, environmentProjectId)) continue;
    const accessAuth = resolveLaunchSetupAuthorization(params, request.id);
    const confirm = isConfirmedAuthorization(accessAuth);
    const accessProjectId = targetProjectId ?? await scopedGcpProjectId(params.project);
    const result = await runCloudPrepare({ ...preparationTarget, region, project: params.project, provider: 'cloudrun',
      gcpProjectId: accessProjectId, ...request.options, adminAuth: 'default', authorization: accessAuth });
    if (!result.success) return { status: 'blocked', message: String(result.error ?? 'Google Cloud access setup failed.'), details: result };
    if (!confirm) return { status: 'needs_access', accessId: request.id, access: request.description, grants: result,
      ...(accessProjectId ? { cloudTarget: { provider: 'gcp' as const, projectId: accessProjectId } } : {}) };
    if (request.id === 'storage-s3') {
      const verified = await storageS3Access();
      if (verified.state === 'blocked') return { status: 'blocked', message: verified.message };
      if (verified.state === 'needs_access') return { status: 'blocked', message: 'The S3 access grant is not yet effective for the deploy identity. Retry after the Google Cloud permission takes effect.' };
    }
  }
  return undefined;
}

/**
 * AWS access: reused when this account is already connected; otherwise one AWS
 * sign-in in the browser, where the person approves the exact setup. The chat
 * fallback needs the approved setup preview ID and its account.
 */
async function prepareAwsLaunch(ctx: CommandContext, params: Parameters<typeof runLaunch>[1], approvedAccess: Set<string>): Promise<LaunchResult | undefined> {
  const existing = await resolveAwsEngineContext(ctx, params.project, params.environmentName, params.spec);
  if (!('blocked' in existing)) {
    const env = params.spec.environments[params.environmentName];
    const customDomains = !!env && environmentDomains(env).length > 0;
    const outboundWebIdentity = !!env && Boolean(federatedAwsOutboundAudiences(params.spec, params.environmentName));
    if (!env?.spendWarning && !customDomains && !outboundWebIdentity) return undefined;
    const readiness = await awsAccessCurrent(existing.credentials, existing.connection.accountId, false, Boolean(env?.spendWarning), customDomains, outboundWebIdentity);
    if (readiness === 'current') return undefined;
    if (typeof readiness === 'object') return { status: 'blocked', message: readiness.unknown };
  } else if (existing.placement) return { status: 'blocked', message: existing.blocked };
  const shownAccount = approvedAccess.has('aws-setup') ? params.awsAccountId : undefined;
  if (approvedAccess.has('aws-setup') && !shownAccount) return { status: 'blocked', message: 'Approving AWS setup needs the awsAccountId it was shown for.' };
  const connected = await connectAws({ project: params.project, spec: params.spec,
    ...(shownAccount && { approveAccountId: shownAccount }), ...(params.setupPreviewId && { setupPreviewId: params.setupPreviewId }) });
  switch (connected.status) {
    case 'connected': return undefined;
    case 'waiting': return { status: 'needs_connection', provider: 'aws', url: connected.url, message: connected.message };
    case 'failed': return { status: 'blocked', message: connected.message };
    case 'needs_approval':
      return { status: 'needs_access', accessId: 'aws-setup', access: connected.message, cloudTarget: connected.cloudTarget,
        grants: { setupPreviewId: connected.setupPreviewId, accountId: connected.accountId, region: connected.region, signedInAs: connected.signedInAs, changes: connected.changes,
          ...(connected.orgPolicyPreflight ? { orgPolicyPreflight: connected.orgPolicyPreflight } : {}) } };
  }
}

/**
 * Azure access: one Microsoft sign-in in the browser, where the person also
 * approves the exact setup. The chat fallback needs approveAccess "azure-setup"
 * together with the approved setup preview ID and its subscription.
 */
async function prepareAzureLaunch(params: Parameters<typeof runLaunch>[1], approvedAccess: Set<string>): Promise<LaunchResult | undefined> {
  const access = resolveAzureConnection(params.project);
  if (!('blocked' in access)) {
    const env = params.spec.environments[params.environmentName];
    if (env?.deploy?.strategy !== 'branch' && !monitorsEnvironment(env)) return undefined;
    try {
      const setupReady = !monitorsEnvironment(env) || await azureMonitoringSetupReady(access.connection, fetch, access.tokens);
      if (setupReady && (env?.deploy?.strategy !== 'branch' || await azureCiSetupReady(access.connection, fetch, false, access.tokens))) return undefined;
    }
    catch (error) { return { status: 'blocked', message: RejectedCloudCredential.reason(error, 'Azure CI access could not be verified. Retry when Azure can be read; no access change was attempted.') }; }
  }
  const approved = approvedAccess.has('azure-setup');
  if (approved && !params.azureSubscriptionId) return { status: 'blocked', message: 'Approving Azure setup needs the azureSubscriptionId it was shown for.' };
  const connected = await connectAzure({ project: params.project, spec: params.spec,
    ...(params.azureSubscriptionId && { subscriptionId: params.azureSubscriptionId }), ...(approved && { approved: true }),
    ...(params.setupPreviewId && { setupPreviewId: params.setupPreviewId }) });
  switch (connected.status) {
    case 'connected': return undefined;
    case 'waiting': return { status: 'needs_connection', provider: 'azure', url: connected.url, message: connected.message };
    case 'failed': return { status: 'blocked', message: connected.message };
    case 'needs_subscription':
      return { status: 'needs_subscription', message: connected.message,
        subscriptions: connected.subscriptions.map(({ subscriptionId, displayName }) => ({ subscriptionId, displayName })) };
    case 'needs_approval':
      return { status: 'needs_access', accessId: 'azure-setup', access: connected.message, cloudTarget: connected.cloudTarget,
        grants: { setupPreviewId: connected.setupPreviewId, subscriptionId: connected.subscriptionId, subscriptionName: connected.subscriptionName, location: connected.location, signedInAs: connected.signedInAs, changes: connected.changes,
          ...(connected.orgPolicyPreflight ? { orgPolicyPreflight: connected.orgPolicyPreflight } : {}) } };
  }
}

/** The exact Google Cloud project of this repository's own connection, never a global one. */
async function scopedGcpProjectId(project: Project): Promise<string | undefined> {
  return (await engineGcpAdapter(project))?.engineConnection().projectId;
}

/**
 * The release command step of a generated workflow. A declared command that cannot be
 * run (its job is not built yet) blocks generation: a workflow that silently skipped
 * migrations would release code against an unmigrated database.
 */
export function ciReleaseCommand(environmentSpec: EnvironmentSpec, releaseJob: string | undefined, services: Array<{ name: string; kind: 'services' | 'jobs' | 'workerPools' }>): { job: string; service: string } | { blocked: string } | undefined {
  if (!releaseCommandFor(environmentSpec)) return undefined;
  // Same choice as the engine: the release command runs on the web service's image, or the first non-job service.
  const migrationService = services.find((service) => environmentSpec.services[service.name]?.workloadKind === 'web') ?? services.find((service) => service.kind !== 'jobs');
  if (!releaseJob || !migrationService) {
    return { blocked: 'The release-command job does not exist yet, so the release workflow was not written: it would skip the release command. Run hv_plan scope="infrastructure" and hv_apply first.' };
  }
  return { job: releaseJob, service: migrationService.name };
}

/** What the release workflow updates: every bound service, scheduled job and worker pool. */
export function ciReleaseTargets(environmentSpec: EnvironmentSpec, bindings: Record<string, WorkloadAddress> | undefined,
  target: { region: string; gcpProjectId: string; environmentName: string; imageRepository?: string; releaseIdentity?: string }) {
  return Object.entries(environmentSpec.services).flatMap(([name, service]) => {
    const address = hostingWorkloadTarget(bindings?.[name]);
    if (!address) return [];
    const { kind, resource } = address;
    const probe = kind === 'services' && service.workloadKind !== 'worker' ? cloudRunHealthProbe(service) : undefined;
    return [{
      name, resource, kind,
      ...(probe && {
        healthPath: probe.path,
        ...(probe.strict && { strictHealth: true }),
        ...(probe.oidc && { authHealthIdentity: target.releaseIdentity }),
      }),
      ...(kind !== 'jobs' && service.startCommand ? { startCommand: service.startCommand } : {}),
      image: `${target.region}-docker.pkg.dev/${target.gcpProjectId}/${target.imageRepository ?? GCP_ARTIFACT_REPOSITORY}/${target.environmentName}-${name}`.toLowerCase(),
    }];
  });
}

async function prepareCiWorkflow(ctx: CommandContext, params: Parameters<typeof runLaunch>[1]): Promise<LaunchWorkflow | LaunchResult> {
  const ci = await ensureCiRelease(ctx, params);
  if ('status' in ci) return ci;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const record = environment && releaseWorkflowRecord(environment.platformBindings, fs.readFileSync(ci.path, 'utf8'));
  if (record) ctx.repos.environments.updatePlatformBindings(environment.id, record);
  const filesToCommit = ci.changed ? [ci.path] : [];
  if (record || ci.filesToCommit?.includes('.hypervibe/bindings.json')) filesToCommit.push('.hypervibe/bindings.json');
  return { ...ci, ...(filesToCommit.length && { filesToCommit }) };
}

async function ensureCiRelease(ctx: CommandContext, params: Parameters<typeof runLaunch>[1]): Promise<LaunchWorkflow | LaunchResult> {
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl ?? params.spec.gitRemoteUrl);
  if (!repository) return { status: 'blocked', message: 'CI releases need this project on GitHub (set gitRemoteUrl with hv_spec).' };
  if (!params.sourceDirectory) return { status: 'blocked', message: 'CI releases need the local repository so Hypervibe can add the workflow file.' };
  const engine = cloudEngineFor(params.spec, params.environmentName);
  if (engine?.ciWorkflow) {
    const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
    if (params.stopAfter === 'ci-workflow' && environment?.platformBindings.engineCi === undefined) {
      return { status: 'blocked', message: 'The release workflow needs infrastructure and access settings for this environment first.',
        nextCall: infrastructurePlanCall(params.project.name, params.spec, params.environmentName) };
    }
    try {
      const binding = parseEngineCiBinding(environment?.platformBindings.engineCi);
      if (binding.provider !== engine.id || binding.environmentName !== params.environmentName || binding.repository !== repository
        || !matchesEnvironmentDeploymentContractHashForApply(binding.appliedContractHash, params.spec, params.environmentName)) throw new Error('Applied CI binding is stale.');
      const retained = params.stopAfter !== 'ci-workflow' && environment
        ? retainedEngineWorkflow(params.sourceDirectory, binding, environment.platformBindings) : undefined;
      const { runnerVersion, ...workflow } = retained ?? await engine.ciWorkflow(params.sourceDirectory, binding);
      const hash = runnerNeedsLegacyHash(runnerVersion) ? legacyEnvironmentDeploymentContractHashForApply : environmentDeploymentContractHashForApply;
      const appliedContractHash = hash(params.spec, params.environmentName);
      if (environment && binding.appliedContractHash !== appliedContractHash) {
        const latest = ctx.repos.environments.findById(environment.id);
        if (!isDeepStrictEqual(latest?.platformBindings.engineCi, environment.platformBindings.engineCi)) throw new Error('CI binding changed.');
        ctx.repos.environments.updatePlatformBindings(environment.id, { engineCi: { ...binding, appliedContractHash } });
        return { ...workflow, filesToCommit: ['.hypervibe/bindings.json'] };
      }
      return workflow;
    }
    catch { return { status: 'blocked', message: 'Hypervibe could not prepare the release workflow. Check the applied resources and access settings for this environment.' }; }
  }
  const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in context) return { status: 'blocked', message: context.blocked };
  const environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const binding = (environment.platformBindings as { engine?: EngineBinding; services?: Record<string, WorkloadAddress> });
  if (params.stopAfter === 'ci-workflow') {
    const spec = params.spec.environments[params.environmentName]!;
    const targets = ciReleaseTargets(spec, binding.services, { region: context.region, gcpProjectId: context.gcpProjectId, environmentName: params.environmentName });
    const matchesKinds = targets.every(target => {
      const serviceSpec = spec.services[target.name];
      const kind = serviceSpec?.workloadKind;
      return target.kind === (kind === 'cron' ? 'jobs' : kind === 'worker' && !isQueueOnDemandWorker(serviceSpec) ? 'workerPools' : 'services');
    });
    if (binding.engine?.kind !== 'opentofu' || targets.length !== Object.keys(spec.services).length || !targets.length || !matchesKinds) {
      return { status: 'blocked', message: 'Apply the environment’s complete Cloud Run workload bindings before preparing its release workflow.',
        nextCall: infrastructurePlanCall(params.project.name, params.spec, params.environmentName) };
    }
    const command = ciReleaseCommand(spec, binding.engine.releaseJob, targets);
    if (command && 'blocked' in command) return { status: 'blocked', message: command.blocked };
  }
  let ci = binding.engine?.ci;
  const github = getGitHubAdapter(repository);
  if ('error' in github) return { status: 'blocked', message: github.error };
  const [owner, repo] = repository.split('/');
  const observed = await github.adapter.getRepository(owner!, repo!).catch(() => undefined);
  if (!observed || observed.full_name?.toLowerCase() !== repository.toLowerCase() || !Number.isSafeInteger(observed.id) || observed.id! <= 0) {
    return { status: 'blocked', message: 'GitHub could not verify the exact repository identity for CI access.' };
  }
  const repositoryId = String(observed.id);
  try {
    const releaseSpec = params.spec.environments[params.environmentName]!;
    const scoped = context.ciReleaseAccount ? { environmentId: environment.id, region: context.region } : undefined;
    const releases = scoped ? [{
      environmentName: params.environmentName, branch: releaseSpec.deploy?.branch ?? 'main',
      autoDeploy: effectiveBranchCiAutoDeploy(releaseSpec.deploy?.autoDeploy, releaseSpec.production),
    }] : gcpCiReleaseScopes(ctx, params.project, params.spec, repository, params.environmentName, context.gcpProjectId);
    const access = { projectId: params.project.id, gcpProjectId: context.gcpProjectId, repository: observed.full_name!, repositoryId, releases,
      runtimeServiceAccountEmail: context.runtimeServiceAccountEmail, ...(scoped && { scoped }) };
    const trust = gcpReleaseTrust(repositoryId, repository, releases, scoped);
    const { transferredFrom, recordedIdentities, transferredEnvironments } = reviewedReleaseOwners(ctx, access);
    const ciAuth = resolveLaunchSetupAuthorization(params, 'ci-release');
    if (ciAuth.mode === 'browser_approval' || transferredFrom || !ci || ci.trust !== trust || !matchesAppliedCiReleaseAccess(access, ci)) {
      const confirm = isConfirmedAuthorization(ciAuth);
      const granted = await grantCiReleaseAccess({
        ...access, transferredFrom, recordedIdentities, verifyPublishedWorkflows: () => verifyPublishedGcpWorkflows(github.adapter, repository, observed.default_branch, recordedIdentities),
        projectName: params.project.name, adminToken: await getDefaultAdminAccessToken(), authorization: ciAuth,
      });
      if (!confirm && !granted.ciReleaseAlreadyCurrent) return {
        status: 'needs_access', accessId: 'ci-release', cloudTarget: { provider: 'gcp', projectId: context.gcpProjectId },
        access: transferredFrom ? `Update the Google deployment rule from ${transferredFrom} to ${repository} for repository ID ${repositoryId}.`
          : `Let GitHub Actions in ${repository} push images and release this app without storing a key in GitHub.`,
        grants: { ...previewCiReleaseAccess(context.gcpProjectId, observed.full_name!, access.runtimeServiceAccountEmail, releases, scoped,
          scoped ? [] : savedSecretScopeIdentities(params.project.id, context.gcpProjectId)),
          gcpProjectId: context.gcpProjectId, planId: granted.planId, htmlPath: granted.htmlPath, actions: granted.actions },
      };
      ci = { repository, trust, provider: granted.provider, releaseIdentity: granted.releaseIdentity,
        ...(granted.imageRepository && { imageRepository: granted.imageRepository }) };
      if (transferredFrom) recordTransferredRelease(ctx, transferredEnvironments, ci);
      else ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { ...(binding.engine ?? {}), kind: 'opentofu', ci } });
    }
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    return { status: 'blocked', message: error instanceof Error ? error.message : String(error) };
  }
  const release = gcpBoundRelease(params.spec, params.environmentName, binding, { region: context.region, gcpProjectId: context.gcpProjectId }, ci);
  if ('blocked' in release) return { status: 'blocked', message: release.blocked };
  return { ...writeReleaseWorkflow(params.sourceDirectory, params.environmentName, renderReleaseWorkflow(release)), branch: release.branch };
}

/** Reconstructs the exact workflow from the committed spec and the applied release identities. */
export function gcpBoundRelease(spec: ProjectSpec, environmentName: string,
  binding: { engine?: EngineBinding; services?: Record<string, WorkloadAddress> },
  context: { region: string; gcpProjectId: string }, ci: NonNullable<EngineBinding['ci']>) {
  const environmentSpec = spec.environments[environmentName]!;
  const runtime = spec.runtime as ProjectRuntime | undefined;
  // Each service gets its own generated Dockerfile, since web and workers start differently.
  const services = ciReleaseTargets(environmentSpec, binding.services, { region: context.region, gcpProjectId: context.gcpProjectId, environmentName,
    imageRepository: ci.imageRepository, releaseIdentity: ci.releaseIdentity })
    .map((target) => {
      if (!runtime) return target;
      try { return { ...target, generatedDockerfile: generatedContainerDockerfile(runtime, environmentSpec.services[target.name]?.startCommand) }; } catch { return target; }
    });
  const branch = environmentSpec.deploy?.branch ?? 'main';
  const packageTokenSecret = buildTokenKey(spec, environmentName);
  const releaseCommand = ciReleaseCommand(environmentSpec, binding.engine?.releaseJob, services);
  if (releaseCommand && 'blocked' in releaseCommand) return releaseCommand;
  return {
    environmentName, branch, production: environmentSpec.production, autoDeploy: environmentSpec.deploy?.autoDeploy, gcpProjectId: context.gcpProjectId, region: context.region,
    provider: ci.provider, releaseIdentity: ci.releaseIdentity, services,
    ...(packageTokenSecret ? { packageTokenSecret } : {}),
    ...(releaseCommand ? { releaseCommand } : {}),
  };
}
