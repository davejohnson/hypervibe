import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../../adapters/db/repositories/spec.repository.js';
import { SpecStore, desiredStateToSpec, deepMergeSpec } from '../spec.store.js';
import { projectSpecSchema } from '../spec.schema.js';
import { githubActionsCanonicalEnvironment } from '../devops-selection.js';
import { githubCanonicalEnvironment } from '../../services/github-infrastructure.service.js';
import { PlanService } from '../../plan/plan.service.js';
import { commandEnvironment } from '../../../application/command-environment.js';
import { writeRepoSpecFile } from '../repo-spec-file.js';
import type { Project } from '../../entities/project.entity.js';

function freshDb() {
  SqliteAdapter.resetInstance();
  const dir = mkdtempSync(path.join(tmpdir(), 'hypervibe-spec-'));
  const adapter = SqliteAdapter.getInstance(path.join(dir, 'test.db'));
  adapter.migrate();
}

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '--quiet'], { cwd: repoDir, stdio: 'ignore' });
}

function identifyGitRepo(repoDir: string, projectName: string): void {
  execFileSync(
    'git',
    ['remote', 'add', 'origin', `git@github.com:hypervibe-tests/${projectName}.git`],
    { cwd: repoDir, stdio: 'ignore' }
  );
}

function makeProject(policies: Record<string, unknown> = {}): Project {
  return new ProjectRepository().create({
    name: `proj-${Math.random().toString(36).slice(2, 8)}`,
    defaultPlatform: 'railway',
    policies,
  });
}

describe('desiredStateToSpec', () => {
  it('converts a legacy desired state into a v1 spec', () => {
    const project = {
      name: 'myapp',
      defaultPlatform: 'railway',
      gitRemoteUrl: 'git@github.com:davejohnson/myapp.git',
      policies: {
        desiredState: {
          environmentName: 'production',
          services: ['api'],
          crons: { nightly: { schedule: '0 3 * * *', command: 'npm run nightly' } },
          domain: 'myapp.dev',
          databaseProvider: 'cloudsql',
          setupEmail: true,
          serviceConfig: { api: { startCommand: 'npm start', healthCheckPath: '/health', public: true } },
          envVars: { NODE_ENV: 'production' },
          deploy: { strategy: 'branch', branches: { production: 'main', staging: 'main' } },
          migrations: { mode: 'releaseCommand', command: 'npm run migrate' },
        },
      },
    } as unknown as Project;

    const spec = desiredStateToSpec(project)!;
    expect(spec.version).toBe(1);
    expect(spec.gitRemoteUrl).toBe('git@github.com:davejohnson/myapp.git');
    const env = spec.environments.production;
    expect(env.hosting.provider).toBe('railway');
    expect(env.services.api).toMatchObject({ workloadKind: 'web', startCommand: 'npm start', public: true });
    expect(env.services.nightly).toMatchObject({ workloadKind: 'cron', cronSchedule: '0 3 * * *', startCommand: 'npm run nightly' });
    expect(env.database).toEqual({ provider: 'cloudsql', engine: 'postgres' });
    expect(env.domain).toBe('myapp.dev');
    expect(env.email.enabled).toBe(true);
    expect(env.deploy).toEqual({ strategy: 'branch', branch: 'main' });
    expect(env.migrations).toMatchObject({ mode: 'releaseCommand', command: 'npm run migrate' });
  });

  it('preserves an explicit legacy desired-state branch for a custom environment', () => {
    const project = {
      name: 'preview-app',
      defaultPlatform: 'railway',
      policies: {
        desiredState: {
          environmentName: 'qa-7',
          services: ['web'],
          databaseProvider: 'railway',
          setupEmail: false,
          deploy: { strategy: 'branch', branch: 'release/qa-7' },
        },
      },
    } as unknown as Project;

    expect(desiredStateToSpec(project)?.environments['qa-7'].deploy).toEqual({
      strategy: 'branch',
      branch: 'release/qa-7',
    });
  });
});

describe('deepMergeSpec', () => {
  it('deletes keys set to null', () => {
    const merged = deepMergeSpec(
      { services: { api: { startCommand: 'x' }, worker: {} } },
      { services: { worker: null } }
    ) as { services: Record<string, unknown> };
    expect(Object.keys(merged.services)).toEqual(['api']);
  });
});

describe('serviceSpecSchema workloadKind', () => {
  it("rejects the removed 'job' kind with a migration message", () => {
    const result = projectSpecSchema.safeParse({
      version: 1,
      project: 'app',
      environments: {
        staging: {
          hosting: { provider: 'railway' },
          services: { migrate: { workloadKind: 'job' } },
        },
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.success ? '' : result.error.issues)).toContain("workloadKind 'job' was removed");
  });
});

describe('SpecStore', () => {
  beforeEach(freshDb);

  it('keeps repository operations with their recorded owner when the app primary changes', () => {
    const project = makeProject();
    const store = new SpecStore();
    const app = { hosting: { provider: 'railway' } };
    const spec = { version: 1, project: project.name, github: {}, environments: { alpha: app, zebra: app } };
    // A pre-upgrade deployment recorded repository secret ownership on the later-sorting environment.
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse(spec));
    const environments = new EnvironmentRepository();
    environments.create({ projectId: project.id, name: 'zebra', platformBindings: { github: {
      delegatedActionsBindings: [{ name: 'CI_TOKEN', target: 'repository', principal: 'github:owner', valueHash: 'a'.repeat(64),
        actionId: 'secret:github:repository:CI_TOKEN', syncedAt: '2025-01-01' }],
    } } });
    expect(commandEnvironment(store.get(project)!.spec, undefined, 'repository')).toBe('zebra');
    const result = store.merge(project, { primaryEnvironment: 'alpha' });
    expect(commandEnvironment(result.spec)).toBe('alpha');
    expect(githubCanonicalEnvironment(result.spec)).toBe('zebra');
    expect(githubActionsCanonicalEnvironment(result.spec)).toBe('zebra');
    expect(new ProjectSpecRepository().findLatest(project.id)!.document).toMatchObject({ github: { canonicalEnvironment: 'zebra' } });
    expect(() => store.merge(project, { github: { canonicalEnvironment: 'alpha' } })).toThrow(/zebra/);
    expect(store.get(project)!.revision).toBe(result.revision);
  });

  it('requires a saved repository target for two unmarked apps when only hosting is bound', () => {
    const project = makeProject();
    const app = { hosting: { provider: 'railway' } };
    const store = new SpecStore();
    new EnvironmentRepository().create({ projectId: project.id, name: 'zebra',
      platformBindings: { railwayProjectId: 'cloud-project' } });
    const { spec } = store.replace(project, { version: 1, project: project.name, github: {},
      environments: { alpha: app, zebra: app } });
    expect(() => commandEnvironment(spec, undefined, 'repository')).toThrow(/canonicalEnvironment/);
    expect(() => store.merge(project, { primaryEnvironment: 'alpha' })).toThrow(/canonicalEnvironment/);
    const explicit = store.merge(project, { github: { canonicalEnvironment: 'zebra' } });
    expect(commandEnvironment(explicit.spec, undefined, 'repository')).toBe('zebra');
  });

  it('can inspect repository ownership conflicts and repair a stale canonical setting', async () => {
    const project = makeProject();
    const store = new SpecStore();
    const app = { hosting: { provider: 'railway' } };
    const stale = projectSpecSchema.parse({ version: 1, project: project.name, github: { canonicalEnvironment: 'one' },
      environments: { one: app, two: app } });
    new ProjectSpecRepository().insert(project.id, 1, stale);
    const envs = new EnvironmentRepository();
    const earlier = envs.create({ projectId: project.id, name: 'one', platformBindings: { github: { delegatedActionsBindings: [{}] } } });
    envs.create({ projectId: project.id, name: 'two', platformBindings: { github: { delegatedActionsBindings: [{}] } } });
    expect(store.get(project)!.spec).toEqual(stale);
    expect(store.getForInspection(project)!.spec).toEqual(stale);
    expect(await new PlanService().plan(project, 'one', { scope: 'repository' })).toMatchObject({ error: expect.stringMatching(/conflicting records/) });
    // Once local records agree, reads can still display the stale field while the owner corrects it.
    envs.updatePlatformBindings(earlier.id, { github: { delegatedActionsBindings: [] } });
    expect(store.get(project)!.spec.github?.canonicalEnvironment).toBe('one');
    expect(store.merge(project, { github: { canonicalEnvironment: 'two' } }).spec.github?.canonicalEnvironment).toBe('two');
  });

  it('assigns fresh repository-only work its own stable scope in a multi-app project', () => {
    const project = makeProject();
    const app = { hosting: { provider: 'railway' } };
    const store = new SpecStore();
    const created = store.replace(project, { version: 1, project: project.name, github: {}, environments: { one: app, two: app } });
    expect(created.spec.github?.canonicalEnvironment).toBe('repository');
    expect(store.merge(project, { primaryEnvironment: 'two' }).spec.github?.canonicalEnvironment).toBe('repository');
  });

  it('returns null for a project with no spec or legacy state', () => {
    const store = new SpecStore();
    expect(store.get(makeProject())).toBeNull();
  });

  it('converts unnamed legacy settings onto the installed environment and requires a specific choice when several exist', () => {
    const project = makeProject({ desiredState: { services: ['api'] } });
    const envs = new EnvironmentRepository();
    envs.create({ projectId: project.id, name: 'blue' });
    const store = new SpecStore();
    expect(Object.keys(store.preview(project)!.environments)).toEqual(['blue']);
    envs.create({ projectId: project.id, name: 'staging' });
    expect(() => store.preview(project)).toThrow('primaryEnvironment');
    expect(Object.keys(store.preview(project, { primaryEnvironment: 'blue' })!.environments)).toEqual(['blue']);
  });

  it('can resolve a conflicting legacy map during a spec edit without dropping the existing services', () => {
    const project = makeProject({ desiredState: { environmentName: 'pre-production', services: ['worker'],
      deploy: { strategy: 'branch', branches: { production: 'stable', staging: 'trunk' } } } });
    const store = new SpecStore();
    expect(() => store.preview(project)).toThrow('deploy.branch');
    expect(store.preview(project, { environments: { 'pre-production': { deploy: { branch: 'trunk' } } } })?.environments['pre-production'])
      .toMatchObject({ deploy: { branch: 'trunk' }, services: { worker: {} } });
    expect(store.getForInspection(project)).toBeNull();
  });

  it('lazily converts legacy desiredState to revision 1', () => {
    const project = makeProject({
      desiredState: { environmentName: 'staging', services: ['api'], databaseProvider: 'railway' },
    });
    const store = new SpecStore();
    const result = store.get(project)!;
    expect(result.revision).toBe(1);
    expect(result.spec.environments.staging.database?.provider).toBe('railway');
    // Stable on re-read
    expect(store.get(project)!.revision).toBe(1);
  });

  it('bumps revision on replace and merge, and serves old revisions', () => {
    const project = makeProject();
    const store = new SpecStore();

    const v1 = store.replace(project, {
      version: 1,
      project: project.name,
      gitRemoteUrl: 'git@github.com:davejohnson/spec-one.git',
      environments: { staging: { hosting: { provider: 'railway' }, services: { api: { startCommand: 'npm start' } } } },
    });
    expect(v1.revision).toBe(1);
    expect(v1.spec.gitRemoteUrl).toBe('git@github.com:davejohnson/spec-one.git');

    const v2 = store.merge(project, {
      gitRemoteUrl: 'https://github.com/davejohnson/spec-two.git',
      environments: { staging: { services: {
        api: { startCommand: 'npm run serve' },
        worker: { workloadKind: 'worker' },
      } } },
    });
    expect(v2.revision).toBe(2);
    expect(v2.spec.gitRemoteUrl).toBe('https://github.com/davejohnson/spec-two.git');
    expect(Object.keys(v2.spec.environments.staging.services)).toEqual(['api', 'worker']);
    expect(v2.spec.environments.staging.services.api.startCommand).toBe('npm run serve');

    expect(store.getRevision(project.id, 1)!.environments.staging.services).not.toHaveProperty('worker');
    expect(store.getRevision(project.id, 1)!.environments.staging.services.api.startCommand).toBe('npm start');
    expect(store.getRevision(project.id, 1)!.gitRemoteUrl).toBe('git@github.com:davejohnson/spec-one.git');
  });

  it('requires a fresh preview after a competing save even when the proposed settings now match', () => {
    const project = makeProject();
    const store = new SpecStore();
    const initial = store.replace(project, { version: 1, project: project.name, environments: {} });
    const patch = { environments: { staging: { hosting: { provider: 'railway' }, services: { web: {} } } } };
    const other = new SpecStore().merge(project, patch);
    expect(() => store.replacePreview(project, other.spec, initial, patch)).toThrow(/settings changed/);
    const fresh = store.get(project);
    if (!fresh) throw new Error('The competing save must remain readable');
    expect(store.replacePreview(project, other.spec, fresh, patch).revision).toBe(other.revision);
  });

  it('supersedes the review when the order of executable steps changes', () => {
    const project = makeProject();
    const store = new SpecStore();
    const settings = (commands: string[]) => ({
      version: 1, project: project.name, environments: { staging: { hosting: { provider: 'railway' }, services: { web: {} } } },
      github: { actions: { tests: { kind: 'check', category: 'test', runtime: { kind: 'node' }, commands } } },
    });
    const first = store.replace(project, settings(['npm run build', 'npm test']));
    expect(store.replace(project, settings(['npm test', 'npm run build'])).revision).toBe(first.revision + 1);
  });

  it('refuses to store a spec under a different project identity', () => {
    const project = makeProject();
    const store = new SpecStore();

    expect(() => store.replace(project, {
      version: 1,
      project: 'different-project',
      environments: {},
    })).toThrow(`Spec project "different-project" does not match target project "${project.name}".`);
    expect(store.get(project)).toBeNull();
  });

  it('writes repo-backed specs and imports file edits as new local revisions', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-repo-spec-')));
    initGitRepo(repoDir);

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const project = makeProject();
      identifyGitRepo(repoDir, project.name);
      const store = new SpecStore();

      const v1 = store.replace(project, {
        version: 1,
        project: project.name,
        secrets: {
          RECAPTCHA_V3_SITE_KEY: {
            principal: 'github:dave',
            environments: ['staging'],
          },
          RECAPTCHA_V3_SECRET_KEY: {
            principal: 'github:dave',
            environments: ['staging'],
          },
        },
        environments: {
          staging: {
            hosting: { provider: 'railway' },
            services: { web: {} },
            envVars: { NODE_ENV: 'staging' },
            envFile: { mode: 'explicit', include: ['SESSION_SECRET'] },
          },
        },
      });

      const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
      const envTemplatePath = path.join(repoDir, '.env.example');
      const localEnvPath = path.join(repoDir, '.env');
      const expectedKeys = [
        'RECAPTCHA_V3_SECRET_KEY',
        'RECAPTCHA_V3_SITE_KEY',
        'SESSION_SECRET',
      ];
      expect(v1.source).toEqual({ kind: 'repo', path: specPath });
      expect(v1.envTemplate).toEqual({
        path: envTemplatePath,
        addedKeys: ['NODE_ENV', ...expectedKeys],
        commentedKeys: [],
      });
      expect(v1.localEnv).toEqual({
        path: localEnvPath,
        addedKeys: ['NODE_ENV', ...expectedKeys],
        commentedKeys: [],
        gitignorePath: path.join(repoDir, '.gitignore'),
        gitignoreUpdated: true,
      });
      expect(readFileSync(path.join(repoDir, '.gitignore'), 'utf8')).toContain('/.env');
      expect(JSON.parse(readFileSync(specPath, 'utf8')).project).toBe(project.name);
      for (const envPath of [envTemplatePath, localEnvPath]) {
        const content = readFileSync(envPath, 'utf8');
        for (const key of expectedKeys) {
          expect(content).toMatch(new RegExp(`# Hypervibe: [^\\n]+\\n${key}=`));
        }
        expect(content).not.toContain('RECAPTCHA_SITE_KEY=');
        expect(content).not.toContain('RECAPTCHA_SECRET_KEY=');
        expect(content).toContain('# NODE_ENV=');
        expect(content).not.toContain('staging-site');
      }

      const reordered = JSON.stringify({ ...v1.spec, secrets: Object.fromEntries(Object.entries(v1.spec.secrets).reverse()) });
      writeFileSync(specPath, reordered);
      rmSync(envTemplatePath);
      const repeated = store.replace(project, v1.spec);
      expect(repeated.revision).toBe(v1.revision);
      expect(readFileSync(specPath, 'utf8')).toBe(reordered);
      expect(store.getForInspection(project)?.revision).toBe(v1.revision);
      expect(store.get(project)?.revision).toBe(v1.revision);
      expect(readFileSync(envTemplatePath, 'utf8')).toContain('SESSION_SECRET');

      const edited = {
        ...v1.spec,
        environments: {
          staging: {
            ...v1.spec.environments.staging,
            services: {
              ...v1.spec.environments.staging.services,
              daily: { workloadKind: 'cron', startCommand: 'npm run cron', cronSchedule: '0 8 * * *' },
            },
          },
        },
      };
      writeFileSync(specPath, `${JSON.stringify(edited, null, 2)}\n`, 'utf8');

      const v2 = store.get(project)!;
      expect(v2.revision).toBe(2);
      expect(v2.source).toEqual({ kind: 'repo', path: specPath });
      expect(v2.adopted).toBe(true);
      expect(v2.spec.environments.staging.services.daily).toMatchObject({
        workloadKind: 'cron',
        cronSchedule: '0 8 * * *',
      });

      // Re-reading the unchanged file is not another adoption.
      const v2Again = store.get(project)!;
      expect(v2Again.revision).toBe(2);
      expect(v2Again.adopted).toBeUndefined();

      // A repo file that fails schema validation surfaces a clear error
      // instead of silently falling back to the local revision.
      writeFileSync(specPath, JSON.stringify({ version: 1, project: project.name }), 'utf8');
      expect(() => store.get(project)).toThrow(/does not match the project spec schema/);

      // Invalid JSON gets its own clear error.
      writeFileSync(specPath, '{not json', 'utf8');
      expect(() => store.get(project)).toThrow(/is not valid JSON/);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('keeps a second project local when the checkout belongs to another project', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-cross-project-spec-')));
    initGitRepo(repoDir);

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const checkoutSpec = projectSpecSchema.parse({
        version: 1,
        project: 'checkout-project',
        environments: {},
      });
      identifyGitRepo(repoDir, checkoutSpec.project);
      const specPath = writeRepoSpecFile(checkoutSpec)!.path;
      const secondProject = new ProjectRepository().create({
        name: 'domain-conformance-project',
        defaultPlatform: 'railway',
        policies: {},
      });

      const stored = new SpecStore().replace(secondProject, {
        version: 1,
        project: secondProject.name,
        environments: {
          railway: {
            hosting: { provider: 'railway' },
            services: { web: {} },
          },
        },
      });

      expect(stored.source).toEqual({ kind: 'local' });
      expect(JSON.parse(readFileSync(specPath, 'utf8'))).toEqual(checkoutSpec);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite a corrupt repo spec or append a divergent local revision', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-corrupt-repo-spec-write-')));
    initGitRepo(repoDir);
    mkdirSync(path.join(repoDir, '.hypervibe'));
    const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
    const malformed = '{"apiToken":"must-not-be-overwritten",';

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      writeFileSync(specPath, malformed, 'utf8');
      const project = makeProject();
      const replacement = projectSpecSchema.parse({
        version: 1,
        project: project.name,
        environments: {},
      });

      expect(() => writeRepoSpecFile(replacement)).toThrow(/is not valid JSON/);
      expect(() => new SpecStore().replace(project, replacement)).toThrow(/is not valid JSON/);
      expect(readFileSync(specPath, 'utf8')).toBe(malformed);
      const count = SqliteAdapter.getInstance().getDb()
        .prepare('SELECT COUNT(*) AS count FROM project_specs WHERE project_id = ?')
        .get(project.id) as { count: number };
      expect(count.count).toBe(0);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('leaves the repo spec and revision journal unchanged when git tracks the local env file', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-tracked-env-spec-write-')));
    initGitRepo(repoDir);

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const project = makeProject();
      identifyGitRepo(repoDir, project.name);
      const store = new SpecStore();
      const initial = store.replace(project, {
        version: 1,
        project: project.name,
        environments: {
          production: {
            hosting: { provider: 'railway' },
            services: { web: {} },
          },
        },
      });
      const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
      const initialDocument = readFileSync(specPath, 'utf8');
      writeFileSync(path.join(repoDir, '.env'), 'OWNER_SECRET=keep-me\n', 'utf8');
      execFileSync('git', ['add', '--force', '--', '.env'], { cwd: repoDir, stdio: 'ignore' });

      const replacement = projectSpecSchema.parse({
        ...initial.spec,
        environments: {
          ...initial.spec.environments,
          production: {
            ...initial.spec.environments.production,
            services: {
              ...initial.spec.environments.production.services,
              worker: { workloadKind: 'worker' },
            },
          },
        },
      });

      expect(() => writeRepoSpecFile(replacement)).toThrow(/git already tracks \.env/);
      expect(() => store.replace(project, initial.spec)).toThrow(/git already tracks \.env/);
      expect(() => store.replace(project, replacement)).toThrow(/git already tracks \.env/);
      expect(readFileSync(specPath, 'utf8')).toBe(initialDocument);
      expect(store.getRevision(project.id, 1)).toEqual(initial.spec);
      expect(store.getRevision(project.id, 2)).toBeNull();
      const count = SqliteAdapter.getInstance().getDb()
        .prepare('SELECT COUNT(*) AS count FROM project_specs WHERE project_id = ?')
        .get(project.id) as { count: number };
      expect(count.count).toBe(1);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('does not publish a replacement spec or revision when the env template cannot be prepared', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-env-template-failure-')));
    initGitRepo(repoDir);

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const project = makeProject();
      identifyGitRepo(repoDir, project.name);
      const store = new SpecStore();
      const initial = store.replace(project, {
        version: 1,
        project: project.name,
        environments: {
          production: {
            hosting: { provider: 'railway' },
            services: { web: {} },
          },
        },
      });
      const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
      const initialDocument = readFileSync(specPath, 'utf8');
      mkdirSync(path.join(repoDir, '.env.example'));
      const replacement = projectSpecSchema.parse({
        ...initial.spec,
        secrets: {
          BROKEN_WRITE_SECRET: {
            principal: 'github:owner',
            environments: ['production'],
          },
        },
      });

      expect(() => store.replace(project, replacement)).toThrow(/\.env\.example.*not a regular file/);
      expect(readFileSync(specPath, 'utf8')).toBe(initialDocument);
      expect(store.getRevision(project.id, 1)).toEqual(initial.spec);
      expect(store.getRevision(project.id, 2)).toBeNull();
      // A failed template write may leave only the safe, value-free local
      // placeholder prepared before it; desired state itself stays unchanged.
      expect(readFileSync(path.join(repoDir, '.env'), 'utf8'))
        .toMatch(/# Hypervibe: [^\n]+\nBROKEN_WRITE_SECRET=\n/);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('does not publish a legacy conversion or revision when the local env file cannot be prepared', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-legacy-env-failure-')));
    initGitRepo(repoDir);
    mkdirSync(path.join(repoDir, '.env'));

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const project = makeProject({
        desiredState: { environmentName: 'staging', services: ['api'] },
      });
      identifyGitRepo(repoDir, project.name);
      const store = new SpecStore();

      expect(() => store.get(project)).toThrow(/\.env.*not a regular file/);
      expect(existsSync(path.join(repoDir, '.hypervibe', 'spec.json'))).toBe(false);
      expect(store.getRevision(project.id, 1)).toBeNull();
      const count = SqliteAdapter.getInstance().getDb()
        .prepare('SELECT COUNT(*) AS count FROM project_specs WHERE project_id = ?')
        .get(project.id) as { count: number };
      expect(count.count).toBe(0);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('recovers from a journal append failure by adopting the authoritative repo spec on the next read', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-spec-journal-failure-')));
    initGitRepo(repoDir);
    let insertSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const project = makeProject();
      identifyGitRepo(repoDir, project.name);
      const store = new SpecStore();
      const initial = store.replace(project, {
        version: 1,
        project: project.name,
        environments: {
          production: {
            hosting: { provider: 'railway' },
            services: { web: {} },
          },
        },
      });
      const replacement = projectSpecSchema.parse({
        ...initial.spec,
        environments: {
          production: {
            ...initial.spec.environments.production,
            services: {
              ...initial.spec.environments.production.services,
              worker: { workloadKind: 'worker' },
            },
          },
        },
      });
      insertSpy = vi.spyOn(ProjectSpecRepository.prototype, 'insert')
        .mockImplementationOnce(() => {
          throw new Error('injected journal append failure');
        });

      expect(() => store.replace(project, replacement)).toThrow('injected journal append failure');
      expect(JSON.parse(readFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), 'utf8')))
        .toEqual(replacement);
      expect(store.getRevision(project.id, 2)).toBeNull();

      insertSpy.mockRestore();
      insertSpy = undefined;
      const recovered = store.get(project)!;
      expect(recovered).toMatchObject({
        revision: 2,
        spec: replacement,
        adopted: true,
        source: { kind: 'repo' },
      });
      expect(store.getRevision(project.id, 2)).toEqual(replacement);
    } finally {
      insertSpy?.mockRestore();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('preserves existing local env values and adds comments and missing spec inputs idempotently', () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-env-template-')));
    initGitRepo(repoDir);
    const localEnvPath = path.join(repoDir, '.env');
    const gitignorePath = path.join(repoDir, '.gitignore');
    writeFileSync(gitignorePath, 'dist/\n!/.env\n', 'utf8');
    writeFileSync(
      localEnvPath,
      '# Owner-maintained setting\nCUSTOM_RUNTIME_KEY=keep-me\nRECAPTCHA_V3_SITE_KEY=existing-site-value\n',
      'utf8'
    );

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const spec = projectSpecSchema.parse({
        version: 1,
        project: 'env-template-app',
        secrets: {
          RECAPTCHA_V3_SITE_KEY: {
            principal: 'github:dave',
            environments: ['production'],
          },
          RECAPTCHA_V3_SECRET_KEY: {
            principal: 'github:dave',
            environments: ['production'],
          },
        },
        environments: {
          production: {
            hosting: { provider: 'railway' },
            services: { web: {} },
          },
        },
      });
      identifyGitRepo(repoDir, spec.project);
      const first = writeRepoSpecFile(spec)!;
      const afterFirst = readFileSync(localEnvPath, 'utf8');

      expect(first.localEnv).toEqual({
        path: localEnvPath,
        addedKeys: ['RECAPTCHA_V3_SECRET_KEY'],
        commentedKeys: ['RECAPTCHA_V3_SITE_KEY'],
        permissionsUpdated: true,
        gitignorePath,
        gitignoreUpdated: true,
      });
      expect(afterFirst).toContain('# Owner-maintained setting\nCUSTOM_RUNTIME_KEY=keep-me');
      expect(afterFirst).toContain('RECAPTCHA_V3_SITE_KEY=existing-site-value');
      expect(afterFirst).toMatch(/# Hypervibe: [^\n]+\nRECAPTCHA_V3_SITE_KEY=existing-site-value/);
      expect(afterFirst).toMatch(/# Hypervibe: [^\n]+\nRECAPTCHA_V3_SECRET_KEY=/);
      expect(afterFirst.match(/RECAPTCHA_V3_SITE_KEY=/g)).toHaveLength(1);

      const second = writeRepoSpecFile(spec)!;
      expect(second.localEnv.addedKeys).toEqual([]);
      expect(second.localEnv.commentedKeys).toEqual([]);
      expect(second.localEnv.gitignoreUpdated).toBe(false);
      expect(second.envTemplate.addedKeys).toEqual([]);
      expect(readFileSync(localEnvPath, 'utf8')).toBe(afterFirst);
      expect(readFileSync(gitignorePath, 'utf8').match(/^\/\.env$/gm)).toHaveLength(1);
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid specs', () => {
    const project = makeProject();
    const store = new SpecStore();
    expect(() => store.replace(project, { version: 1, project: project.name, environments: { staging: {} } })).toThrow();
  });

  it('fails closed on corrupt or schema-invalid stored desired state without appending a replacement revision', () => {
    const project = makeProject();
    const store = new SpecStore();
    store.replace(project, {
      version: 1,
      project: project.name,
      environments: {},
    });
    const db = SqliteAdapter.getInstance().getDb();

    db.prepare('UPDATE project_specs SET document = ? WHERE project_id = ?')
      .run('{"secret":"must-not-appear",', project.id);
    expect(() => store.get(project)).toThrow(/persisted JSON is corrupt/);
    expect(() => store.getRevision(project.id, 1)).toThrow(/persisted JSON is corrupt/);
    try {
      store.get(project);
    } catch (error) {
      expect(String(error)).not.toContain('must-not-appear');
    }

    db.prepare('UPDATE project_specs SET document = ? WHERE project_id = ?')
      .run(JSON.stringify({ version: 1, project: project.name }), project.id);
    expect(() => store.get(project)).toThrow(/persisted JSON has an invalid shape/);
    expect(() => store.getRevision(project.id, 1)).toThrow(/persisted JSON has an invalid shape/);
    expect(() => store.merge(project, { environments: {} })).toThrow(/persisted JSON has an invalid shape/);

    const count = db.prepare('SELECT COUNT(*) AS count FROM project_specs WHERE project_id = ?')
      .get(project.id) as { count: number };
    expect(count.count).toBe(1);
  });
});
