import { setTimeout as delay } from 'node:timers/promises';
import type { CiProgress } from '../domain/ports/devops.port.js';
import { commandError, commandSuccess } from './results.js';

/** One delayed read keeps provider traffic bounded even on long builds. */
export async function ciProgress(scope: { project: string; repository: string; repo?: string }, waitSeconds: number,
  read: () => Promise<CiProgress>) {
  if (waitSeconds) await delay(waitSeconds * 1000);
  let run: CiProgress;
  try {
    run = await read();
  } catch (error) {
    return commandError('PROVIDER_ERROR', error instanceof Error ? error.message : 'The CI run could not be read.', {
      hint: 'Verify the original run and attempt in the provider. Do not dispatch another release.',
    });
  }
  const active = run.phase === 'running' || run.phase === 'queued';
  const incomplete = run.jobs.length !== run.totalJobs;
  const jobs = run.jobs.filter(job => !['succeeded', 'skipped'].includes(job.phase))
    .sort((a, b) => Number(b.phase === 'failed') - Number(a.phase === 'failed'));
  const failed = jobs.find(job => job.phase === 'failed');
  const base = { project: scope.project, ...(scope.repo && { repo: scope.repo }), runId: run.id };
  const input = active ? { ...base, include: ['progress'], attempt: run.attempt, waitSeconds: 25 }
    : run.phase === 'failed' && failed ? { ...base, include: ['logs'], jobId: failed.id } : undefined;
  const visible = jobs.slice(0, 5);
  return commandSuccess({
    project: scope.project, repository: scope.repository, runId: run.id, attempt: run.attempt,
    definition: run.name, sha: run.sha, ref: run.ref, phase: run.phase, nativeStatus: run.nativeStatus, url: run.webUrl,
    totalJobs: run.totalJobs, succeededJobs: run.jobs.filter(job => job.phase === 'succeeded').length,
    jobs: visible, ...(jobs.length > visible.length && { additionalJobs: jobs.length - visible.length }),
    ...(input && { suggestedCall: { command: 'hv_ci_status', input } }),
  }, {
    ...(incomplete && { warnings: ['The job list is incomplete. Counts reflect only the jobs returned by the provider.'] }),
    hint: active ? 'Use suggestedCall to wait before reading this attempt again. Report only changes.'
      : run.phase === 'succeeded' ? 'The workflow succeeded. The target environment and app health still need separate verification.'
      : input ? 'Read the failed job’s logs before deciding what to do.'
      : 'Check this attempt in the provider before retrying. A successful release is unconfirmed.',
  });
}
