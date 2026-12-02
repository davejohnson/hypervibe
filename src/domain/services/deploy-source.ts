import { parseGitHubRepoFromRemote, normalizeGitRemoteForBuild } from '../../lib/git-remote.js';
import type { Project } from '../entities/project.entity.js';
import type { BuildConfig, WorkloadKind } from '../entities/service.entity.js';
import { resolveLegacyDeployBranch, type DesiredState } from './spec.service.js';

export interface GitDeploySource {
  repo: string;
  branch: string;
}

export function isManualNativeDeploy(deploy: DesiredState['deploy']): boolean {
  return deploy?.strategy === 'branch' && deploy.trigger === 'native' && deploy.autoDeploy === false;
}

export function resolveGitDeploySource(
  project: { id?: string; gitRemoteUrl?: string },
  environmentName: string,
  deploy?: DesiredState['deploy']
): { source: GitDeploySource | null; error?: string } {
  if (deploy?.strategy !== 'branch') {
    return { source: null };
  }

  const repo = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repo) {
    return {
      source: null,
      error: 'Project gitRemoteUrl is missing or is not a GitHub remote, so Railway repo-linked deploys cannot be configured.',
    };
  }

  const selection = resolveLegacyDeployBranch(project, environmentName, deploy);
  if ('error' in selection) return { source: null, error: selection.error };
  return {
    source: {
      repo,
      branch: selection.branch,
    },
  };
}

/**
 * Where a deploy's source comes from. Never a GitHub credential: saved GitHub access stays inside Hypervibe
 * and is not copied into the deployed app.
 */
export function buildDeploySourceEnvVars(project: Project, sourceRevision = 'main'): Record<string, string> {
  const sourceRepoUrl = normalizeGitRemoteForBuild(project.gitRemoteUrl);
  return sourceRepoUrl ? { HYPERVIBE_SOURCE_REPO_URL: sourceRepoUrl, HYPERVIBE_SOURCE_REVISION: sourceRevision } : {};
}

export function definedBuildConfigUpdates(updates: {
  workloadKind?: WorkloadKind;
  builder?: 'nixpacks' | 'dockerfile' | 'buildpack';
  dockerfilePath?: string;
  buildCommand?: string;
  startCommand?: string;
  releaseCommand?: string;
  healthCheckPath?: string;
  cronSchedule?: string;
  public?: boolean;
}): Partial<BuildConfig> {
  const buildConfig: Partial<BuildConfig> = {};
  for (const [key, value] of Object.entries(updates) as Array<[keyof BuildConfig, unknown]>) {
    if (value !== undefined) {
      buildConfig[key] = value as never;
    }
  }
  return buildConfig;
}
