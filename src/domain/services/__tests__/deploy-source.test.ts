import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { CloudRunAdapter } from '../../../adapters/providers/gcp/cloudrun.adapter.js';
import { RailwayAdapter } from '../../../adapters/providers/railway/railway.adapter.js';
import { buildDeploySourceEnvVars, resolveGitDeploySource } from '../deploy-source.js';

beforeEach(() => {
  SqliteAdapter.resetInstance();
  const dir = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-source-'));
  SqliteAdapter.getInstance(path.join(dir, 'test.db')).migrate();
});

describe('buildDeploySourceEnvVars', () => {
  it('lets the hosting adapter project only its scoped source credential', () => {
    const project = new ProjectRepository().create({
      name: 'hls-property-care',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'git@github.com:davejohnson/hls-property-care.git',
    });
    new ConnectionRepository().create({
      provider: 'github',
      scope: 'davejohnson/hls-property-care',
      credentialsEncrypted: getSecretStore().encryptObject({
        apiToken: 'gh-scoped-token',
        packageReadToken: 'must-not-be-projected',
      }),
    });

    const vars = buildDeploySourceEnvVars(project, new CloudRunAdapter());
    expect(vars).toEqual({
      HYPERVIBE_SOURCE_REPO_URL: 'https://github.com/davejohnson/hls-property-care.git',
      HYPERVIBE_SOURCE_REVISION: 'main',
      HYPERVIBE_GITHUB_TOKEN: 'gh-scoped-token',
    });
    expect(JSON.stringify(vars)).not.toContain('must-not-be-projected');
  });

  it('returns no vars without a git remote and no token for adapters without the capability', () => {
    const bare = new ProjectRepository().create({ name: 'no-remote' });
    expect(buildDeploySourceEnvVars(bare, new CloudRunAdapter())).toEqual({});

    const withRemote = new ProjectRepository().create({
      name: 'railway-app',
      gitRemoteUrl: 'https://github.com/davejohnson/railway-app.git',
    });
    const vars = buildDeploySourceEnvVars(withRemote, new RailwayAdapter(), 'release/staging');
    expect(vars.HYPERVIBE_SOURCE_REPO_URL).toBe('https://github.com/davejohnson/railway-app.git');
    expect(vars.HYPERVIBE_SOURCE_REVISION).toBe('release/staging');
    expect(vars.HYPERVIBE_GITHUB_TOKEN).toBeUndefined();
  });
});

describe('resolveGitDeploySource', () => {
  it('does not choose between conflicting historical branches from the environment label', () => {
    const project = { gitRemoteUrl: 'git@github.com:acme/app.git' };
    const deploy = { strategy: 'branch' as const, branches: { production: 'main', staging: 'develop' } };
    expect(resolveGitDeploySource(project, 'pre-production', deploy)).toMatchObject({ source: null, error: expect.stringContaining('branch') });
    expect(resolveGitDeploySource(project, 'blue', { ...deploy, branches: { production: 'stable', staging: 'stable' } }).source?.branch).toBe('stable');
  });

  it('resolves differing legacy branches from the installed services in the same repository', () => {
    const project = new ProjectRepository().create({name: 'historical-branch', gitRemoteUrl: 'https://github.com/acme/app'});
    const repo = new EnvironmentRepository();
    const env = repo.create({projectId: project.id, name: 'production', platformBindings: {
      services: { web: { serviceId: 'service-id', source: { repo: 'acme/app', branch: 'develop' } } },
    }});
    const deploy = { strategy: 'branch' as const, branches: { staging: 'develop', production: 'main' } };
    expect(resolveGitDeploySource(project, env.name, deploy).source?.branch).toBe('develop');
    repo.updatePlatformBindings(env.id, { services: { web: { serviceId: 'service-id', source: { repo: 'other/app', branch: 'develop' } } } });
    expect(resolveGitDeploySource(project, env.name, deploy).source).toBeNull();
  });

  it('maps a unanimous legacy deployment branch', () => {
    const project = { gitRemoteUrl: 'git@github.com:davejohnson/billforge.git' };
    const result = resolveGitDeploySource(project, 'production', {
      strategy: 'branch',
      branches: { production: 'main', staging: 'main' },
    });
    expect(result.source).toEqual({ repo: 'davejohnson/billforge', branch: 'main' });
  });

  it('uses an explicit branch for arbitrary environment names', () => {
    const explicit = resolveGitDeploySource(
      { gitRemoteUrl: 'git@github.com:a/b.git' },
      'qa-7',
      { strategy: 'branch', branch: 'release/qa-7' }
    );
    expect(explicit.source).toEqual({ repo: 'a/b', branch: 'release/qa-7' });

    const defaulted = resolveGitDeploySource(
      { gitRemoteUrl: 'git@github.com:a/b.git' },
      'qa-7',
      { strategy: 'branch' }
    );
    expect(defaulted.source).toEqual({ repo: 'a/b', branch: 'main' });
  });

  it('rejects ambiguous legacy branch maps and non-GitHub remotes', () => {
    const legacy = resolveGitDeploySource(
      { gitRemoteUrl: 'git@github.com:a/b.git' },
      'qa-7',
      { strategy: 'branch', branches: { production: 'main', staging: 'develop' } }
    );
    expect(legacy.source).toBeNull();
    expect(legacy.error).toContain('deploy.branch');

    const gitlab = resolveGitDeploySource({ gitRemoteUrl: 'https://gitlab.com/a/b.git' }, 'production', { strategy: 'branch' });
    expect(gitlab.source).toBeNull();
  });
});
