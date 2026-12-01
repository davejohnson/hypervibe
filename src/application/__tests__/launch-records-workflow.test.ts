import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as infrastructure from '../infrastructure-engine.js';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { mergeRepoPlatformBindings, publicPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { wroteReleaseWorkflow } from '../../domain/spec/release-workflow-record.js';
import { environmentDeploymentContractHashForApply } from '../../domain/services/deployment-contract.service.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

const resolveAwsEngineContext = vi.fn();
vi.mock('../infrastructure-engine-aws.js', async (original) => ({ ...(await original<object>()), resolveAwsEngineContext }));
const { launchEnvironment } = await import('../launch.js');

const account = '111122223333', region = 'eu-west-1', prefix = 'hv-app-preview', repository = 'example/app';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-launch-record-'));
  SqliteAdapter.resetInstance();
  initializeDatabase(path.join(directory, 'hypervibe.db'));
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

it('records the release workflow it writes, so a later rollback can recognize that exact file', async () => {
  const spec = projectSpecSchema.parse({ version: 1, project: 'app', gitRemoteUrl: `https://github.com/${repository}`,
    environments: { preview: { production: false, hosting: { provider: 'aws', region }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
      services: { web: { workloadKind: 'web', public: true, healthCheckPath: '/health' } } } } });
  const project = new ProjectRepository().create({ name: 'app', gitRemoteUrl: spec.gitRemoteUrl });
  const engineCi = { version: 1, provider: 'aws', repository, branch: 'main', environmentName: 'preview', production: false, environmentId: 'env1',
    appliedContractHash: environmentDeploymentContractHashForApply(spec, 'preview'), region, prefix,
    services: { web: { serviceId: `arn:aws:ecs:${region}:${account}:service/${prefix}/${prefix}-web`, resourceType: 'ecs-express', workloadKind: 'web', region } },
    aws: { accountId: account, roleArn: `arn:aws:iam::${account}:role/hypervibe/app/${prefix}-ci`, buildProjectArn: `arn:aws:codebuild:${region}:${account}:project/${prefix}-images`,
      sourceBucket: `${prefix}-build-${account}`, repositoryUrl: `${account}.dkr.ecr.${region}.amazonaws.com/${prefix}` } };
  const environments = new EnvironmentRepository();
  const environment = environments.create({ projectId: project.id, name: 'preview', platformBindings: { engineCi } });
  const ctx = { repos: { projects: { findById: () => project }, environments } } as never;
  resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: account } });
  vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({ actions: [] } as never);
  vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [{ service: 'web', status: 'released', message: 'verified', url: 'https://app.example.org' }] } as never);

  const result = await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'preview', sourceDirectory: directory });
  expect(result, JSON.stringify(result)).toMatchObject({ status: 'live', ciWorkflow: { changed: true } });
  const file = readFileSync(path.join(directory, '.github/workflows/hypervibe-release-preview.yml'), 'utf8');
  const recorded = () => environments.findById(environment.id)!.platformBindings;
  expect(wroteReleaseWorkflow(recorded(), file)).toBe(true);
  expect(wroteReleaseWorkflow(recorded(), file + '# edited')).toBe(false);
  // A teammate receives the record through the committed bindings file.
  const committed = publicPlatformBindings(environments.findById(environment.id)!, undefined);
  expect(wroteReleaseWorkflow(committed, file)).toBe(true);
  // Pulling the file on another computer brings the record with it.
  expect(wroteReleaseWorkflow(mergeRepoPlatformBindings({}, committed), file)).toBe(true);
  // Launching again with the same file adds nothing.
  await launchEnvironment(ctx, { project, spec, specRevision: 1, environmentName: 'preview', sourceDirectory: directory });
  expect(recorded().releaseWorkflows).toHaveLength(1);
});
