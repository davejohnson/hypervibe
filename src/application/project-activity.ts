import type { GitHubAdapter } from '../adapters/providers/github/github.adapter.js';
import { branchDeployWorkflowPath } from '../domain/services/github-ops.service.js';
import { environmentName } from '../domain/spec/environment-names.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';

function workflowStatus(status: string, conclusion: string | null) {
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

type WorkflowRun = Awaited<ReturnType<GitHubAdapter['recentWorkflowRuns']>>[number];

function isTest(run: WorkflowRun, spec: ProjectSpec | null) {
  const file = /^\.github\/workflows\/([^/]+)\.ya?ml$/.exec(run.path)?.[1];
  if (!file) return false;
  if (file.startsWith('hypervibe-')) {
    const managed = spec?.github?.actions[file.slice('hypervibe-'.length)];
    return managed?.enabled && managed.kind === 'check' && managed.category === 'test';
  }
  return /^(?:(?:unit|integration|e2e|run)[-_])?tests?$/i.test(file)
    || /(?:^|\s)tests$/i.test(run.name ?? '');
}

function testActivity(runs: WorkflowRun[], branch: { name: string; target: { oid: string } }, spec: ProjectSpec | null) {
  const workflows = new Map<string, WorkflowRun[]>();
  for (const run of runs) {
    if (run.head_branch !== branch.name || !['push', 'schedule'].includes(run.event) || !isTest(run, spec)) continue;
    const key = run.workflow_id + '-' + run.event;
    const history = workflows.get(key) ?? [];
    history.push(run);
    workflows.set(key, history);
  }

  // A late finish or rerun of an older commit must not replace the default branch's result.
  const latest = Array.from(workflows.values()).flatMap(history => {
    history.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    const [run, ...earlier] = history;
    if (!run) return [];
    const status = workflowStatus(run.status, run.conclusion);
    const previous = earlier.find(item =>
      ['succeeded', 'failed', 'blocked'].includes(workflowStatus(item.status, item.conclusion)));
    return [{
      id: run.id, workflow: run.path.replace(/^.*\/|\.ya?ml$/g, ''), at: run.updated_at, status,
      event: run.event, current: run.head_sha === branch.target.oid,
      ...(previous && previous.conclusion !== 'success' && { previousFailure: { id: previous.id, at: previous.updated_at } }),
    }];
  });
  return { branch: branch.name, runs: latest };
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
  const [pulls, runs] = await Promise.allSettled([adapter.recentMergeActivity(owner, repo), adapter.recentWorkflowRuns(owner, repo)]);
  const merged = pulls.status === 'fulfilled' ? pulls.value.merges : null;
  const branch = pulls.status === 'fulfilled' ? pulls.value.branch : null;
  const merges = merged?.map(pr => ({ number: pr.number, at: pr.mergedAt, actor: pr.mergedBy?.login }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 6) ?? null;
  const releases = runs.status === 'fulfilled' ? runs.value.flatMap(run => {
    const environment = paths.get(run.path);
    if (!environment || !['push', 'workflow_dispatch'].includes(run.event) || run.conclusion === 'skipped') return [];
    // A dispatch can promote another commit. Its workflow SHA is not the revision being promoted.
    const match = run.event === 'push' ? merged?.filter(pr => pr.mergeCommit?.oid === run.head_sha) : undefined;
    return [{ id: run.id, environment, at: run.updated_at, status: workflowStatus(run.status, run.conclusion),
      ...(match?.length === 1 && { pullRequest: match[0]?.number }) }];
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 10) : null;
  const tests = branch && runs.status === 'fulfilled' ? testActivity(runs.value, branch, spec) : null;
  return { repository, merges, releases, tests };
}
