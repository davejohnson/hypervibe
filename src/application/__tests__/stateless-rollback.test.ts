import { expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { ECSClient, DescribeExpressGatewayServiceCommand, DescribeServiceDeploymentsCommand, UpdateExpressGatewayServiceCommand } from '@aws-sdk/client-ecs';
import { ECRClient } from '@aws-sdk/client-ecr';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { runLocalCommitRelease } from '../engine-release.js';
import { releaseWebService } from '../../adapters/providers/aws/aws-release.client.js';
import * as engine from '../infrastructure-engine-aws.js';

it('accepts an explicit stateless rollback contract for a manual public web deployment', () => {
  const result = projectSpecSchema.safeParse({ version: 1, project: 'shop', environments: { testing: {
    hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: { public: true, healthCheckPath: '/ready' } },
    deploy: { strategy: 'manual', statelessRollback: true },
  } } });
  expect(result.success).toBe(true);
});

it.each([undefined, 'node start.js'])('rehearses a previous immutable release through hv_rollback with command %s', async startCommand => {
  const dir = mkdtempSync(join(tmpdir(), 'hv-rollback-rehearsal-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(dir, 'state.db')).migrate();
  try {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'aws' });
    const prefix = 'hv-shop-testing';
    const aws = { region: 'us-west-2', accountId: '111122223333', prefix, credentials: { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' } };
    const scope = `arn:aws:ecs:${aws.region}:${aws.accountId}`;
    const serviceId = `${scope}:service/${prefix}/${prefix}-web`;
    const url = 'https://shop.example.com';
    const image = (char: string) => `${aws.accountId}.dkr.ecr.${aws.region}.amazonaws.com/${prefix}@sha256:${char.repeat(64)}`;
    const original = image('a');
    const newer = image('b');
    const raw = { version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
      services: { web: { public: true, healthCheckPath: '/ready', startCommand } }, deploy: { strategy: 'manual', statelessRollback: true } } } };
    const spec = projectSpecSchema.parse(raw);
    new ProjectSpecRepository().insert(project.id, 1, spec);
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: {
      provider: 'aws', projectId: aws.accountId, environmentId: aws.region, services: { web: { serviceId, resourceType: 'ecs-express', url } },
      aws: { kind: 'opentofu', imageUri: original, imageHasDockerfile: true } } });
    vi.spyOn(engine, 'resolveAwsEngineContext').mockImplementation(async () => ({ environment: ctx.repos.environments.findById(environment.id)!,
      prefix, credentials: aws.credentials, connection: aws } as unknown as engine.AwsEngineContext));
    let serving = original;
    let createdAt = new Date('2026-06-01T00:00:00Z');
    const incarnation = createdAt;
    let deployment = 0;
    let variable = 'original';
    let lostWrite = false;
    const writes: string[] = [];
    vi.spyOn(ECSClient.prototype, 'send').mockImplementation(async (command: any) => {
      if (command instanceof DescribeExpressGatewayServiceCommand) return { service: { status: { statusCode: 'ACTIVE' },
        serviceArn: serviceId, createdAt, currentDeployment: `${scope}:service-deployment/${prefix}/web/${deployment}`,
        activeConfigurations: [{ primaryContainer: { image: serving, environment: [{ name: 'APP_MODE', value: variable }], command: startCommand ? ['sh', '-c', startCommand] : [] },
          ingressPaths: [{ endpoint: url, accessType: 'PUBLIC' }] }] } };
      if (command instanceof DescribeServiceDeploymentsCommand) return { serviceDeployments: [{ serviceArn: serviceId,
        serviceDeploymentArn: command.input.serviceDeploymentArns![0], status: 'SUCCESSFUL' }] };
      if (command instanceof UpdateExpressGatewayServiceCommand) {
        serving = command.input.primaryContainer!.image!;
        expect(command.input.primaryContainer!.command).toEqual(startCommand ? ['sh', '-c', startCommand] : []);
        ++deployment; writes.push(serving);
        if (lostWrite) throw new Error('Connection closed after submission');
        return {};
      }
      throw new Error('Unexpected ECS request');
    });
    let registryReadable = true;
    vi.spyOn(ECRClient.prototype, 'send').mockImplementation(async (command: any) => {
      if (!registryReadable) throw new Error('Registry read unavailable');
      return { imageDetails: command.input.imageIds.map(({ imageDigest }: { imageDigest: string }) => ({
        imageDigest, repositoryName: prefix, registryId: aws.accountId })) };
    });
    const http = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', http);
    const plannedWeb = () => engine.buildAwsEngineInput(spec, 'testing', {
      environment: ctx.repos.environments.findById(environment.id)!, prefix, connection: aws, parameterPath: '/hypervibe/test/',
    } as unknown as engine.AwsEngineContext, { secretKeys: [] }).services;
    const baselineInfrastructure = plannedWeb();
    const release = async (digest: string, commit: string, record: boolean) => runLocalCommitRelease({ project, spec, environmentName: 'testing', specRevision: 1 },
      { commitSha: commit.repeat(40), archive: Buffer.alloc(0), uncommittedChangesExcluded: false, hasDockerfile: true }, ['web'], {
        cloudName: 'AWS', provider: 'aws', environmentId: environment.id, buildPhrase: 'in the test fixture', firstImage: false, createdNoun: 'services',
        resourceOf: () => serviceId, build: async () => ({ image: digest }),
        recordImage: saved => { ctx.repos.environments.updatePlatformBindings(environment.id, { aws: { kind: 'opentofu', imageUri: saved, imageHasDockerfile: true } }); },
        releaseWorkload: () => releaseWebService(aws, 'web', serviceId, digest, '/ready', true, 0, startCommand, record ? { record: true } : undefined),
      });
    const first = await release(original, '1', true);
    if ('blocked' in first) throw new Error(first.blocked);
    const second = await release(newer, '2', false);
    expect(second).toMatchObject({ results: [{ status: 'released' }] });
    expect(serving).toBe(newer);
    expect(plannedWeb()).not.toEqual(baselineInfrastructure);
    const commands = new CommandRegistry();
    registerHvDeployTools(commands, ctx);
    const args = { project: project.name, env: 'testing', toRunId: first.applyRunId, confirm: true };
    expect(await commands.execute('hv_rollback', { ...args, action: 'preview' })).toMatchObject({ ok: true,
      data: { restoreVerified: false, imageUri: original, mutationCounts: { providerWrites: 0 } } });
    if ('blocked' in second) throw new Error(second.blocked);
    expect(await commands.execute('hv_rollback', { ...args, toRunId: second.applyRunId })).toMatchObject({ ok: false,
      error: { message: expect.stringContaining('lacks the original immutable image') } });
    registryReadable = false;
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    registryReadable = true;
    createdAt = new Date('2026-07-01T00:00:00Z');
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    expect(writes).toEqual([newer]);
    createdAt = incarnation;
    variable = 'out-of-band';
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    expect(writes).toEqual([newer]);
    variable = 'original';
    lostWrite = true;
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    expect(engine.awsBinding(ctx.repos.environments.findById(environment.id)!).imageUri).toBe(newer);
    lostWrite = false;
    const restored = await commands.execute('hv_rollback', args);
    expect(restored).toMatchObject({ ok: true, data: { restoreVerified: true, imageUri: original, rollbackToSha: '1'.repeat(40) } });
    expect(writes).toEqual([newer, original]);
    expect(http).toHaveBeenCalledWith(new URL('/ready', url), expect.objectContaining({ redirect: 'manual' }));
    expect(engine.awsBinding(ctx.repos.environments.findById(environment.id)!)).toMatchObject({ imageUri: original, imageHasDockerfile: true });
    expect(plannedWeb()).toEqual(baselineInfrastructure);
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false, error: { message: expect.stringContaining('already') } });
    new ProjectSpecRepository().insert(project.id, 2, { ...raw, environments: { testing: { ...raw.environments.testing, database: { provider: 'rds' } } } });
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false, error: { message: expect.stringContaining('schema compatibility') } });
    expect(writes).toEqual([newer, original]);
  } finally {
    vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance();
    rmSync(dir, { recursive: true, force: true });
  }
});
