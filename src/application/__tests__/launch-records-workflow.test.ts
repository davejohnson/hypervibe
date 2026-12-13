import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as infrastructure from '../infrastructure-engine.js';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { mergeRepoPlatformBindings, publicPlatformBindings, writeRepoBindingsForEnvironment } from '../../domain/spec/repo-bindings-file.js';
import { releaseWorkflowRecord, wroteReleaseWorkflow } from '../../domain/spec/release-workflow-record.js';
import { environmentDeploymentContractHashForApply, legacyEnvironmentDeploymentContractHashForApply } from '../../domain/services/deployment-contract.service.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { renderEngineCiWorkflow, writeEngineCiWorkflow } from '../engine-ci-workflow.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { CommandRegistry } from '../commands.js';
import { registerHvLaunchTools } from '../../tools/hv-launch.tools.js';

vi.mock('../../version.js', async original => ({ ...await original<object>(), HYPERVIBE_VERSION: '0.1.55' }));
const resolveAwsEngineContext = vi.hoisted(() => vi.fn());
vi.mock('../infrastructure-engine-aws.js', async (original) => ({ ...(await original<object>()), resolveAwsEngineContext }));

const account = '111122223333', region = 'eu-west-1', prefix = 'hv-app-preview', repository = 'example/app';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-launch-record-'));
  SqliteAdapter.resetInstance();
  initializeDatabase(path.join(directory, 'hypervibe.db'));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

it.each(['missing', 'installed', 'previous pin', 'upgrade pin', 'old schema', 'reader floor', 'removing push', 'CI workflow only'])('explains what to publish after launch (workflow: %s)', async previous => {
  const upgrade = previous === 'upgrade pin';
  const oldSchema = previous === 'old schema';
  const readerFloor = previous === 'reader floor';
  const pinned = previous === 'previous pin' || upgrade || oldSchema || readerFloor;
  const ciOnly = previous === 'CI workflow only' || upgrade;
  const removingPush = previous === 'removing push';
  const installed = previous === 'installed' || previous === 'previous pin';
  const policy = removingPush || ciOnly ? { autoDeploy: false } : {};
  const spec = projectSpecSchema.parse({ version: 1, project: 'app', gitRemoteUrl: `https://github.com/${repository}`,
    ...(pinned && { secrets: { SHARED_KEY: { ownership: 'delegated', principal: 'owner', environments: ['preview', 'staging'] } } }),
    environments: { ...(pinned && { staging: { hosting: { provider: 'aws', region },
      services: { web: { workloadKind: 'web', ...(oldSchema && { minInstances: 2 }) } } } }),
      preview: { production: false, hosting: { provider: 'aws', region }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main', ...policy },
      services: { web: { workloadKind: 'web', public: true, healthCheckPath: '/health' } } } } });
  const project = new ProjectRepository().create({ name: 'app', gitRemoteUrl: spec.gitRemoteUrl });
  const engineCi = { version: 1, provider: 'aws', repository, branch: 'main', environmentName: 'preview', production: false, environmentId: 'env1', ...policy,
    appliedContractHash: (oldSchema ? legacyEnvironmentDeploymentContractHashForApply : environmentDeploymentContractHashForApply)(spec, 'preview'), region, prefix,
    services: { web: { serviceId: `arn:aws:ecs:${region}:${account}:service/${prefix}/${prefix}-web`, resourceType: 'ecs-express', workloadKind: 'web', region } },
    aws: { accountId: account, roleArn: `arn:aws:iam::${account}:role/hypervibe/app/${prefix}-ci`, buildProjectArn: `arn:aws:codebuild:${region}:${account}:project/${prefix}-images`,
      sourceBucket: `${prefix}-build-${account}`, repositoryUrl: `${account}.dkr.ecr.${region}.amazonaws.com/${prefix}` } };
  const environments = new EnvironmentRepository();
  const environment = environments.create({ projectId: project.id, name: 'preview', platformBindings: { engineCi } });
  const ctx = { repos: { projects: { findById: () => project }, environments }, resolveProjectOrThrow: () => project } as never;
  resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: account } });
  const plan = vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({ actions: [] } as never);
  const release = vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [{ service: 'web', status: 'released', message: 'verified', url: 'https://app.example.org' }] } as never);

  const root = path.join(directory, 'checkout');
  mkdirSync(path.join(root, '.hypervibe'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', spec.gitRemoteUrl!);
  writeFileSync(path.join(root, '.hypervibe/spec.json'), JSON.stringify(spec));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '');
  if (pinned) {
    expect(legacyEnvironmentDeploymentContractHashForApply(spec, 'preview')).not.toBe(environmentDeploymentContractHashForApply(spec, 'preview'));
    const old = renderEngineCiWorkflow(engineCi, oldSchema ? '0.1.53' : '0.1.54');
    const target = writeEngineCiWorkflow(root, engineCi);
    writeFileSync(target.path, old);
    environments.updatePlatformBindings(environment.id, releaseWorkflowRecord({}, old)!);
    const file = writeRepoBindingsForEnvironment(project, environments.findById(environment.id)!, root)!;
    if (readerFloor) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')),
      hypervibe: { writtenBy: '0.1.55', oldestReader: '0.1.55' } }));
  } else if (installed) writeEngineCiWorkflow(root, engineCi);
  if (removingPush) writeEngineCiWorkflow(root, { ...engineCi, autoDeploy: true });
  git('add', '.'); git('commit', '-qm', 'Project before workflow recording');
  const commands = new CommandRegistry();
  registerHvLaunchTools(commands, ctx);
  const launch = () => runWithWorkspaceDirectories([root], () => commands.execute('hv_launch', { project: 'app', env: 'preview', ...(ciOnly && {stopAfter: 'ci-workflow'}) }));
  const result = await launch();
  expect(result.data, JSON.stringify(result)).toMatchObject(ciOnly
    ? { status: 'ready', phase: 'ci-workflow', ciWorkflow: { changed: true } }
    : { status: 'live', ciWorkflow: { changed: !installed } });
  expect(plan).toHaveBeenCalledTimes(ciOnly ? 0 : 1);
  expect(release).toHaveBeenCalledTimes(ciOnly ? 0 : 1);
  const warning = result.warnings?.join(' ') ?? '';
  expect(warning.includes('pushing code will no longer deploy to “preview”')).toBe(removingPush);
  if (previous === 'previous pin') {
    expect(warning).toBe('');
    expect(git('status', '--porcelain')).toBe('');
  } else {
    expect(warning).toContain('.hypervibe/bindings.json');
    expect(warning).toContain('main');
  }
  expect(warning.includes('hypervibe-release-preview.yml')).toBe(!installed);
  const file = readFileSync(path.join(root, '.github/workflows/hypervibe-release-preview.yml'), 'utf8');
  const recorded = () => environments.findById(environment.id)!.platformBindings;
  if (pinned) {
    expect(file).toContain(upgrade || oldSchema || readerFloor ? 'hypervibe@0.1.55' : 'hypervibe@0.1.54');
    expect(recorded().engineCi).toMatchObject({ appliedContractHash: environmentDeploymentContractHashForApply(spec, 'preview') });
  }
  expect(wroteReleaseWorkflow(recorded(), file)).toBe(true);
  expect(wroteReleaseWorkflow(recorded(), file + '# edited')).toBe(false);
  // A teammate receives the record through the committed bindings file.
  const committed = publicPlatformBindings(environments.findById(environment.id)!, undefined);
  expect(wroteReleaseWorkflow(committed, file)).toBe(true);
  // Pulling the file on another computer brings the record with it.
  expect(wroteReleaseWorkflow(mergeRepoPlatformBindings({}, committed), file)).toBe(true);
  // Launching again with the same file adds nothing.
  expect(JSON.parse(readFileSync(path.join(root, '.hypervibe/bindings.json'), 'utf8')).environments.preview.platformBindings.releaseWorkflows)
    .toEqual(recorded().releaseWorkflows);
  if (previous !== 'previous pin') { git('add', '.'); git('commit', '-qm', 'Publish workflow files'); }
  const second = await launch();
  expect(second.data).toMatchObject({ status: ciOnly ? 'ready' : 'live', ciWorkflow: { changed: false } });
  expect(release).toHaveBeenCalledTimes(ciOnly ? 0 : 2);
  expect(second.warnings ?? []).toEqual([]);
  expect(git('status', '--porcelain')).toBe('');
  expect(recorded().releaseWorkflows).toHaveLength(upgrade || oldSchema || readerFloor ? 2 : 1);
  if (ciOnly) {
    const mismatched = await runWithWorkspaceDirectories([root], () => commands.execute('hv_launch', {
      project: 'app', env: 'preview', browserAccess: 'ci-release', gcpSetupPlanId: 'setup-wrong-provider',
    }));
    expect(mismatched.error?.message).toContain('only for the reviewed Google Cloud environment');
    expect(release).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
  }
});
