import type { CiPhase, CiProgress } from '../../../domain/ports/devops.port.js';
import type { GitHubAdapter } from './github.adapter.js';

export function phase(status: string, conclusion?: string | null): CiPhase {
  if (status === 'queued' || status === 'waiting' || status === 'pending' || status === 'requested') return 'queued';
  if (status === 'in_progress') return 'running';
  if (status !== 'completed') return 'unknown';
  switch (conclusion) {
    case 'success': return 'succeeded';
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure': return 'failed';
    case 'cancelled': return 'canceled';
    case 'skipped':
    case 'neutral': return 'skipped';
    default: return 'unknown';
  }
}

export async function workflowProgress(adapter: Pick<GitHubAdapter, 'getWorkflowRun' | 'listWorkflowRunAttemptJobs'>,
  owner: string, repo: string, runId: string, attempt?: string): Promise<CiProgress> {
  if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw new Error('Use the exact numeric GitHub run ID.');
  if (attempt !== undefined && !/^[1-9]\d*$/.test(attempt)) throw new Error('Use the exact numeric GitHub run attempt.');
  const run = await adapter.getWorkflowRun(owner, repo, Number(runId));
  if (String(run.id) !== runId || run.repository.full_name.toLowerCase() !== (owner + '/' + repo).toLowerCase()
    || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !run.head_sha) {
    throw new Error('The GitHub run could not be matched to the selected repository and run ID.');
  }
  const attempts = 'https://github.com/' + run.repository.full_name + '/actions/runs/' + runId + '/attempts/';
  if (attempt !== undefined && attempt !== String(run.run_attempt)) {
    throw new Error('Stopped following attempt ' + attempt + ' because attempt ' + run.run_attempt + ' is now current. Original attempt ' + attempts + attempt);
  }
  const snapshot = {
    id: runId, name: run.path, attempt: String(run.run_attempt), phase: phase(run.status, run.conclusion),
    nativeStatus: run.conclusion ?? run.status, sha: run.head_sha, ref: run.head_branch, webUrl: attempts + run.run_attempt,
  };
  const { jobs, total_count } = await adapter.listWorkflowRunAttemptJobs(owner, repo, run.id, run.run_attempt);
  if (jobs.some(job => job.run_id !== run.id || job.head_sha !== run.head_sha
    || (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt))) {
    throw new Error('GitHub returned job details for a different run, commit or attempt.');
  }
  return { ...snapshot, totalJobs: total_count, jobs: jobs.map(job => {
    const state = phase(job.status, job.conclusion);
    const step = job.steps?.find(item => phase(item.status, item.conclusion) === state && (state === 'running' || state === 'failed'));
    return { id: String(job.id), name: job.name, phase: state, nativeStatus: job.conclusion ?? job.status,
      ...(step && { step: step.name }) };
  }) };
}
