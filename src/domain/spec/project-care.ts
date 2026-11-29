import { execFileSync } from 'node:child_process';
import { detectGitRemoteUrl, parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { resolveDevOpsSelection } from './devops-selection.js';
import { nativeDatabaseProvider } from './database-defaults.js';
import type { ProjectSpec } from './spec.schema.js';

const storageProvider: Record<string, string> = { aws: 's3', azure: 'azureblob', cloudrun: 'gcs' };

/** The remote tracking HEAD is useful when onboarding offline from a clone, including on a feature branch. */
export function checkoutDefaultBranch(root: string | null, repository: string): string | undefined {
  if (!root || parseGitHubRepoFromRemote(detectGitRemoteUrl(root) ?? undefined)?.toLowerCase() !== repository.toLowerCase()) return;
  try {
    const head = execFileSync('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
      cwd: root, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (head.startsWith('refs/remotes/origin/')) return head.slice('refs/remotes/origin/'.length);
  } catch { /* A new checkout may not have fetched the remote HEAD. */ }
}

/** Fill defaults for newly managed resources. Persist explicit policy so legacy projects keep their own choices. */
export async function applyProjectCareDefaults(spec: ProjectSpec, previous: ProjectSpec | null, defaultBranch: (repository: string) => Promise<string | undefined>) {
  const warnings: string[] = [];
  if (!spec.projectCare) return warnings;
  const selection = resolveDevOpsSelection(spec);
  const scope = selection?.code.provider === 'github' ? selection.code.scope : undefined;
  const repository = parseGitHubRepoFromRemote(scope) ??
    (scope && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope) ? scope : undefined);
  const githubActions = repository && spec.github?.enabled !== false &&
    (!spec.devops || selection?.ci?.provider === 'github-actions') &&
    (!spec.gitRemoteUrl || parseGitHubRepoFromRemote(spec.gitRemoteUrl)?.toLowerCase() === repository.toLowerCase());
  let branch: Promise<string | undefined> | undefined;
  const pending: string[] = [];
  for (const [name, env] of Object.entries(spec.environments)) {
    const provider = env.hosting.provider;
    if (!storageProvider[provider]) continue;
    const prior = previous?.environments[name];
    if (githubActions && spec.projectCare.runtimeObservation && !env.runtimeObservation &&
        (!prior || !previous?.projectCare?.runtimeObservation || previous.projectCare.pendingRuntimeObservation?.includes(name))) {
      branch ??= defaultBranch(repository);
      const ref = await branch;
      if (ref && /^[A-Za-z0-9_-][A-Za-z0-9._/-]*$/.test(ref) && !ref.includes('..') && !ref.endsWith('/') &&
          /^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
        // The existing OIDC planner binds the observer to a committed source remote.
        spec.gitRemoteUrl ??= 'https://github.com/' + repository + '.git';
        env.runtimeObservation = { branch: ref, intervalMinutes: 15 };
      } else if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
        warnings.push(`Runtime observation for ${name} requires a lowercase environment name containing letters, numbers or hyphens.`);
      } else {
        pending.push(name);
        warnings.push(`Runtime observation for ${name} is waiting for the verified GitHub default branch. Connect GitHub and run hv_spec with an empty spec patch to retry.`);
      }
    }
    if (!spec.projectCare.backups || env.backups?.mode === 'disabled') continue;
    const onboarding = !previous?.projectCare?.backups;
    if (env.database && env.database.provider === nativeDatabaseProvider(provider) && (onboarding || !prior?.database)) {
      env.database.automatedBackups = true;
    }
    for (const [key, bucket] of Object.entries(env.storage ?? {})) {
      if (bucket.provider !== storageProvider[provider] || bucket.purpose === 'backup' || (!onboarding && prior?.storage?.[key])) continue;
      bucket.automatedBackups = true;
    }
  }
  if (pending.length) spec.projectCare.pendingRuntimeObservation = pending.sort();
  else delete spec.projectCare.pendingRuntimeObservation;
  return warnings;
}
