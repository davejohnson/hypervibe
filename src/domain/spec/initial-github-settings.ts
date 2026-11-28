import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { deepMergeSpec } from './spec.store.js';

const packageManifests: Record<string, string[]> = {
  npm: ['package.json'], pip: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'],
  gomod: ['go.mod'], cargo: ['Cargo.toml'], bundler: ['Gemfile'], composer: ['composer.json'],
  maven: ['pom.xml'], gradle: ['build.gradle', 'build.gradle.kts'], swift: ['Package.swift'],
  docker: ['Dockerfile'],
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Only used when hv_spec creates a project, before schema defaults obscure explicit choices. */
export function initialGitHubSettings(input: unknown, remote: string | undefined, root: string | null): unknown {
  const spec = record(input);
  if (!spec) return input;
  const github = record(spec.github);
  const devops = record(spec.devops);
  const code = record(devops?.code);
  if (github?.enabled === false || (devops && code?.provider !== 'github')) return input;
  if (!github && !code && !parseGitHubRepoFromRemote(remote)) return input;
  const actionsSelected = !devops || record(devops.ci)?.provider === 'github-actions';
  const ecosystems = root ? Object.keys(packageManifests).filter(ecosystem =>
    packageManifests[ecosystem].some(file => existsSync(join(root, file)))) : [];
  if (actionsSelected) ecosystems.push('github-actions');
  const security = record(github?.security);
  const wantsAlerts = record(github?.dependencies)?.alerts !== false;
  return deepMergeSpec({ github: {
    backlogReview: actionsSelected,
    collaboration: {
      ...(!github ? { issues: { enabled: false } } : {}),
      pullRequests: { ...(!github ? { requirePr: false } : {}), deleteBranchOnMerge: true },
    },
    dependencies: { alerts: true, securityUpdates: wantsAlerts, autoMergePatches: actionsSelected && !record(github?.actions)?.['dependabot-patches'], majorVersionUpdates: false,
      versionUpdates: ecosystems.map(ecosystem => ({ ecosystem, directory: '/', interval: 'weekly' })) },
    security: { codeScanning: 'whenAvailable', secretScanning: 'whenAvailable', pushProtection: security?.secretScanning === false ? false : 'whenAvailable' },
  } }, spec);
}
