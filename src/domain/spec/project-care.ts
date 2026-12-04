import { execFileSync } from 'node:child_process';
import { detectGitRemoteUrl, parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { resolveDevOpsSelection } from './devops-selection.js';
import { assertEngineCiIntent, engineCiWorkloadLimit, engineCiWorkloadProblem } from './engine-ci.js';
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
export async function applyProjectCareDefaults(
  spec: ProjectSpec, previous: ProjectSpec | null, defaultBranch: (repository: string) => Promise<string | undefined>,
  options: {
    recordedRemote?: string;
    installedEnvironments?: ReadonlySet<string>;
    clearedDeploy?: (name: string) => boolean;
  } = {},
) {
  const warnings: string[] = [];
  const remote = spec.gitRemoteUrl ?? options.recordedRemote;
  const selection = resolveDevOpsSelection({ ...spec, gitRemoteUrl: remote });
  const scope = selection?.code.provider === 'github' ? selection.code.scope : undefined;
  const repository = parseGitHubRepoFromRemote(scope) ??
    (scope && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope) ? scope : undefined);
  const githubActions = repository && spec.github?.enabled !== false &&
    (!spec.devops || selection?.ci?.provider === 'github-actions') &&
    (!remote || parseGitHubRepoFromRemote(remote)?.toLowerCase() === repository.toLowerCase());
  let branch: Promise<string | undefined> | undefined;
  const pending: string[] = [];
  for (const [name, env] of Object.entries(spec.environments)) {
    const provider = env.hosting.provider;
    if (!storageProvider[provider]) continue;
    const prior = previous?.environments[name];
    const newEnvironment = !prior && !options.installedEnvironments?.has(name);
    if (githubActions && newEnvironment && env.production === false && !env.deploy
      && !options.clearedDeploy?.(name) && Object.keys(env.services).length) {
      const limitExceeded = provider !== 'cloudrun' && Object.keys(env.services).length > engineCiWorkloadLimit;
      const problem = engineCiWorkloadProblem(env) ?? (limitExceeded ? `Branch releases support up to ${engineCiWorkloadLimit} workloads on this cloud.` : undefined);
      if (problem) {
        warnings.push(`Releases for ${name} remain manual. ${problem}`);
      } else {
        branch ??= defaultBranch(repository);
        const ref = await branch;
        spec.gitRemoteUrl ??= 'https://github.com/' + repository + '.git';
        if (!ref) {
          warnings.push(`Releases for ${name} remain manual. Verify the default branch of ${repository}, then set deploy.strategy="branch", trigger="ci", branch to that verified name, and autoDeploy=true with hv_spec.`);
        } else {
          try {
            assertEngineCiIntent({ repository, environmentName: name, branch: ref });
            env.deploy = { strategy: 'branch', trigger: 'ci', branch: ref, autoDeploy: true };
          } catch {
            warnings.push(`Automatic releases for ${name} could not be configured. The environment or branch name is unsupported by the release workflow.`);
          }
        }
      }
    }
    if (githubActions && spec.projectCare?.runtimeObservation && !env.runtimeObservation &&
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
    if (!spec.projectCare?.backups || env.backups?.mode === 'disabled') continue;
    const onboarding = !previous?.projectCare?.backups;
    if (env.database && env.database.provider === nativeDatabaseProvider(provider) && (onboarding || !prior?.database)) {
      env.database.automatedBackups = true;
    }
    for (const [key, bucket] of Object.entries(env.storage ?? {})) {
      if (bucket.provider !== storageProvider[provider] || bucket.purpose === 'backup' || (!onboarding && prior?.storage?.[key])) continue;
      bucket.automatedBackups = true;
    }
  }
  if (spec.projectCare) {
    if (pending.length) spec.projectCare.pendingRuntimeObservation = pending.sort();
    else delete spec.projectCare.pendingRuntimeObservation;
  }
  return warnings;
}
