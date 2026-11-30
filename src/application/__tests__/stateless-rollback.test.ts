import { expect, it } from 'vitest';
import { withRollbackSchemaFixture } from './rollback-schema.fixture.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { ECSClient, DescribeExpressGatewayServiceCommand, DescribeServiceDeploymentsCommand, DescribeServicesCommand, UpdateExpressGatewayServiceCommand } from '@aws-sdk/client-ecs';
import { ECRClient } from '@aws-sdk/client-ecr';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as sources from '../engine-release.js';
import { releaseAwsEngineServices } from '../infrastructure-engine-aws-release.js';
import * as awsClient from '../../adapters/providers/aws/aws-release.client.js';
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
    const baseImage = (digest: string) => startCommand ? image(digest === original ? 'c' : 'd') : digest;
    const raw = { version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
      services: { web: { public: true, healthCheckPath: '/ready', startCommand } }, deploy: { strategy: 'manual', statelessRollback: true } } } };
    const spec = projectSpecSchema.parse(raw);
    const legacySpec = projectSpecSchema.parse({ ...raw, environments: { testing: { ...raw.environments.testing, deploy: { strategy: 'manual' } } } });
    new ProjectSpecRepository().insert(project.id, 1, legacySpec);
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: {
      provider: 'aws', projectId: aws.accountId, environmentId: aws.region, services: { web: { serviceId, resourceType: 'ecs-express', url } },
      aws: { kind: 'opentofu', imageUri: baseImage(original), webImageUri: startCommand ? original : undefined, imageHasDockerfile: true } } });
    vi.spyOn(engine, 'resolveAwsEngineContext').mockImplementation(async () => ({ environment: ctx.repos.environments.findById(environment.id)!,
      prefix, credentials: aws.credentials, connection: aws } as unknown as engine.AwsEngineContext));
    let serving = original;
    let createdAt = new Date('2026-06-01T00:00:00Z');
    const incarnation = createdAt;
    let deployment = 0;
    let rolloutVisible = false;
    let primaryState = 'COMPLETED';
    const definition = `${scope}:task-definition/web:1`;
    const clusterArn = `${scope}:cluster/${prefix}`;
    let variable = 'original';
    let lostWrite = false;
    const writes: string[] = [];
    vi.spyOn(ECSClient.prototype, 'send').mockImplementation(async (command: any) => {
      if (command instanceof DescribeExpressGatewayServiceCommand) return { service: { status: { statusCode: 'ACTIVE' },
        serviceArn: serviceId, createdAt, ...(rolloutVisible ? { currentDeployment: `${scope}:service-deployment/${prefix}/web/${deployment}` } : {}),
        activeConfigurations: [{ taskDefinitionArn: definition, primaryContainer: { image: serving, environment: [{ name: 'APP_MODE', value: variable }], command: startCommand ? ['sh', '-c', startCommand] : [] },
          ingressPaths: [{ endpoint: url, accessType: 'PUBLIC' }] }] } };
      if (command instanceof DescribeServiceDeploymentsCommand) {
        rolloutVisible = false;
        return { serviceDeployments: [{ serviceArn: serviceId, serviceDeploymentArn: command.input.serviceDeploymentArns![0], status: 'SUCCESSFUL' }] };
      }
      if (command instanceof DescribeServicesCommand) {
        expect(command.input).toMatchObject({ cluster: clusterArn, services: [serviceId] });
        return { services: [{ serviceArn: serviceId, clusterArn, status: 'ACTIVE', taskDefinition: definition,
          deployments: [{ status: 'PRIMARY', taskDefinition: definition, rolloutState: primaryState }] }] };
      }
      if (command instanceof UpdateExpressGatewayServiceCommand) {
        serving = command.input.primaryContainer!.image!;
        expect(command.input.primaryContainer!.command).toEqual(startCommand ? ['sh', '-c', startCommand] : []);
        ++deployment; rolloutVisible = !lostWrite; writes.push(serving);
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
    let health = 200;
    const http = vi.fn(async () => new Response(null, { status: health }));
    vi.stubGlobal('fetch', http);
    const plannedWeb = () => engine.buildAwsEngineInput(spec, 'testing', {
      environment: ctx.repos.environments.findById(environment.id)!, prefix, connection: aws, parameterPath: '/hypervibe/test/',
    } as unknown as engine.AwsEngineContext, { secretKeys: [] }).services;
    const baselineInfrastructure = plannedWeb();
    const release = async (digest: string, commit: string, enrolled = true) => {
      vi.spyOn(sources, 'packageLocalCommit').mockResolvedValue({ commitSha: commit.repeat(40), archive: Buffer.alloc(0), uncommittedChangesExcluded: false, hasDockerfile: true });
      vi.spyOn(awsClient, 'buildImage').mockResolvedValue({ imageUri: baseImage(digest), webImageUri: startCommand ? digest : undefined });
      return releaseAwsEngineServices(ctx, { project, spec: enrolled ? spec : legacySpec, environmentName: 'testing', specRevision: enrolled ? 3 : 1, sourceDirectory: dir });
    };
    const legacy = await release(original, '0', false);
    if ('blocked' in legacy) throw new Error(legacy.blocked);
    expect(legacy.results[0]).not.toHaveProperty('releaseIdentity');
    const commands = new CommandRegistry();
    registerHvDeployTools(commands, ctx);
    // Ordinary data-backed apps select an hv_deploy release by SHA, without the stateless contract.
    const dataSpec = { ...legacySpec, environments: { testing: { ...legacySpec.environments.testing!, database: { provider: 'rds', engine: 'postgres' as const } } } };
    new ProjectSpecRepository().insert(project.id, 2, dataSpec);
    serving = newer;
    createdAt = new Date('2026-07-01T00:00:00Z');
    expect((await commands.execute('hv_rollback', { project: project.name, env: 'testing', toSha: '0'.repeat(40) })).ok).toBe(false);
    expect(writes).toEqual([]);
    createdAt = incarnation;
    http.mockImplementationOnce(async () => { createdAt = new Date('2026-07-01T00:00:00Z'); return new Response(null, { status: 200 }); });
    expect((await commands.execute('hv_rollback', { project: project.name, env: 'testing', toSha: '0'.repeat(40) })).ok).toBe(false);
    expect(writes.splice(0)).toEqual([original]);
    createdAt = incarnation; serving = newer;
    const digestRestore = await commands.execute('hv_rollback', { project: project.name, env: 'testing', toSha: '0'.repeat(40) });
    expect(digestRestore, JSON.stringify(digestRestore.error)).toMatchObject({ ok: true,
      data: { results: [{ service: 'web', status: 'released', imageUri: original }] } });
    expect(writes.splice(0)).toEqual([original]);
    new ProjectSpecRepository().insert(project.id, 3, spec);
    const first = await release(original, '1');
    if ('blocked' in first) throw new Error(first.blocked);
    const second = await release(newer, '2');
    expect(second).toMatchObject({ results: [{ status: 'released' }] });
    expect(serving).toBe(newer);
    expect(plannedWeb()).not.toEqual(baselineInfrastructure);
    const args = { project: project.name, env: 'testing', toRunId: first.applyRunId, confirm: true };
    expect(await commands.execute('hv_rollback', { ...args, action: 'preview' })).toMatchObject({ ok: true,
      data: { restoreVerified: false, imageUri: original, mutationCounts: { providerWrites: 0 } } });
    expect(await commands.execute('hv_rollback', { ...args, toRunId: legacy.applyRunId })).toMatchObject({ ok: false,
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
    primaryState = 'IN_PROGRESS';
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    expect(writes).toEqual([newer]);
    primaryState = 'COMPLETED';
    lostWrite = true;
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false });
    expect(engine.awsBinding(ctx.repos.environments.findById(environment.id)!).imageUri).toBe(baseImage(newer));
    lostWrite = false;
    const restored = await commands.execute('hv_rollback', args);
    expect(restored).toMatchObject({ ok: true, data: { restoreVerified: true, imageUri: original, rollbackToSha: '1'.repeat(40) } });
    expect(writes).toEqual([newer, original]);
    expect(http).toHaveBeenCalledWith(new URL('/ready', url), expect.objectContaining({ redirect: 'manual' }));
    expect(engine.awsBinding(ctx.repos.environments.findById(environment.id)!)).toMatchObject({ imageUri: baseImage(original), imageHasDockerfile: true });
    expect(plannedWeb()).toEqual(baselineInfrastructure);
    health = 503;
    const failed = await release(newer, '3');
    expect(failed).toMatchObject({ results: [{ status: 'failed' }] });
    expect(engine.awsBinding(ctx.repos.environments.findById(environment.id)!).imageUri).toBe(baseImage(original));
    // AWS automatically restored the prior image after the failed release. Confirm it at the public hostname.
    serving = original;
    health = 200;
    const beforeChecks = http.mock.calls.length;
    expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: true, data: { restoreVerified: true, alreadyServing: true } });
    expect(http.mock.calls.length).toBeGreaterThan(beforeChecks);
    expect(writes).toEqual([newer, original, newer]);
    if ('blocked' in failed) throw new Error(failed.blocked);
    expect(await commands.execute('hv_rollback', { ...args, toRunId: failed.applyRunId })).toMatchObject({ ok: false });
    await withRollbackSchemaFixture(new URL(url).hostname, () => serving === original ? 'A' : 'B', async ({ record, read, migrate }) => {
      expect(await read()).toEqual({ status: 200, release: 'A', record });
      new ProjectSpecRepository().insert(project.id, 4, dataSpec);
      expect(await release(newer, '5', false)).toMatchObject({ results: [{ status: 'released' }] });
      expect(await read()).toEqual({ status: 200, release: 'B', record });
      expect(await commands.execute('hv_rollback', { project: project.name, env: 'testing', toSha: '0'.repeat(40) })).toMatchObject({ ok: true });
      expect(await read()).toEqual({ status: 200, release: 'A', record });
      await migrate();
      expect(await read()).toEqual({ status: 503, release: 'A', record: null });
      expect(await release(newer, '4')).toMatchObject({ results: [{ status: 'released' }] });
      const before = await read();
      expect(before).toEqual({ status: 200, release: 'B', record });
      const writesBeforeRollback = [...writes];
      new ProjectSpecRepository().insert(project.id, 5, { ...raw, environments: { testing: { ...raw.environments.testing, database: { provider: 'rds' } } } });
      expect(await commands.execute('hv_rollback', args)).toMatchObject({ ok: false, error: { message: expect.stringContaining('schema compatibility') } });
      expect(writes).toEqual(writesBeforeRollback);
      expect(await read()).toEqual(before);
    });
  } finally {
    vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
