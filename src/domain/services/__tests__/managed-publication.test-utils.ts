import { vi } from 'vitest';
import { GitHubAdapter, type GitHubPullRequestSummary } from '../../../adapters/providers/github/github.adapter.js';

export function mockPublicationInventory(refs: Map<string, string>, pulls: GitHubPullRequestSummary[]) {
  vi.spyOn(GitHubAdapter.prototype, 'listMatchingRefs').mockImplementation(async (_owner, _repo, prefix) =>
    [...refs].filter(([ref]) => ref.startsWith(prefix)).map(([ref, sha]) => ({ ref: 'refs/' + ref, object: { sha } })));
  vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockImplementation(async (owner, _repo, filter) => {
    const start = ((filter?.page ?? 1) - 1) * 100;
    return pulls.filter(pull => (!filter?.head || owner + ':' + pull.head.ref === filter.head)
      && (filter?.state === 'all' || filter?.state === pull.state)).slice(start, start + 100);
  });
}

export function mockManagedPublication(number: number) {
  const refs = new Map([['heads/main', 'a'.repeat(40)]]);
  const pulls: GitHubPullRequestSummary[] = [];
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({default_branch: 'main'});
  vi.spyOn(GitHubAdapter.prototype, 'getRef').mockImplementation(async (_owner, _repo, ref) =>
    refs.has(ref) ? {ref: 'refs/' + ref, object: {sha: refs.get(ref)!}} : null);
  mockPublicationInventory(refs, pulls);
  vi.spyOn(GitHubAdapter.prototype, 'createRef').mockImplementation(async (_owner, _repo, ref, sha) => {refs.set(ref.slice(5), sha);});
  const write = vi.spyOn(GitHubAdapter.prototype, 'createPublicationCommit').mockResolvedValue('b'.repeat(40));
  const createPull = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockImplementation(async (owner, repo, input) => {
    const repository = {full_name: owner + '/' + repo};
    const next = Math.max(number, ...pulls.map(pull => pull.number + 1));
    const pull = {number: next, html_url: 'https://github.com/' + repository.full_name + '/pull/' + next,
      head: {ref: input.head, sha: refs.get('heads/' + input.head)!, repo: repository},
      base: {ref: input.base, sha: refs.get('heads/' + input.base)!, repo: repository},
      title: input.title, body: input.body, state: 'open' as const, merged_at: null};
    pulls.push(pull);
    return pull;
  });
  return {write, createPull, pulls, refs};
}
