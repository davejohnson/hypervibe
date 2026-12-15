import { ciProgress } from '../application/ci-progress.js';
import { imagePullKeySetup } from '../application/spec-connections.js';
import { checkedProductionSource } from '../application/production-checkout.js';
import { projectActivity } from '../application/project-activity.js';
import { productionSource } from '../lib/production-source.js';
import type { CommandRegistrar } from '../application/commands.js';
import { z } from 'zod';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import {
  actionsUsage,
  getGitHubAdapter,
} from '../domain/services/github-ops.service.js';
import {
  checkManagedCiAppliedContractBeforeTrigger,
  type ManagedCiAppliedContractMismatch,
} from '../domain/services/ci-deploy.service.js';
import {
  connectionSetupOptions,
} from '../domain/services/connection-guidance.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import type { CiWorkflowDiagnostic } from '../domain/ports/ci-deploy.port.js';
import type { CommandContext } from '../application/context.js';
import { projectField } from './schemas.js';
import { commandSuccess, wrapCommandHandler, HvError, CORRECT_CALL, CREDENTIAL_HANDOFF, FORM_LINK_INSTRUCTION } from '../application/results.js';
import { appliedContractMismatchResolutions } from '../application/resolutions.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { Project } from '../domain/entities/project.entity.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { devOpsProviderRegistry } from '../domain/registry/devops.registry.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { normalizeGitRemoteIdentity } from '../lib/git-remote.js';
import type { CiDefinitionDiagnostics, CiOperationsPort, CodeRepositoryIdentity } from '../domain/ports/devops.port.js';
import { ignoredOptionWarnings } from '../application/command-options.js';

type ConnectedGitHubAdapter = Extract<
  ReturnType<typeof getGitHubAdapter>,
  { adapter: unknown }
>['adapter'];

const repoField = z
  .string()
  .optional()
  .describe('Deprecated repository override for legacy GitHub projects. Canonical devops projects use the reviewed devops.code.scope.');

const opaqueIdField = z.preprocess(
  (value) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      return String(value);
    }
    return value;
  },
  z.string().trim().min(1)
);

interface CanonicalCiContext {
  repository: CodeRepositoryIdentity;
  ci: CiOperationsPort;
  ciProvider: string;
}

async function canonicalCiContextOrNull(
  ctx: CommandContext,
  project: Project,
  spec: ProjectSpec | null,
  repoOverride?: string
): Promise<CanonicalCiContext | null> {
  if (!spec?.devops) return null;
  if (!spec.devops.ci) {
    throw new HvError('UNSUPPORTED', 'The project has no primary CI provider in devops.ci.');
  }
  if (repoOverride && repoOverride !== spec.devops.code.scope) {
    throw new HvError('VALIDATION', 'repo cannot override canonical devops.code.scope.', {
      hint: `Use the reviewed repository scope ${spec.devops.code.scope}.`,
    });
  }
  const codeRegistration = devOpsProviderRegistry.codeHost(spec.devops.code.provider);
  const ciRegistration = devOpsProviderRegistry.ciProvider(spec.devops.ci.provider);
  if (!codeRegistration) throw new HvError('UNSUPPORTED', `Code-host provider "${spec.devops.code.provider}" is not registered.`);
  if (!ciRegistration) throw new HvError('UNSUPPORTED', `CI provider "${spec.devops.ci.provider}" is not registered.`);
  if (!devOpsProviderRegistry.compatible(spec.devops.code.provider, spec.devops.ci.provider)) {
    throw new HvError('UNSUPPORTED', `${spec.devops.ci.provider} is not compatible with ${spec.devops.code.provider}.`);
  }
  const codeConnection = ctx.repos.connections.findBestVerifiedMatch(
    codeRegistration.connectionProvider,
    spec.devops.code.scope
  );
  if (!codeConnection) {
    throw new HvError('MISSING_CONNECTION', `No verified ${codeRegistration.connectionProvider} connection found.`, {
      ...connectionSetupOptions(codeRegistration.connectionProvider, {
        project: project.name,
        scope: spec.devops.code.scope,
      }),
    });
  }
  const codeCredentials = getSecretStore().decryptObject<unknown>(codeConnection.credentialsEncrypted);
  const code = codeRegistration.create(codeCredentials, ctx.repos.connections.onCredentialRejected(codeConnection));
  const observed = await code.observeRepository(spec.devops.code.scope);
  if (observed.state !== 'present') {
    throw new HvError('PROVIDER_ERROR', observed.state === 'absent'
      ? `Repository ${spec.devops.code.scope} was not found.`
      : observed.reason);
  }
  const selectedRemote = normalizeGitRemoteIdentity(project.gitRemoteUrl);
  const cloneIdentities = observed.value.cloneUrls
    .map((value) => normalizeGitRemoteIdentity(value))
    .filter((value): value is string => Boolean(value));
  if (!selectedRemote || !cloneIdentities.includes(selectedRemote)) {
    throw new HvError('VALIDATION', 'The selected project remote does not match the provider-observed repository identity.');
  }
  const ciConnection = ctx.repos.connections.findBestVerifiedMatch(
    ciRegistration.connectionProvider,
    spec.devops.code.scope
  );
  if (!ciConnection) {
    throw new HvError('MISSING_CONNECTION', `No verified ${ciRegistration.connectionProvider} connection found.`, {
      ...connectionSetupOptions(ciRegistration.connectionProvider, {
        project: project.name,
        scope: spec.devops.code.scope,
      }),
    });
  }
  const ciCredentials = getSecretStore().decryptObject<unknown>(ciConnection.credentialsEncrypted);
  return {
    repository: observed.value,
    ci: ciRegistration.create(ciCredentials, ctx.repos.connections.onCredentialRejected(ciConnection)),
    ciProvider: spec.devops.ci.provider,
  };
}

interface RepoRef {
  project: string;
  owner: string;
  repo: string;
}

interface WorkflowJobSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  url: string;
  steps: Array<{
    number: number;
    name: string;
    status: string;
    conclusion: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }>;
}

function resolveRepoOrThrow(project: Project, repoOverride: string | undefined) {
  const slug = repoOverride?.trim() || parseGitHubRepoFromRemote(project.gitRemoteUrl);
  const parts = slug?.split('/') ?? [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HvError('VALIDATION', 'Could not determine the GitHub repository.', {
      hint: 'Pass repo="owner/repo", or set the project gitRemoteUrl to a GitHub remote.',
    });
  }
  return { project: project.name, owner: parts[0], repo: parts[1] };
}

function githubAdapterOrThrow({ project, owner, repo }: RepoRef): ConnectedGitHubAdapter {
  const result = getGitHubAdapter(`${owner}/${repo}`);
  if ('error' in result) {
    throw new HvError('MISSING_CONNECTION', result.error, {
      ...connectionSetupOptions('github', { project, scope: `${owner}/${repo}` }),
    });
  }
  return result.adapter;
}

function summarizeWorkflowJob(job: {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string;
  steps?: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    number: number;
    started_at: string | null;
    completed_at: string | null;
  }>;
}): WorkflowJobSummary {
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    url: job.html_url,
    steps: (job.steps ?? []).map((step) => ({
      number: step.number,
      name: step.name,
      status: step.status,
      conclusion: step.conclusion,
      startedAt: step.started_at,
      completedAt: step.completed_at,
    })),
  };
}

function isUnsuccessfulJob(job: { status: string; conclusion: string | null }): boolean {
  if (job.conclusion) {
    return !['success', 'skipped'].includes(job.conclusion);
  }
  return job.status !== 'completed';
}

function tailLogText(text: string, requestedLines: number) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const tail = lines.slice(-requestedLines);
  return {
    text: tail.join('\n'),
    lineCount: lines.length,
    returnedLines: tail.length,
    truncated: lines.length > tail.length,
  };
}

function diagnoseGenericWorkflowLog(text: string): CiWorkflowDiagnostic[] {
  const diagnostics: CiWorkflowDiagnostic[] = [];

  if (/failed to read dockerfile|dockerfile.*no such file or directory/i.test(text)) {
    diagnostics.push({
      code: 'DOCKERFILE_MISSING',
      severity: 'error',
      summary: 'The Docker build step found neither a repository Dockerfile nor a complete reviewed runtime build contract.',
      evidence: 'failed to read dockerfile during the image build step.',
      next: [
        'Review repository runtime, package-manager, build-script, and start-script evidence with hv_spec, then persist any missing commands.',
        'For a custom or polyglot build, add a repository Dockerfile; it remains authoritative over generated containers.',
        'Re-sync the declarative deploy workflow with hv_plan + hv_apply after the desired build contract is complete.',
        'Re-run the workflow with hv_ci_trigger afterwards.',
      ],
    });
  }

  if (/ECONNREFUSED (127\.0\.0\.1|::1):5432/.test(text) && /db:setup|migrat|sequelize|prisma|knex/i.test(text)) {
    diagnostics.push({
      code: 'MIGRATION_DATABASE_URL_EMPTY',
      severity: 'error',
      summary: 'The migration step connected to localhost:5432 — DATABASE_URL is empty or unset in the workflow, so the database client fell back to local defaults.',
      evidence: 'ECONNREFUSED 127.0.0.1:5432 during the migration step.',
      next: [
        'Prefer in-environment migrations where the hosting provider supports them, so migrations run with the deployed service image and managed database env vars.',
        'If migrations must run in GitHub Actions, the managed database needs an externally reachable URL; re-run hv_plan/hv_apply after exposing one so DATABASE_URL can be synced into repository secrets.',
        'Re-run the workflow with hv_ci_trigger afterwards.',
      ],
    });
  }

  if (/Node 20 is being deprecated/i.test(text) && /actions\/github-script@v7/i.test(text)) {
    diagnostics.push({
      code: 'GITHUB_SCRIPT_NODE20_DEPRECATED',
      severity: 'warning',
      summary: 'This deploy workflow still uses actions/github-script@v7, which runs on the deprecated Node 20 action runtime. Current Hypervibe workflows use actions/github-script@v9.',
      evidence: 'GitHub Actions reported Node 20 deprecation for actions/github-script@v7.',
      next: [
        'Re-sync the declarative deploy workflow with hv_plan + hv_apply so it uses actions/github-script@v9.',
        'Re-run the workflow with hv_ci_trigger afterwards.',
      ],
    });
  }

  return diagnostics;
}

function diagnoseWorkflowLog(text: string, project: string, spec: ProjectSpec | null, repository: string): CiWorkflowDiagnostic[] {
  const imageKeySetup = () => imagePullKeySetup(spec, project, repository);
  return [
    ...diagnoseGenericWorkflowLog(text),
    ...providerRegistry
      .all()
      .flatMap((provider) => provider.metadata.orchestration?.ci?.diagnoseWorkflowLog?.(text, imageKeySetup) ?? []),
  ];
}

function ciStatusResult(data: Record<string, unknown>, { warnings, workflowAccess }: CiDefinitionDiagnostics) {
  const guidance: string[] = [];
  if (workflowAccess.length) {
    data.workflowAccess = workflowAccess;
    guidance.push('Check for existing organization or environment access first. If both repositories are private, share the exact clickable workflowAccess[].recommendedSetupUrl for owner review when present. If the target is private and there is no review link, ask the owner how the job gets access. Never infer a personal token requirement from a missing secret.');
  }
  if (Array.isArray(data.diagnostics) && data.diagnostics.some(entry => entry.connectionSetup)) {
    guidance.push(`For the separate image pull key, use diagnostics[].connectionSetup. ${FORM_LINK_INSTRUCTION}`);
  } else if (workflowAccess.length) {
    guidance.push(CREDENTIAL_HANDOFF);
  }
  return commandSuccess(data, { warnings, ...(guidance.length && {
    agentInstruction: { action: 'ask_user', message: guidance.join(' ') },
  }) });
}

function ciStatusOptionWarnings(
  sections: string[],
  options: {
    definition?: string;
    workflow?: string;
    runId?: string;
    jobId?: string;
    logLines?: number;
    branch?: string;
  }
): string[] | undefined {
  const usesDefinition = sections.includes('runs');
  const usesRun = sections.some((section) => ['jobs', 'logs', 'artifacts'].includes(section));
  const usesLogs = sections.includes('logs');
  const usesBranch = sections.includes('branch-protection');
  return ignoredOptionWarnings('hv_ci_status', `include=${JSON.stringify(sections)}`, {
    definition: usesDefinition ? undefined : options.definition,
    workflow: usesDefinition ? undefined : options.workflow,
    runId: usesRun ? undefined : options.runId,
    jobId: usesLogs ? undefined : options.jobId,
    logLines: usesLogs ? undefined : options.logLines,
    branch: usesBranch ? undefined : options.branch,
  });
}

function throwOnAppliedContractMismatch(
  mismatch: ManagedCiAppliedContractMismatch | null,
  projectName?: string
): void {
  if (!mismatch) return;
  const appliedLabel = mismatch.appliedHash ? mismatch.appliedHash.slice(0, 12) : 'missing';
  const desiredLabel = mismatch.desiredHash.slice(0, 12);
  throw new HvError(
    'VALIDATION',
    `Deployment blocked before dispatch for "${mismatch.environment}": the applied deployment contract in GitHub Actions (${appliedLabel}) does not match .hypervibe/spec.json at ${mismatch.targetRef} (${desiredLabel}).`,
    {
      details: mismatch,
      hint: `Run hv_plan and hv_apply for ${mismatch.environment} to reconcile the environment and update the applied deployment contract, then retry hv_ci_trigger.`,
      next: ['hv_plan', 'hv_apply', 'hv_ci_trigger'],
      resolutions: appliedContractMismatchResolutions(mismatch.environment, {
        project: projectName,
        includeRollbackOption: true,
      }),
    }
  );
}

export function registerHvCiTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_ci_status',
    'Authoritative provider-neutral inspection path for Hypervibe-managed CI. Use this instead of gh, GitHub connectors/apps, browser/UI inspection, or direct CI/provider API calls. Use include=["progress"] with an exact runId to follow one workflow attempt. Returns definitions, recent runs, jobs, bounded job log tails, and artifact provenance through the project\'s reviewed code-host and CI bindings. Branch protection remains a feature-scoped GitHub observation.',
    {
      project: projectField,
      repo: repoField,
      include: z.array(z.enum(['definitions', 'workflows', 'runs', 'progress', 'jobs', 'logs', 'artifacts', 'branch-protection', 'usage', 'activity'])).optional().describe('activity lists recent GitHub merges and release workflow runs for the project. usage reports this month\'s GitHub Actions usage for the account that owns the repository (minutes, the value of what was used, what is billable, this repository\'s share and a whole-month estimate), or why it is unknown; GitHub exposes no budget or included allowance to read. Sections to include (default: ["definitions"] for canonical devops specs and ["workflows"] for legacy GitHub). progress/jobs/logs require runId. artifacts exposes names/provenance but never artifact contents.'),
      definition: z.string().optional().describe('Provider-native definition id or path (required when include contains "runs"). Prefer this portable field; do not pass a different workflow alias.'),
      workflow: z.string().optional().describe('Deprecated alias for definition; retained for GitHub compatibility. Omit when definition is supplied.'),
      runId: opaqueIdField.optional().describe('Opaque provider-native run id, required for progress/jobs/logs and optional as an artifacts filter.'),
      attempt: opaqueIdField.optional().describe('For progress only. Copy the attempt returned by the first check to stop on rerun.'),
      waitSeconds: z.number().int().min(0).max(45).optional().describe('For progress only. Delay before a single read (default 0, maximum 45 seconds).'),
      jobId: opaqueIdField.optional().describe('Optional opaque provider-native job id for include=["logs"]. Defaults to failed jobs, or the first job.'),
      logLines: z.number().int().positive().max(500).optional().describe('Number of log lines to return per job for include=["logs"] (default 120, max 500).'),
      branch: z.string().optional().describe('Branch for branch-protection (default "main")'),
    },
    wrapCommandHandler(async ({ project: projectRef, repo: repoOverride, include, definition, workflow, runId, jobId, logLines, branch, attempt, waitSeconds }) => {
      const progress = include?.includes('progress');
      if (progress ? (!runId || include?.length !== 1 || [definition, workflow, jobId, logLines, branch].some(value => value !== undefined))
        : attempt !== undefined || waitSeconds !== undefined) {
        throw new HvError('VALIDATION', 'Use include=["progress"] alone with runId and optional attempt and waitSeconds.', {
          agentInstruction: CORRECT_CALL,
        });
      }
      if (definition && workflow && definition !== workflow) {
        throw new HvError('VALIDATION', 'definition and workflow select different CI definitions.', {
          details: { definition, workflow },
          hint: 'Pass definition only. workflow is a deprecated GitHub compatibility alias.',
        });
      }
      const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: 'existing' });
      const spec = new SpecStore().inspect(project);
      const canonical = await canonicalCiContextOrNull(ctx, project, spec, repoOverride);
      const workflowAccess: CiDefinitionDiagnostics['workflowAccess'] = [];
      if (include?.includes('activity') && repoOverride && !canonical && repoOverride !== parseGitHubRepoFromRemote(project.gitRemoteUrl)) {
        throw new HvError('VALIDATION', 'Activity is only available for the project repository.');
      }
      if (canonical) {
        if (progress && runId) {
          const read = canonical.ci.progress?.bind(canonical.ci);
          if (!read) throw new HvError('UNSUPPORTED', 'This provider does not support exact run progress. Use include=["runs"] with definition.');
          return ciProgress({ project: project.name, repository: canonical.repository.path }, waitSeconds ?? 0,
            () => read(canonical.repository, runId, attempt));
        }
        const sections = include?.length ? include : ['definitions' as const];
        const warnings = ciStatusOptionWarnings(sections, { definition, workflow, runId, jobId, logLines, branch }) ?? [];
        const data: Record<string, unknown> = {
          codeProvider: canonical.repository.provider,
          ciProvider: canonical.ciProvider,
          repository: {
            id: canonical.repository.nativeId,
            scope: canonical.repository.canonicalScope,
            path: canonical.repository.path,
          },
        };
        for (const section of sections) {
          if (section === 'branch-protection') {
            throw new HvError('UNSUPPORTED', `${section} is a code-host feature, not a primary-CI section for ${canonical.ciProvider}.`);
          }
          try {
            if (section === 'definitions' || section === 'workflows') {
              const listed = data.definitions ?? data.workflows;
              if (Array.isArray(listed)) {
                data[section] = listed;
                continue;
              }
              data[section] = await canonical.ci.listDefinitions(canonical.repository, { warnings, workflowAccess });
            } else if (section === 'runs') {
              const selected = definition ?? workflow;
              if (!selected) throw new HvError('VALIDATION', 'definition is required when include contains "runs".');
              data.runs = await canonical.ci.listRuns(canonical.repository, selected, 10);
            } else if (section === 'jobs') {
              if (!runId) throw new HvError('VALIDATION', 'runId is required when include contains "jobs".');
              data.jobs = await canonical.ci.listJobs(canonical.repository, runId, 100);
            } else if (section === 'logs') {
              if (!runId) throw new HvError('VALIDATION', 'runId is required when include contains "logs".');
              const jobs = await canonical.ci.listJobs(canonical.repository, runId, 100);
              const selectedJobs = jobId
                ? jobs.filter((job) => job.id === jobId)
                : jobs.filter((job) => ['failed', 'canceled', 'unknown'].includes(job.phase)).slice(0, 3);
              if (jobId && selectedJobs.length === 0) {
                throw new HvError('NOT_FOUND', `CI job ${jobId} was not found in run ${runId}.`, {
                  details: { available: jobs.map((job) => job.id) },
                  hint: 'List jobs for this run with hv_ci_status include=["jobs"], then pass an exact returned jobId.',
                });
              }
              const jobsForLogs = selectedJobs.length > 0 ? selectedJobs : jobs.slice(0, 1);
              const entries = await Promise.all(jobsForLogs.map(async (job) => {
                try {
                  const text = await canonical.ci.getJobLog(canonical.repository, job.id);
                  return { jobId: job.id, name: job.name, phase: job.phase, ...tailLogText(text, logLines ?? 120) };
                } catch (error) {
                  return { jobId: job.id, name: job.name, phase: job.phase, error: error instanceof Error ? error.message : String(error) };
                }
              }));
              data.logs = entries;
              const diagnostics = entries.flatMap((entry) => (
                'text' in entry && typeof entry.text === 'string'
                  ? diagnoseWorkflowLog(entry.text, project.name, spec, canonical.repository.canonicalScope).map((diagnostic) => ({ ...diagnostic, jobId: entry.jobId, jobName: entry.name }))
                  : []
              ));
              if (diagnostics.length > 0) data.diagnostics = diagnostics;
            } else if (section === 'artifacts') {
              data.artifacts = await canonical.ci.listArtifacts(canonical.repository, runId, 100);
            } else if (section === 'activity') {
              if (canonical.ciProvider !== 'github') throw new HvError('UNSUPPORTED', 'Activity requires GitHub Actions.');
              const { path } = canonical.repository;
              const result = getGitHubAdapter(path);
              if ('error' in result) throw new HvError('MISSING_CONNECTION', result.error);
              data.activity = await projectActivity(result.adapter, path, spec);
            } else if (section === 'usage') {
              data.usage = canonical.ciProvider === 'github' ? await actionsUsage(canonical.repository.path)
                : { state: 'unknown', reason: 'Usage is reported for GitHub Actions only.' };
            }
          } catch (error) {
            if (error instanceof HvError) throw error;
            data[section === 'workflows' ? 'definitions' : section] = {
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }
        if (runId) {
          const lifecycle = devOpsProviderRegistry.ciProvider(canonical.ciProvider)?.lifecycle;
          if (spec && lifecycle?.observeCredentialRollout) {
            try { data.credentialActivation = await lifecycle.observeCredentialRollout({ project, spec, runId }); }
            catch { warnings.push('Credential activation evidence could not be verified for this run. Existing rollout requirements remain pending.'); }
          }
        }
        return ciStatusResult(data, { warnings, workflowAccess });
      }
      const repoRef = resolveRepoOrThrow(project, repoOverride);
      const { owner, repo } = repoRef;
      const adapter = githubAdapterOrThrow(repoRef);
      if (progress && runId) {
        return ciProgress({ project: project.name, repository: owner + '/' + repo, repo: repoOverride }, waitSeconds ?? 0,
          () => adapter.workflowProgress(owner, repo, runId, attempt));
      }
      const sections = include?.length ? include : ['workflows' as const];
      const warnings = ciStatusOptionWarnings(sections, { definition, workflow, runId, jobId, logLines, branch }) ?? [];
      const data: Record<string, unknown> = { repository: `${owner}/${repo}` };

      for (const section of sections) {
        try {
          switch (section) {
            case 'activity': {
              data.activity = await projectActivity(adapter, `${owner}/${repo}`, spec);
              break;
            }
            case 'usage': {
              data.usage = await adapter.readActionsUsage(owner, repo);
              break;
            }
            case 'definitions':
            case 'workflows': {
              const listed = data.definitions ?? data.workflows;
              if (Array.isArray(listed)) {
                data[section] = listed;
                break;
              }
              data[section] = await adapter.listWorkflowSummaries(owner, repo, { warnings, workflowAccess });
              break;
            }
            case 'runs': {
              const selected = definition ?? workflow;
              if (!selected) {
                throw new HvError('VALIDATION', 'definition is required when include contains "runs".', {
                  hint: 'Pass definition as a filename (e.g. "deploy.yml") or numeric id.',
                });
              }
              const runs = await adapter.listWorkflowRuns(owner, repo, selected, { per_page: 10 });
              data.runs = runs.workflow_runs.map((r) => ({
                id: r.id,
                name: r.name,
                status: r.status,
                conclusion: r.conclusion,
                headSha: r.head_sha,
                branch: r.head_branch,
                event: r.event,
                createdAt: r.created_at,
                url: r.html_url,
              }));
              break;
            }
            case 'jobs': {
              if (!runId) {
                throw new HvError('VALIDATION', 'runId is required when include contains "jobs".', {
                  hint: 'Get the run id from hv_ci_status include=["runs"], then rerun with include=["jobs"] and runId=<id>.',
                });
              }
              const legacyRunId = /^\d+$/.test(runId) ? Number(runId) : runId;
              const jobs = await adapter.listWorkflowRunJobs(owner, repo, legacyRunId, { per_page: 100 });
              data.jobs = jobs.jobs.map(summarizeWorkflowJob);
              break;
            }
            case 'logs': {
              if (!runId) {
                throw new HvError('VALIDATION', 'runId is required when include contains "logs".', {
                  hint: 'Get the run id from hv_ci_status include=["runs"], then rerun with include=["logs"] and runId=<id>.',
                });
              }
              const legacyRunId = /^\d+$/.test(runId) ? Number(runId) : runId;
              const jobs = await adapter.listWorkflowRunJobs(owner, repo, legacyRunId, { per_page: 100 });
              const targetJobs = jobId
                ? jobs.jobs.filter((job) => String(job.id) === jobId)
                : jobs.jobs.filter(isUnsuccessfulJob).slice(0, 3);
              if (jobId && targetJobs.length === 0) {
                throw new HvError('NOT_FOUND', `GitHub Actions job ${jobId} was not found in run ${runId}.`, {
                  details: { available: jobs.jobs.map((job) => String(job.id)) },
                  hint: 'List jobs for this run with hv_ci_status include=["jobs"], then pass an exact returned jobId.',
                });
              }
              const jobsForLogs = targetJobs.length > 0
                ? targetJobs
                : jobs.jobs.slice(0, 1);
              const resolvedLogLines = logLines ?? 120;
              const logEntries = await Promise.all(jobsForLogs.map(async (job) => {
                try {
                  const text = await adapter.getWorkflowJobLogs(owner, repo, job.id);
                  const tail = tailLogText(text, resolvedLogLines);
                  return {
                    jobId: job.id,
                    name: job.name,
                    status: job.status,
                    conclusion: job.conclusion,
                    ...tail,
                  };
                } catch (error) {
                  return {
                    jobId: job.id,
                    name: job.name,
                    status: job.status,
                    conclusion: job.conclusion,
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              }));
              data.logs = logEntries;
              const diagnostics = logEntries.flatMap((entry) => {
                if (!('text' in entry) || typeof entry.text !== 'string') {
                  return [];
                }
                return diagnoseWorkflowLog(entry.text, project.name, spec, `${owner}/${repo}`).map((diagnostic) => ({
                  ...diagnostic,
                  jobId: entry.jobId,
                  jobName: entry.name,
                }));
              });
              if (diagnostics.length > 0) {
                data.diagnostics = diagnostics;
              }
              break;
            }
            case 'artifacts': {
              const artifacts = runId
                ? await adapter.listWorkflowRunArtifacts(owner, repo, runId)
                : await adapter.listArtifacts(owner, repo, 100);
              data.artifacts = artifacts.artifacts
                .map((artifact) => ({
                id: artifact.id,
                name: artifact.name,
                expired: artifact.expired,
                createdAt: artifact.created_at,
                workflowRun: artifact.workflow_run
                  ? {
                    id: artifact.workflow_run.id,
                    headSha: artifact.workflow_run.head_sha,
                    headBranch: artifact.workflow_run.head_branch,
                  }
                  : null,
                }));
              break;
            }
            case 'branch-protection': {
              const branchName = branch ?? 'main';
              const protection = await adapter.getBranchProtection(owner, repo, branchName);
              data.branchProtection = protection
                ? {
                    branch: branchName,
                    protected: true,
                    requireReviews: !!protection.required_pull_request_reviews,
                    requiredReviewers: protection.required_pull_request_reviews?.required_approving_review_count ?? 0,
                    requireStatusChecks: !!protection.required_status_checks,
                    statusChecks: protection.required_status_checks?.contexts ?? [],
                    enforceAdmins: protection.enforce_admins?.enabled ?? false,
                  }
                : { branch: branchName, protected: false };
              break;
            }
          }
        } catch (error) {
          if (error instanceof HvError) throw error;
          data[section === 'branch-protection' ? 'branchProtection' : section] = {
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      if (runId && spec) {
        try { data.credentialActivation = await devOpsProviderRegistry.ciProvider('github-actions')?.lifecycle.observeCredentialRollout?.({ project, spec, runId }); }
        catch { data.credentialActivation = { state: 'unknown', nextAction: 'Credential activation evidence could not be verified for this run. Existing rollout requirements remain pending.' }; }
      }

      return ciStatusResult(data, { warnings, workflowAccess });
    })
  );

  commands.register(
    'hv_ci_trigger',
    'The only supported dispatch path for the project\'s reviewed primary CI definition. Use this for managed-CI deploy and promotion requests; never dispatch with gh, a code-host connector/app, or a direct CI/provider API. The provider must support dispatch.',
    {
      project: projectField,
      repo: repoField,
      definition: z.string().optional().describe('Provider-native definition id or path. Prefer this portable field; do not pass a different workflow alias.'),
      workflow: z.string().optional().describe('Deprecated alias for definition; retained for GitHub compatibility. Omit when definition is supplied.'),
      ref: z.string().optional().describe('Git ref to run on. Defaults to the configured branch for a checkout-backed production release, otherwise the repository default branch.'),
      sha: z.string().regex(/^[0-9a-f]{40}$/i).optional().describe('Exact reviewed commit SHA. Supported only by canonical devops bindings; legacy GitHub workflow dispatch is ref-only.'),
      inputs: z.record(z.string(), z.string()).optional().describe('Typed, non-secret CI inputs as key-value pairs. Values are not written to audit output.'),
    },
    wrapCommandHandler(async ({ project: projectRef, repo: repoOverride, definition, workflow, ref, sha, inputs }) => {
      const project = ctx.resolveProjectOrThrow({ project: projectRef });
      if (definition && workflow && definition !== workflow) {
        throw new HvError('VALIDATION', 'definition and workflow select different CI definitions.', {
          details: { definition, workflow },
          hint: 'Pass definition only. workflow is a deprecated GitHub compatibility alias.',
        });
      }
      const selectedDefinition = definition ?? workflow;
      if (!selectedDefinition) throw new HvError('VALIDATION', 'definition is required.', { agentInstruction: CORRECT_CALL });
      const spec = new SpecStore().get(project)?.spec;
      const canonical = await canonicalCiContextOrNull(ctx, project, spec ?? null, repoOverride);
      // GitHub also accepts a workflow's numeric ID. Resolve it to the same managed path used by named dispatch.
      const checkedSource = async (lookup: () => Promise<string | undefined>) => {
        const admitted = productionSource.getStore();
        if (!/^\d+$/.test(selectedDefinition)) return admitted;
        return checkedProductionSource(ctx, 'hv_ci_trigger', { project: project.id, definition: selectedDefinition, ref, sha, inputs }, { resolveDefinition: lookup });
      };
      if (canonical) {
        const source = await checkedSource(async () =>
          (await canonical.ci.listDefinitions(canonical.repository)).find(entry => entry.id === selectedDefinition)?.path);
        const selectedRef = source?.branch ?? ref ?? canonical.repository.defaultBranch;
        const lifecycle = devOpsProviderRegistry.ciProvider(canonical.ciProvider)?.lifecycle;
        const preparedInputs = spec && lifecycle?.prepareCredentialRollout
          ? await lifecycle.prepareCredentialRollout({ project, spec, definition: selectedDefinition, ref: selectedRef, inputs })
          : inputs;
        if (spec && canonical.ciProvider === 'github-actions') {
          const [ghOwner, ghRepo] = canonical.repository.canonicalScope.split('/');
          const ghAdapter = ghOwner && ghRepo ? getGitHubAdapter(canonical.repository.canonicalScope) : null;
          if (ghAdapter && !('error' in ghAdapter)) {
            throwOnAppliedContractMismatch(await checkManagedCiAppliedContractBeforeTrigger({
              adapter: ghAdapter.adapter,
              owner: ghOwner!,
              repo: ghRepo!,
              spec,
              definition: selectedDefinition,
              ref: selectedRef,
              targetCommit: source?.commit ?? sha,
              inputs: preparedInputs,
            }), project.name);
          }
        }
        const run = await canonical.ci.dispatch(canonical.repository, {
          definition: selectedDefinition,
          ref: selectedRef,
          ...((source?.commit ?? sha) ? { sha: source?.commit ?? sha } : {}),
          ...(preparedInputs ? { inputs: preparedInputs } : {}),
        });
        ctx.repos.audit.create({
          action: 'hv.ci_trigger',
          resourceType: 'ci_definition',
          resourceId: `${canonical.ciProvider}/${canonical.repository.nativeId}/${selectedDefinition}`,
          details: {
            ciProvider: canonical.ciProvider,
            definition: selectedDefinition,
            ref: selectedRef,
            ...(sha ? { sha } : {}),
            inputNames: Object.keys(inputs ?? {}).sort(),
          },
        });
        return commandSuccess(
          {
            ciProvider: canonical.ciProvider,
            repository: canonical.repository.canonicalScope,
            definition: selectedDefinition,
            ref: selectedRef,
            run,
          },
          { hint: 'CI run dispatched. Check progress with hv_ci_status include=["runs"].', next: ['hv_ci_status'] }
        );
      }
      const repoRef = resolveRepoOrThrow(project, repoOverride);
      const { owner, repo } = repoRef;
      const adapter = githubAdapterOrThrow(repoRef);

      if (sha) {
        throw new HvError('UNSUPPORTED', 'Exact-SHA dispatch is unavailable for legacy GitHub workflow bindings.', {
          hint: 'Omit sha to dispatch the reviewed branch/tag ref, or migrate the project to canonical devops bindings that verify exact-SHA dispatch.',
        });
      }

      const source = await checkedSource(async () => (await adapter.getWorkflow(owner, repo, selectedDefinition)).path);
      const selectedRef = source?.branch ?? ref ?? (await adapter.getRepository(owner, repo)).default_branch;
      if (!selectedRef?.trim()) {
        throw new HvError('PROVIDER_ERROR', `GitHub did not return a default branch for ${owner}/${repo}.`, {
          hint: 'Pass ref explicitly, or verify the repository default branch before dispatching.',
        });
      }
      const preparedInputs = spec ? await devOpsProviderRegistry.ciProvider('github-actions')?.lifecycle.prepareCredentialRollout?.({ project, spec, definition: selectedDefinition, ref: selectedRef, inputs }) ?? inputs : inputs;
      if (spec) {
        throwOnAppliedContractMismatch(await checkManagedCiAppliedContractBeforeTrigger({
          adapter,
          owner,
          repo,
          spec,
          definition: selectedDefinition,
          ref: selectedRef,
          targetCommit: source?.commit,
          inputs: preparedInputs,
        }), project.name);
      }
      await adapter.triggerWorkflow(owner, repo, selectedDefinition, selectedRef, preparedInputs);
      ctx.repos.audit.create({
        action: 'hv.ci_trigger',
        resourceType: 'github_workflow',
        resourceId: `${owner}/${repo}/${selectedDefinition}`,
        details: { workflow: selectedDefinition, ref: selectedRef, inputNames: Object.keys(inputs ?? {}).sort() },
      });

      return commandSuccess(
        { repository: `${owner}/${repo}`, workflow: selectedDefinition, ref: selectedRef },
        { hint: 'Workflow dispatched. Check progress with hv_ci_status include=["runs"].', next: ['hv_ci_status'] }
      );
    })
  );
}
