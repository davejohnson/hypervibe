import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { checkoutDefaultBranch } from '../domain/spec/project-care.js';

export async function projectDefaultBranch(repository: string, root: string | null): Promise<string | undefined> {
  const fromClone = checkoutDefaultBranch(root, repository);
  if (fromClone) return fromClone;
  const [owner, name] = repository.split('/');
  try {
    const connection = getGitHubAdapter(repository);
    if ('adapter' in connection) {
      const info = await connection.adapter.getRepository(owner, name);
      if (info.full_name?.toLowerCase() === repository.toLowerCase()) return info.default_branch;
    }
  } catch { /* The caller reports missing branch evidence and allows the project to be set up offline. */ }
}
