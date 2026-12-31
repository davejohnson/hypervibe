import { renameEnvironment } from '../application/environment-rename.js';
import { isValidSetupPlanId } from '../domain/plan/setup-authorization.js';
import { reviewDnsZone } from '../application/google-dns-setup.js';
import { transferGitHubRepository } from '../application/github-transfer.js';
import { recordedVersions, versionDisagreements } from '../domain/spec/software-versions.js';
import { environmentKey, mapSpecEnvironmentNames, publicSpec } from '../domain/spec/environment-names.js';
import path from 'node:path';
import { recordNewRegions } from '../domain/services/scaling-availability.service.js';
import { recordEnvironmentPurpose } from '../domain/spec/environment-purpose.js';
import { recordGcpProjectDefaults } from '../domain/spec/gcp-environment-defaults.js';
import { configuredWorkerMode } from '../domain/spec/worker-mode.js';
import { commandEnvironment } from '../application/command-environment.js';
import { recordNewCacheVersion, recordNewDatabaseSettings } from '../application/new-database-settings.js';
import { readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { initialGitHubSettings } from '../domain/spec/initial-github-settings.js';
import { ownerAccessReview } from '../application/owner-access-review.js';
import { normalizeGitSourceRepo, parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { isDeepStrictEqual } from 'node:util';
import { observeManagedEngineDatabase } from '../domain/services/engine-database-access.service.js';
import { planScheduleActivations } from '../domain/services/schedule-activation.service.js';
import { applyProjectCareDefaults } from '../domain/spec/project-care.js';
import { planDomainRedirects, redirectReviewStep } from '../application/domain-redirects.js';
import { projectDefaultBranch } from '../application/project-care-defaults.js';
import { engineWorkerStatus, isEngineManaged } from '../application/infrastructure-engine.js';
import { classifyPlanBlocks } from '../domain/plan/plan-block.js';
import {
  appliedContractMismatchResolutions,
  dnsPlanBlockResolutions,
  missingDelegatedInputResolutions,
  removedPushDeployResolutions,
} from '../application/resolutions.js';
import { planApiPolicy } from '../domain/services/api-policy.js';
import { collectProjectDeploymentHealth } from '../domain/services/health.service.js';
import type { CommandRegistrar } from '../application/commands.js';
import { progressCall } from '../application/run-progress.js';
import { z } from 'zod';
import { databaseTeardownVolumeProvider, providerRegistry } from '../domain/registry/provider.registry.js';
import { canonicalizeLegacyGitHubSpec, deepMergeSpec, SpecStore } from '../domain/spec/spec.store.js';
import {
  currentProjectSpecSchema, effectiveBranchCiAutoDeploy, projectSpecFieldsSchema,
  type EnvironmentSpec,
  type ProjectSpec,
} from '../domain/spec/spec.schema.js';
import { PlanService, type PlanOptions } from '../domain/plan/plan.service.js';
import { diffEnvironment } from '../domain/plan/diff.engine.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
/** Nothing was applied and the saved plan can no longer be used: planning again is read-only and gets its own review. */
const FRESH_PLAN = continueWith({ command: 'hv_plan', doing: 'making a fresh plan because the saved one can no longer be applied' });
import { hasActiveIosIntegration, planIosThroughRegistry } from '../domain/registry/ios-integration.registry.js';
import { missingAppStorePluginMessage } from '../domain/plan/ios-action.contract.js';
import { planCache } from '../domain/services/cache-plan.service.js';
import { planDatabaseResilience } from '../domain/services/database-resilience-plan.service.js';
import { planQueues } from '../domain/services/queue-plan.service.js';
import { planStorage } from '../domain/services/storage-plan.service.js';
import { planServiceVolumes } from '../domain/services/service-volume.service.js';
import { planDelegatedSecrets } from '../domain/services/delegated-secret.service.js';
import { deriveHypervibeSecretValues } from '../domain/services/hypervibe-secret-value.js';
import { withReceiptValidatedManagedSecretBindings } from '../domain/services/managed-secret-binding-receipts.js';
import { runtimeRolloutRequirements } from '../domain/services/runtime-rollout.service.js';
import { databaseConsumerReadiness, databaseConsumerRolloutRequirements, databaseConsumersUnknown } from '../domain/services/database-consumer-readiness.service.js';
import { planManagedCiAppliedSpecHash, planManagedCiDeploy } from '../domain/services/managed-ci.service.js';
import { environmentUsesGitHubActionsDeploy } from '../domain/services/ci-deploy.service.js';
import { matchesEnvironmentDeploymentContractHashForApply, matchesGitHubAppliedHash } from '../domain/services/deployment-contract.service.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import { parseEngineCiBinding } from '../domain/spec/engine-ci-binding.js';
import { resolveDevOpsSelection } from '../domain/spec/devops-selection.js';
import { retainedDatabaseStatus } from '../application/retained-diagnostics.js';
import { requiredConnectionChecklist } from '../application/spec-connections.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { CommandContext } from '../application/context.js';
import { projectField, envField } from './schemas.js';
import { commandSuccess, commandError, wrapCommandHandler, HvError, type CommandEnvelope, noSpec, invalidCall, continueWith, replanAfterFailure } from '../application/results.js';
import { describeMovedDomainRecord, syncMovedDomainRecord } from '../application/moved-domain-record.js';
import { planInfrastructureEngine } from '../application/infrastructure-engine.js';
import { engineBackupStatus } from '../application/engine-backup-status.js';
import { dailyBucketBackupGuidance, dailyBucketNames } from '../application/cloud-bucket-backups.js';
import { hostedDomainAdoptionStatus, planHostedDns, planHostedDomainAdoption } from '../application/dns-hosting.js';
import { planDomainHandoff, publicEdgeStatus } from '../application/domain-handoff.js';
import { projectStateCostEstimate } from '../application/project-management-state.js';
import { observeCloudflareWebDomainDrift } from '../application/cloudflare-domain-drift.js';
import { planEmailDns } from '../application/dns-integrations.js';
import { statusWithSpend } from '../application/environment-spend.js';
import { residencyWarnings } from '../application/data-residency.js';
import { awsEngine, cloudEngineFor, planSharedDatabaseRemoval } from '../application/cloud-engines.js';
import {
  actionScopedBlocksAllowedDuringApply,
  actionScopedBlocksRequiringConnectBeforeApply,
  connectionLocalEnvInputs,
  connectPageEnvKeys,
  connectionRecoveryDetails,
  connectionRecoveryHint,
  executePlanApply,
  planBlockRecovery,
  splitActionScopedConnectionBlocks,
  syncProjectGitRemoteUrl,
  type ConnectionBlock,
} from '../application/apply-plan.js';
import {
  githubCanonicalEnvironment,
  planGitHubInfrastructure,
  shouldPlanGitHubInfrastructure,
  unresolvedGitHubCheckRuntimeIssues,
} from '../domain/services/github-infrastructure.service.js';
import {
  findRepoRoot,
  readRepoSpecFile,
  repositoryMatchesProjectIdentity,
  repositoryProjectIdentity,
} from '../domain/spec/repo-spec-file.js';
import {
  preflightRepoEnvFiles,
  ensureRepoLocalEnv,
  removeRetiredConnectionSlots,
  repoEnvFileRemovalWarning,
  specLocalEnvRequirements,
  type LocalEnvRequirement,
  type RepoEnvFileWrite,
} from '../domain/spec/repo-env-file.js';
import {
  analyzeRepositoryRuntime,
  reviewRepositoryRuntime,
} from '../domain/spec/repository-runtime.js';
import { planStripeEnvironmentSync } from '../domain/services/stripe-env.service.js';
import { planEmail } from '../domain/services/email-plan.service.js';
import { inspectDomainSecurity } from '../domain/services/domain-security.service.js';
import { inspectWebhookReadiness } from '../domain/services/webhook-readiness.service.js';
import {
  firstMissingServiceExtensionFailure,
  firstProviderSpecValidationFailure,
  introducedProviderSpecValidationFailure,
} from '../domain/services/provider-spec-validation.js';
import { buildManagedDatabaseEnvVars } from '../domain/services/database-env.js';
import { buildCacheEnvVarsFromComponent } from '../domain/services/cache-env.js';
import type { ObservedState } from '../domain/ports/observe.port.js';
import { environmentResourceWarnings } from '../domain/services/environment-resource-parity.service.js';
import { incidentEmailSuggestions } from '../domain/spec/runtime-observation.js';
import {
  environmentVariableCoverage,
  introducedEnvironmentVariableCoverageIssues,
  type EnvironmentVariableCoverageReport,
} from '../domain/services/environment-variable-coverage.service.js';
import { isNativeAutoDeployAction, observedNativeAutoDeployByService, planProviderNativeDeploySources } from '../domain/services/provider-native-deploy-source.service.js';
import { isMaintenanceAction, planMaintenance } from '../domain/services/maintenance-plan.service.js';
import { parseEnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import { eligibleCredentialRequirements } from '../application/credential-plan-handoff.js';

// Re-exported for existing test imports; implementation lives in apply-plan.ts.
export { bootstrapActionResultFromSummary } from '../application/apply-plan.js';

function validateInstalledProviders(spec: ProjectSpec, environment?: string): void {
  throwProviderValidationFailure(firstProviderSpecValidationFailure(spec, environment));
}

function throwProviderValidationFailure(failure: ReturnType<typeof firstProviderSpecValidationFailure>): void {
  if (!failure) return;
  throw new HvError(
    'VALIDATION',
    failure.message,
    {
      hint: failure.hint,
      details: failure.details,
    }
  );
}

function providerNativeDeployChanges(
  nextSpec: ProjectSpec,
  previousSpec: ProjectSpec | null
): Array<{ environment: string; provider: string; branch?: string }> {
  const changes: Array<{ environment: string; provider: string; branch?: string }> = [];
  for (const [environmentName, environment] of Object.entries(nextSpec.environments)) {
    if (environment.deploy?.strategy !== 'branch' || environment.deploy.trigger !== 'native') {
      continue;
    }
    const previousEnvironment = previousSpec?.environments[environmentName];
    const alreadyNative =
      previousEnvironment?.hosting.provider === environment.hosting.provider
      && previousEnvironment.deploy?.strategy === 'branch'
      && previousEnvironment.deploy.trigger === 'native';
    if (!alreadyNative) {
      changes.push({
        environment: environmentName,
        provider: environment.hosting.provider,
        ...(environment.deploy.branch ? { branch: environment.deploy.branch } : {}),
      });
    }
  }
  return changes;
}

function nativeDeployConfirmationHint(changes: Array<{ environment: string; provider: string; branch?: string }>): string {
  const providerDetails = Array.from(new Set(
    changes
      .map((change) => {
        const metadata = providerRegistry.getMetadata(change.provider);
        if (!metadata?.orchestration?.nativeBranchDeploy?.needsGitHubAppAccess) return null;
        return `${metadata.displayName} native deploys require the ${metadata.displayName} GitHub App and project-member GitHub access.`;
      })
      .filter((value): value is string => Boolean(value))
  ));
  const providerDetail = providerDetails.length ? ` ${providerDetails.join(' ')}` : '';
  return `Provider-native branch deploys are provider-specific and are not Hypervibe's portable default. Do not switch from trigger="ci" to trigger="native" to avoid GitHub package-read/image credentials.${providerDetail} If the user explicitly wants provider-native deploys, rerun hv_spec with confirmNativeDeploy=true.`;
}

/**
 * Adds to whatever the command reports: what happened to the shared record of a moved address, and the software
 * versions the app records, so an agent can question an old or mismatched one wherever it reads status or a plan.
 */
function withSharedRecordNotes<Args>(run: (args: Args, notes: string[], versions: (spec: ProjectSpec) => void) => Promise<CommandEnvelope> | CommandEnvelope) {
  return async (args: Args): Promise<CommandEnvelope> => {
    const notes: string[] = [];
    let recorded: ReturnType<typeof recordedVersions> | undefined;
    const result = await run(args, notes, (spec) => { recorded = recordedVersions(spec.environments); });
    if (recorded) notes.push(...versionDisagreements(recorded));
    const data = result.ok && recorded && Object.keys(recorded).length && result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? { data: { ...result.data, recordedVersions: recorded } } : {};
    return notes.length || 'data' in data ? { ...result, ...data, ...(notes.length ? { warnings: [...(result.warnings ?? []), ...notes] } : {}) } : result;
  };
}

function summarizeActions(actions: PlanAction[]) {
  const counts: Record<string, number> = {};
  for (const action of actions) {
    counts[action.type] = (counts[action.type] ?? 0) + 1;
  }
  return counts;
}

function managedDatabaseContract(environment: EnvironmentSpec) {
  if (!environment.database) return undefined;
  return {
    provider: environment.database.provider,
    engine: environment.database.engine,
    canonicalEnvVars: ['DATABASE_URL', 'DIRECT_URL'],
    services: Object.fromEntries(
      Object.entries(environment.services).map(([serviceName, service]) => [
        serviceName,
        {
          aliases: service.databaseEnvAliases ?? {},
        },
      ])
    ),
  };
}

function runtimeHealthSummary(observed: ObservedState | null) {
  const failed = observed?.services
    .filter((service) => service.status === 'failed')
    .map((service) => service.name) ?? [];
  if (failed.length > 0) {
    return {
      status: 'failed',
      services: failed,
      reason: 'The provider reports a failed deployment. Inspect deployment/build logs with hv_logs before treating the environment as healthy.',
    };
  }
  return {
    status: 'unverified',
    reason: 'hv_status verifies desired infrastructure and managed variable attachment, not application behavior. Use hv_health for HTTP services and hv_logs source="service" errorsOnly=true for workers.',
  };
}

/** Normalize an observed service endpoint to a public http(s) origin. */
function sanitizeServiceUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw.includes('://') ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    return undefined;
  }
  return url.origin;
}

function sanitizeHostname(raw: string): string | undefined {
  const hostname = raw.trim().toLowerCase();
  if (hostname.length === 0 || hostname.length > 253) return undefined;
  const labels = hostname.split('.');
  if (labels.length < 2) return undefined;
  if (labels.some((label) => (
    label.length === 0
    || label.length > 63
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  ))) {
    return undefined;
  }
  return hostname;
}

function sanitizeCustomDomains(domains: string[]): string[] {
  return [...new Set(domains.flatMap((domain) => {
    const hostname = sanitizeHostname(domain);
    return hostname ? [hostname] : [];
  }))];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function booleanField(record: Record<string, unknown> | null, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function stringArrayField(record: Record<string, unknown> | null, key: string): string[] | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return strings.length > 0 ? strings : undefined;
}

function gitRemoteUrlFromSpecInput(spec: Record<string, unknown>): string | undefined {
  const value = spec.gitRemoteUrl;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function freshProjectCandidate(projectRef?: string): {
  name: string;
  gitRemoteUrl?: string;
} | null {
  const repoRoot = findRepoRoot();
  if (!repoRoot) return null;
  const requestedProject = projectRef?.trim();
  const { gitRemoteUrl, projectName: repositoryProject } = repositoryProjectIdentity(repoRoot);
  if (
    requestedProject
    && repositoryProject
    && requestedProject.toLowerCase() !== repositoryProject.toLowerCase()
  ) {
    return null;
  }
  const name = requestedProject || repositoryProject;
  if (!name) return null;
  return {
    name,
    ...(gitRemoteUrl ? { gitRemoteUrl } : {}),
  };
}

function repositoryRootForProject(projectName: string): string | null {
  return freshProjectCandidate(projectName)?.name === projectName
    ? findRepoRoot()
    : null;
}

function projectWithSpecGitRemoteUrl(project: Project, spec: ProjectSpec): Project {
  const gitRemoteUrl = spec.gitRemoteUrl?.trim();
  return gitRemoteUrl && gitRemoteUrl !== project.gitRemoteUrl
    ? { ...project, gitRemoteUrl }
    : project;
}

function repositoryPlanHint(spec: ProjectSpec, offerEmail: boolean): string | undefined {
  const hints: string[] = [];
  if (offerEmail) hints.push('Offer incident email without blocking launch. Never infer recipients. With consent, use hv_spec to set alarms to true and alarmEmail to one address or a list of 2–16 distinct addresses in each selected environment. To decline, set only alarmEmail to false. Preview changes with hv_plan.');
  if (githubCanonicalEnvironment(spec) && Object.values(spec.environments).some(isEngineManaged)) {
    hints.push('Review GitHub files and settings with hv_plan scope="repository". Use hv_plan without a scope to review cloud infrastructure.');
  }
  return hints.join(' ') || undefined;
}

function mergeLocalEnvWrites(
  ...writes: Array<RepoEnvFileWrite | undefined>
): RepoEnvFileWrite | undefined {
  const present = writes.filter((write): write is RepoEnvFileWrite => Boolean(write));
  if (present.length === 0) return undefined;
  const primary = present[0];
  const sameFile = present.filter((write) => write.path === primary.path);
  return {
    path: primary.path,
    addedKeys: [...new Set(sameFile.flatMap((write) => write.addedKeys))].sort(),
    commentedKeys: [...new Set(sameFile.flatMap((write) => write.commentedKeys))].sort(),
    ...(sameFile.some((write) => (write.activatedKeys?.length ?? 0) > 0)
      ? { activatedKeys: [...new Set(sameFile.flatMap((write) => write.activatedKeys ?? []))].sort() }
      : {}),
    ...(sameFile.some((write) => (write.removedKeys?.length ?? 0) > 0)
      ? { removedKeys: [...new Set(sameFile.flatMap((write) => write.removedKeys ?? []))].sort() }
      : {}),
    ...(sameFile.some((write) => write.permissionsUpdated === true)
      ? { permissionsUpdated: true }
      : {}),
    ...(present.find((write) => write.gitignorePath)?.gitignorePath
      ? { gitignorePath: present.find((write) => write.gitignorePath)!.gitignorePath }
      : {}),
    ...(present.some((write) => write.gitignoreUpdated !== undefined)
      ? { gitignoreUpdated: present.some((write) => write.gitignoreUpdated === true) }
      : {}),
  };
}

interface ProjectEnvLocation {
  source?: { kind: 'repo'; path: string } | { kind: 'local' };
  projectName?: string;
  projectGitRemoteUrl?: string;
}

function projectEnvRoot(params: ProjectEnvLocation) {
  const candidateRoot = params.source?.kind === 'repo'
    ? findRepoRoot(params.source.path)
    : findRepoRoot();
  const root = candidateRoot && (
    params.source?.kind === 'repo'
    || (
      params.projectName
      && repositoryMatchesProjectIdentity(
        candidateRoot,
        params.projectName,
        params.projectGitRemoteUrl
      )
    )
  )
    ? candidateRoot
    : null;
  if (!root) return undefined;
  if (params.source?.kind !== 'repo' && params.projectName) {
    const checkoutSpec = readRepoSpecFile(root);
    if (checkoutSpec && checkoutSpec.spec.project !== params.projectName) {
      // Folder/remote matching is only a fallback for local-only projects. A
      // conflicting committed spec owns this checkout, so never add the
      // selected local project's credential slots to its dotenv files.
      return undefined;
    }
  }
  return root;
}

function ensureProjectLocalEnv(params: ProjectEnvLocation & {
  spec: ProjectSpec;
  connectionBlocks: ConnectionBlock[];
}): RepoEnvFileWrite | undefined {
  const root = projectEnvRoot(params);
  if (!root) return;
  const specRequirements = specLocalEnvRequirements(params.spec);
  const connectionRequirements = [
    ...connectionLocalEnvInputs(params.connectionBlocks).map((input): LocalEnvRequirement => ({
      key: input.envKey,
      comment: `${input.comment}; add the value locally, then reference this key with hv_connections.`,
    })),
  ];
  const requirements = [...specRequirements, ...connectionRequirements];
  const written = requirements.length ? ensureRepoLocalEnv(root, requirements) : undefined;
  // Keys now pasted on the local page leave their old empty slots behind; clear those, never one still asked for here.
  const stillAsked = new Set(connectionRequirements.map((requirement) => requirement.key));
  const cleared = removeRetiredConnectionSlots(root, connectPageEnvKeys().filter((key) => !stillAsked.has(key)));
  return mergeLocalEnvWrites(written, cleared);
}

export function registerCoreTools(commands: CommandRegistrar, ctx: CommandContext): void {
  const specStore = new SpecStore();
  const planService = new PlanService();

  commands.register(
    'hv_spec',
    'Read or update the desired-state ProjectSpec used by hv_plan. Omit spec to read; in a fresh git repository, that returns an uninitialized contract with detected runtime and script evidence. Passing spec merges by default (use replace=true for full replacement, null to delete a field) and syncs .hypervibe/spec.json in git worktrees. Secret declarations contain ownership and targets, never values.',
    {
      project: projectField,
      spec: z.record(z.string(), z.unknown()).optional().describe('Full ProjectSpec or partial patch (omit to read). Top-level fields: project, runtime, github, secrets (optional per-service scoping on GCP/AWS/Azure), primaryEnvironment, environments (hosting, services, databases, caches, storage, queues, domains, email, deploy, migrations, iOS).'),
      renameEnvironment: z.object({ from: z.string().min(1), to: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/) }).strict().optional()
        .describe('Rename an environment while keeping its release, secret, provider and history keys. Use alone with optional project.'),
      githubTransfer: z.object({ from: z.string().min(1), confirm: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional()
        .describe('After GitHub moves a repo, preview with previous owner/name alone with project, then repeat with confirm after approval.'),
      replace: z.boolean().optional().describe('Replace the entire spec instead of merging.'),
      confirmNativeDeploy: z.boolean().optional().describe('Required when setting deploy.trigger="native".'),
    },
    wrapCommandHandler(async ({ project: projectRef, spec, replace, confirmNativeDeploy, renameEnvironment: rename, githubTransfer }) => {
      if (githubTransfer) {
        if (!projectRef || rename || spec || replace !== undefined || confirmNativeDeploy !== undefined)
          return commandError('VALIDATION', 'Use githubTransfer alone with the project name.');
        return transferGitHubRepository(ctx, projectRef, githubTransfer);
      }
      if (rename) {
        if (spec || replace !== undefined || confirmNativeDeploy !== undefined) return commandError('VALIDATION', 'Use renameEnvironment in its own settings change.');
        const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true });
        return commandSuccess(renameEnvironment(ctx, project, rename.from, rename.to));
      }
      if (!spec) {
        if (replace !== undefined || confirmNativeDeploy !== undefined) {
          return commandError('VALIDATION', 'replace and confirmNativeDeploy require spec input.', {
            hint: 'Pass spec to update desired state, or omit mutation fields to read it.',
          });
        }
        const project = ctx.resolveProject({ project: projectRef });
        if (!project) {
          const candidate = freshProjectCandidate(projectRef);
          if (!candidate) {
            ctx.resolveProjectOrThrow({ project: projectRef });
            throw new Error('Project resolution unexpectedly returned no result.');
          }
          const repositoryRuntime = analyzeRepositoryRuntime(findRepoRoot());
          const example = `hv_spec project="${candidate.name}" spec={"project":"${candidate.name}","environments":{...}}`;
          return commandSuccess({
            initialized: false,
            project: {
              name: candidate.name,
              gitRemoteUrl: candidate.gitRemoteUrl ?? null,
            },
            revision: null,
            specSource: null,
            spec: null,
            repositoryRuntime,
            bootstrap: {
              required: true,
              nextCommand: 'hv_spec',
              requiredSpecFields: ['project', 'environments'],
              guidance: 'For a site launch, create one environment, record it as primaryEnvironment and give it a live release policy. Add a preview only when requested. Choose names for the user and respect a request for a single environment. Review consequential actions through hv_plan before applying.',
              ...(repositoryRuntime.runtime
                ? { suggestedRuntime: repositoryRuntime.runtime }
                : {}),
            },
          }, {
            hint: `This is a normal fresh-project state. ${repositoryRuntime.guidance} Inspect the repository and choose its desired environments and providers, then initialize it with ${example}. Do not run hv_plan or hv_deploy before that write succeeds.`,
            next: ['hv_spec'],
            agentInstruction: {
              action: 'continue',
              message: 'This repository is not initialized yet. Continue by inspecting the repository and calling hv_spec with its complete initial desired state; do not stop merely because no prior Hypervibe project exists.',
            },
          });
        }
        const result = specStore.get(project);
        if (!result) {
          return commandError('NOT_FOUND', `Project "${project.name}" has no spec yet.`, {
            hint: 'Define one by calling hv_spec with spec input.',
          });
        }
        const missingExtension = firstMissingServiceExtensionFailure(result.spec);
        if (missingExtension) {
          return commandError('UNSUPPORTED', missingExtension.message, {
            hint: missingExtension.hint,
            details: missingExtension.details,
          });
        }
        const gitRemoteUrl = project.gitRemoteUrl ?? result.spec.gitRemoteUrl ?? null;
        const repositoryRuntime = analyzeRepositoryRuntime(repositoryRootForProject(project.name));
        const runtimeReview = reviewRepositoryRuntime(result.spec.runtime, repositoryRuntime);
        const checkRuntimeIssues = result.spec.github
          ? unresolvedGitHubCheckRuntimeIssues(result.spec.github, result.spec.runtime)
          : [];
        const emailOffer = incidentEmailSuggestions(result.spec);
        const warnings = [
          ...(result.adopted && result.source?.kind === 'repo'
            ? [`${result.source.path} changed outside hypervibe; recorded as revision ${result.revision}.`] : []),
          ...(runtimeReview.status === 'review-required' ? [runtimeReview.message] : []),
          ...checkRuntimeIssues,
          ...environmentResourceWarnings(result.spec),
          ...emailOffer,
          ...residencyWarnings(result.spec),
        ];
        return commandSuccess({
          project: { id: project.id, name: project.name, gitRemoteUrl },
          revision: result.revision,
          specSource: result.source ?? { kind: 'local' },
          spec: publicSpec(result.spec),
          ...(result.spec.environmentNames && { environmentKeys: Object.fromEntries(Object.entries(result.spec.environmentNames).map(([key, name]) => [name, key])) }),
          repositoryRuntime,
          runtimeReview,
          connections: requiredConnectionChecklist(ctx, result.spec, { gitRemoteUrl: project.gitRemoteUrl }),
        }, { warnings, hint: repositoryPlanHint(result.spec, emailOffer.length > 0) });
      }

      const specProject = typeof spec.project === 'string' && spec.project.trim()
        ? spec.project.trim()
        : undefined;
      let project = ctx.resolveProject({ project: projectRef });
      let newProject: { name: string; gitRemoteUrl?: string } | null = null;
      if (project && specProject && specProject !== project.name) {
        throw new HvError('VALIDATION', `Spec project "${specProject}" does not match selected project "${project.name}".`, {
          details: { selectedProject: project.name, specProject },
          hint: 'Remove spec.project from the patch or make it match the selected Hypervibe project.',
        });
      }
      if (!project) {
        const requestedProject = projectRef?.trim();
        if (requestedProject && specProject && requestedProject !== specProject) {
          throw new HvError('VALIDATION', `Spec project "${specProject}" does not match selected project "${requestedProject}".`, {
            details: { selectedProject: requestedProject, specProject },
            hint: 'Use the same project name in project and spec.project.',
          });
        }
        const name = specProject || requestedProject;
        if (!name) {
          throw new HvError('NOT_FOUND', 'No project found and no name provided.', {
            hint: 'Pass project (or spec.project) to create a new project.',
          });
        }
        const localCandidate = freshProjectCandidate(name);
        const gitRemoteUrl = gitRemoteUrlFromSpecInput(spec)
          ?? (localCandidate?.name === name ? localCandidate.gitRemoteUrl : undefined);
        newProject = {
          name,
          ...(gitRemoteUrl ? { gitRemoteUrl } : {}),
        };
      }

      let result;
      let changed: { fields: string[]; environments: string[] };
      let careWarnings: string[] = [];
      let coverageReport: EnvironmentVariableCoverageReport = { complete: true, issues: [] };
      try {
        const projectName = project?.name ?? newProject!.name;
        const previousRevision = project ? specStore.latestRevision(project.id) : 0;
        const previousSpec = project ? specStore.preview(project, spec) : null;
        const baseSpec = previousSpec ?? { version: 1 as const, project: projectName, environments: {} };
        if (Object.hasOwn(spec, 'environmentNames')) throw new HvError('VALIDATION', 'Use renameEnvironment to change an environment’s name.');
        const names = previousSpec?.environmentNames;
        if (names) spec = mapSpecEnvironmentNames(spec, name => environmentKey(names, name));
        const mergedInput = replace
          ? {
            version: 1,
            project: projectName,
            ...spec,
            ...(names && { environmentNames: names }),
          }
          : deepMergeSpec(baseSpec, spec);
        // A settings edit may remove an environment; retire just that name together with its declaration.
        if (names && mergedInput && typeof mergedInput === 'object') {
          const merged = mergedInput as Record<string, unknown>;
          const remaining = Object.fromEntries(Object.entries(names).filter(([key]) => Object.hasOwn(asRecord(merged.environments) ?? {}, key)));
          if (Object.keys(remaining).length) merged.environmentNames = remaining; else delete merged.environmentNames;
        }
        const repositoryRuntime = analyzeRepositoryRuntime(repositoryRootForProject(projectName));
        const mergedRecord = asRecord(mergedInput);
        const repositoryMatchesProject = !project
          && freshProjectCandidate(projectName)?.name === projectName;
        const candidateInput = !previousSpec
          && repositoryMatchesProject
          && mergedRecord
          && !Object.prototype.hasOwnProperty.call(mergedRecord, 'runtime')
          && repositoryRuntime.runtime
          ? { ...mergedRecord, runtime: repositoryRuntime.runtime }
          : mergedInput;
        const canonicalInput = canonicalizeLegacyGitHubSpec(candidateInput);
        const checkout = repositoryMatchesProject ? repositoryRootForProject(projectName) : null;
        const initialRoot = checkout && repositoryMatchesProjectIdentity(checkout, projectName, newProject?.gitRemoteUrl) ? checkout : null;
        const initialInput = newProject && !(initialRoot && readRepoSpecFile(initialRoot))
          ? initialGitHubSettings(canonicalInput, newProject.gitRemoteUrl, initialRoot)
          : canonicalInput;
        const careCheckout = repositoryRootForProject(projectName);
        const careRoot = careCheckout && repositoryMatchesProjectIdentity(careCheckout, projectName, newProject?.gitRemoteUrl ?? project?.gitRemoteUrl)
          ? careCheckout : null;
        const existingRepositorySpec = careRoot ? readRepoSpecFile(careRoot) : null;
        const previous = previousSpec ?? existingRepositorySpec?.spec;
        const existingEnvironments = previous?.environments ?? {};
        const candidateSpec = projectSpecFieldsSchema.parse(initialInput);
        recordEnvironmentPurpose(candidateSpec, previous);
        const github = parseGitHubRepoFromRemote(candidateSpec.gitRemoteUrl ?? newProject?.gitRemoteUrl ?? project?.gitRemoteUrl);
        const existing = Object.values(existingEnvironments);
        for (const [name, { hosting, deploy, production }] of Object.entries(candidateSpec.environments)) {
          const saved = existingEnvironments[name]?.hosting;
          if (saved) {
            if (replace && saved.provider === hosting.provider && saved.region) hosting.region ??= saved.region;
            continue;
          }
          if (deploy?.strategy === 'branch') deploy.autoDeploy ??= effectiveBranchCiAutoDeploy(undefined, production);
          if (!github || !['cloudrun', 'aws', 'azure'].includes(hosting.provider)) continue;
          const sameCloud = existing.filter(env => env.hosting.provider === hosting.provider);
          if (!existing.length || (sameCloud.length && sameCloud.every(env => env.hosting.managementState === 'project'))) {
            hosting.managementState ??= 'project';
          }
        }
        const patches = asRecord(spec.environments);
        if (!replace && previousSpec) {
          for (const gap of environmentVariableCoverage(candidateSpec).issues) {
            if (gap.reason !== 'missing_environment' || !gap.environment) continue;
            const envPatch = asRecord(patches?.[gap.environment]);
            if (asRecord(envPatch?.envVars)?.[gap.key] !== null
              || !Object.hasOwn(previousSpec.environments[gap.environment]?.envVars ?? {}, gap.key)) continue;
            const env = candidateSpec.environments[gap.environment]!;
            env.envVarExceptions = [...(env.envVarExceptions ?? []), gap.key];
          }
        }
        const retained = project ? ctx.repos.environments.findByProjectId(project.id)
          : Object.entries(careRoot && readRepoBindingsFile(projectName, careRoot)?.document.environments || {})
            .map(([name, env]) => ({ name, platformBindings: env.platformBindings }));
        const installedEnvironments = new Set(retained.map(env => env.name));
        recordNewRegions(candidateSpec, previous, installedEnvironments);
        recordNewCacheVersion(candidateSpec, previous);
        const bindings = Object.fromEntries(retained.map(env => [env.name, env.platformBindings]));
        recordGcpProjectDefaults(candidateSpec, new Set([...Object.keys(existingEnvironments), ...Object.keys(bindings)]), name => bindings[name]);
        if (Object.values(candidateSpec.environments).some(env => env.database && isEngineManaged(env))) {
          recordNewDatabaseSettings(candidateSpec, previous, bindings);
        }
        if (newProject && !existingRepositorySpec) {
          candidateSpec.projectCare ??= { alarms: true, backups: true };
          if (newProject.gitRemoteUrl) candidateSpec.gitRemoteUrl ??= newProject.gitRemoteUrl;
        }
        careWarnings = await applyProjectCareDefaults(candidateSpec, previous ?? null,
          repository => projectDefaultBranch(repository, careRoot), {
            recordedRemote: project?.gitRemoteUrl ?? undefined,
            installedEnvironments,
            clearedDeploy: name => asRecord(patches?.[name])?.deploy === null,
          });
        currentProjectSpecSchema.parse(candidateSpec);
        const before = asRecord(previousSpec) ?? {};
        const beforeEnvironments = previousSpec?.environments ?? {};
        const changedKeys = (old: Record<string, unknown>, next: Record<string, unknown>) =>
          [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(key => !isDeepStrictEqual(old[key], next[key])).sort();
        changed = { fields: changedKeys(before, candidateSpec), environments: changedKeys(beforeEnvironments, candidateSpec.environments) };
        coverageReport = environmentVariableCoverage(candidateSpec);
        const introducedCoverageIssues = introducedEnvironmentVariableCoverageIssues(previousSpec, candidateSpec);
        if (introducedCoverageIssues.length > 0) {
          throw new HvError('VALIDATION', 'Environment-variable coverage is incomplete.', {
            details: introducedCoverageIssues,
            hint: introducedCoverageIssues.map(issue => issue.reason === 'missing_environment'
              ? `Set a value or managed-secret target for ${issue.key} in ${issue.environment}, or add ${issue.key} to that environment's envVarExceptions if it does not apply there.`
              : `Use a consistent managed-secret or ordinary declaration for ${issue.key} across its release environments.`).join(' '),
            agentInstruction: { action: 'continue', message: 'The proposed changes were not saved. Correct the listed declarations and retry hv_spec.' },
          });
        }
        const nativeChanges = providerNativeDeployChanges(candidateSpec, previousSpec);
        if (nativeChanges.length > 0 && !confirmNativeDeploy) {
          throw new HvError('CONFIRM_REQUIRED', 'Provider-native branch deploys require explicit confirmation.', {
            details: nativeChanges,
            hint: nativeDeployConfirmationHint(nativeChanges),
          });
        }
        throwProviderValidationFailure(introducedProviderSpecValidationFailure(previousSpec, candidateSpec));
        if (!project) {
          const initialHostingProvider = Object.values(candidateSpec.environments)[0]?.hosting.provider;
          project = ctx.repos.projects.create({
            ...newProject!,
            ...(initialHostingProvider ? { defaultPlatform: initialHostingProvider } : {}),
          });
        }
        result = specStore.replacePreview(project, candidateSpec, {
          revision: previousRevision, spec: previousSpec ?? existingRepositorySpec?.spec ?? null,
        }, spec);
      } catch (error) {
        if (error instanceof z.ZodError) {
          throw new HvError('VALIDATION', 'Spec failed validation.', {
            details: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            hint: 'Fix the listed fields and retry hv_spec.',
            agentInstruction: { action: 'continue', message: 'Correct the listed fields and retry hv_spec.' },
          });
        }
        throw error;
      }
      if (!project) {
        throw new Error('Project initialization completed without a project record.');
      }
      project = syncProjectGitRemoteUrl(ctx, project, result.spec);
      const connections = requiredConnectionChecklist(ctx, result.spec, {
        environments: changed.fields.every(key => key === 'environments') ? changed.environments : undefined,
        gitRemoteUrl: project.gitRemoteUrl,
      });
      const localEnv = mergeLocalEnvWrites(
        result.localEnv,
        ensureProjectLocalEnv({
          source: result.source,
          projectName: project.name,
          projectGitRemoteUrl: project.gitRemoteUrl,
          spec: result.spec,
          connectionBlocks: connections.missing,
        })
      );
      const repositoryRuntime = analyzeRepositoryRuntime(repositoryRootForProject(project.name));
      const runtimeReview = reviewRepositoryRuntime(result.spec.runtime, repositoryRuntime);
      const checkRuntimeIssues = result.spec.github
        ? unresolvedGitHubCheckRuntimeIssues(result.spec.github, result.spec.runtime)
        : [];
      const nativeDeploys = providerNativeDeployChanges(result.spec, null);
      const emailOffer = incidentEmailSuggestions(result.spec);
      const warnings = [
        ...careWarnings,
        ...environmentResourceWarnings(result.spec),
        ...emailOffer,
        ...residencyWarnings(result.spec),
        ...(nativeDeploys.length > 0 ? [nativeDeployConfirmationHint(nativeDeploys)] : []),
        ...(runtimeReview.status === 'review-required' ? [runtimeReview.message] : []),
        ...checkRuntimeIssues,
        ...(result.removedEnvironmentEnvFiles ?? []).filter((file) => !file.removed).map(repoEnvFileRemovalWarning),
        ...(coverageReport.issues.length > 0
          ? [`The spec has ${coverageReport.issues.length} pre-existing or rename-exposed environment-variable declaration gap(s). These are not proof of missing live variables. Existing values and ownership remain unchanged; new input gaps are blocked.`]
          : []),
      ];

      return commandSuccess(
        {
          project: { id: project.id, name: project.name, gitRemoteUrl: project.gitRemoteUrl ?? null },
          revision: result.revision,
          specSource: result.source ?? { kind: 'local' },
          envTemplate: result.envTemplate ?? null,
          environmentEnvFiles: result.environmentEnvFiles ?? [],
          removedEnvironmentEnvFiles: result.removedEnvironmentEnvFiles ?? [],
          localEnv: localEnv ?? null,
          changed,
          runtimeReview,
          environmentVariableCoverage: coverageReport,
          connections,
        },
        {
          hint: [repositoryPlanHint(result.spec, emailOffer.length > 0), connections.missing.length > 0
            ? 'Follow each returned connectionAction with hv_connections. For other missing connections use action="describe" with the provider, project and scope.'
            : undefined].filter(Boolean).join(' ') || undefined,
          warnings,
          next: connections.missing.length > 0 ? ['hv_connections', 'hv_plan'] : ['hv_plan'],
        }
      );
    })
  );

  commands.register(
    'hv_plan',
    'Observe live infrastructure, diff it against the desired spec, and persist an executable plan. Returns planId, reviewUrl, htmlPath, and non-noop actions for hv_apply. Hypervibe-owned secrets are generated inside the encrypted plan boundary; external secrets use secretRefs and are never returned. Missing connections block unsafe work. Use scope to isolate targeted work (including scope="retained-cleanup" for retained resource deletion); pass services to restrict a full plan.',
    {
      project: projectField,
      env: envField,
      intent: z.enum(['remove']).optional().describe('Requires scope="shared-database".'),
      scope: z.enum(['full', 'repository', 'pause-autodeploy', 'retained-cleanup', 'secrets', 'backups', 'spend', 'database-import', 'recaptcha', 'recaptcha-install', 'turnstile', 'turnstile-install', 'email-routing', 'dns-zone', 'domain-redirects', 'infrastructure', 'teardown', 'shared-database', 'domain-adoption', 'domain-handoff']).optional().describe('Plan scope (default full; GCP/AWS/Azure always plan via OpenTofu, alias infrastructure, without releasing code): repository (GitHub files/settings), pause-autodeploy (disable native push deploys), secrets (update delegated secretRefs in managed CI), backups (isolated backup setup), database-import (trusted local PostgreSQL backup to an empty dedicated Google database), spend (capped AWS/GCP billing report), recaptcha / recaptcha-install, turnstile / turnstile-install, email-routing (Cloudflare Email Routing), dns-zone (empty public zone only), domain-redirects (Cloudflare canonical redirects), domain-adoption (import existing DNS), domain-handoff (move adopted domain), teardown (remove whole GCP/AWS/Azure environment), shared-database (with intent="remove", two-step GCP shared DB server removal), retained-cleanup (destroy retained resources from hv_import).'),
      postgresArchive: z.string().min(1).optional().describe('scope="database-import" only. Absolute path to a trusted local pg_dump -Fc file ending in .dump.'),
      services: z.array(z.string().min(1)).optional().describe('Restrict a full plan to this subset of spec services.'),
      envVars: z.record(z.string(), z.string()).optional().describe('One-off env var overrides encrypted in this plan (wins over .env/spec). Put durable values in spec.'),
      envFile: z.string().optional().describe('Local .env file to load as encrypted deploy input (reads .env.<env> plus missing keys from .env; read-only).'),
      includeEnvFile: z.boolean().optional().describe('Set false to skip default repo .env input. Ignored for scope="repository".'),
      deleteFinalSnapshot: z.boolean().optional().describe('scope="teardown" only: also delete the database final snapshot (default keeps it).'),
      secretRefs: z.record(z.string(), z.string()).optional().describe('Chat-safe references for delegated secret slots (env:NAME, dotenv:/abs/.env#KEY, file:/abs/path, aws-secrets://name#key, stripe-projects://...); never raw secrets.'),
      retireForwarder: z.boolean().optional().describe('scope="domain-handoff" only: delete the unused forwarding Worker after direct HTTPS cutover.'),
      allowPendingCertificate: z.boolean().optional().describe('scope="domain-handoff" only: for non-production hostnames, switch DNS before certificate issuance.'),
      sharedRecord: z.enum(['use-shared', 'keep-local']).optional().describe('scope="domain-handoff" only: resolve a local vs shared moved-domain record conflict after asking the user.'),
      acceptLiveSecrets: z.array(z.string().min(1)).optional().describe('Delegated secret keys already set on the host to accept as-is (records fingerprint, writes nothing).'),
    },
    wrapCommandHandler(withSharedRecordNotes(async ({ project: projectRef, env, scope, postgresArchive, intent, services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets, deleteFinalSnapshot, sharedRecord, allowPendingCertificate, retireForwarder }, sharedNotes, versions) => {
      if (scope === 'database-import') {
        if (!projectRef || !env?.trim() || !postgresArchive || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, deleteFinalSnapshot, sharedRecord, allowPendingCertificate, retireForwarder].some(value => value !== undefined)) {
          return invalidCall('A database import takes only project, env, scope and postgresArchive.');
        }
      } else if (postgresArchive !== undefined) return invalidCall('A backup file requires scope="database-import".');
      const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true,
        ...(scope === 'database-import' && { bindings: { env } }) });
      if (retireForwarder && (scope !== 'domain-handoff' || allowPendingCertificate)) return commandError('VALIDATION', 'Retiring a forwarding script requires a completed direct hostname transfer.');
      if (allowPendingCertificate !== undefined && scope !== 'domain-handoff') return invalidCall('allowPendingCertificate applies to scope="domain-handoff" only.');
      if (sharedRecord !== undefined && scope !== 'domain-handoff') {
        return invalidCall('sharedRecord applies to scope="domain-handoff" only.', { next: ['hv_plan'] });
      }
      if (deleteFinalSnapshot !== undefined && scope !== 'teardown') {
        return invalidCall('deleteFinalSnapshot applies to scope="teardown" only.', { next: ['hv_plan'] });
      }
      if ((scope === 'shared-database') !== (intent === 'remove')) {
        return commandError('VALIDATION', 'To remove the app\'s shared database server use scope="shared-database" together with intent="remove".', { next: ['hv_plan'] });
      }
      if (scope === 'dns-zone') {
        if (!projectRef || !env?.trim() || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, sharedRecord, allowPendingCertificate, retireForwarder].some(value => value !== undefined)) {
          return invalidCall('DNS zone setup takes only project, env and scope.');
        }
        const result = await reviewDnsZone(ctx, project.name, env.trim(), { mode: 'preview' });
        return commandSuccess(result, 'planId' in result ? { agentInstruction: { action: 'ask_user',
          message: 'Review creating this empty DNS zone in the browser. Google charges for the zone even before traffic moves.' } } : {});
      }
      if (scope === 'shared-database') {
        // The server belongs to the app, not to an environment: this plan takes no deploy inputs and no environment's spec.
        if ([services, envVars, envFile, includeEnvFile, secretRefs].some((value) => value !== undefined)) {
          return invalidCall('Removing the shared database server takes only project, scope and intent (and env when the app spans several Google projects or regions).', { next: ['hv_plan'] });
        }
        const saved = specStore.get(project);
        if (!saved) throw noSpec(project.name);
        const planned = await planSharedDatabaseRemoval(ctx, { project, specRevision: saved.revision, ...(env?.trim() ? { environmentName: env.trim() } : {}) });
        if ('blocked' in planned) {
          return commandError('VALIDATION', 'Removing the shared database server is blocked.', {
            details: {
              blocked: planned.blocked,
              ...(planned.diagnostics?.length ? { diagnostics: planned.diagnostics } : {}),
            },
            next: ['hv_plan'],
          });
        }
        return commandSuccess({
          planId: planned.planRunId, ...ctx.repos.runs.planReport(planned.planRunId), scope, specRevision: planned.specRevision,
          actions: planned.actions.map(({ metadata: _metadata, ...action }) => action), confirmActions: planned.confirmActions,
        }, {
          warnings: planned.warnings,
          hint: `Review this with the user, then hv_apply with planId and confirmActions exactly ${JSON.stringify(planned.confirmActions)}. The step is refused, with nothing changed, if any database is on the server at that moment.${planned.actions[0]?.type === 'destroy' ? '' : ' Afterwards run this same hv_plan again to plan the deletion itself.'}`,
          next: ['hv_apply'],
        });
      }
      const routingSpec = scope === 'backups' ? specStore.getForInspection(project) : specStore.get(project);
      if (routingSpec) versions(routingSpec.spec);
      const repositoryOnly = scope === 'repository';
      if (repositoryOnly && [services, envVars, envFile, includeEnvFile, secretRefs, intent].some(value => value !== undefined)) {
        return invalidCall('Repository planning takes only project, scope and the optional canonical environment.', { next: ['hv_plan'] });
      }
      const routingEnvironment = routingSpec ? commandEnvironment(routingSpec.spec, env, scope) : env?.trim() || ctx.resolveEnvironmentOrThrow(project).name;
      // A moved address is decided from the copy teammates share. Agree the two copies before any plan reads the record.
      if (routingSpec && scope !== 'repository' && scope !== 'database-import') {
        const shared = await syncMovedDomainRecord(ctx, { project, spec: routingSpec.spec, environmentName: routingEnvironment }, sharedRecord);
        if (shared.blocked) {
          return commandError('VALIDATION', 'The record of a moved address needs a decision before this environment can be planned.', { details: { blocked: [shared.blocked] },
            agentInstruction: { action: 'stop_and_report', message: 'Report the blocker in plain language. If it asks which copy to use, the decision belongs to the user. Use what they have already said they are doing to recommend one copy and say why, then ask; do not choose for them.' }, next: ['hv_plan'] });
        }
        sharedNotes.push(...shared.notes, ...(scope === 'domain-handoff' && shared.singleComputer ? [shared.singleComputer] : []));
      }
      const cloudRunEnvironment = routingSpec?.spec.environments[routingEnvironment]?.hosting.provider === 'cloudrun';
      const retainedEnvironment = ctx.repos.environments.findByProjectAndName(project.id, routingEnvironment);
      const selected = routingSpec?.spec.environments[routingEnvironment];
      if (scope === 'pause-autodeploy') {
        if ([services, envVars, envFile, includeEnvFile, secretRefs, intent].some(value => value !== undefined)) {
          return invalidCall('Pausing automatic releases takes only project, env and scope.');
        }
        const native = selected && providerRegistry.getMetadata(selected.hosting.provider)?.orchestration?.nativeBranchDeploy;
        if (!native?.environmentAutoDeploy || selected?.deploy?.strategy !== 'branch' || selected.deploy.trigger !== 'native') {
          return commandError('VALIDATION', 'Select an existing environment that deploys through a supported native GitHub branch connection.');
        }
      }
      if (scope === 'recaptcha' || scope === 'recaptcha-install') {
        if (!routingSpec || !selected || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, deleteFinalSnapshot].some(value => value !== undefined)) {
          return invalidCall('A Google reCAPTCHA review takes only project, environment and scope.');
        }
        const { planRecaptcha } = await import('../application/recaptcha.js');
        const planned = await planRecaptcha(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision,
          environmentName: routingEnvironment }, scope);
        if ('blocked' in planned) return commandError('VALIDATION', planned.blocked!);
        const matched = scope === 'recaptcha-install' && !planned.confirmActions.length;
        return commandSuccess({ ...planned, ...ctx.repos.runs.planReport(planned.planId), scope, environment: routingEnvironment },
          { hint: matched ? 'The website key already matches. No installation is needed.'
            : planned.confirmActions.length ? 'Review the selected Google project, environment and action before approving this exact plan.'
            : 'Google verified the website key. Use scope="recaptcha-install" to check the runtime settings.',
            next: matched ? [] : [planned.confirmActions.length ? 'hv_apply' : 'hv_plan'] });
      }
      if (scope === 'turnstile' || scope === 'turnstile-install') {
        if (!routingSpec || !selected || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, deleteFinalSnapshot].some(value => value !== undefined)) {
          return invalidCall('A Cloudflare Turnstile review takes only project, environment and scope.');
        }
        const { planTurnstile } = await import('../application/turnstile.js');
        const planned = await planTurnstile(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision,
          environmentName: routingEnvironment }, scope);
        if ('blocked' in planned) return commandError('VALIDATION', planned.blocked!);
        return commandSuccess({ ...planned, ...ctx.repos.runs.planReport(planned.planId), scope, environment: routingEnvironment },
          { hint: planned.confirmActions.length ? 'Review the selected Cloudflare account, environment and action before approving this exact plan.'
            : 'The widget has converged. Use scope="turnstile-install" for its private runtime values. Setup alone is not protection: the app must show the widget and verify each response on its server.', next: [planned.confirmActions.length ? 'hv_apply' : 'hv_plan'] });
      }
      if (scope === 'email-routing') {
        if (!routingSpec || !selected || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, deleteFinalSnapshot].some(value => value !== undefined)) {
          return invalidCall('A Cloudflare Email Routing review takes only project, environment and scope.');
        }
        const { planEmailRouting } = await import('../application/email-routing.js');
        const planned = await planEmailRouting(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision,
          environmentName: routingEnvironment });
        if ('blocked' in planned) return commandError('VALIDATION', planned.blocked!);
        return commandSuccess({ ...planned, ...ctx.repos.runs.planReport(planned.planId), scope, environment: routingEnvironment },
          { hint: planned.confirmActions.length ? 'Review the Cloudflare Email Routing changes before approving this exact plan.'
            : 'Cloudflare Email Routing has converged and is verified.', next: planned.confirmActions.length ? ['hv_apply'] : [] });
      }
      if (scope === 'domain-redirects') {
        if (!routingSpec || !selected || [services, envVars, envFile, includeEnvFile, secretRefs, acceptLiveSecrets,
          intent, deleteFinalSnapshot].some(value => value !== undefined)) {
          return invalidCall('A Cloudflare hostname redirect review takes only project, environment and scope.');
        }
        const planned = await planDomainRedirects(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision,
          environmentName: routingEnvironment });
        if ('blocked' in planned) return commandError('VALIDATION', planned.blocked!);
        return commandSuccess({ ...planned, ...ctx.repos.runs.planReport(planned.planId), scope, environment: routingEnvironment },
          { hint: planned.confirmActions.length ? 'Review the Cloudflare hostname redirect changes before approving this exact plan.'
            : 'Cloudflare hostname redirects have converged and are verified.', next: planned.confirmActions.length ? ['hv_apply'] : [] });
      }
      if (scope === 'database-import') {
        const cloud = routingSpec && cloudEngineFor(routingSpec.spec, routingEnvironment);
        if (!routingSpec || !cloud?.planDatabaseImport || !postgresArchive) return commandError('VALIDATION', 'Select a Google environment with a dedicated PostgreSQL database.');
        const review = await cloud.planDatabaseImport(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision, environmentName: routingEnvironment }, postgresArchive);
        if ('blocked' in review) return commandError('VALIDATION', review.blocked!);
        return commandSuccess({ planId: review.planId, ...ctx.repos.runs.planReport(review.planId), scope, environment: routingEnvironment,
          actions: [review.action], confirmActions: review.confirmActions }, { hint: 'Approve only a backup you trust. Its SQL runs with the app’s database permissions.', next: ['hv_apply'] });
      }
      if (scope === 'spend') {
        if (!routingSpec || !selected || [services, envVars, envFile, includeEnvFile, secretRefs, intent, deleteFinalSnapshot].some(value => value !== undefined)) {
          return invalidCall('A billing report takes only project, env and scope="spend".');
        }
        const cloud = cloudEngineFor(routingSpec.spec, routingEnvironment);
        if (!cloud?.planSpend) return commandError('VALIDATION', 'This environment has no paid spending report. Use hv_status for available spending data.');
        const review = await cloud.planSpend(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision, environmentName: routingEnvironment });
        if ('blocked' in review) return commandError('VALIDATION', review.blocked);
        return commandSuccess({ planId: review.planId, ...ctx.repos.runs.planReport(review.planId), scope, environment: routingEnvironment,
          actions: [review.action], confirmActions: review.confirmActions }, { hint: 'Review the billing source, environment and maximum query cost before approval.', next: ['hv_apply'] });
      }
      if (scope === 'backups' && selected && (isEngineManaged(selected) || firstProviderSpecValidationFailure(routingSpec!.spec, routingEnvironment))) {
        if ([services, envVars, envFile, secretRefs, intent].some(value => value !== undefined) || includeEnvFile) {
          return invalidCall('A backup plan takes only project, env and scope. Remove deploy inputs.');
        }
        const cloud = cloudEngineFor(routingSpec!.spec, routingEnvironment);
        const buckets = dailyBucketNames(selected);
        if (cloud && buckets.length) {
          const planned = await cloud.planBucketBackups(ctx, { project, spec: routingSpec!.spec,
            specRevision: routingSpec!.revision, environmentName: routingEnvironment });
          if ('blocked' in planned) return commandError('VALIDATION', 'Daily bucket backup setup is blocked.',
            {
              details: {
                blocked: planned.blocked,
                ...(planned.diagnostics?.length ? { diagnostics: planned.diagnostics } : {}),
              },
              next: ['hv_plan'],
            });
          const changes = planned.actions.filter(action => action.type !== 'noop');
          const nativeBackups = changes.length === 0
            ? await engineBackupStatus(project, retainedEnvironment, selected) : undefined;
          return commandSuccess({ planId: planned.planRunId, ...ctx.repos.runs.planReport(planned.planRunId), environment: routingEnvironment,
            scope, specRevision: planned.specRevision, actions: changes.map(({ metadata: _metadata, ...action }) => action),
            confirmActions: planned.confirmActions, ...(nativeBackups && { nativeBackups,
              bucketBackups: nativeBackups.buckets?.map(row => row.status === 'unknown' ? { ...row, status: 'No completed backup confirmed' } : row) }) }, {
            warnings: [...planned.warnings, ...residencyWarnings(routingSpec!.spec, routingEnvironment, retainedEnvironment,
              { backup: nativeBackups?.database?.latestAutomaticBackup })], hint: changes.length
              ? 'Review the archive, access and daily copy costs with the user. Apply this exact plan after approval.'
              : 'Daily bucket backup setup is up to date.', next: changes.length ? ['hv_apply'] : [] });
        }
        if (!selected.backups && selected.database?.automatedBackups && cloud) {
          const nativeBackups = await engineBackupStatus(project, retainedEnvironment, selected);
          return commandSuccess({ environment: routingEnvironment, scope, mode: 'observation', nativeBackups }, {
            warnings: residencyWarnings(routingSpec!.spec, routingEnvironment, retainedEnvironment, { backup: nativeBackups?.database?.latestAutomaticBackup }),
            hint: 'Review database backup settings with an infrastructure plan. Periodic isolated restore tests are unavailable on this cloud.',
          });
        }
        if (selected.backups?.mode === 'disabled') {
          return commandSuccess({ environment: routingEnvironment, scope, mode: 'observation', backups: selected.backups }, {
            hint: 'Backups are explicitly disabled for this environment.',
          });
        }
        if (!selected.backups) return commandError('VALIDATION',
          'Set database.automatedBackups or storage.<name>.automatedBackups to true on a cloud source to request native backup protection.');
        return commandError('VALIDATION',
          'Legacy daily backup-policy reviews were removed. Use native database.automatedBackups / storage.<name>.automatedBackups on GCP, AWS, or Azure.');
      }
      if (scope === 'domain-handoff') {
        if ([services, envVars, envFile, includeEnvFile, secretRefs, intent].some(value => value !== undefined)) {
          return invalidCall('A hostname handoff takes only project, target env and scope.');
        }
        if (!routingSpec) return commandError('NOT_FOUND', 'Declare the target edgeDomain in the project spec first.');
        const plan = await planDomainHandoff(ctx, { project, spec: routingSpec.spec, specRevision: routingSpec.revision, environmentName: routingEnvironment }, allowPendingCertificate, retireForwarder);
        if ('blocked' in plan) return commandError('VALIDATION', 'The hostname handoff is blocked.', { details: { blocked: plan.blocked } });
        const pending = plan.actions.some(action => action.type !== 'noop');
        return commandSuccess({ planId: plan.planRunId, ...ctx.repos.runs.planReport(plan.planRunId), scope, environment: plan.environmentName,
          actions: plan.actions.map(({ metadata, ...action }) => action), confirmActions: plan.confirmActions }, {
          hint: plan.actions[0]?.metadata?.step === 'cancel'
            ? 'Review and apply the cancellation to unlock the target for infrastructure repairs.'
            : pending ? 'Review this step, apply it, then run the same target handoff plan to continue.' : 'The target hostname and its route were verified.',
          next: pending ? ['hv_apply'] : [] });
      }
      if (scope === 'domain-adoption') {
        if ([services, envVars, envFile, secretRefs, intent].some(value => value !== undefined) || includeEnvFile) {
          return invalidCall('Domain adoption takes only project, env and scope.');
        }
        if (!routingSpec) return commandError('VALIDATION', 'Declare the existing source domain and DNS zone first.', { next: ['hv_spec'] });
        const plan = await planHostedDomainAdoption(ctx, { project, spec: routingSpec.spec, environmentName: routingEnvironment, specRevision: routingSpec.revision });
        if ('blocked' in plan) return commandError('VALIDATION', 'Domain adoption is blocked.', { details: { blocked: plan.blocked }, next: ['hv_spec', 'hv_plan'] });
        const pending = plan.actions.filter(action => action.type !== 'noop');
        return commandSuccess({ planId: plan.planRunId, ...ctx.repos.runs.planReport(plan.planRunId), scope: plan.scope, environment: routingEnvironment,
          specRevision: plan.specRevision, actions: pending.map(({ metadata: _metadata, ...action }) => action), confirmActions: plan.confirmActions }, {
          hint: pending.length ? 'Review the saved plan, apply it, then run this domain-adoption plan again.' : 'The existing hosting attachment and its traffic DNS are verified.',
          next: pending.length ? ['hv_apply'] : [] });
      }
      if (cloudRunEnvironment && !repositoryOnly && scope !== undefined && scope !== 'full' && scope !== 'infrastructure' && scope !== 'teardown' && scope !== 'retained-cleanup') {
        return invalidCall(`scope="${scope}" is not supported for Cloud Run environments. Run hv_plan without scope to review OpenTofu infrastructure.`, { next: ['hv_plan'] });
      }
      // AWS and Azure plan through the engine by default too; their other scopes keep their own planners.
      const otherEngineDefault = !cloudRunEnvironment && isEngineManaged(routingSpec?.spec.environments[routingEnvironment])
        && (scope === undefined || scope === 'full');
      if (scope === 'infrastructure' || scope === 'teardown' || otherEngineDefault || (cloudRunEnvironment && !repositoryOnly && scope !== 'retained-cleanup')) {
        const supplied = [services, envVars, envFile, includeEnvFile, secretRefs, intent].some((value) => value !== undefined);
        if (supplied) return invalidCall(scope === 'teardown'
          ? 'OpenTofu teardown planning takes only project, env, scope and deleteFinalSnapshot.'
          : 'OpenTofu infrastructure planning takes only project, env and scope. Save settings with hv_spec envVars or secretRefs first, then plan.', { next: ['hv_spec', 'hv_plan'] });
        const specResult = routingSpec;
        if (!specResult) throw noSpec(project.name);
        const environmentName = routingEnvironment;
        // AWS keeps final-snapshot cleanup reachable after its environment has left the spec.
        const engine = cloudEngineFor(specResult.spec, environmentName);
        const teardown = (engine ?? (specResult.spec.environments[environmentName] ? undefined : awsEngine))?.planTeardown;
        if (scope === 'teardown' && !teardown) {
          return commandError('VALIDATION', 'Teardown is available for OpenTofu-managed Google Cloud, AWS and Azure environments only.', { next: ['hv_spec'] });
        }
        if (scope !== 'teardown') validateInstalledProviders(specResult.spec, environmentName);
        const plannerParams = { project, spec: specResult.spec, specRevision: specResult.revision, environmentName };
        const planned = scope === 'teardown'
          ? await teardown!(ctx, { ...plannerParams, ...(deleteFinalSnapshot ? { deleteFinalSnapshot } : {}) })
          : await planInfrastructureEngine(ctx, plannerParams);
        if ('blocked' in planned) {
          if ('suggestedDns' in planned && planned.suggestedDns) return commandSuccess({
            status: 'needs_dns', environment: environmentName, hostname: 'suggestedDnsHostname' in planned ? planned.suggestedDnsHostname : specResult.spec.environments[environmentName]?.domain, suggestedDns: planned.suggestedDns,
            ...('suggestedDnsEntries' in planned && planned.suggestedDnsEntries ? { hostnames: planned.suggestedDnsEntries } : {}),
          }, {
            hint: planned.blocked.join(' '), next: ['hv_spec', 'hv_plan'],
            agentInstruction: { action: 'continue', message: 'suggestedDnsEntries' in planned && planned.suggestedDnsEntries
              ? 'Use one hv_spec update to save every returned hostname DNS selection in data.hostnames, preserving all other routes. Run hv_plan again and show the exact traffic changes for separate approval.'
              : 'Use hv_spec to save suggestedDns for the returned hostname, preserving all other routes. Run hv_plan again and show the exact traffic change for separate approval.' },
          });
          return commandError('VALIDATION', 'The infrastructure plan is blocked.', {
            details: {
              blocked: planned.blocked,
              ...(planned.diagnostics?.length ? { diagnostics: planned.diagnostics } : {}),
            },
            next: ['hv_spec', 'hv_connections'],
          });
        }
        const pending = planned.actions.filter((action) => action.type !== 'noop');
        const isProjectStateStage = pending.length > 0 && pending.every((action) => action.id.startsWith('project-state:'));
        const projectStateCost = isProjectStateStage ? projectStateCostEstimate(pending[0]!.resource.provider, pending[0]!) : undefined;
        const desired = specResult.spec.environments[environmentName];
        const costs = isProjectStateStage ? undefined : desired && engine?.costReview(desired, environmentName, specResult.spec);
        const domains = planned.customDomains ?? (planned.customDomain ? [planned.customDomain] : []);
        const waiting = domains.filter(item => item.status === 'pending').map(item => item.name);
        const verification = !pending.length && domains.some(item => item.verificationRecord);
        const handoff = !pending.length && domains.some(item => item.trafficRecord);
        const cloudflareDrift = scope !== 'teardown' && selected
          ? await observeCloudflareWebDomainDrift({
            environmentSpec: selected,
            environment: ctx.repos.environments.findByProjectAndName(project.id, environmentName),
          })
          : { warnings: [] as string[], checks: [] };
        const redirects = scope === 'teardown' ? undefined : redirectReviewStep(plannerParams, domains);
        const review = !pending.length && !waiting.length ? redirects : undefined;
        const backup = scope !== 'teardown' && selected && dailyBucketBackupGuidance(selected);
        const engineWarnings = [
          ...planned.warnings,
          ...(backup ? [backup] : []),
          ...cloudflareDrift.warnings,
          ...(scope !== 'teardown' && selected?.email.forwarding
            ? ['Review Cloudflare Email Routing with hv_plan scope="email-routing".']
            : []),
          ...(redirects && !review ? [redirects.hint] : []),
        ];
        const engineResolutions = (
          engineWarnings.some((warning) => /pushing code will no longer deploy to/i.test(warning))
          || planned.actions.some((action) => /pushing code will no longer deploy to/i.test(action.reason))
        )
          ? removedPushDeployResolutions(planned.environmentName, planned.planRunId, {
            project: project.name,
            hasPromoteFrom: Boolean(desired?.deploy?.promoteFrom),
            confirmActions: planned.confirmActions,
          })
          : undefined;
        return commandSuccess({
          planId: planned.planRunId,
          ...ctx.repos.runs.planReport(planned.planRunId),
          ...(scope === 'teardown' ? { afterRemoval: { monthlyTotal: 'unknown', possibleContinuingCharges: costs?.continuing ?? [],
            reviewedConsequences: planned.warnings } } : costs ? { costReview: costs } : {}),
          scope,
          environment: planned.environmentName,
          specRevision: planned.specRevision,
          ...(scope !== 'teardown' && { accessReview: ownerAccessReview(ctx, project.id,
            ctx.repos.environments.findByProjectAndName(project.id, environmentName), specResult.spec, environmentName, planned.actions) }),
          actions: pending.map(({ metadata: _metadata, ...action }) => action),
          unchanged: planned.actions.length - pending.length,
          ...(planned.customDomain && { customDomain: planned.customDomain }),
          ...(planned.customDomains && { customDomains: planned.customDomains }),
          ...review?.details,
          confirmActions: planned.confirmActions,
        }, {
          warnings: engineWarnings,
          agentInstruction: review?.agentInstruction,
          ...(engineResolutions ? { resolutions: engineResolutions } : {}),
          hint: handoff
            ? 'Review the listed A records with the DNS administrator. Keep existing traffic until the switch is approved.'
            : verification
            ? 'Share the verification records with the DNS administrator. Keep the app private and leave traffic unchanged.'
            : waiting.length && !pending.length
            ? `HTTPS is still pending for ${waiting.join(', ')}. Use hv_launch to release the app, or hv_plan to check an existing release.`
            : pending.length === 0 ? review?.hint ?? 'No infrastructure changes are needed.'
            : isProjectStateStage
              ? `${projectStateCost ? `One-time shared state setup. ${projectStateCost.sentence}` : 'One-time shared state step (no new storage or key charges).'} After approval, call hv_apply with planId and confirmActions exactly ${JSON.stringify(planned.confirmActions)}, then run hv_plan again to continue.`
            : planned.confirmActions.length
              ? `Review the changes with the user, then hv_apply with planId and confirmActions exactly ${JSON.stringify(planned.confirmActions)}.`
              : 'Review the changes, then hv_apply with planId.',
          next: verification || handoff ? ['hv_plan'] : review?.next ?? (waiting.length && !pending.length ? ['hv_plan', 'hv_launch'] : pending.length === 0 ? ['hv_deploy', 'hv_status'] : ['hv_apply']),
        });
      }
      if (scope === 'retained-cleanup' || scope === 'backups') {
        const incompatibleInputs = [
          services !== undefined ? 'services' : null,
          envVars !== undefined ? 'envVars' : null,
          envFile !== undefined ? 'envFile' : null,
          (scope === 'retained-cleanup' ? includeEnvFile !== undefined : includeEnvFile === true) ? 'includeEnvFile' : null,
          secretRefs !== undefined ? 'secretRefs' : null,
        ].filter((name): name is string => Boolean(name));
        if (incompatibleInputs.length > 0) {
          return commandError(
            'VALIDATION',
            `scope="${scope}" does not accept deploy inputs: ${incompatibleInputs.join(', ')}.`,
            {
              hint: scope === 'backups' ? 'Remove deploy inputs to review only the requested backup setup.'
                : 'Remove deploy inputs so the plan can authorize only retained infrastructure teardown actions.',
              next: ['hv_plan'],
            }
          );
        }
      }
      if (acceptLiveSecrets?.length && scope !== undefined && scope !== 'full') {
        return invalidCall('acceptLiveSecrets is taken only by a full environment plan; remove scope and re-run hv_plan.', { next: ['hv_plan'] });
      }
      const currentSpecResult = specStore.get(project);
      const currentSpec = currentSpecResult?.spec;
      const plannedEnvironment = routingEnvironment;
      if (currentSpec && !repositoryOnly) validateInstalledProviders(currentSpec, plannedEnvironment);
      const envRoot = currentSpec && !repositoryOnly && scope !== 'secrets' && scope !== 'backups' && scope !== 'pause-autodeploy'
        ? projectEnvRoot({ source: currentSpecResult?.source, projectName: project.name, projectGitRemoteUrl: project.gitRemoteUrl })
        : undefined;
      if (envRoot) preflightRepoEnvFiles(envRoot, scope === 'retained-cleanup' ? ['.env'] : ['.env', `.env.${plannedEnvironment}`]);
      const ordinaryPlan = (scope === undefined || scope === 'full') && !acceptLiveSecrets?.length
        && ![services, envVars, envFile, secretRefs, intent].some(value => value !== undefined);
      let attachedDns: Awaited<ReturnType<typeof planHostedDns>> | undefined;
      const planAttachedDns: NonNullable<PlanOptions['planAttachedDns']> = async input => {
        attachedDns = await planHostedDns(ctx, { project, ...input, requireVerified: true });
        return attachedDns && !('blocked' in attachedDns) ? attachedDns : undefined;
      };
      const result = await planService.plan(project, plannedEnvironment, {
        ...(ordinaryPlan && { planAttachedDns }),
        ...(scope ? { scope } : {}),
        ...(services !== undefined && (scope === 'secrets' || services.length > 0) ? { serviceFilter: services } : {}),
        ...(envVars !== undefined && (scope === 'secrets' || Object.keys(envVars).length > 0) ? { envVarOverrides: envVars } : {}),
        ...(envFile !== undefined && (scope === 'secrets' || envFile) ? { envFile } : {}),
        ...(includeEnvFile !== undefined ? { includeEnvFile } : {}),
        ...(secretRefs && Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
        ...(acceptLiveSecrets?.length ? { acceptLiveSecrets } : {}),
        // A delegated secret nobody supplied is read from the environment's own file, then the shared .env.
        ...(envRoot && scope !== 'retained-cleanup' && includeEnvFile !== false ? { localSecretFiles: [path.join(envRoot, `.env.${plannedEnvironment}`), path.join(envRoot, '.env')] } : {}),
      });
      if ('error' in result) {
        return commandError(result.errorCode ?? 'VALIDATION', result.error, {
          ...(result.diagnostic ? { details: { diagnostic: result.diagnostic } } : {}),
          ...(result.hint ? { hint: result.hint } : {}),
          next: result.errorCode === 'PROVIDER_ERROR' ? ['hv_plan'] : ['hv_spec'],
        });
      }
      const dnsReview = (dns: Pick<typeof result, 'planRunId' | 'environmentName' | 'specRevision' | 'warnings' | 'actions'>) => {
        const pendingDns = dns.actions.filter(action => action.type !== 'noop');
        return commandSuccess({ planId: dns.planRunId, ...ctx.repos.runs.planReport(dns.planRunId), scope: 'dns-engine', environment: dns.environmentName,
          specRevision: dns.specRevision, actions: pendingDns.map(({ metadata: _metadata, ...action }) => action),
          unchanged: dns.actions.length - pendingDns.length, confirmActions: pendingDns.filter(requiresActionConfirmation).map(action => action.id),
        }, { warnings: dns.warnings, hint: 'Review the DNS changes, then apply this saved plan. Run hv_plan again to continue the application workflow.', next: ['hv_apply'] });
      };
      if (result.scope === 'dns-engine') return dnsReview(result);
      let dnsActionsChanged = false;
      let dnsBlockers: Array<{ category: 'prerequisite'; provider: string; reason: string; actionIds?: string[] }> = [];
      let independentServiceNamesWithDnsBlock: string[] = [];
      if (currentSpec && result.scope === 'full' && (scope === undefined || scope === 'full')
        && !result.actions.some(isNativeAutoDeployAction)
        && !result.actions.some(isMaintenanceAction)
        && ![services, envVars, envFile, secretRefs, intent].some(value => value !== undefined)) {
        const hosted = attachedDns !== undefined ? attachedDns : await planHostedDns(ctx, { project, spec: currentSpec,
          environmentName: result.environmentName, specRevision: result.specRevision, observed: result.observed, actions: result.actions });
        const dns = hosted ?? await planEmailDns(ctx, { project, spec: currentSpec, environmentName: result.environmentName,
          specRevision: result.specRevision, actions: result.actions });
        if (dns) {
          if ('blocked' in dns) {
            const readyDnsIds = new Set(result.actions.filter(action => action.metadata?.dnsEngineReady === true || action.metadata?.dnsEngineDeferred === true || action.metadata?.dnsCancellationVerified === true).map(action => action.id));
            if (readyDnsIds.size) {
              result.blocked = result.blocked.filter(block => !block.actionIds?.length || !block.actionIds.every(id => readyDnsIds.has(id)));
              dnsActionsChanged = true;
            }
            const envSpecForDns = currentSpec.environments[result.environmentName];
            const dnsProvider = envSpecForDns?.dns?.provider ?? 'dns';
            const dnsActionIds = hosted
              ? result.actions
                .filter((action) => action.resource.kind === 'domain' && action.resource.provider === envSpecForDns?.hosting.provider)
                .map((action) => action.id)
              : result.actions
                .filter((action) => action.metadata?.operation === 'emailDnsSync' || action.metadata?.operation === 'emailDnsAdopt')
                .map((action) => action.id);
            const dnsDependentIds = new Set(dnsActionIds);
            let grew = true;
            while (grew) {
              grew = false;
              for (const action of result.actions) {
                if (!dnsDependentIds.has(action.id) && action.dependsOn?.some((dep) => dnsDependentIds.has(dep))) {
                  dnsDependentIds.add(action.id);
                  grew = true;
                }
              }
            }
            independentServiceNamesWithDnsBlock = result.actions
              .filter((action) =>
                action.type !== 'noop'
                && action.type !== 'destroy'
                && action.resource.kind === 'service'
                && Boolean(envSpecForDns?.services[action.resource.name])
                && !dnsDependentIds.has(action.id)
              )
              .map((action) => action.resource.name);
            const normalizedReasons = [...new Set(
              dns.blocked
                .map((reason) => reason.trim())
                .filter((reason) => reason.length > 0)
            )];
            const effectiveReasons = normalizedReasons.length > 0
              ? normalizedReasons
              : ['DNS planning is blocked.'];
            dnsBlockers = effectiveReasons.map((reason) => ({
              category: 'prerequisite' as const,
              provider: dnsProvider,
              reason,
              ...(dnsActionIds.length > 0 ? { actionIds: dnsActionIds } : {}),
            }));
            const existingPrerequisiteReasons = new Set(
              result.blocked
                .filter((entry) => entry.category === 'prerequisite')
                .map((entry) => entry.reason)
            );
            for (const entry of dnsBlockers) {
              if (!existingPrerequisiteReasons.has(entry.reason)) {
                result.blocked.push(entry);
                existingPrerequisiteReasons.add(entry.reason);
              }
            }
          } else {
            return dnsReview(dns);
          }
        } else {
          const { planEmailRoutingStage } = await import('../application/email-routing.js');
          const emailRouting = await planEmailRoutingStage(ctx, { project, spec: currentSpec, environmentName: result.environmentName,
            specRevision: result.specRevision, actions: result.actions });
          if (emailRouting) {
            if ('blocked' in emailRouting) return commandError('VALIDATION', emailRouting.blocked!, {
              next: ['hv_spec', 'hv_connections'],
            });
            return commandSuccess({ ...emailRouting, ...ctx.repos.runs.planReport(emailRouting.planId), scope: 'email-routing', environment: result.environmentName },
              { hint: 'Review the Cloudflare Email Routing changes, then apply this saved plan. Run hv_plan again to continue the application workflow.', next: ['hv_apply'] });
          }
          const readyDnsIds = new Set(result.actions.filter(action => action.metadata?.dnsEngineReady === true || action.metadata?.dnsEngineDeferred === true || action.metadata?.dnsCancellationVerified === true).map(action => action.id));
          if (readyDnsIds.size) {
            result.blocked = result.blocked.filter(block => !block.actionIds?.length || !block.actionIds.every(id => readyDnsIds.has(id)));
            dnsActionsChanged = true;
          }
        }
      }
      if (dnsActionsChanged || dnsBlockers.length || result.blocked.length) {
        try {
          ctx.repos.runs.updatePlanReview(result.planRunId, {
            ...(dnsActionsChanged ? { actions: result.actions } : {}),
            reviewBlockers: result.blocked.map(block => block.reason),
            ...(dnsBlockers.length ? { dnsBlockers } : {}),
          });
        } catch (error) {
          if (dnsBlockers.length > 0) {
            try {
              ctx.repos.runs.updateStatus(result.planRunId, 'cancelled', 'Failed to persist DNS plan blockers');
            } catch {
              // Best-effort fail-closed invalidation when local storage is unavailable.
            }
          }
          return commandError('INTERNAL', `Plan ${result.planRunId} was saved, but its final review could not be written: ${error instanceof Error ? error.message : String(error)}`, {
            details: { planId: result.planRunId, persisted: true },
            hint: 'Restore write access to local Hypervibe storage and run hv_plan again before applying.',
            next: ['hv_plan'],
          });
        }
      }
      const plannedEnvironmentSpec = specStore.get(project)?.spec.environments[result.environmentName];

      const confirmIds = result.actions.filter(requiresActionConfirmation).map(a => a.id);
      const pending = result.actions.filter((a) => a.type !== 'noop');
      const reviewActions = pending.map(({ metadata: _metadata, ...action }) => action);
      const { hardBlocked, actionScopedBlocked } = splitActionScopedConnectionBlocks(result.blocked, result.actions);
      const connectBeforeApply = actionScopedBlocksRequiringConnectBeforeApply(actionScopedBlocked);
      const softActionScopedBlocked = actionScopedBlocksAllowedDuringApply(actionScopedBlocked);
      const hardBlockRecovery = hardBlocked.length > 0
        ? planBlockRecovery(hardBlocked, { project: project.name, gitRemoteUrl: project.gitRemoteUrl,
          connectionAfter: 'Do not run hv_apply until these connections verify; then re-run hv_plan and hv_apply.',
          connectionNext: ['hv_connections', 'hv_plan'] })
        : undefined;
      const actionScopedWarnings = [
        ...connectBeforeApply.map((entry) =>
          `${entry.reason} Connect this provider before applying the plan.`
        ),
        ...softActionScopedBlocked.map((entry) =>
          hardBlocked.length > 0
            ? `${entry.reason}`
            : `${entry.reason} This blocks only the related action; independent service and CI actions can still be applied from this plan.`
        ),
      ];
      const credentialRequirements = currentSpec
        ? eligibleCredentialRequirements(currentSpec, result.environmentName, result.inputRequired, Object.keys(secretRefs ?? {}))
        : [];
      const credentialRequest = credentialRequirements.length > 0 ? {
        command: 'hv_cloud_requests',
        input: { env: result.environmentName, planId: result.planRunId },
        requirements: credentialRequirements,
      } : undefined;
      const hostedCredentialHint = credentialRequest
        ? ` For externally owned runtime inputs, offer the secure owner form with hv_cloud_requests ${JSON.stringify(credentialRequest.input)}; confirm the recipient and invitation before sending. The handoff requests only this plan's eligible input requirements, not every declared key, and does not establish that live credentials are absent or invalid.`
        : '';
      let hint: string;
      let next: string[] | undefined;

      const dnsOnlyHardBlocks = dnsBlockers.length > 0 && hardBlocked.every((entry) =>
        dnsBlockers.some((dnsEntry) => dnsEntry.category === entry.category && dnsEntry.reason === entry.reason)
      );
      const independentDnsServiceHint = dnsOnlyHardBlocks && independentServiceNamesWithDnsBlock.length > 0
        ? ` Independent service updates (${independentServiceNamesWithDnsBlock.join(', ')}) can still be planned separately with services=${JSON.stringify(independentServiceNamesWithDnsBlock)} while DNS is resolved.`
        : '';
      if (hardBlockRecovery) {
        hint = hardBlockRecovery.hint + independentDnsServiceHint;
      } else if (connectBeforeApply.length > 0) {
        hint = connectionRecoveryHint(connectBeforeApply, {
          project: project.name,
          gitRemoteUrl: project.gitRemoteUrl,
          after: 'Then re-run hv_plan and hv_apply. GitHub Actions push-to-deploy cannot converge until these credentials are available.',
        });
      } else if (result.inputRequired.length > 0) {
        hint = `Delegated secret input required: ${result.inputRequired.map((entry) => `${entry.key} (${entry.principal})`).join(', ')}. If values are already available here, re-run hv_plan with secretRefs mapping each key to env:, dotenv:, file:, or a secret-manager reference. Otherwise confirm who supplies these inputs. Do not paste raw values into chat.`;
        const liveNow = result.inputRequired.filter(({ reason }) => /^Live delegated secret /.test(reason)).map(({ key }) => key);
        if (liveNow.length) hint += ` ${liveNow.join(', ')} already ${liveNow.length === 1 ? 'has a value' : 'have values'} on the provider that Hypervibe did not put there. If the owner set ${liveNow.length === 1 ? 'it' : 'them'} on purpose, ask the user, then re-run hv_plan with acceptLiveSecrets=${JSON.stringify(liveNow)} to keep ${liveNow.length === 1 ? 'that value' : 'those values'}; nothing is written.`;
        if (envRoot) {
          // Anything still asked for here had no value in either local file: the plan already looked.
          const own = path.join(envRoot, `.env.${plannedEnvironment}`);
          const keys = result.inputRequired.map(({ key }) => key);
          hint += includeEnvFile === false
            ? ` Local env files were not read (includeEnvFile=false). For values in ${own}, use secretRefs=${JSON.stringify(Object.fromEntries(keys.map((key) => [key, `dotenv:${own}#${key}`])))}.`
            : ` Neither ${own} nor the shared .env holds a value for ${keys.join(', ')}. Once added to either file, re-run hv_plan and it is picked up; the environment's own file wins.`;
        }
        hint += hostedCredentialHint;
      } else if (pending.length === 0) {
        hint = repositoryOnly
          ? 'The reviewed GitHub files and repository settings are in sync.'
          : result.scope === 'pause-autodeploy'
          ? 'Automatic releases are already paused for the selected services.'
          : result.scope === 'secrets'
          ? 'The selected secrets already match. This does not verify deployment or other environment settings.'
          : result.databaseConsumers?.some(consumer => consumer.reason)
          ? 'No configuration mutation is planned, but database consumer activation is pending or unknown. Review databaseConsumers; fresh SQL authentication and application operation remain separate checks.'
          : result.databaseConsumers?.length
          ? 'Provider configuration and database deployment snapshots match; nothing to apply. Fresh SQL authentication and application operation remain unchecked.'
          : 'Everything is in sync — nothing to apply.';
      } else if (softActionScopedBlocked.length > 0) {
        hint = connectionRecoveryHint(softActionScopedBlocked, {
          project: project.name,
          gitRemoteUrl: project.gitRemoteUrl,
          after: 'Connect them for full convergence, or apply this plan to converge independent actions and fail only blocked actions.',
        });
      } else {
        hint = `Apply with hv_apply planId="${result.planRunId}"${confirmIds.length ? ` and confirmActions=${JSON.stringify(confirmIds)} for consequential actions that require explicit confirmation` : ''}.`;
      }

      if (hardBlockRecovery) {
        next = dnsBlockers.length > 0
          ? [...new Set(['hv_spec', 'hv_connections', ...hardBlockRecovery.next])]
          : hardBlockRecovery.next;
      } else if (result.inputRequired.length > 0) {
        next = credentialRequest ? ['hv_cloud_requests', 'hv_plan'] : ['hv_plan'];
      } else if (pending.length > 0) {
        next = connectBeforeApply.length > 0
          ? ['hv_connections', 'hv_plan']
          : softActionScopedBlocked.length > 0
            ? ['hv_connections', 'hv_apply']
            : ['hv_apply'];
      }

      const hasRemovedPushDeployNotice = result.warnings.some((warning) => /pushing code will no longer deploy to/i.test(warning))
        || result.actions.some((action) => /pushing code will no longer deploy to/i.test(action.reason));
      const acceptableLiveSecretKeys = result.actions
        .filter((action) =>
          action.resource.kind === 'secret'
          && action.metadata?.inputRequired === true
          && action.metadata?.liveAcceptable === true
        )
        .map((action) => action.resource.name);
      const planResolutions = dnsOnlyHardBlocks
        ? dnsPlanBlockResolutions(
          result.environmentName,
          dnsBlockers.map((entry) => entry.reason),
          {
            project: project.name,
            serviceNames: independentServiceNamesWithDnsBlock,
          }
        )
        : !hardBlockRecovery && connectBeforeApply.length === 0
        ? result.inputRequired.length > 0
          ? missingDelegatedInputResolutions(
            result.environmentName,
            result.inputRequired.map((entry) => entry.key),
            {
              project: project.name,
              credentialRequestInput: credentialRequest?.input,
              liveKeys: acceptableLiveSecretKeys,
            }
          )
          : hasRemovedPushDeployNotice
            ? removedPushDeployResolutions(result.environmentName, result.planRunId, {
              project: project.name,
              hasPromoteFrom: Boolean(plannedEnvironmentSpec?.deploy?.promoteFrom),
              confirmActions: confirmIds,
            })
            : undefined
        : undefined;

      const cloudflarePlanDrift = plannedEnvironmentSpec && scope !== 'retained-cleanup' && scope !== 'secrets'
        ? await observeCloudflareWebDomainDrift({
          environmentSpec: plannedEnvironmentSpec,
          environment: ctx.repos.environments.findByProjectAndName(project.id, result.environmentName),
        })
        : { warnings: [] as string[], checks: [] };
      return commandSuccess(
        {
          planId: result.planRunId,
          ...ctx.repos.runs.planReport(result.planRunId),
          ...(result.databaseConsumers ? { databaseConsumers: result.databaseConsumers } : {}),
          ...(result.domainSecurity ? { domainSecurity: result.domainSecurity } : {}),
          ...(result.webhookReadiness ? { webhookReadiness: result.webhookReadiness } : {}),
          scope: result.scope,
          ...(result.emailSenderReadiness ? { emailSenderReadiness: result.emailSenderReadiness } : {}),
          environment: result.environmentName,
          ...(!repositoryOnly && result.scope !== 'secrets' && plannedEnvironmentSpec && managedDatabaseContract(plannedEnvironmentSpec)
            ? { managedDatabase: managedDatabaseContract(plannedEnvironmentSpec) }
            : {}),
          specRevision: result.specRevision,
          specSource: result.specSource ?? { kind: 'local' },
          verified: result.verified,
          summary: summarizeActions(result.actions),
          totalActionCount: result.actions.length,
          pendingActionCount: pending.length,
          noopActionCount: result.actions.length - pending.length,
          actions: reviewActions,
          unmanaged: result.unmanaged,
          inputRequired: result.inputRequired.length > 0 ? result.inputRequired : undefined,
          ...(credentialRequest ? { credentialRequest } : {}),
          blocked: hardBlocked,
          actionScopedBlocked: actionScopedBlocked.length > 0 ? actionScopedBlocked : undefined,
          ...(classifyPlanBlocks([...result.blocked, ...actionScopedBlocked]).connections.length > 0
            ? connectionRecoveryDetails([...result.blocked, ...actionScopedBlocked], { project: project.name, gitRemoteUrl: project.gitRemoteUrl })
            : {}),
        },
        {
          hint,
          warnings: [
            ...result.warnings,
            ...actionScopedWarnings,
            ...cloudflarePlanDrift.warnings,
            ...(currentSpec && scope !== 'retained-cleanup' && scope !== 'secrets' ? environmentResourceWarnings(currentSpec, result.environmentName) : []),
          ],
          next,
          ...(planResolutions ? { resolutions: planResolutions } : {}),
          ...(hardBlockRecovery?.agentInstruction ? {
            agentInstruction: independentDnsServiceHint
              ? {
                  ...hardBlockRecovery.agentInstruction,
                  message: `${hardBlockRecovery.agentInstruction.message}${independentDnsServiceHint}`,
                }
              : hardBlockRecovery.agentInstruction,
          }
            : result.inputRequired.length > 0
            ? {
              agentInstruction: {
                action: 'ask_user' as const,
                message: 'Stop before apply. Use a safe local secretRef when the value is available here; otherwise confirm who should supply the inputs without asking for values in chat.' + hostedCredentialHint,
              },
            }
            : {}),
        }
      );
    }))
  );

  commands.register(
    'hv_status',
    'Read-only environment status: reported spend, desired vs observed drift, unmanaged resources, blocked connections, pending rollouts, and service endpoints. Does not persist a plan; runtime health still requires hv_health or hv_logs.',
    { project: projectField, env: envField, scope: z.literal('domain-adoption').optional().describe('Check and reverify the saved DNS adoption receipt for the source hostname.') },
    wrapCommandHandler(withSharedRecordNotes(async ({ project: projectRef, env, scope }, sharedNotes, versions) => {
      const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true, bindings: {
        env, cloudPlacement: true, independent: site => !site.edgeDomain && !site.domainTarget && !site.database?.hostEnvironment,
      } });
      const specResult = specStore.getForInspection(project);
      if (!specResult) {
        throw noSpec(project.name);
      }
      versions(specResult.spec);
      const envName = commandEnvironment(specResult.spec, env);
      // Status only reads. It says how this computer's record of a moved address compares with the shared copy and leaves both as they are.
      sharedNotes.push(...await describeMovedDomainRecord(ctx, { project, spec: specResult.spec, environmentName: envName }));
      const envSpec = specResult.spec.environments[envName];
      const retainedEnvironment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      if (scope === 'domain-adoption') {
        if (!envSpec?.domain || !retainedEnvironment) return commandError('NOT_FOUND', 'Choose an existing source environment with a declared hostname.');
        const observation = await hostedDomainAdoptionStatus(ctx, project, envSpec, retainedEnvironment, specResult.revision);
        return commandSuccess({ environment: envName, scope, ...observation }, { hint: observation.reason, next: observation.status === 'verified' ? [] : ['hv_inspect', 'hv_plan'] });
      }
      const access = () => ownerAccessReview(ctx, project.id, retainedEnvironment, specResult.spec, envName);
      const lifecycleFailure = envSpec ? firstProviderSpecValidationFailure(specResult.spec, envName) : undefined;
      const retainedDatabases = envSpec && (isEngineManaged(envSpec) || lifecycleFailure)
        ? await retainedDatabaseStatus(ctx, project, retainedEnvironment) : [];
      const retained = retainedDatabases.length ? { retainedDatabases } : {};
      // OpenTofu-managed environments: infrastructure drift comes from hv_plan scope="infrastructure";
      // status reports what only live observation shows, starting with background workers.
      const hostingEngine = cloudEngineFor(specResult.spec, envName);
      if (envSpec && hostingEngine) return statusWithSpend(hostingEngine, ctx, project, specResult.spec, envName, retainedEnvironment, async () => {
        const cloud = envSpec.hosting.provider === 'aws' ? 'AWS' : envSpec.hosting.provider === 'azure' ? 'Azure' : undefined;
        if (cloud) {
          const databaseEnvironment = retainedEnvironment;
          const database = envSpec.database && databaseEnvironment ? await observeManagedEngineDatabase(project, databaseEnvironment,
            { recoveryPoint: envSpec.database.automatedBackups === true, residency: !!envSpec.hosting.allowedRegions }) : undefined;
          const nativeBackups = await engineBackupStatus(project, retainedEnvironment, envSpec, database);
          const names = Object.keys(envSpec.services).sort();
          const observedProvider = databaseEnvironment?.platformBindings.provider ?? project.defaultPlatform;
          const health = databaseEnvironment && observedProvider === envSpec.hosting.provider ? await collectProjectDeploymentHealth({ project, environments: [databaseEnvironment],
            desiredServiceNamesByEnvironment: { [envName]: names } }) : undefined;
          const observed = health?.environments[0]?.services ?? [];
          const workloads = names.map(service => {
            const row = observed.find(entry => entry.service === service);
            const presence = row?.presence ?? 'unknown';
            return { service, kind: envSpec.services[service]!.workloadKind, presence,
              deployment: row?.status ?? 'unknown', activity: row?.state === 'failed' && presence === 'present' ? 'failed' : 'unknown',
              ...row?.runtime, ...(row?.reason ? { reason: row.reason } : {}) };
          });
          const workers = workloads.filter(row => row.kind === 'worker').map(row => ({ ...row,
            mode: configuredWorkerMode(envSpec.services[row.service]!),
            ...(row.desired !== undefined ? { instances: row.desired } : {}) }));
          const engineWarnings = workloads.filter(row => row.activity === 'unknown').map(row => `Current activity for ${row.service} is unknown.`);
          engineWarnings.push(...residencyWarnings(specResult.spec, envName, retainedEnvironment, { database }));
          if (retainedEnvironment?.platformBindings.engineCi) {
            try {
              if (engineCiIntent(specResult.spec, envName)) {
                const binding = parseEngineCiBinding(retainedEnvironment.platformBindings.engineCi);
                if (!matchesEnvironmentDeploymentContractHashForApply(binding.appliedContractHash, specResult.spec, envName)) {
                  engineWarnings.push(`The recorded CI deployment contract for ${envName} is out of date. Run hv_plan and hv_apply for ${envName} so managed releases accept the current spec.`);
                }
              }
            } catch { /* Ignore unreadable or currently ineligible engineCi bindings here. */ }
          }
          const cloudflareStatusDrift = await observeCloudflareWebDomainDrift({
            environmentSpec: envSpec,
            environment: retainedEnvironment,
          });
          engineWarnings.push(...cloudflareStatusDrift.warnings);
          return commandSuccess({ environment: envName, specRevision: specResult.revision, engine: 'opentofu', accessReview: access(), coverage: { runtimeWorkers: 'included', infrastructure: 'hv_plan', repositoryFiles: 'outside infrastructure status' }, workers, workloads, ...retained, ...(database ? { database } : {}), ...(nativeBackups && { nativeBackups }) }, {
            warnings: engineWarnings,
            hint: 'Run hv_health for deployment health or hv_plan scope="infrastructure" for drift.',
            next: ['hv_health', 'hv_plan'],
          });
        }
        const edge = await publicEdgeStatus(ctx, { project, spec: specResult.spec, specRevision: specResult.revision, environmentName: envName });
        const nativeBackups = await engineBackupStatus(project, retainedEnvironment, envSpec);
        const residency = residencyWarnings(specResult.spec, envName, retainedEnvironment, { backup: nativeBackups?.database?.latestAutomaticBackup });
        const observations = { ...(edge && { edgeDomain: edge }), ...(nativeBackups && { nativeBackups }) };
        if (edge && !retainedEnvironment) return commandSuccess({ environment: envName, engine: 'opentofu', accessReview: access(), partial: true, workers: 'not read', ...observations },
          { warnings: ['The target environment has no local hosting binding yet.', ...residency] });
        const engine = await engineWorkerStatus(ctx, project, specResult.spec, envName);
        if ('blocked' in engine && (edge || nativeBackups)) return commandSuccess({ environment: envName, engine: 'opentofu', accessReview: access(), workers: 'not read', partial: true, ...retained, ...observations }, { warnings: [engine.blocked, ...residency] });
        if ('blocked' in engine && retainedDatabases.length) return commandSuccess({
          environment: envName, engine: 'opentofu', accessReview: access(), workers: 'not read', partial: true, ...retained,
        }, { warnings: [engine.blocked, ...residency] });
        if ('blocked' in engine) return commandError('VALIDATION', engine.blocked, { details: { accessReview: access() }, next: ['hv_connections'] });
        const cloudflareStatusDrift = await observeCloudflareWebDomainDrift({
          environmentSpec: envSpec,
          environment: retainedEnvironment,
        });
        engine.warnings.push(...cloudflareStatusDrift.warnings);
        return commandSuccess({ environment: envName, specRevision: specResult.revision, engine: 'opentofu', accessReview: access(), coverage: { runtimeWorkers: 'included', infrastructure: 'hv_plan', repositoryFiles: 'outside infrastructure status' }, workers: engine.workers, ...(engine.schedules?.length ? { schedules: engine.schedules } : {}), ...retained, ...observations }, {
          warnings: [...engine.warnings, ...residency],
          hint: engine.warnings.length ? 'Fix the warnings above, then check hv_status again.' : 'Run hv_plan scope="infrastructure" to check infrastructure drift.',
          next: engine.warnings.length ? ['hv_plan'] : ['hv_plan', 'hv_health'],
        });
      });

      if (lifecycleFailure && envSpec) {
        if (!retainedDatabases.length) validateInstalledProviders(specResult.spec, envName);
        return commandSuccess({ environment: envName, partial: true, verified: false, ...retained },
          { warnings: [lifecycleFailure.message, 'Full infrastructure drift is unavailable. Only the listed operations were observed.'] });
      }
      if (!envSpec) {
        if (shouldPlanGitHubInfrastructure(specResult.spec, envName)) {
          const projectForStatus = projectWithSpecGitRemoteUrl(project, specResult.spec);
          const github = await planGitHubInfrastructure({
            project: projectForStatus,
            spec: specResult.spec,
            environmentName: envName,
          });
          const actions = github.actions;
          const blocked = [
            ...planService.projectPreflight(projectForStatus, specResult.spec, envName),
            ...github.blocked,
          ];
          const drift = actions.filter((action) => action.type !== 'noop');
          const statusConnectionBlocks = classifyPlanBlocks(blocked).connections;
          return commandSuccess({
            environment: envName,
            coverage: { repositoryFiles: 'included', repositorySettings: 'included', runtime: 'outside repository status' },
            specRevision: specResult.revision,
            specSource: specResult.source ?? { kind: 'local' },
            verified: actions.every((action) => action.verified),
            inSync: drift.length === 0,
            summary: summarizeActions(actions),
            drift: drift.map(({ metadata: _metadata, ...action }) => action),
            unmanaged: [],
            blocked,
            ...(statusConnectionBlocks.length > 0 ? connectionRecoveryDetails(statusConnectionBlocks, { project: project.name, gitRemoteUrl: project.gitRemoteUrl }) : {}),
          }, {
            warnings: github.warnings,
            hint: statusConnectionBlocks.length > 0
              ? connectionRecoveryHint(statusConnectionBlocks, { project: project.name, gitRemoteUrl: project.gitRemoteUrl, after: 'Then rerun hv_status or hv_plan.' })
              : blocked.length > 0
                ? blocked.map((entry) => entry.reason).filter(Boolean).join(' ')
              : drift.length > 0
                ? 'Run hv_plan to get an executable plan for this drift.'
                : 'Repository infrastructure is in sync.',
            next: statusConnectionBlocks.length > 0 ? ['hv_connections'] : drift.length > 0 ? ['hv_plan'] : undefined,
          });
        }
        return commandError('NOT_FOUND', `Spec has no environment "${envName}".`, {
          details: { available: Object.keys(specResult.spec.environments) },
        });
      }

      const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
      const apiPolicy = planApiPolicy(envName, environment?.platformBindings.apiPolicy, envSpec.api);
      const projectForStatus = projectWithSpecGitRemoteUrl(project, specResult.spec);
      const { observed, warnings } = await planService.observeEnvironment(projectForStatus, environment, envSpec);
      const local = planService.buildLocalSnapshot(projectForStatus, environment);
      const managedDatabaseEnvVars = buildManagedDatabaseEnvVars(
        envSpec.database,
        local.components
      );
      const localCache = local.components.find((component) => component.type === 'redis');
      const localCacheProvider = typeof localCache?.bindings.provider === 'string'
        ? localCache.bindings.provider
        : undefined;
      const managedCacheEnvVars = envSpec.cache
        && localCache
        && localCacheProvider === envSpec.cache.provider
        ? buildCacheEnvVarsFromComponent(localCache).envVars
        : undefined;
      const hostingMetadata = providerRegistry.getMetadata(envSpec.hosting.provider);
      const expectedSource = planService.expectedDeploySource(projectForStatus, envName, envSpec);
      const nativeBranchDeploy = hostingMetadata?.orchestration?.nativeBranchDeploy;
      const diff = diffEnvironment({
        spec: envSpec,
        envName,
        observed,
        local,
        providerBehavior: hostingMetadata?.orchestration?.diff,
        databaseTeardownVolumeProvider,
        customDomainManagement: hostingMetadata?.lifecycle?.hosting?.customDomains,
        customDomainRetarget: hostingMetadata?.lifecycle?.hosting?.customDomainRetarget,
        customDomainTrafficProxy: hostingMetadata?.lifecycle?.hosting?.domainTrafficProxy,
        expectedSource,
        managedDatabaseEnvVars,
        managedCacheEnvVars,
      });
      const drift = diff.actions.filter((a) => a.type !== 'noop');
      const cache = planCache({
        environmentSpec: envSpec,
        observed,
        local,
      });
      const cacheDrift = cache.actions.filter((action) => action.type !== 'noop');
      const databaseResilience = planDatabaseResilience({
        environmentSpec: envSpec,
        observed,
        local,
        capabilities: providerRegistry.getMetadata(envSpec.database?.provider ?? '')
          ?.lifecycle?.databaseResilience,
      });
      const databaseResilienceDrift = databaseResilience.actions.filter((action) => action.type !== 'noop');
      const nativeSourceOptions = {
        environmentSpec: envSpec,
        observed,
        providerDisplayName: hostingMetadata?.displayName ?? envSpec.hosting.provider,
        nonNativeSourcePolicy: nativeBranchDeploy?.nonNativeSourcePolicy,
        supportsEnvironmentAutoDeploy: nativeBranchDeploy?.environmentAutoDeploy,
        expectedSource,
        bindings: parseHostingBindings(environment),
      };
      const nativeDeploySources = planProviderNativeDeploySources(nativeSourceOptions);
      const nativeDeploySourceDrift = nativeDeploySources.actions.filter((action) => action.type !== 'noop');
      const maintenance = observed && environment
        ? planMaintenance({
            environmentName: envName,
            environmentSpec: envSpec,
            environment,
            observed,
          })
        : { actions: [] as PlanAction[], pending: false, providers: [] as string[], warnings: [] as string[] };
      const maintenanceDrift = maintenance.actions.filter((action) => action.type !== 'noop');

      const observedSources = Object.fromEntries(
        (observed?.services ?? [])
          .filter((s) => s.source?.repo)
          .map((s) => [s.name, `${s.source!.repo}${s.source!.branch ? `@${s.source!.branch}` : ''}`])
      );
      // Catches provider-native source links whose external repository app can
      // no longer see the repository, where pushes silently do not deploy.
      const sourceWarnings = await planService.checkBranchDeploySource(projectForStatus, envSpec);
      const observedServicesByName = new Map((observed?.services ?? []).map((service) => [service.name, service]));
      const expectedServiceNames = Object.keys(envSpec.services);
      const expectedRepo = normalizeGitSourceRepo(expectedSource?.repo);
      const allServicesLinkedToExpectedSource = Boolean(
        expectedSource
        && expectedServiceNames.length > 0
        && expectedServiceNames.every((serviceName) => {
          const source = observedServicesByName.get(serviceName)?.source;
          return normalizeGitSourceRepo(source?.repo) === expectedRepo
            && source?.branch === expectedSource.branch;
        })
      );

      const deployStrategy = envSpec.deploy?.strategy ?? 'manual';
      const deployTrigger = deployStrategy === 'branch' ? envSpec.deploy?.trigger ?? 'ci' : undefined;
      const autoDeployByService = deployTrigger === 'native' && nativeBranchDeploy?.environmentAutoDeploy
        ? observedNativeAutoDeployByService(nativeSourceOptions)
        : undefined;
      const ciDeploy = deployTrigger === 'ci'
        ? await planManagedCiDeploy({
          project: projectForStatus,
          spec: specResult.spec,
          environmentName: envName,
          environmentSpec: envSpec,
          environment,
        })
        : { actions: [] as PlanAction[], warnings: [] as string[] };
      const ciAction = ciDeploy.actions[0];
      const ciMetadata = asRecord(ciAction?.metadata);
      const ciWorkflow = asRecord(ciMetadata?.workflow);
      const ciNeedsSync = Boolean(ciAction && ciAction.type !== 'noop');
      const appliedSpecHash = deployTrigger === 'ci' && !ciDeploy.error
        ? await planManagedCiAppliedSpecHash({
          project: projectForStatus,
          spec: specResult.spec,
          environmentName: envName,
          environmentSpec: envSpec,
          environment: environment ?? null,
        })
        : { actions: [] as PlanAction[], warnings: [] as string[] };
      const appliedSpecHashAction = appliedSpecHash.actions[0];
      const appliedSpecHashDrift = appliedSpecHash.actions.filter((action) => action.type !== 'noop');
      const appliedContractState = appliedSpecHashAction
        ? appliedSpecHashAction.type === 'noop'
          ? 'in-sync'
          : appliedSpecHashAction.verified
            ? 'needs-sync'
            : 'unverified'
        : undefined;
      const ciAutoDeployOnPush = booleanField(ciWorkflow, 'autoDeployOnPush')
        ?? effectiveBranchCiAutoDeploy(envSpec.deploy?.autoDeploy, envSpec.production);
      const ciProvider = resolveDevOpsSelection(specResult.spec)?.ci?.provider;
      const ciDeploySource = deployStrategy === 'branch' && deployTrigger === 'ci'
        ? {
          provider: ciProvider ?? 'unavailable',
          setup: ciDeploy.error || appliedSpecHash.error ? 'blocked' : (ciNeedsSync || appliedSpecHashDrift.length > 0) ? 'needs-sync' : 'in-sync',
          ...((ciDeploy.error || appliedSpecHash.error) ? { error: ciDeploy.error ?? appliedSpecHash.error } : {}),
          ...(appliedContractState ? { appliedContract: appliedContractState } : {}),
          ...(ciWorkflow
            ? {
              workflow: {
                path: stringField(ciWorkflow, 'path'),
                branch: stringField(ciWorkflow, 'branch'),
                autoDeployOnPush: ciAutoDeployOnPush,
                ...(stringField(ciWorkflow, 'promoteFromEnvironment')
                  ? { promoteFromEnvironment: stringField(ciWorkflow, 'promoteFromEnvironment') }
                  : {}),
              },
            }
            : {}),
          ...(stringArrayField(ciMetadata, 'missingProviderSecrets')
            ? { missingProviderSecrets: stringArrayField(ciMetadata, 'missingProviderSecrets') }
            : {}),
          ...(stringArrayField(ciMetadata, 'staleProviderSecrets')
            ? { staleProviderSecrets: stringArrayField(ciMetadata, 'staleProviderSecrets') }
            : {}),
        }
        : undefined;
      const ciPushToDeploy = Boolean(deployStrategy === 'branch' && deployTrigger === 'ci' && !ciDeploy.error && !ciNeedsSync && ciAutoDeployOnPush);

      // iOS drift (identity + TestFlight) when the environment declares it.
      const ios = envSpec.ios
        ? await planIosThroughRegistry({ project: projectForStatus, environmentSpec: envSpec, environment })
        : { actions: [] as PlanAction[], warnings: [] as string[] };
      const iosDrift = ios.actions.filter((action) => action.type !== 'noop');

      const queues = await planQueues({ project: projectForStatus, environmentSpec: envSpec, environment });
      const queueDrift = queues.actions.filter((action) => action.type !== 'noop');
      const storage = planStorage({ environmentSpec: envSpec, environment, observed });
      const serviceVolumes = planServiceVolumes({ environmentSpec: envSpec, environment, observed });
      storage.actions.push(...serviceVolumes.actions);
      storage.warnings.push(...serviceVolumes.warnings);
      const storageDrift = storage.actions.filter((action) => action.type !== 'noop');
      const delegatedSecrets = planDelegatedSecrets({
        spec: specResult.spec,
        environmentName: envName,
        hostingProvider: envSpec.hosting.provider,
        environment: withReceiptValidatedManagedSecretBindings(environment, ctx.repos.runs),
        observed,
        generatedValues: deriveHypervibeSecretValues(specResult.spec, envName),
      });
      const delegatedSecretDrift = delegatedSecrets.actions.filter((action) => action.type !== 'noop');
      const stripeSync = await planStripeEnvironmentSync({
        environmentName: envName,
        environmentSpec: envSpec,
        environment,
        observed,
      });
      const stripeDrift = stripeSync.actions.filter((action) => action.type !== 'noop');
      const domainSecurity = await inspectDomainSecurity(envSpec.domain);
      const email = await planEmail({
        project: projectForStatus,
        environmentName: envName,
        environmentSpec: envSpec,
        environment,
        observed,
      });
      const webhookReadiness = inspectWebhookReadiness({ environmentSpec: envSpec, environment, observed, eventSigningReadiness: email.eventSigningReadiness, inboundSigningReadiness: email.inboundSigningReadiness });
      const emailDrift = email.actions.filter((action) => action.type !== 'noop');
      const observationIncomplete = observed !== null && (
        observed.partial
        || Object.values(observed.completeness ?? {}).includes('unknown')
      );
      const databaseConsumers = databaseConsumerReadiness({ spec: envSpec, environment, observed });
      const databaseRuntimeUnknown = databaseConsumersUnknown(databaseConsumers);
      const recordedRestartRequirements = runtimeRolloutRequirements({
        environment,
        provider: envSpec.hosting.provider,
        observed,
      });
      const restartRequirements = [...new Map([
        ...databaseConsumerRolloutRequirements(databaseConsumers, observed?.observedAt ?? new Date().toISOString()),
        ...recordedRestartRequirements,
      ].map(requirement => [requirement.service, requirement])).values()].sort((a, b) => a.service.localeCompare(b.service));
      const restartRequired = restartRequirements.length > 0;
      const pendingSchedules = planScheduleActivations({ environment, environmentSpec: envSpec, observed });
      const hasConfigurationDrift = pendingSchedules.length > 0 || Boolean(apiPolicy.action || apiPolicy.error)
        || maintenanceDrift.length > 0
        || nativeDeploySourceDrift.length > 0
        || appliedSpecHashDrift.length > 0
        || Boolean(appliedSpecHash.error)
        || drift.length > 0
        || cacheDrift.length > 0
        || databaseResilienceDrift.length > 0
        || iosDrift.length > 0
        || queueDrift.length > 0
        || storageDrift.length > 0
        || delegatedSecretDrift.length > 0
        || stripeDrift.length > 0
        || emailDrift.length > 0;
      const blocked = planService.preflight(envSpec, envName, specResult.spec, environment);
      for (const stripeBlock of stripeSync.blocked) {
        if (!blocked.some((entry) => entry.provider === 'stripe' && entry.scope === stripeBlock.scope)) {
          blocked.push(stripeBlock);
        }
      }
      const iosPluginMissing = Boolean(envSpec.ios && !hasActiveIosIntegration());
      const iosUnobserved = Boolean(
        envSpec.ios
        && (iosPluginMissing || ios.actions.length === 0 || ios.actions.some((action) => !action.verified))
      );
      const iosGroupActions = ios.actions.filter((action) => action.id.startsWith('ios:group:'));
      const iosStatus = envSpec.ios
        ? iosUnobserved
          ? {
            bundleId: envSpec.ios.bundleId,
            observed: false,
            status: iosPluginMissing ? 'plugin_missing' : 'unknown',
            bundleIdRegistered: 'unknown',
            capabilitiesMissing: 'unknown',
            appRecord: 'unknown',
            groups: { inSync: [], pending: [] },
            ...(iosPluginMissing ? { message: missingAppStorePluginMessage() } : {}),
          }
          : {
            bundleId: envSpec.ios.bundleId,
            observed: true,
            bundleIdRegistered: ios.actions.some((action) => action.id.startsWith('ios:bundle-id:') && action.type === 'noop'),
            capabilitiesMissing: (ios.actions.find((action) => action.id.startsWith('ios:capabilities:'))?.metadata?.missingCapabilities as string[] | undefined) ?? [],
            appRecord: ios.actions.some((action) => action.id.startsWith('ios:app:'))
              ? (ios.actions.find((action) => action.id.startsWith('ios:app:'))!.type === 'noop' ? 'found' : 'missing')
              : 'unknown',
            groups: {
              inSync: iosGroupActions.filter((action) => action.type === 'noop').map((action) => action.resource.name),
              pending: iosGroupActions.filter((action) => action.type !== 'noop').map((action) => action.resource.name),
            },
          }
        : undefined;
      const nativeSourceReady = Boolean(
        deployStrategy === 'branch'
        && deployTrigger === 'native'
        && expectedSource
        && allServicesLinkedToExpectedSource
        && sourceWarnings.length === 0
      );
      // One enabled service can release on push. Report "off" only when every switch is known to be off.
      let nativePushToDeploy: boolean | null = nativeSourceReady;
      if (autoDeployByService) {
        const switches = Object.values(autoDeployByService);
        nativePushToDeploy = null;
        if (switches.includes(true) && sourceWarnings.length === 0) nativePushToDeploy = true;
        else if (switches.length && switches.every(enabled => enabled === false)) nativePushToDeploy = false;
      }

      const cloudflareStatusDrift = await observeCloudflareWebDomainDrift({
        environmentSpec: envSpec,
        environment,
      });
      return commandSuccess(
        {
          environment: envName,
          ...(managedDatabaseContract(envSpec)
            ? { managedDatabase: managedDatabaseContract(envSpec) }
            : {}),
          coverage: { runtime: 'included', repositoryFiles: 'review declared repository changes with hv_plan in the canonical environment' },
          specRevision: specResult.revision,
          specSource: specResult.source ?? { kind: 'local' },
          verified: observed !== null && !observed.partial,
          ...(observed
            ? {
              observedAt: observed.observedAt,
              services: observed.services.map((service) => {
                const url = sanitizeServiceUrl(service.url);
                const customDomains = sanitizeCustomDomains(service.customDomains);
                return {
                  name: service.name,
                  status: service.status,
                  ...(url ? { url } : {}),
                  ...(customDomains.length > 0 ? { customDomains } : {}),
                };
              }),
            }
            : {}),
          inSync: !observationIncomplete && !databaseRuntimeUnknown && !iosUnobserved && !hasConfigurationDrift && !restartRequired,
          ...(databaseConsumers.length ? { databaseConsumers } : {}),
          ...((envSpec.api || environment?.platformBindings.apiPolicy !== undefined) ? {
            apiReleasePolicy: {
              status: apiPolicy.error ? 'blocked' : apiPolicy.action ? 'drift' : 'configured',
              ...(apiPolicy.error ? { reason: apiPolicy.error } : {}),
              ...(apiPolicy.action ? { action: apiPolicy.action } : {}),
              versions: Object.fromEntries(Object.entries(envSpec.api?.versions ?? {}).map(([name, value]) => [name, { path: value.path, status: value.status }])),
              applicationBehavior: 'Verified only by the declared compatibility tests during managed releases.',
            },
          } : {}),
          ...(domainSecurity ? { domainSecurity } : {}),
          ...(webhookReadiness ? { webhookReadiness } : {}),
          ...(email.senderReadiness ? { emailSenderReadiness: email.senderReadiness } : {}),
          ...(pendingSchedules.length > 0 ? { pendingScheduleActivations: pendingSchedules.map(action => ({
            service: action.resource.name, state: 'pending', observed: action.verified,
          })) } : {}),
          restartRequired,
          runtimeConfiguration: {
            status: restartRequired ? 'restart_required' : databaseRuntimeUnknown ? 'unknown' : 'current',
            ...(restartRequired ? { services: restartRequirements } : {}),
          },
          runtimeHealth: runtimeHealthSummary(observed),
          ...(envSpec.maintenance || parseEnvironmentMaintenanceBinding(environment)
            ? {
                maintenance: {
                  desired: envSpec.maintenance?.enabled === true,
                  observed: observed?.maintenance?.state ?? 'unknown',
                  stage: observed?.maintenance?.stage ?? 'unknown',
                },
              }
            : {}),
          summary: summarizeActions([...pendingSchedules, ...(apiPolicy.action ? [apiPolicy.action] : []), ...maintenance.actions, ...nativeDeploySources.actions, ...appliedSpecHash.actions, ...diff.actions, ...cache.actions, ...databaseResilience.actions, ...ios.actions, ...queues.actions, ...storage.actions, ...delegatedSecrets.actions, ...stripeSync.actions, ...email.actions]),
          drift: [...pendingSchedules, ...(apiPolicy.action ? [apiPolicy.action] : []), ...maintenanceDrift, ...nativeDeploySourceDrift, ...appliedSpecHashDrift, ...drift, ...cacheDrift, ...databaseResilienceDrift, ...iosDrift, ...queueDrift, ...storageDrift, ...delegatedSecretDrift, ...stripeDrift, ...emailDrift],
          unmanaged: [...diff.unmanaged, ...cache.unmanaged, ...databaseResilience.unmanaged, ...storage.unmanaged],
          ...(envSpec.database?.resilience
            ? {
              databaseResilience: observed?.databases.find((database) => {
                const component = local.components.find((candidate) => candidate.type === envSpec.database?.engine);
                const boundExternalId = component?.externalId
                  ?? (typeof component?.bindings.instanceId === 'string' ? component.bindings.instanceId : undefined);
                return database.provider === envSpec.database?.provider
                  && (!boundExternalId || database.externalId === boundExternalId);
              })?.resilience ?? { status: 'unknown' },
            }
            : {}),
          inputRequired: delegatedSecrets.inputRequired.length > 0 ? delegatedSecrets.inputRequired : undefined,
          secretBlockers: delegatedSecrets.blockers.length > 0 ? delegatedSecrets.blockers : undefined,
          blocked,
          ...(classifyPlanBlocks(blocked).connections.length > 0
            ? connectionRecoveryDetails(classifyPlanBlocks(blocked).connections, { project: project.name, gitRemoteUrl: project.gitRemoteUrl })
            : {}),
          ...(iosStatus ? { ios: iosStatus } : {}),
          deploySource: {
            strategy: deployStrategy,
            ...(deployTrigger ? { trigger: deployTrigger } : {}),
            ...(expectedSource ? { expected: `${expectedSource.repo}@${expectedSource.branch}` } : {}),
            observed: observedSources,
            ...(autoDeployByService ? { autoDeployByService } : {}),
            ...(deployStrategy === 'branch' && deployTrigger === 'ci'
              ? { ci: ciDeploySource }
              : {}),
            pushToDeploy: ciPushToDeploy || nativePushToDeploy,
          },
        },
        {
          warnings: [...warnings, ...cloudflareStatusDrift.warnings, ...maintenance.warnings, ...nativeDeploySources.warnings, ...diff.warnings, ...cache.warnings, ...databaseResilience.warnings, ...sourceWarnings, ...ciDeploy.warnings, ...appliedSpecHash.warnings, ...ios.warnings, ...queues.warnings, ...storage.warnings, ...delegatedSecrets.warnings, ...stripeSync.warnings, ...email.warnings],
          hint: classifyPlanBlocks(blocked).connections.length > 0
            ? connectionRecoveryHint(classifyPlanBlocks(blocked).connections, {
              project: project.name,
              gitRemoteUrl: project.gitRemoteUrl,
              after: 'After the connection verifies, rerun hv_status or hv_plan. Do not ask to run hv_plan for DNS/domain drift until the required connection is verified.',
            })
            : blocked.length > 0
              ? blocked.map((entry) => entry.reason).filter(Boolean).join(' ')
            : sourceWarnings.length > 0
              ? `Fix ${hostingMetadata?.displayName ?? envSpec.hosting.provider} native repository access and contributor permissions, then rerun hv_status or hv_plan.`
              : deployStrategy === 'branch' && deployTrigger === 'ci' && (ciNeedsSync || ciDeploy.error)
                ? 'Run hv_plan and hv_apply to converge the selected managed CI provider; use hv_ci_status for runs after configuration is active.'
              : delegatedSecrets.inputRequired.length > 0
                ? 'Use a safe local secretRef if the value is available here. Otherwise run hv_plan for this environment and offer its hv_cloud_requests handoff for externally owned runtime inputs. Confirm the recipient and secure invitation; do not paste values into chat or interpret unverified live state as absence.'
              : delegatedSecrets.blockers.length > 0
                ? `Resolve the managed-secret safety block before planning: ${delegatedSecrets.blockers.map((entry) => entry.reason).join('; ')}.`
              : deployStrategy === 'branch' && deployTrigger === 'ci' && appliedSpecHashDrift.length > 0
                ? appliedContractState === 'unverified'
                  ? `Could not verify ${envName}'s applied deployment contract in GitHub Actions. Check GitHub access, then run hv_status or hv_plan for ${envName}.`
                  : `The applied deployment contract in GitHub Actions is out of date for ${envName}, so managed deployments will be blocked at the safety gate. Run hv_plan and hv_apply for ${envName} before deploying.`
              : hasConfigurationDrift
                ? 'Run hv_plan to get an executable plan for this drift.'
                : restartRequired
                  ? deployStrategy === 'branch' && deployTrigger === 'ci'
                    ? `Runtime configuration activation or retirement remains pending for ${restartRequirements.map((entry) => entry.service).join(', ')}. Review each reason and verify intended database credentials before authorizing a release. Use hv_ci_trigger for the managed CI deployment${stringField(ciWorkflow, 'path') ? ` (${stringField(ciWorkflow, 'path')})` : ''}, inspect it with hv_ci_status, then rerun hv_status. Use hv_health for HTTP services and hv_logs source="service" errorsOnly=true for workers.`
                    : `Runtime configuration activation or retirement remains pending for ${restartRequirements.map((entry) => entry.service).join(', ')}. Review each reason and verify intended database credentials before authorizing a release through the configured path, then rerun hv_status.`
                : databaseRuntimeUnknown
                  ? 'Database consumer activation or retirement evidence is unsupported or incomplete. Review databaseConsumers; configuration, fresh SQL authentication and application operation remain separate checks.'
                  : 'Configuration is in sync, but runtime health is unverified. Use hv_health for HTTP services and hv_logs source="service" errorsOnly=true for workers.',
          next: classifyPlanBlocks(blocked).connections.length > 0
            ? ['hv_connections']
            : blocked.length > 0
              ? ['hv_plan']
            : sourceWarnings.length === 0 && delegatedSecrets.inputRequired.length === 0 && delegatedSecrets.blockers.length === 0
              && deployStrategy === 'branch' && deployTrigger === 'ci' && !ciNeedsSync && !ciDeploy.error && appliedSpecHashDrift.length > 0
              ? appliedContractState === 'unverified' ? ['hv_status', 'hv_plan'] : ['hv_plan', 'hv_apply']
            : !hasConfigurationDrift && restartRequired && deployStrategy === 'branch' && deployTrigger === 'ci'
              ? ['hv_ci_trigger', 'hv_ci_status', 'hv_status']
              : undefined,
          ...(blocked.length === 0 && sourceWarnings.length === 0
            && delegatedSecrets.inputRequired.length === 0 && delegatedSecrets.blockers.length === 0
            && deployStrategy === 'branch' && deployTrigger === 'ci'
            && !ciNeedsSync && !ciDeploy.error && appliedContractState === 'needs-sync'
            ? { resolutions: appliedContractMismatchResolutions(envName, { project: project.name }) }
            : {}),
        }
      );
    }))
  );

  commands.register(
    'hv_apply',
    'Apply a saved current plan. Pass useBrowserApproval=true to require its exact saved browser approval, or provide the confirmed action IDs. Existing scope, expiry and staleness checks still apply. Follow an active apply with hv_runs action="progress" and planId.',
    {
      project: projectField,
      planId: z.string().describe('Plan id returned by hv_plan'),
      env: envField.describe('Required only for a saved dns-zone review. Use the original environment.'),
      useBrowserApproval: z.boolean().optional().describe('Use the approval recorded in the browser for this exact plan. Omit confirmActions when using this option.'),
      confirmActions: z.array(z.string()).optional().describe('Exact action ids for consequential confirmation-gated changes such as purchases, deletion, or replacing an application secret.'),
    },
    wrapCommandHandler(async ({ project: projectRef, env, planId, confirmActions, useBrowserApproval }) => {
      if (useBrowserApproval && confirmActions) return commandError('VALIDATION', 'Use the browser approval or supply explicitly confirmed action IDs.');
      if (env !== undefined || isValidSetupPlanId(planId)) {
        if (!projectRef?.trim() || !env?.trim() || !isValidSetupPlanId(planId) || !useBrowserApproval || confirmActions) {
          return invalidCall('Use project, env, the saved DNS zone plan ID and its browser approval together. Omit env for ordinary plans.');
        }
        return commandSuccess(await reviewDnsZone(ctx, projectRef, env.trim(), { mode: 'browser_approval', planId }));
      }
      const saved = ctx.repos.runs.findById(planId);
      const target = saved?.type === 'plan' && asRecord(saved.plan)?.scope === 'database-import'
        ? ctx.repos.environments.findById(saved.environmentId) : null;
      const project = ctx.resolveProjectOrThrow({ project: projectRef,
        ...(target && { readOnly: true, bindings: { env: target.name } }) });
      const specResult = specStore.get(project);
      if (!specResult) {
        throw noSpec(project.name);
      }
      const outcome = await executePlanApply(ctx, {
        project,
        spec: specResult.spec,
        specRevision: specResult.revision,
        planId,
        confirmActions: confirmActions ?? [],
        ...(useBrowserApproval && { useBrowserApproval: true }),
      });

      if (outcome.kind === 'invalid_spec') {
        return commandError('VALIDATION', outcome.message, {
          hint: outcome.hint,
          details: outcome.details,
          next: ['hv_spec', 'hv_plan'],
        });
      }
      if (outcome.kind === 'plan_not_found') {
        return commandError('NOT_FOUND', outcome.error, FRESH_PLAN);
      }
      if (outcome.kind === 'env_missing') {
        return commandError('VALIDATION', `Spec no longer has environment "${outcome.envName}".`, { next: ['hv_plan'] });
      }
      if (outcome.kind === 'input_required') {
        return commandError('VALIDATION', 'This plan is missing required delegated secret inputs.', {
          details: { environment: outcome.envName, inputRequired: outcome.requirements },
          hint: 'Use safe local secretRefs for values available here. Otherwise run hv_plan for this environment and offer its hv_cloud_requests handoff for externally owned runtime inputs. Approve the invitation and private import separately, then create a fresh plan; never paste values into chat.',
          next: ['hv_plan'],
          agentInstruction: {
            action: 'ask_user',
            message: 'Stop before apply. Use safe local secret references when available, or prepare a fresh plan and offer its secure hv_cloud_requests owner handoff. An invitation or imported input never authorizes applying this blocked plan.',
          },
        });
      }
      if (outcome.kind === 'blocked') {
        if (outcome.reviewPlanId) return commandError('VALIDATION', 'This exact saved plan has no current browser approval.', {
          details: { planId: outcome.reviewPlanId }, hint: 'Share the review link so the owner can check the current status. An expired or changed plan needs a new review.',
          next: ['hv_runs'],
        });
        const recovery = planBlockRecovery(outcome.applyBlocked, { project: project.name, gitRemoteUrl: project.gitRemoteUrl, nextCall: outcome.nextCall,
          connectionAfter: 'Then re-run hv_plan and hv_apply.', connectionNext: ['hv_connections', 'hv_plan', 'hv_apply'] });
        return commandError(recovery.code, recovery.message, recovery);
      }

      const { result, envName } = outcome;
      const appliedPlan = asRecord(ctx.repos.runs.findById(planId)?.plan);
      const appliedScope = appliedPlan?.scope;
      const appliedTarget = ctx.repos.runs.planCloudTarget(planId);
      const cloudTarget = appliedTarget && { cloudTarget: appliedTarget };
      const reviewAgain = appliedScope === 'repository' ? 'hv_plan scope="repository"' : 'hv_plan';
      const secretOnly = appliedScope === 'secrets';
      const skipped = result.receipts.filter((r) => r.status === 'skipped_requires_confirm');
      const pending = result.receipts.filter((r) => r.status === 'pending');
      const blockedReceipts = result.receipts.filter((r) => r.status === 'blocked');
      if (appliedScope === 'database-import' && result.applyRunId && !skipped.length) {
        const hint = result.success ? 'Compare restored table and row counts with the source before releasing the app.'
          : blockedReceipts.length ? 'Resolve the reported preflight block before continuing.'
          : 'Inspect the database before requesting a fresh database import review. Do not replay this approval.';
        return commandSuccess({ applied: result.success, applyRunId: result.applyRunId, environment: envName, ...cloudTarget, receipts: result.receipts },
          { hint, next: ['hv_inspect'], ...(!result.success && { agentInstruction: { action: 'stop_and_report' as const, message: hint } }) });
      }
      if (!result.success && !result.applyRunId) {
        if (result.conflict) {
          const inProgress = result.conflict.kind !== 'already_applied';
          return commandError('VALIDATION', result.error ?? 'Apply rejected', {
            details: { applyConflict: result.conflict, ...(inProgress && { suggestedCall: progressCall(result.conflict.runId) }) },
            hint: inProgress
              ? `Follow the existing run with hv_runs action="progress" runId="${result.conflict.runId}". Do not start another apply.`
              : 'This persisted plan has already succeeded. Create a fresh plan from current observed state before applying again.',
            next: inProgress ? ['hv_runs'] : ['hv_plan'],
          });
        }
        // Rejected before execution (stale plan, superseded spec, etc.)
        return commandError('VALIDATION', result.error ?? 'Apply rejected', FRESH_PLAN);
      }

      if (typeof appliedScope === 'string' && ['recaptcha', 'recaptcha-install', 'turnstile', 'turnstile-install', 'email-routing', 'domain-redirects'].includes(appliedScope)) {
        const receipt = result.receipts[0];
        const destination = asRecord(receipt?.data)?.destinationPlanId;
        const hint = result.success && receipt?.message ? receipt.message :
          `Review hv_plan scope="${appliedScope}" for ${envName} again, then approve the exact action before applying.`;
        return commandSuccess({ applied: result.success, applyRunId: result.applyRunId, environment: envName, ...cloudTarget, receipts: result.receipts,
          ...(result.error && { error: result.error }) }, { hint, next: [typeof destination === 'string' ? 'hv_runs' : 'hv_plan'] });
      }

      const hasWorkflowPublicationPr = appliedScope !== 'repository'
        && pending.some((receipt) => receipt.actionId.startsWith('ci:') && typeof asRecord(receipt.data)?.pullRequestUrl === 'string');
      const staleOtherEnvWarnings: string[] = [];
      if (result.success && pending.length === 0 && appliedScope !== 'repository') {
        for (const [otherName, otherSpec] of Object.entries(specResult.spec.environments)) {
          if (otherName === envName || !environmentUsesGitHubActionsDeploy(otherSpec)) continue;
          const otherEnv = ctx.repos.environments.findByProjectAndName(project.id, otherName);
          const ciBinding = asRecord(otherEnv?.platformBindings.ci);
          const recordedHash = stringField(asRecord(ciBinding?.appliedSpecHash), 'hash');
          if (!recordedHash) continue;
          try {
            if (!matchesGitHubAppliedHash(recordedHash, specResult.spec, otherName)) {
              staleOtherEnvWarnings.push(
                `Other environment "${otherName}" still has an older recorded deployment contract; run hv_plan and hv_apply for "${otherName}" before deploying it.`
              );
            }
          } catch { /* Ignore environments whose contract cannot be hashed locally. */ }
        }
      }
      const combinedWarnings = [...(outcome.actionScopedWarnings ?? []), ...staleOtherEnvWarnings];
      const verificationPending = outcome.customDomains?.some(domain => !domain.verificationRecord);

      return commandSuccess(
        {
          applied: result.success,
          applyRunId: result.applyRunId,
          environment: envName,
          ...cloudTarget,
          receipts: result.receipts,
          ...(outcome.customDomains && { customDomains: outcome.customDomains }),
          ...(outcome.bootstrapSummary ? { bootstrapSummary: outcome.bootstrapSummary } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
        {
          hint: verificationPending
            ? 'Keep DNS unchanged. Publish the ownership record and run hv_plan to check it again. Do not repeat the apply.'
            : outcome.customDomains?.some(domain => domain.verificationRecord)
              ? 'Share the verified CNAME records with the DNS administrator. Keep traffic unchanged.'
            : skipped.length > 0
            ? `Skipped confirm-gated actions: ${skipped.map((r) => r.actionId).join(', ')}. Re-run ${reviewAgain}, then hv_apply with confirmActions to execute them.`
            : blockedReceipts.length > 0
              ? `Apply is blocked by actions that need user/provider intervention: ${blockedReceipts.map((r) => r.actionId).join(', ')}. Inspect receipts, complete the required action, then re-run ${reviewAgain} and hv_apply.`
              : pending.length > 0
                ? appliedScope === 'repository'
                  ? 'Review the open GitHub pull request. After it merges, run hv_plan scope="repository" again to review native settings.'
                  : hasWorkflowPublicationPr
                    ? `Review and merge the GitHub pull request, then run hv_plan and hv_apply for ${envName} to update the applied deployment contract before deploying.`
                    : `Apply has pending provider workflows: ${pending.map((r) => r.actionId).join(', ')}. Re-run hv_plan and hv_apply after they progress.`
            : result.success
              ? secretOnly
                ? 'The selected secrets are saved. They take effect after the managed CI deployment; select its workflow with hv_ci_status, then use hv_ci_trigger.'
                : appliedScope === 'repository'
                  ? 'Review the GitHub pull request if one was opened. After its files merge, run hv_plan scope="repository" again to review native settings and verify convergence.'
                  : 'Apply complete. Check hv_status to verify convergence.'
              : 'Apply failed; compensations ran where registered. Inspect receipts and re-run hv_plan.',
          warnings: combinedWarnings.length > 0 ? combinedWarnings : undefined,
          // Skipped, blocked and pending actions each wait on someone; a plain failure does not.
          ...(!result.success && skipped.length + blockedReceipts.length + pending.length === 0 && { agentInstruction: replanAfterFailure(reviewAgain) }),
          next: [verificationPending || appliedScope === 'repository' || hasWorkflowPublicationPr ? 'hv_plan' : result.success && secretOnly ? 'hv_ci_status' : result.success || pending.length > 0 ? 'hv_status' : 'hv_plan'],
        }
      );
    })
  );
}
