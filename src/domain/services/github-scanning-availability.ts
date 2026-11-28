import type { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';

type Repository = Awaited<ReturnType<GitHubAdapter['getRepository']>>;

export function publiclyVisible(repository: Repository | null): boolean {
  return repository?.private === false && repository.visibility === 'public';
}

export function scanningAvailable(repository: Repository | null, product: 'code' | 'secret'): boolean {
  if (publiclyVisible(repository)) return true;
  const security = repository?.security_and_analysis;
  return security?.advanced_security?.status === 'enabled' || (product === 'code'
    ? security?.code_security?.status === 'enabled' : security?.secret_scanning?.status === 'enabled');
}

/** GitHub's default setup replaces advanced setup. Preserve existing workflows and external uploads. */
export async function hasCustomCodeQL(adapter: GitHubAdapter, owner: string, repo: string): Promise<boolean> {
  if (await adapter.hasCodeQLAnalysis(owner, repo)) return true;
  const observed = new Set<number>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const inventory = await adapter.listWorkflows(owner, repo, page);
    total ??= inventory.total_count;
    if (!Number.isSafeInteger(total) || total < 0 || total !== inventory.total_count
      || observed.size + inventory.workflows.length > total) throw new Error('The GitHub workflow inventory changed.');
    for (const workflow of inventory.workflows) {
      if (observed.has(workflow.id)) throw new Error('The GitHub workflow inventory changed.');
      observed.add(workflow.id);
      if (!workflow.path.startsWith('.github/workflows/')) continue;
      const contents = await adapter.getFileContent(owner, repo, workflow.path);
      if (contents === null) throw new Error('A GitHub workflow could not be read.');
      // Reusable workflows can analyze code outside the visible repository.
      if (/codeql|uses:\s*['"]?[^\s#]+\/\.github\/workflows\//i.test(contents)) return true;
    }
    if (observed.size === total) break;
    if (inventory.workflows.length !== 100) throw new Error('The GitHub workflow inventory is incomplete.');
  }
  return false;
}
