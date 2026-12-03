import { vi } from 'vitest';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import * as githubOps from '../../domain/services/github-ops.service.js';

/** Shapes from GitHub's workflow-run and workflow-run-artifact endpoints. The receipt comes from the actual producer. */
export function serveReleaseArtifact(params: { runId?: number; repository: string; sha: string; environment: string; spec: unknown; bindings: unknown; workflow: string; receipt: unknown; head?: { sha: string; bindings: unknown } }) {
  const { repository, sha, environment } = params;
  const path = `.github/workflows/hypervibe-release-${environment}.yml`;
  const adapter = new GitHubAdapter();
  const run = { id: params.runId ?? 123, name: 'release', status: 'completed', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: sha, path,
    repository: { full_name: repository, id: 40 }, head_repository: { full_name: repository, id: 40 }, run_attempt: 1, run_started_at: '2026-07-10T10:00:00Z',
    created_at: '2026-07-10T10:00:00Z', updated_at: '2026-07-10T10:10:00Z', html_url: 'https://github.com/' + repository + '/actions/runs/' + (params.runId ?? 123) };
  const artifact = { id: 42, name: 'hypervibe-release-' + environment, expired: false, created_at: run.updated_at, updated_at: run.updated_at,
    workflow_run: { id: run.id, repository_id: 40, head_repository_id: 40, head_sha: sha, head_branch: 'main' } };
  vi.spyOn(adapter, 'listWorkflowRuns').mockResolvedValue({ total_count: 1, workflow_runs: [run] });
  vi.spyOn(adapter, 'getWorkflowRun').mockResolvedValue(run);
  vi.spyOn(adapter, 'listWorkflowRunArtifacts').mockResolvedValue({ total_count: 1, artifacts: [artifact] });
  vi.spyOn(adapter, 'getRef').mockResolvedValue({ ref: 'refs/heads/main', object: { type: 'commit', sha: params.head?.sha ?? sha } });
  if (params.head) vi.spyOn(adapter, 'compareCommits').mockImplementation(async (_owner, _repo, base, tip) => {
    if (base !== sha || tip !== params.head?.sha) throw new Error('Unexpected comparison');
    return { status: 'ahead', ahead_by: 1, behind_by: 0, base_commit: { sha }, merge_base_commit: { sha } };
  });
  vi.spyOn(adapter, 'readJsonArtifact').mockImplementation(async (_owner, _repo, id, filename) => {
    if (id !== artifact.id || filename !== 'hypervibe-release.json') throw new Error('Wrong artifact');
    return params.receipt;
  });
  vi.spyOn(adapter, 'getFileContent').mockImplementation(async (_owner, _repo, file, ref) => {
    if (params.head && ref === params.head.sha && file === '.hypervibe/bindings.json') return JSON.stringify(params.head.bindings);
    if (ref !== sha) return null;
    if (file === path) return params.workflow;
    if (file === '.hypervibe/bindings.json') return JSON.stringify(params.bindings);
    if (file === '.hypervibe/spec.json') return JSON.stringify(params.spec);
    return null;
  });
  vi.spyOn(githubOps, 'getGitHubAdapter').mockReturnValue({ adapter, connectionScope: null });
  return { artifact, run, adapter };
}
