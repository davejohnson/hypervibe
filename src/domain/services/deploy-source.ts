import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { getProjectScopeHints } from './project-scope.js';
import { parseGitHubRepoFromRemote, normalizeGitRemoteForBuild } from '../../lib/git-remote.js';
import type { Project } from '../entities/project.entity.js';
import type { BuildConfig, WorkloadKind } from '../entities/service.entity.js';
import { isDeploySourceCredentialAdapter } from '../ports/deploy-source.port.js';
import { resolveLegacyDeployBranch, type DesiredState } from './spec.service.js';

const connectionRepo = new ConnectionRepository();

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

export function buildDeploySourceEnvVars(
  project: Project,
  adapter: unknown,
  sourceRevision = 'main'
): Record<string, string> {
  const sourceRepoUrl = normalizeGitRemoteForBuild(project.gitRemoteUrl);
  if (!sourceRepoUrl) {
    return {};
  }

  const sourceEnvVars: Record<string, string> = {
    HYPERVIBE_SOURCE_REPO_URL: sourceRepoUrl,
    HYPERVIBE_SOURCE_REVISION: sourceRevision,
  };

  if (!isDeploySourceCredentialAdapter(adapter)) {
    return sourceEnvVars;
  }

  const projection = adapter.deploySourceCredentialProjection;
  const connection = connectionRepo.findBestMatchFromHints(
    projection.connectionProvider,
    getProjectScopeHints(project)
  );
  if (connection) {
    const credentials = getSecretStore().decryptObject(connection.credentialsEncrypted);
    Object.assign(sourceEnvVars, projection.projectEnvironmentVariables({
      credentials,
      sourceRepoUrl,
    }));
  }

  return sourceEnvVars;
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
