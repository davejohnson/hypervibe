import { CI_ROLLBACK_NOTE } from '../plan/plan-notes.js';
import { ciRollbackNotice } from '../plan/plan-notices.js';
import { releaseSource, rollbackArtifactsForAttempt, rollbackHistory } from './github-release-source.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import type { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import { resolvePlanActionAuthority } from '../plan/action-authority.js';
import { ConvergeExecutor, type ActionResult, type PlanRunDocument } from '../plan/converge.executor.js';
import type { PlanAction } from '../plan/plan.types.js';
import { SpecStore } from '../spec/spec.store.js';
import { getGitHubAdapter } from './github-ops.service.js';
import {
  managedWorkflowDispatchTargetFailure,
  observeManagedWorkflowFiles,
  resolveManagedWorkflowContract,
} from './ci-deploy.service.js';
import { GITHUB_ACTIONS_ROLLBACK_OPERATION } from './ci-rollback.contract.js';
import { APPLIED_SPEC_HASH_VARIABLE, matchesGitHubAppliedHash } from './deployment-contract.service.js';
import { MANAGED_CI_RELEASE_EVIDENCE_VERSION, managedCiReleaseArtifactPrefix } from './managed-ci-evidence.js';

const runRepo = new RunRepository();
const auditRepo = new AuditRepository();
const FULL_SHA = /^[0-9a-f]{40}$/i;

type WorkflowRun = Awaited<ReturnType<GitHubAdapter['listWorkflowRuns']>>['workflow_runs'][number];

export { CI_ROLLBACK_NOTE } from '../plan/plan-notes.js';

export type CiRollbackFailureReason =
  | 'already_current'
  | 'invalid_target'
  | 'no_target_release'
  | 'no_adapter'
  | 'observation_failed'
  | 'rollback_in_progress'
  | 'workflow_drift'
  | 'workflow_inactive'
  | 'unsupported';

export type CiRollbackFailure = {
  ok: false;
  reason: CiRollbackFailureReason;
  error: string;
  hint?: string;
  provider?: string;
};

type ReleaseEvidence = {
  sha: string;
  artifactId: number;
  artifactName: string;
  workflowRunAttempt: number;
  workflowRunId: number;
  createdAt: string;
};

type RollbackSelection = 'current' | 'explicit' | 'last_known_good' | 'previous_successful';

type ManagedCiRollbackObservation = {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  workflow: string;
  ref: string;
  workflowRefSha: string;
  latestWorkflowRunId: number;
  latestWorkflowConclusion: string;
  latestWorkflowRunAttempt: number;
  selection: RollbackSelection;
  currentRelease?: ReleaseEvidence;
  targetRelease: ReleaseEvidence;
  specRevision: number;
  appliedContractStale?: boolean;
};

export type CiRollbackResult = {
  ok: true;
  success: false;
  pending: boolean;
  strategy: 'managed-ci';
  status: 'pending' | 'blocked' | 'failed';
  planId: string;
  applyRunId?: string;
  repository: string;
  workflow: string;
  ref: string;
  environment: string;
  rollbackToSha: string;
  currentSha?: string;
  sourceArtifactId: string | number;
  sourceWorkflowRunId: string | number;
  observedLatestWorkflowRunId: string | number;
  selection: RollbackSelection;
  appliedContractStale?: boolean;
  receipts: Awaited<ReturnType<ConvergeExecutor['execute']>>['receipts'];
  errors?: string[];
};

async function releaseEvidenceForRun(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  environmentName: string;
  branch: string;
  branchHead: string;
  workflowPath: string;
  run: WorkflowRun;
}): Promise<ReleaseEvidence | null> {
  const artifacts = await params.adapter.listWorkflowRunArtifacts(
    params.owner,
    params.repo,
    params.run.id
  );
  if (artifacts.total_count !== artifacts.artifacts.length) throw new Error('The release artifact listing is incomplete.');
  const producer = await params.adapter.getWorkflowRun(params.owner, params.repo, params.run.id);
  if (producer.id !== params.run.id || producer.head_sha !== params.run.head_sha || producer.run_attempt !== params.run.run_attempt) return null;
  const prefix = managedCiReleaseArtifactPrefix(params.environmentName);
  const verified = await rollbackArtifactsForAttempt(params.adapter, params.owner, params.repo,
    { branch: params.branch, workflow: params.workflowPath, prefix }, producer, artifacts.artifacts);
  const matches = verified.map(artifact => ({ artifact, sha: artifact.name.slice(prefix.length).toLowerCase() }));
  const distinctShas = new Set(matches.map(entry => entry.sha));
  if (distinctShas.size > 1) {
    throw new Error(
      `Workflow run ${params.run.id} emitted ambiguous ${params.environmentName} release evidence for ${Array.from(distinctShas).join(', ')}`
    );
  }
  const selected = matches.sort((left, right) => (
    new Date(right.artifact.created_at).getTime() - new Date(left.artifact.created_at).getTime()
    || right.artifact.id - left.artifact.id
  ))[0];
  if (!selected || !await releaseSource.isCommitOnReleaseBranch(producer.head_sha, params.branchHead,
    (base, head) => params.adapter.compareCommits(params.owner, params.repo, base, head))) return null;
  return {
    sha: selected.sha,
    artifactId: selected.artifact.id,
    artifactName: selected.artifact.name,
    workflowRunId: params.run.id,
    workflowRunAttempt: producer.run_attempt,
    createdAt: selected.artifact.created_at,
  };
}

/** The release the newest run verified, or undefined when that is not established. */
async function currentReleaseSha(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  workflowPath: string;
  branch: string;
  branchHead: string;
  environmentName: string;
}): Promise<string | undefined> {
  const [latestRun] = await rollbackHistory(params.adapter, params.owner, params.repo, params.workflowPath);
  if (!latestRun || latestRun.status !== 'completed' || latestRun.conclusion !== 'success') return undefined;
  return (await releaseEvidenceForRun({ ...params, run: latestRun }))?.sha;
}

/**
 * Rollback only moves to a different release. Agents reach for it to restart the
 * running release after a settings change, so the refusal names the supported way.
 */
function alreadyCurrentRelease(sha: string, environmentName: string): CiRollbackFailure {
  return {
    ok: false,
    reason: 'already_current',
    error: `${environmentName} is already at verified release ${sha}. Rollback restores an earlier release; it does not restart or redeploy the current one.`,
    hint: `To apply saved settings without releasing new commits, redeploy the exact image already running: hv_deploy env="${environmentName}" redeployCurrent=true. Then follow the run with hv_ci_status and check hv_health.`,
  };
}

function retryCommand(environment: string, restart?: boolean): string {
  return restart ? `hv_deploy env=${JSON.stringify(environment)} redeployCurrent=true` : 'hv_rollback';
}

async function observeManagedCiRollback(params: {
  project: Project;
  environment: Environment;
  toSha?: string;
  /** Restore the newest verified release again instead of an earlier one. */
  redeployCurrent?: boolean;
}): Promise<CiRollbackFailure | { ok: true; observation: ManagedCiRollbackObservation }> {
  const retry = retryCommand(params.environment.name, params.redeployCurrent);
  const operation = params.redeployCurrent ? 'Restart' : 'Managed rollback';
  const storedSpec = new SpecStore().get(params.project);
  const environmentSpec = storedSpec?.spec.environments[params.environment.name];
  if (!storedSpec || !environmentSpec) {
    return {
      ok: false,
      reason: 'invalid_target',
      error: `No desired-state spec exists for ${params.project.name}/${params.environment.name}.`,
    };
  }

  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl);
  if (!repository) {
    return {
      ok: false,
      reason: 'invalid_target',
      error: 'Could not determine the managed GitHub repository from project gitRemoteUrl.',
    };
  }
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    return { ok: false, reason: 'invalid_target', error: `Invalid GitHub repository ${repository}.` };
  }

  let contract;
  try {
    contract = resolveManagedWorkflowContract({
      project: params.project,
      environmentName: params.environment.name,
      environmentSpec,
      environment: params.environment,
    }, 'rollback');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('does not expose a verifiable immutable artifact')) {
      return {
        ok: false,
        reason: 'unsupported',
        provider: environmentSpec.hosting.provider,
        error: message,
      };
    }
    throw error;
  }
  if (!contract.ok) {
    return {
      ok: false,
      reason: contract.reason === 'bindings-incomplete' ? 'workflow_drift' : 'invalid_target',
      error: contract.error,
      ...(contract.reason === 'bindings-incomplete'
        ? { hint: `Reconcile the exact provider bindings with hv_plan and hv_apply, then retry ${retry}.` }
        : {}),
    };
  }
  const { workflow } = contract;
  if (!workflow.supportsImmutableRollback) {
    return {
      ok: false,
      reason: 'unsupported',
      provider: environmentSpec.hosting.provider,
      error: `${operation} is unavailable because ${environmentSpec.hosting.provider} does not expose a verifiable immutable deployment artifact.`,
    };
  }
  const adapterResult = getGitHubAdapter(repository);
  if ('error' in adapterResult) {
    return { ok: false, reason: 'no_adapter', error: adapterResult.error, provider: 'github' };
  }
  const adapter = adapterResult.adapter;

  try {
    const [workflowObservation, workflows, workflowRef, currentAppliedVar] = await Promise.all([
      observeManagedWorkflowFiles({
        adapter,
        owner,
        repo,
        contract,
      }),
      adapter.listWorkflows(owner, repo),
      adapter.getRef(owner, repo, `heads/${workflow.branch}`),
      params.redeployCurrent
        ? adapter.getEnvironmentVariable(owner, repo, params.environment.name, APPLIED_SPEC_HASH_VARIABLE).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    const liveWorkflow = workflows.workflows.find((candidate) => candidate.path === workflow.path);
    const workflowRefSha = workflowRef && releaseSource.trustedReleaseHead(workflowRef, workflow.branch);
    const source = { adapter, owner, repo, workflowPath: workflow.path, branch: workflow.branch,
      branchHead: workflowRefSha ?? '', environmentName: params.environment.name };
    const workflowBlock: CiRollbackFailure | undefined = workflowObservation.acceptance === 'drift'
      ? {
          ok: false,
          reason: 'workflow_drift',
          error: params.redeployCurrent ? `Restart of ${params.environment.name} is blocked. ${workflowObservation.driftReason}`
            : `Managed rollback is blocked because ${workflow.path} is missing or differs from the current desired workflow.`,
          hint: params.redeployCurrent
            ? `Run hv_plan to review the workflow changes. Use hv_apply to open the infrastructure pull request, review and merge it, then retry ${retry}.`
            : 'Run hv_plan and hv_apply, merge the generated GitHub infrastructure pull request, then retry hv_rollback.',
        }
      : !liveWorkflow || liveWorkflow.state !== 'active'
        ? {
            ok: false,
            reason: 'workflow_inactive',
            error: `${operation} is blocked because ${workflow.path} is not active.`,
            ...(params.redeployCurrent && { hint: `Check the workflow's status in GitHub Actions, then retry ${retry} once it is active.` }),
          }
        : !workflowRefSha || !FULL_SHA.test(workflowRefSha)
          ? {
              ok: false,
              reason: 'workflow_drift',
              error: `${operation} is blocked because GitHub branch ${workflow.branch} has no exact commit.`,
              hint: `Restore the configured deploy branch, then retry ${retry}.`,
            }
          : undefined;
    if (workflowBlock || !workflowRefSha) {
      // Asking for the release that is already running is never a rollback, whatever
      // else is wrong. Say so first: fixing the workflow would only reach the same refusal.
      const requested = params.toSha?.trim().toLowerCase();
      if (workflowRefSha && requested && FULL_SHA.test(requested)) {
        const current = await currentReleaseSha(source)
          .catch(() => undefined);
        if (current === requested) return alreadyCurrentRelease(requested, params.environment.name);
      }
      return workflowBlock!;
    }

    const runs = await rollbackHistory(adapter, owner, repo, workflow.path);
    const latestRun = runs[0];
    if (!latestRun) {
      return {
        ok: false,
        reason: 'no_target_release',
        error: `No ${params.redeployCurrent ? params.environment.name : 'production'} workflow runs exist for ${workflow.path}.`,
      };
    }
    if (latestRun.status !== 'completed') {
      return {
        ok: false,
        reason: 'rollback_in_progress',
        error: `Workflow run ${latestRun.id} is ${latestRun.status}; wait for it to finish before starting a ${params.redeployCurrent ? 'restart' : 'rollback'}.`,
      };
    }

    const successfulRuns = runs.filter((run) => run.status === 'completed' && run.conclusion === 'success');
    let currentRelease: ReleaseEvidence | undefined;
    if (latestRun.conclusion === 'success') {
      const current = await releaseEvidenceForRun({ ...source, run: latestRun });
      if (!current) {
        return {
          ok: false,
          reason: 'observation_failed',
          error: `Latest successful workflow run ${latestRun.id} has no unexpired Hypervibe release evidence, so the current ${params.redeployCurrent ? params.environment.name : 'production'} release is unknown.`,
        };
      }
      currentRelease = current;
    }

    const requestedSha = params.toSha?.trim().toLowerCase();
    if (requestedSha && !FULL_SHA.test(requestedSha)) {
      return { ok: false, reason: 'invalid_target', error: 'toSha must be a full 40-character Git commit SHA.' };
    }
    if (requestedSha && currentRelease?.sha === requestedSha) {
      return alreadyCurrentRelease(requestedSha, params.environment.name);
    }

    let targetRelease: ReleaseEvidence | undefined;
    let selection: RollbackSelection;
    if (params.redeployCurrent) {
      // The newest verified release is what the services run: either the latest run
      // proved it, or later runs failed and never replaced it with a verified one.
      selection = 'current';
      targetRelease = currentRelease;
      for (const run of targetRelease ? [] : successfulRuns) {
        const evidence = await releaseEvidenceForRun({ ...source, run });
        if (evidence) {
          targetRelease = evidence;
          break;
        }
      }
    } else if (requestedSha) {
      selection = 'explicit';
      for (const run of successfulRuns) {
        const evidence = run.id === currentRelease?.workflowRunId
          ? currentRelease
          : await releaseEvidenceForRun({ ...source, run });
        if (evidence?.sha === requestedSha) {
          targetRelease = evidence;
          break;
        }
      }
    } else if (latestRun.conclusion === 'success') {
      selection = 'previous_successful';
      for (const run of successfulRuns) {
        if (run.id === latestRun.id) continue;
        const evidence = await releaseEvidenceForRun({ ...source, run });
        if (evidence && evidence.sha !== currentRelease?.sha) {
          targetRelease = evidence;
          break;
        }
      }
    } else {
      selection = 'last_known_good';
      for (const run of successfulRuns) {
        const evidence = await releaseEvidenceForRun({ ...source, run });
        if (evidence) {
          targetRelease = evidence;
          break;
        }
      }
    }

    if (!targetRelease) {
      return {
        ok: false,
        reason: 'no_target_release',
        error: params.redeployCurrent
          ? `No verified ${params.environment.name} release with unexpired evidence exists to redeploy.`
          : requestedSha
          ? `No unexpired successful ${params.environment.name} release evidence exists for ${requestedSha}.`
          : latestRun.conclusion === 'success'
            ? `No previous distinct successful ${params.environment.name} release is available to restore.`
            : `No last-known-good ${params.environment.name} release is available to restore after workflow run ${latestRun.id} failed.`,
        hint: `Run the current managed deploy workflow once to create compatible v${MANAGED_CI_RELEASE_EVIDENCE_VERSION} release evidence, then retry.`,
      };
    }

    if (selection !== 'explicit') {
      const targetRun = successfulRuns.find(run => run.id === targetRelease.workflowRunId)!;
      releaseSource.assertRollbackRunOrder(targetRun, successfulRuns);
    }

    let appliedContractStale = false;
    if (params.redeployCurrent && currentAppliedVar !== undefined) {
      try {
        appliedContractStale = !matchesGitHubAppliedHash(currentAppliedVar?.value?.trim() || '', storedSpec.spec, params.environment.name);
      } catch { /* Informational only; never block restarting the running release. */ }
    }

    return {
      ok: true,
      observation: {
        adapter,
        owner,
        repo,
        workflow: workflow.path,
        ref: contract.target.branch,
        workflowRefSha,
        latestWorkflowRunId: latestRun.id,
        latestWorkflowRunAttempt: latestRun.run_attempt,
        latestWorkflowConclusion: latestRun.conclusion ?? 'unknown',
        selection,
        ...(currentRelease ? { currentRelease } : {}),
        targetRelease,
        specRevision: storedSpec.revision,
        ...(appliedContractStale ? { appliedContractStale: true } : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'observation_failed',
      error: `Could not verify ${params.redeployCurrent ? 'the running release for restart' : 'managed rollback evidence'}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function sameAuthorizedObservation(
  planned: ManagedCiRollbackObservation,
  fresh: ManagedCiRollbackObservation
): boolean {
  return fresh.owner === planned.owner
    && fresh.repo === planned.repo
    && fresh.workflow === planned.workflow
    && fresh.ref === planned.ref
    && fresh.workflowRefSha === planned.workflowRefSha
    && fresh.latestWorkflowRunId === planned.latestWorkflowRunId
    && fresh.latestWorkflowRunAttempt === planned.latestWorkflowRunAttempt
    && fresh.currentRelease?.artifactId === planned.currentRelease?.artifactId
    && fresh.targetRelease.workflowRunAttempt === planned.targetRelease.workflowRunAttempt
    && fresh.latestWorkflowConclusion === planned.latestWorkflowConclusion
    && fresh.selection === planned.selection
    && fresh.targetRelease.sha === planned.targetRelease.sha
    && fresh.targetRelease.artifactId === planned.targetRelease.artifactId
    && fresh.targetRelease.workflowRunId === planned.targetRelease.workflowRunId;
}

export async function executeManagedCiRollback(params: {
  project: Project;
  environment: Environment;
  toSha?: string;
  redeployCurrent?: boolean;
}): Promise<CiRollbackFailure | CiRollbackResult> {
  const observed = await observeManagedCiRollback(params);
  if (!observed.ok) return observed;
  const planned = observed.observation;
  const operation = params.redeployCurrent ? 'Restart' : 'Rollback';
  const retry = retryCommand(params.environment.name, params.redeployCurrent);
  const repository = `${planned.owner}/${planned.repo}`;
  const actionId = `ci:github-actions:${params.environment.name}:rollback`;
  const action: PlanAction = {
    id: actionId,
    type: 'update',
    resource: { kind: 'ci', name: `deploy-branch:${params.environment.name}`, provider: 'github' },
    verified: true,
    reason: planned.selection === 'current'
      ? `Redeploy the verified ${params.environment.name} release ${planned.targetRelease.sha} that is already running`
      : `Restore verified ${params.environment.name} release ${planned.targetRelease.sha}`,
    metadata: {
      operation: GITHUB_ACTIONS_ROLLBACK_OPERATION,
      repository,
      workflow: planned.workflow,
      ref: planned.ref,
      workflowRefSha: planned.workflowRefSha,
      targetSha: planned.targetRelease.sha,
      targetArtifactId: planned.targetRelease.artifactId,
      targetWorkflowRunId: planned.targetRelease.workflowRunId,
      targetWorkflowRunAttempt: planned.targetRelease.workflowRunAttempt,
      observedLatestWorkflowRunId: planned.latestWorkflowRunId,
      observedLatestConclusion: planned.latestWorkflowConclusion,
      observedLatestWorkflowRunAttempt: planned.latestWorkflowRunAttempt,
      selection: planned.selection,
    },
  };
  const document: PlanRunDocument = {
    kind: 'hv_plan',
    environmentName: params.environment.name,
    specRevision: planned.specRevision,
    observedFingerprint: null,
    actions: [action],
    warnings: params.redeployCurrent ? [] : [CI_ROLLBACK_NOTE],
    ...(params.redeployCurrent ? {} : { reviewNotices: [ciRollbackNotice()] }),
  };
  const planRun = runRepo.create({
    projectId: params.project.id,
    environmentId: params.environment.id,
    type: 'plan',
    plan: document as unknown as Record<string, unknown>,
  });
  runRepo.updateStatus(planRun.id, 'succeeded');

  const handler = async (candidate: PlanAction): Promise<ActionResult> => {
    const authority = resolvePlanActionAuthority(candidate);
    const metadata = candidate.metadata ?? {};
    if (
      authority?.capability !== 'github.ci.rollback'
      || authority.resource.name !== `deploy-branch:${params.environment.name}`
      || metadata.repository !== repository
      || metadata.workflow !== planned.workflow
      || metadata.ref !== planned.ref
      || metadata.workflowRefSha !== planned.workflowRefSha
      || metadata.targetSha !== planned.targetRelease.sha
      || metadata.targetArtifactId !== planned.targetRelease.artifactId
      || metadata.targetWorkflowRunId !== planned.targetRelease.workflowRunId
      || metadata.observedLatestWorkflowRunAttempt !== planned.latestWorkflowRunAttempt
      || metadata.targetWorkflowRunAttempt !== planned.targetRelease.workflowRunAttempt
      || metadata.observedLatestWorkflowRunId !== planned.latestWorkflowRunId
    ) {
      return {
        success: false,
        status: 'blocked',
        message: `${operation} action ${candidate.id} has stale mutation authority`,
        error: `The reviewed repository, workflow, release evidence, or target SHA does not match this ${operation.toLowerCase()}. Start a new ${retry}.`,
      };
    }

    const freshResult = await observeManagedCiRollback(params);
    if (!freshResult.ok) {
      return {
        success: false,
        status: 'blocked',
        message: `${operation} evidence could not be re-verified for ${candidate.id}`,
        error: params.redeployCurrent && freshResult.hint ? `${freshResult.error} ${freshResult.hint}` : freshResult.error,
      };
    }
    if (!sameAuthorizedObservation(planned, freshResult.observation)) {
      return {
        success: false,
        status: 'blocked',
        message: `${operation} evidence changed after plan ${planRun.id}`,
        error: `A newer workflow run or different release target was observed. Start a new ${retry}.`,
      };
    }

    const dispatchFailure = await managedWorkflowDispatchTargetFailure({
      adapter: freshResult.observation.adapter,
      owner: planned.owner,
      repo: planned.repo,
      branch: planned.ref,
      expectedSha: planned.workflowRefSha,
      expectedShaLabel: 'workflow commit',
    });
    if (dispatchFailure) {
      const [reason, error] = dispatchFailure;
      return {
        success: false,
        status: 'blocked',
        message: reason === 'default-branch'
          ? `${operation} default branch changed after plan ${planRun.id}`
          : reason === 'branch'
            ? `${operation} workflow branch changed after plan ${planRun.id}`
            : `${operation} workflow branch could not be re-verified for ${candidate.id}`,
        error: `${error}${reason === 'observation-failed' ? '' : ` Start a new ${retry}.`}`,
      };
    }

    await freshResult.observation.adapter.triggerWorkflow(
      planned.owner,
      planned.repo,
      planned.workflow,
      planned.ref,
      {
        commit_sha: planned.targetRelease.sha,
        rollback: 'true',
        expected_latest_run_id: String(planned.latestWorkflowRunId),
        expected_latest_run_attempt: String(planned.latestWorkflowRunAttempt),
        source_workflow_run_attempt: String(planned.targetRelease.workflowRunAttempt),
        source_artifact_id: String(planned.targetRelease.artifactId),
        source_workflow_run_id: String(planned.targetRelease.workflowRunId),
      }
    );
    auditRepo.create({
      action: 'rollback.ci_dispatched',
      resourceType: 'github_workflow',
      resourceId: `${repository}/${planned.workflow}`,
      details: {
        environment: params.environment.name,
        targetSha: planned.targetRelease.sha,
        workflowRefSha: planned.workflowRefSha,
        sourceArtifactId: planned.targetRelease.artifactId,
        sourceWorkflowRunId: planned.targetRelease.workflowRunId,
        planId: planRun.id,
      },
    });
    return {
      success: false,
      status: 'pending',
      message: `${operation} workflow dispatched for verified release ${planned.targetRelease.sha}`,
      data: {
        repository,
        workflow: planned.workflow,
        ref: planned.ref,
        rollbackToSha: planned.targetRelease.sha,
        sourceArtifactId: planned.targetRelease.artifactId,
        sourceWorkflowRunId: planned.targetRelease.workflowRunId,
      },
    };
  };

  const currentSpecRevision = new SpecStore().get(params.project)?.revision ?? planned.specRevision;
  const converge = await new ConvergeExecutor().execute({
    planRunId: planRun.id,
    currentSpecRevision,
    freshObservedFingerprint: null,
    handler,
  });
  const pending = converge.receipts.some((receipt) => receipt.status === 'pending');
  const blocked = converge.receipts.some((receipt) => receipt.status === 'blocked');
  const errors = converge.receipts
    .map((receipt) => receipt.error)
    .filter((error): error is string => Boolean(error));

  return {
    ok: true,
    success: false,
    pending,
    strategy: 'managed-ci',
    status: pending ? 'pending' : blocked ? 'blocked' : 'failed',
    planId: planRun.id,
    ...(converge.applyRunId ? { applyRunId: converge.applyRunId } : {}),
    repository,
    workflow: planned.workflow,
    ref: planned.ref,
    environment: params.environment.name,
    rollbackToSha: planned.targetRelease.sha,
    ...(planned.currentRelease ? { currentSha: planned.currentRelease.sha } : {}),
    sourceArtifactId: planned.targetRelease.artifactId,
    sourceWorkflowRunId: planned.targetRelease.workflowRunId,
    observedLatestWorkflowRunId: planned.latestWorkflowRunId,
    selection: planned.selection,
    ...(planned.appliedContractStale ? { appliedContractStale: true } : {}),
    receipts: converge.receipts,
    ...(errors.length > 0 ? { errors } : {}),
  };
}
