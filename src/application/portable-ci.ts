import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { OwnerLocator } from '../adapters/db/owner-registration.js';
import { GitHubCodeHostIdentityAdapter, GitHubActionsOperationsAdapter } from '../adapters/providers/github/github-devops.adapter.js';
import { resolveDevOpsSelection } from '../domain/spec/devops-selection.js';
import { projectSpecSchema } from '../domain/spec/spec.schema.js';
import { GitHubAdapter, type GitHubCredentials } from '../adapters/providers/github/github.adapter.js';
import { githubCiInspectionSetup } from '../domain/services/connection-guidance.js';
import { detectGitRemoteUrl, normalizeGitRemoteIdentity, resolveGitHeadCommitSha } from '../lib/git-remote.js';
import type { CommandContext } from './context.js';
import { HvError } from './results.js';

interface Checkout { root: string; locator: OwnerLocator }
const inspection = new AsyncLocalStorage<Checkout>();
export function withPortableCiCheckout<T>(checkout: Checkout, execute: () => T): T {
  return inspection.run(checkout, execute);
}

/** Only use the repository files from the commit observed at GitHub's default branch. */
function committedDocument(root: string, sha: string, file: string): unknown {
  try {
    return JSON.parse(execFileSync('git', ['show', sha + ':' + file], { cwd: root, encoding: 'utf8', timeout: 5000,
      maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch { throw new HvError('VALIDATION', 'Could not read the committed ' + file + '.'); }
}

export async function portableCiRepository(ctx: CommandContext, repoOverride?: string) {
  const checkout = inspection.getStore();
  if (!checkout) return undefined;
  const { root, locator } = checkout;
  const { project, repository, repositoryId } = locator.scope;
  const sha = resolveGitHeadCommitSha(root, path.join(root, '.hypervibe', 'owner.json'));
  if (!sha || sha !== resolveGitHeadCommitSha(root, path.join(root, '.hypervibe', 'spec.json')) ||
    !isDeepStrictEqual(committedDocument(root, sha, '.hypervibe/owner.json'), locator))
    throw new HvError('VALIDATION', 'Use the committed owner locator and project spec from the current default branch to inspect CI.');
  const parsed = projectSpecSchema.safeParse(committedDocument(root, sha, '.hypervibe/spec.json'));
  if (!parsed.success) throw new HvError('VALIDATION', 'The committed project spec could not be verified.');
  const spec = parsed.data;
  const identity = 'github.com/' + repository.toLowerCase();
  const origin = detectGitRemoteUrl(root) ?? undefined;
  const selection = resolveDevOpsSelection({ ...spec, gitRemoteUrl: spec.gitRemoteUrl ?? origin });
  if (project !== spec.project || !spec.ownerState?.enabled || (repoOverride !== undefined && repoOverride !== repository) ||
    normalizeGitRemoteIdentity(origin)?.toLowerCase() !== identity ||
    (spec.gitRemoteUrl && normalizeGitRemoteIdentity(spec.gitRemoteUrl)?.toLowerCase() !== identity) ||
    selection?.code.provider !== 'github' || selection.code.scope.toLowerCase() !== repository.toLowerCase() ||
    selection.ci?.provider !== 'github-actions')
    throw new HvError('VALIDATION', 'The checked-out project, Git origin, enrolled repository and reviewed GitHub Actions selection must agree.');
  const connection = ctx.repos.connections.findByProviderAndScope('github', repository);
  if (connection?.status !== 'verified') {
    throw new HvError('MISSING_CONNECTION', 'Connect your GitHub account for ' + repository + ' to inspect its CI.',
      githubCiInspectionSetup(project, repository, !spec.devops));
  }
  const adapter = new GitHubAdapter();
  adapter.connect(ctx.secretStore.decryptObject<GitHubCredentials>(connection.credentialsEncrypted));
  const observed = await new GitHubCodeHostIdentityAdapter(adapter).observeRepository(repository, repositoryId);
  if (observed.state !== 'present') throw new HvError('VALIDATION', 'GitHub could not verify the enrolled repository identity.');
  const [owner, repo] = repository.split('/') as [string, string];
  const branch = await adapter.getRef(owner, repo, 'heads/' + observed.value.defaultBranch).catch(() => null);
  if (branch?.ref !== 'refs/heads/' + observed.value.defaultBranch || branch.object?.type !== 'commit' ||
      typeof branch.object.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(branch.object.sha)) {
    throw new HvError('PROVIDER_ERROR', `The default-branch commit for ${repository} is unavailable.`, {
      hint: `Check that your GitHub connection for ${repository} has Contents read and retry hv_ci_status.`,
    });
  }
  if (branch.object.sha.toLowerCase() !== sha)
    throw new HvError('VALIDATION', 'Check out the exact commit currently on the enrolled repository’s default branch, then retry.');
  return { owner, repo, project, adapter,
    canonical: spec.devops ? { project: undefined, repository: observed.value, ci: new GitHubActionsOperationsAdapter(adapter), ciProvider: 'github-actions' } : undefined };
}
