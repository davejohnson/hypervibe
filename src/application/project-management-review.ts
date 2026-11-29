import { findRepoRoot, readRepoSpecFile, repositoryMatchesProjectIdentity } from '../domain/spec/repo-spec-file.js';
import { readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { resolveGitHeadCommitSha } from '../lib/git-remote.js';
import { primaryWorkspaceDirectory } from '../lib/workspace-context.js';
import { commandError, commandSuccess } from './results.js';

/** Opening the project-owned review carries a selector. Only the project's authenticated manager may plan or apply it. */
export function projectManagementReview(project?: string, env?: string, services?: string[]) {
  const root = findRepoRoot(primaryWorkspaceDirectory());
  const service = services?.[0];
  if (!root || !env || !service || services?.length !== 1 || !/^[a-z][a-z0-9-]{0,62}$/.test(service))
    return commandError('VALIDATION', 'Choose one environment and one service to remove from this checkout.');
  const source = readRepoSpecFile(root);
  if (!source || project && source.spec.project !== project || !source.spec.gitRemoteUrl ||
    !repositoryMatchesProjectIdentity(root, source.spec.project, source.spec.gitRemoteUrl) ||
    source.spec.environments[env]?.hosting.provider !== 'cloudrun')
    return commandError('VALIDATION', 'Open the enrolled Google Cloud project’s repository.');
  const bindings = readRepoBindingsFile(source.spec.project, root);
  const revision = resolveGitHeadCommitSha(root, source.path);
  if (!bindings || !revision || resolveGitHeadCommitSha(root, bindings.path) !== revision)
    return commandError('VALIDATION', 'Commit the project specification and bindings before requesting a review.');
  const bound = bindings.document.environments[env]?.platformBindings;
  if (service in source.spec.environments[env].services || !bound?.services || typeof bound.services !== 'object' || !Object.hasOwn(bound.services, service))
    return commandError('VALIDATION', 'Remove the declared service from the specification and commit the change while keeping its existing binding.');
  const address = bound.projectManagementOrigin;
  if (typeof address !== 'string' || !URL.canParse(address) || new URL(address).origin !== address || new URL(address).protocol !== 'https:')
    return commandError('VALIDATION', 'This environment needs a project-owned management address in its committed bindings.');
  const review = new URL(address);
  review.searchParams.set('service', service);
  review.searchParams.set('revision', revision);
  return commandSuccess({ status: 'review_required', project: source.spec.project, environment: env, service, revision, reviewUrl: review.href },
    { hint: 'Open the project’s management address, sign in with your own Google account, and preview the removal.' });
}
