import { execFileSync } from 'node:child_process';
import { detectGitRemoteUrl, parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { resolveDevOpsSelection } from './devops-selection.js';
import { assertEngineCiIntent, engineCiWorkloadLimit, engineCiWorkloadProblem } from './engine-ci.js';
import { nativeDatabaseProvider } from './database-defaults.js';
import { dnsHostnameSchema, wwwForApex } from './dns.schema.js';
import type { EnvironmentSpec, ProjectSpec } from './spec.schema.js';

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

function sites(env: EnvironmentSpec) {
  const primary = dnsHostnameSchema.safeParse(env.domain).data;
  return [...(primary ? [{ domain: primary, dns: env.dns }] : []), ...(env.domains ?? []).filter(item => !item.redirectToApex)];
}

function recordWwwRoutes(spec: ProjectSpec, env: EnvironmentSpec, prior: EnvironmentSpec | undefined, replace: boolean, warnings: string[]) {
  const current = sites(env);
  const previous = new Set(prior && sites(prior).map(site => site.domain));
  // A patch that removes the root also retires its generated companion. Leave independent routes alone.
  if (env.domains && prior) {
    const retired = new Set([...previous].filter(host => !current.some(site => site.domain === host)).map(wwwForApex));
    env.domains = env.domains.filter(item => !item.redirectToApex || !retired.has(item.domain));
  }
  for (const { domain: root, dns } of current) {
    const www = wwwForApex(root);
    if (!www || dns?.policy?.exposure === 'private' || dns?.policy?.tls === 'disabled') continue;
    const claimed = Object.values(spec.environments).some(other =>
      dnsHostnameSchema.safeParse(other.domain).data === www || other.domains?.some(item => item.domain === www)
      || other.edgeDomain?.hostname === www || other.googleHttpsLoadBalancer?.hostname === www);
    if (claimed) continue;
    if (previous.has(root)) {
      // Arrays replace on merge. Replaying the original domain patch must retain the paired route and its DNS evidence.
      const pair = prior?.domains?.find(item => item.domain === www && item.redirectToApex);
      if (pair && !replace) (env.domains ??= []).push(pair);
      continue;
    }
    (env.domains ??= []).push({ domain: www, redirectToApex: true });
    warnings.push(`Hypervibe will plan DNS and HTTPS for ${www}. In the app, redirect ${www} to https://${root} with HTTP 308, keeping the path and query. Verify both names after release.`);
  }
}

/** Fill defaults for newly managed resources. Persist explicit policy so legacy projects keep their own choices. */
export async function applyProjectCareDefaults(
  spec: ProjectSpec, previous: ProjectSpec | null, defaultBranch: (repository: string) => Promise<string | undefined>,
  options: {
    replace?: boolean;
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
  for (const [name, env] of Object.entries(spec.environments)) {
    const provider = env.hosting.provider;
    if (!storageProvider[provider]) continue;
    const prior = previous?.environments[name];
    recordWwwRoutes(spec, env, prior, options.replace === true, warnings);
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
    if (spec.projectCare?.alarms && env.alarms === undefined && (!prior || !previous?.projectCare?.alarms)) {
      env.alarms = true;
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
    delete spec.projectCare.pendingRuntimeObservation;
  }
  return warnings;
}
