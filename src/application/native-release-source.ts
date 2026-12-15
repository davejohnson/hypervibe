import type { Project } from '../domain/entities/project.entity.js';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { connectionFailureOptions } from '../domain/services/connection-guidance.js';
import { releaseSource } from '../domain/services/github-release-source.js';
import { isManualNativeDeploy, resolveGitDeploySource } from '../domain/services/deploy-source.js';
import { requiresPublishedSource } from '../domain/spec/production-environment.js';
import { projectSpecSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { productionSource } from '../lib/production-source.js';
import { readOriginBranch, readPublishedSetup, verifyProductionCheckout } from './production-git.js';
import { HvError } from './results.js';

/** Select a commit from the configured remote branch and its published release policy. */
export async function readNativeReleaseSource(project: Project, spec: ProjectSpec, environment: string, checkout?: string) {
  const desired = spec.environments[environment]!;
  const { source, error } = resolveGitDeploySource(project, environment, desired.deploy);
  if (!source || spec.gitRemoteUrl && parseGitHubRepoFromRemote(spec.gitRemoteUrl)?.toLowerCase() !== source.repo.toLowerCase()) {
    throw new HvError('VALIDATION', error ?? 'The project and its setup must identify the same GitHub repository.');
  }
  const checkPublished = (published?: ProjectSpec) => {
    const target = published?.environments[environment];
    if (published?.project !== project.name || !target || target.hosting.provider !== desired.hosting.provider
      || published.gitRemoteUrl && parseGitHubRepoFromRemote(published.gitRemoteUrl)?.toLowerCase() !== source.repo.toLowerCase()
      || !isManualNativeDeploy(target.deploy) || (target.deploy?.branch ?? 'main') !== source.branch
      || Object.keys(desired.services).some(name => !target.services[name])) {
      throw new HvError('VALIDATION', 'Publish the manual release settings for this environment on the repository’s default branch before deploying.');
    }
    if (target.maintenance?.enabled) throw new HvError('VALIDATION', 'Finish the published maintenance pause before deploying.');
    return target;
  };
  if (checkout) {
    const published = await readPublishedSetup(checkout);
    const target = checkPublished(published.spec);
    const reviewed = productionSource.getStore();
    const sha = reviewed || requiresPublishedSource(target.production) || requiresPublishedSource(desired.production)
      ? (await verifyProductionCheckout(checkout, project.name, environment, reviewed ?? undefined, { published })).commit
      : source.branch === published.defaultBranch ? published.defaultCommit : (await readOriginBranch(checkout, source.branch)).sha;
    if (!sha) throw new HvError('VALIDATION', 'The remote release branch could not be verified.');
    return { ...source, commitSha: sha };
  }
  const resolved = getGitHubAdapter(source.repo);
  if ('error' in resolved) throw new HvError('MISSING_CONNECTION', resolved.connectionMissing
    ? 'Open the project checkout or connect GitHub read access to verify the published release branch.' : resolved.error,
    connectionFailureOptions(resolved, 'github', { project: project.name, scope: source.repo }));
  const [owner, repo] = source.repo.split('/');
  const github = resolved.adapter;
  const repository = await github.getRepository(owner, repo);
  const head = async (branch: string) => releaseSource.trustedReleaseHead(await github.getRef(owner, repo, 'heads/' + branch), branch);
  if (repository.full_name?.toLowerCase() !== source.repo.toLowerCase() || !repository.default_branch) {
    throw new HvError('VALIDATION', 'GitHub could not verify the repository and its default branch.');
  }
  const defaultSha = await head(repository.default_branch);
  const text = await github.getFileContent(owner, repo, '.hypervibe/spec.json', defaultSha);
  let published: unknown;
  try { published = JSON.parse(text ?? 'null'); } catch { /* Unknown policy blocks the release. */ }
  checkPublished(projectSpecSchema.safeParse(stripRetiredSpecFields(published).document).data);
  return { ...source, commitSha: source.branch === repository.default_branch ? defaultSha : await head(source.branch) };
}
