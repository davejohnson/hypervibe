import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import type { DesiredState } from './spec.service.js';

/** An installed source may disambiguate a pre-spec branch map without assigning meaning to its label. */
export function legacyDeployBranch(project: { id?: string; gitRemoteUrl?: string }, environmentName: string,
  deploy: DesiredState['deploy'], installedSources: () => Array<{ repo?: string; branch?: string } | undefined>): { branch: string } | { error: string } {
  if (deploy?.branch) return { branch: deploy.branch };
  const branches = new Set([deploy?.branches?.production ?? 'main', deploy?.branches?.staging ?? 'main']);
  if (branches.size === 1) return { branch: [...branches][0]! };
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (project.id && repository) {
    const sources = installedSources();
    const source = sources[0];
    if (source?.branch && branches.has(source.branch) && sources.every(other =>
      other?.repo === repository && other.branch === source.branch)) return { branch: source.branch };
  }
  return { error: `The historical deployment settings list different branches for "${environmentName}". Record its release branch in deploy.branch before continuing.` };
}
