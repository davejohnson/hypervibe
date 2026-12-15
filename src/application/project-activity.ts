import type { GitHubAdapter } from '../adapters/providers/github/github.adapter.js';
import { branchDeployWorkflowPath } from '../domain/services/github-ops.service.js';
import { environmentName } from '../domain/spec/environment-names.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';

function releaseStatus(status: string, conclusion: string | null) {
  if (status === 'in_progress') return 'running';
  if (['waiting', 'pending', 'requested', 'queued'].includes(status)) return 'pending';
  if (status !== 'completed') return 'unknown';
  switch (conclusion) {
    case 'success': return 'succeeded';
    case 'failure': case 'timed_out': case 'startup_failure': return 'failed';
    case 'cancelled': return 'cancelled';
    case 'action_required': return 'blocked';
    default: return 'unknown';
  }
}

/** A successful workflow is release activity. It cannot prove the revision now serving traffic. */
export async function projectActivity(adapter: GitHubAdapter, repository: string, spec: ProjectSpec | null) {
  const [owner, repo] = repository.split('/');
  if (!owner || !repo || !/^[\w-]+\/[\w.-]+$/.test(repository) || repo === '..' || repo === '.') {
    throw new Error('Cannot read activity for this GitHub repository.');
  }
  const paths = new Map<string, string>();
  for (const [key, environment] of Object.entries(spec?.environments ?? {})) {
    const name = environmentName(spec?.environmentNames, key);
    paths.set(`.github/workflows/hypervibe-release-${key}.yml`, name);
    paths.set(branchDeployWorkflowPath(environment.hosting.provider, key), name);
  }

  // Pull requests and Actions have separate read permissions. Null means unavailable, [] means checked and empty.
  const [pulls, runs] = await Promise.allSettled([adapter.recentMerges(owner, repo), adapter.recentWorkflowRuns(owner, repo)]);
  const merged = pulls.status === 'fulfilled' ? pulls.value : null;
  const merges = merged?.map(pr => ({ number: pr.number, at: pr.mergedAt, actor: pr.mergedBy?.login }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 6) ?? null;
  const releases = runs.status === 'fulfilled' ? runs.value.flatMap(run => {
    const environment = paths.get(run.path);
    if (!environment || !['push', 'workflow_dispatch'].includes(run.event) || run.conclusion === 'skipped') return [];
    // A dispatch can promote another commit. Its workflow SHA is not the revision being promoted.
    const match = run.event === 'push' ? merged?.filter(pr => pr.mergeCommit?.oid === run.head_sha) : undefined;
    return [{ id: run.id, environment, at: run.updated_at, status: releaseStatus(run.status, run.conclusion),
      ...(match?.length === 1 && { pullRequest: match[0]?.number }) }];
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 10) : null;
  return { repository, merges, releases };
}
