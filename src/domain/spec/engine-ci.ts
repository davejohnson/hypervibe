import type { EnvironmentSpec, ProjectSpec } from './spec.schema.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';

export interface EngineCiIntent { repository: string; branch: string; environmentName: string }

export function assertEngineCiIntent(intent: EngineCiIntent): void {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(intent.repository)
    || !/^[A-Za-z0-9_/-][A-Za-z0-9._/-]*$/.test(intent.branch) || intent.branch.includes('..') || intent.branch.endsWith('/')
    || !/^[A-Za-z0-9_-]+$/.test(intent.environmentName)) throw new Error('CI releases need one GitHub repository, an exact branch and an environment name.');
}

// AWS and Azure run one release across the environment's applied workloads.
export const engineCiWorkloadLimit = 20;

export function engineCiWorkloadProblem(env: EnvironmentSpec): string | undefined {
  if (!['aws', 'azure'].includes(env.hosting.provider)) return;
  const services = Object.values(env.services);
  if (env.migrations?.mode === 'releaseCommand' || services.some(service => service.releaseCommand)) {
    return 'Release-command migrations are not implemented for this cloud’s branch releases.';
  }
  if (services.some(service => (service.workloadKind ?? 'web') === 'web' && service.public === false)) {
    return 'Branch releases need public web health access. Private web CI health verification is not implemented on this cloud.';
  }
}

/** CI is desired infrastructure: trust and permissions join the reviewed engine plan. */
export function engineCiIntent(spec: ProjectSpec, environmentName: string): EngineCiIntent | undefined {
  const env = spec.environments[environmentName];
  if (env?.deploy?.strategy !== 'branch') return undefined;
  const problem = engineCiWorkloadProblem(env);
  if (problem) throw new Error(problem);
  const repository = parseGitHubRepoFromRemote(spec.gitRemoteUrl);
  if (!repository) throw new Error('CI releases need this project’s GitHub repository in gitRemoteUrl.');
  const intent = { repository, branch: env.deploy.branch ?? 'main', environmentName };
  assertEngineCiIntent(intent);
  return intent;
}
