import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ECSClient } from '@aws-sdk/client-ecs';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { ECRClient } from '@aws-sdk/client-ecr';
import { S3Client } from '@aws-sdk/client-s3';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteAdapter, initializeDatabase } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { azureCiRegistry } from '../../domain/spec/engine-ci-registry.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as publishedGit from '../production-git.js';
import * as awsRelease from '../../adapters/providers/aws/aws-release.client.js';
import * as azureRelease from '../../adapters/providers/azure/azure-release.client.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { releaseEngineServices } from '../infrastructure-engine.js';
import { azureEngineLayout } from '../infrastructure-engine-azure.js';
import { awsImageBuildspec } from '../../adapters/providers/aws/aws-buildspec.js';

const remote = 'https://github.com/example/site';
const account = '111122223333', region = 'us-east-1';
const subscription = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', group = 'hv-site', location = 'eastus';
const environment = 'testing', prefix = 'hv-site-testing';
const createdAt = '2025-09-12T01:02:03.000Z';
const replacement = '2026-01-01T00:00:00.000Z';
function observedCreation(mode: string, built: boolean, healthRead: boolean) {
  if (mode === 'replaced before build' || mode === 'replaced before switch' && built || mode === 'replaced at completion' && healthRead) return replacement;
  return createdAt;
}
const secret = 'provider-only-canary';
const dirs: string[] = [];
function directory() { const dir = mkdtempSync(path.join(tmpdir(), 'hv-teammate-')); dirs.push(dir); return dir; }
function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
}
function device(checkout: string) {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); vi.stubEnv('HYPERVIBE_DATA_DIR', directory());
  initializeDatabase();
  const ctx = createCommandContext(), commands = createCommandRegistry(ctx);
  return { ctx, deploy: () => runWithWorkspaceDirectories([checkout], () => commands.execute('hv_deploy', { project: 'site', env: environment })) };
}
afterEach(() => {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function clone(provider: 'aws' | 'azure', bindings: (owner: string) => Record<string, unknown>, wrongAccount = false, service = {}) {
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  const original = directory();
  git(original, 'init', '-q', '-b', 'main'); git(original, 'remote', 'add', 'origin', remote);
  mkdirSync(path.join(original, '.hypervibe'));
  const spec = { version: 1, project: 'site', gitRemoteUrl: remote, environments: { testing: { production: false, hosting: { provider }, services: { web: service } } },
    ...(provider === 'aws' ? { secrets: { NPM_TOKEN: { ownership: 'delegated', principal: 'user:package-admin', environments: ['testing'] } } } : {}) };
  writeFileSync(path.join(original, '.hypervibe/spec.json'), JSON.stringify(spec));
  writeFileSync(path.join(original, 'Dockerfile'), 'FROM scratch\n');
  const first = device(original);
  const owner = await runWithWorkspaceDirectories([original], async () => {
    const project = first.ctx.repos.projects.create({ name: 'site', gitRemoteUrl: remote, defaultPlatform: provider });
    const env = first.ctx.repos.environments.create({ projectId: project.id, name: environment });
    first.ctx.repos.environments.updatePlatformBindings(env.id, bindings(env.id));
    return env.id;
  });
  git(original, 'add', '.'); git(original, 'commit', '-qm', 'existing bound service');
  vi.spyOn(publishedGit, 'readPublishedSetup').mockResolvedValue({
    defaultBranch: 'main', defaultCommit: git(original, 'rev-parse', 'HEAD'), spec: projectSpecSchema.parse(spec),
  });
  const checkout = directory();
  git(checkout, 'clone', '-q', original, '.'); git(checkout, 'remote', 'set-url', 'origin', remote); vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  writeFileSync(path.join(checkout, 'app.txt'), 'new code'); git(checkout, 'add', 'app.txt'); git(checkout, 'commit', '-qm', 'unbuilt application commit');
  const second = device(checkout);
  const credentials = provider === 'aws' ? { region, accountId: wrongAccount ? '222233334444' : account, accessKeyId: 'a'.repeat(16), secretAccessKey: 'b'.repeat(32),
    roleArn: 'arn:aws:iam::' + account + ':role/hypervibe/hypervibe-deploy' } : { tenantId: subscription, clientId: subscription, subscriptionId: subscription,
    resourceGroup: wrongAccount ? 'hv-wrong-group' : group, deployPrincipalId: subscription, location, clientSecret: 'local-access-fixture', clientSecretExpiresAt: '2099-01-01T00:00:00Z' };
  const conn = second.ctx.repos.connections.create({ provider, scope: 'example/site', credentialsEncrypted: second.ctx.secretStore.encryptObject(credentials) });
  second.ctx.repos.connections.updateStatus(conn.id, 'verified');
  return { ...second, checkout, owner, sha: git(checkout, 'rev-parse', 'HEAD') };
}

it.each(['aws', 'azure'] as const)('requires bound %s targets when a reviewed checkout loses its setup', async provider => {
  const f = await clone(provider, () => ({}));
  const project = f.ctx.repos.projects.create({ name: 'site', gitRemoteUrl: remote, defaultPlatform: provider });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, gitRemoteUrl: remote,
    environments: { production: { hosting: { provider }, services: { web: { startCommand: 'node app.js' } } } } });
  writeFileSync(path.join(f.checkout, '.hypervibe/spec.json'), JSON.stringify(spec));
  git(f.checkout, 'commit', '-qam', 'production setup');
  const reviewedCommit = git(f.checkout, 'rev-parse', 'HEAD');
  git(f.checkout, 'switch', '-qc', 'before-setup');
  git(f.checkout, 'rm', '-qr', '.hypervibe');
  git(f.checkout, 'commit', '-qm', 'checkout without project setup');

  vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({ Credentials: { AccessKeyId: 'id', SecretAccessKey: 'key', SessionToken: 'session' } }));
  vi.stubGlobal('fetch', async (input: string) => new URL(input).host === 'login.microsoftonline.com'
    ? Response.json({ access_token: 'token', expires_in: 3600 }) : Response.json({}, { status: 404 }));
  const awsBuild = vi.spyOn(awsRelease, 'buildImage').mockResolvedValue({ error: 'Unexpected AWS build' });
  const azureBuild = vi.spyOn(azureRelease, 'buildWithAcrTasks').mockResolvedValue({ error: 'Unexpected Azure build' });
  const params = { project, spec, specRevision: 1, environmentName: 'production', sourceDirectory: f.checkout, reviewedCommit };
  const result = await releaseEngineServices(f.ctx, params);
  expect(result).toMatchObject({ blocked: expect.stringContaining('committed bindings') });
  expect(awsBuild).not.toHaveBeenCalled();
  expect(azureBuild).not.toHaveBeenCalled();
});

it.each(['ready', 'cron ready', 'cron retargeted before build', 'cron retargeted after registration', 'cron superseded after registration', 'missing creation identity', 'replaced before build', 'replaced before switch', 'replaced at completion', 'stale endpoint', 'wrong account', 'wrong build owner', 'wrong workload owner', 'missing bindings', 'wrong repository'])('releases from committed AWS bindings with a new database (%s)', async mode => {
  const serviceArn = 'arn:aws:ecs:' + region + ':' + account + ':service/' + prefix + '/' + prefix + '-web';
  const registry = account + '.dkr.ecr.' + region + '.amazonaws.com/' + prefix, host = 'original.example.test';
  let image = registry + '@sha256:' + 'a'.repeat(64), built = false, uploaded = false;
  const cron = mode.startsWith('cron');
  const resource = prefix + '-web', ecs = 'arn:aws:ecs:' + region + ':' + account;
  const family = ecs + ':task-definition/' + resource, clusterArn = ecs + ':cluster/' + prefix;
  const scheduleArn = 'arn:aws:scheduler:' + region + ':' + account + ':schedule/default/' + resource;
  const web = { serviceId: serviceArn, workloadKind: 'web', resourceType: 'ecs-express', region, url: 'https://' + host,
    ...(mode === 'missing creation identity' ? {} : { resourceCreatedAt: createdAt }), ...(mode === 'wrong workload owner' ? { ownerEnvironmentId: subscription } : {}) };
  const job = { region, serviceId: family + ':1', taskDefinitionArn: family + ':1', resourceType: 'ecs-task', workloadKind: 'cron', clusterArn, scheduleArn };
  const f = await clone('aws', () => mode === 'missing bindings' ? {} : ({ provider: 'aws', projectId: account, environmentId: region, engine: { kind: 'opentofu' },
    aws: { kind: 'opentofu', naming: 2, imageUri: image }, services: { web: cron ? job : web } }), mode === 'wrong account', cron ? { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 5 * * *' } : {});
  if (mode === 'wrong repository') git(f.checkout, 'remote', 'set-url', 'origin', 'https://github.com/another/site');
  const tags = [{ key: 'managed-by', value: 'hypervibe' }, { key: 'hv-environment', value: f.owner }];
  vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({ Credentials: { AccessKeyId: 'id', SecretAccessKey: 'key', SessionToken: 'session' } }));
  const ssm = vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async command => {
    if ((command as any).input.Name !== '/hypervibe/' + f.owner + '/NPM_TOKEN') throw Object.assign(new Error(), { name: 'ParameterNotFound' });
    return { Parameter: { Value: secret } };
  });
  vi.spyOn(ECRClient.prototype, 'send').mockImplementation(async () => {
    if (!built) throw Object.assign(new Error(), { name: 'ImageNotFoundException' });
    return { imageDetails: [{ imageTags: [f.sha + '-hv3'], imageDigest: 'sha256:' + 'b'.repeat(64) }] };
  });
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => { expect((command as any).input.Key).toContain(f.sha); uploaded = true; return {}; });
  vi.spyOn(CodeBuildClient.prototype, 'send').mockImplementation(async command => {
    const projectArn = 'arn:aws:codebuild:' + region + ':' + account + ':project/' + prefix + '-images';
    if (command.constructor.name === 'BatchGetProjectsCommand') return { projects: [{ arn: projectArn, tags: mode === 'wrong build owner' ? [] : tags,
      serviceRole: 'arn:aws:iam::' + account + ':role/hypervibe/app/' + prefix + '-build', source: { type: 'S3', location: prefix + '-build-' + account + '/source.zip', buildspec: JSON.stringify(awsImageBuildspec(false)) },
      environment: { type: 'LINUX_CONTAINER', privilegedMode: true, environmentVariables: [{ name: 'REGISTRY', value: registry }] } }] };
    expect(command.constructor.name).toBe('StartBuildCommand');
    expect((command as any).input.environmentVariablesOverride).toContainEqual({ name: 'NPM_TOKEN', value: '/hypervibe/' + f.owner + '/NPM_TOKEN', type: 'PARAMETER_STORE' });
    built = true; return { build: { id: 'build', buildStatus: 'SUCCEEDED' } };
  });
  let patched = false, healthRead = false;
  vi.spyOn(SchedulerClient.prototype, 'send').mockImplementation(async command => {
    expect((command as any).input).toEqual({ Name: resource, GroupName: 'default' });
    const retargeted = mode === 'cron retargeted before build' || mode === 'cron retargeted after registration' && patched;
    return { Arn: scheduleArn, State: 'ENABLED', Target: { Arn: clusterArn, EcsParameters: { TaskDefinitionArn: retargeted ? family + ':1' : family } } };
  });
  const runtimeRefs = [{ name: 'API_KEY', valueFrom: 'arn:aws:ssm:' + region + ':' + account + ':parameter/hypervibe/' + f.owner + '/API_KEY' }];
  vi.spyOn(ECSClient.prototype, 'send').mockImplementation(async command => {
    if (command.constructor.name === 'DescribeTaskDefinitionCommand') {
      const id = (command as any).input.taskDefinition;
      const current = patched ? (mode === 'cron superseded after registration' ? ':3' : ':2') : ':1';
      const role = 'arn:aws:iam::' + account + ':role/hypervibe/app/' + prefix + '-runtime';
      return { tags, taskDefinition: { taskDefinitionArn: id === resource ? family + current : id, family: resource, taskRoleArn: role, executionRoleArn: role,
        containerDefinitions: [{ name: 'app', image }], status: 'ACTIVE' } };
    }
    if (command.constructor.name === 'RegisterTaskDefinitionCommand') {
      image = (command as any).input.containerDefinitions[0].image; patched = true; return { taskDefinition: { taskDefinitionArn: family + ':2' } };
    }
    if (command.constructor.name === 'DescribeExpressGatewayServiceCommand') return { service: { serviceArn, createdAt: new Date(observedCreation(mode, built, healthRead)), status: { statusCode: 'ACTIVE' }, tags, currentDeployment: patched ? 'deployment-B' : 'deployment-A',
      activeConfigurations: [{ primaryContainer: { image, secrets: runtimeRefs }, ingressPaths: [{ accessType: 'PUBLIC', endpoint: mode === 'stale endpoint' ? 'other.example.test' : host }] }] } };
    if (command.constructor.name === 'UpdateExpressGatewayServiceCommand') {
      const input = (command as any).input; expect(input.serviceArn).toBe(serviceArn); expect(input.primaryContainer.secrets).toEqual(runtimeRefs); image = input.primaryContainer.image; patched = true; return {};
    }
    expect(command.constructor.name).toBe('DescribeServiceDeploymentsCommand');
    return { serviceDeployments: [{ serviceArn, serviceDeploymentArn: 'deployment-B', status: 'SUCCESSFUL' }] };
  });
  vi.stubGlobal('fetch', async () => { healthRead = true; return new Response('application ok'); });
  const result = await f.deploy();
  expect(result.ok, JSON.stringify(result)).toBe(mode === 'ready' || mode === 'cron ready');
  expect([uploaded, built]).toEqual(Array(2).fill(['ready', 'cron ready', 'cron retargeted after registration', 'cron superseded after registration', 'replaced before switch', 'replaced at completion'].includes(mode)));
  expect(patched).toBe(['ready', 'cron ready', 'cron retargeted after registration', 'cron superseded after registration', 'replaced at completion'].includes(mode));
  if (mode === 'ready') {
    expect(ssm).toHaveBeenCalled(); expect(image).toBe(registry + '@sha256:' + 'b'.repeat(64));
    expect(JSON.stringify(result)).toContain(f.sha); expect(JSON.stringify(result)).not.toContain(secret);
    expect(f.ctx.repos.environments.findByProjectAndName(f.ctx.repos.projects.findAll()[0]!.id, environment)!.id).not.toBe(f.owner);
  }
});

it.each(['ready', 'missing creation identity', 'replaced before build', 'replaced before switch', 'replaced at completion', 'wrong shared environment', 'stale workload', 'stale registry', 'wrong group', 'missing bindings', 'wrong workload owner', 'disabled build task'])('releases using the applied Azure registry after cloning (%s)', async mode => {
  const scope = { subscriptionId: subscription, resourceGroup: group };
  const app = '/subscriptions/' + subscription + '/resourceGroups/' + group + '/providers/Microsoft.App/containerApps/' + prefix + '-web';
  const shared = azureEngineLayout({ id: 'project', name: 'site' }, environment, 'any-local-id', scope).shared;
  const managedEnvironmentId = mode === 'wrong shared environment' ? shared.appsEnvironmentId.replace('/hv-site-shared-apps', '/hv-other-shared-apps') : shared.appsEnvironmentId;
  const host = 'original.azurecontainerapps.io', url = 'https://' + host;
  const f = await clone('azure', owner => mode === 'missing bindings' ? {} : ({ provider: 'azure', projectId: subscription, environmentId: group, engine: { kind: 'opentofu' },
    azure: { kind: 'opentofu', naming: 2, buildRegistry: azureCiRegistry({ ...scope, environmentId: owner }) },
    services: { web: { serviceId: app, workloadKind: 'web', resourceType: 'container-app', region: location, managedEnvironmentId, ...(mode === 'missing creation identity' ? {} : { resourceCreatedAt: createdAt }), url, ...(mode === 'wrong workload owner' ? { ownerEnvironmentId: subscription } : {}) } } }), mode === 'wrong group');
  const registry = azureCiRegistry({ ...scope, environmentId: f.owner }), tags = { 'managed-by': 'hypervibe', 'hv-environment': f.owner };
  const old = registry.loginServer + '/app@sha256:' + 'a'.repeat(64), next = registry.loginServer + '/app@sha256:' + 'b'.repeat(64);
  const runtime = [{ name: 'API_KEY', secretRef: 'api-key' }];
  let image = old, uploaded = false, built = false, healthRead = false;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const u = new URL(input), method = init?.method ?? 'GET';
    if (u.host === 'login.microsoftonline.com') return Response.json({ access_token: 'access', expires_in: 3600 });
    // A computer with no image record reads health once before it builds. Only the read after the build is the release's own check.
    if (u.host === host) { healthRead ||= built; return new Response('application ok'); }
    if (u.pathname === registry.id) return Response.json({ id: registry.id, tags: mode === 'stale registry' ? {} : tags, properties: { loginServer: registry.loginServer, roleAssignmentMode: 'LegacyRegistryPermissions', provisioningState: 'Succeeded' } });
    if (u.pathname === registry.id + '/tasks/' + prefix + '-images') return Response.json({ id: u.pathname, tags, properties: { status: mode === 'disabled build task' ? 'Disabled' : 'Enabled' } });
    if (u.pathname.endsWith('/listBuildSourceUploadUrl')) return Response.json({ uploadUrl: 'https://upload.example.test/source', relativePath: 'source/src.tgz' });
    if (u.host === 'upload.example.test') { uploaded = true; return new Response(null, { status: 201 }); }
    if (u.pathname === registry.id + '/scheduleRun') {
      expect(JSON.parse(String(init?.body))).toMatchObject({ taskId: registry.id + '/tasks/' + prefix + '-images', overrideTaskStepProperties: { values: [{ name: 'IMAGE_TAG', value: f.sha, isSecret: false }] } });
      built = true; return Response.json({ properties: { runId: 'build1' } }, { status: 202 });
    }
    if (u.pathname === registry.id + '/runs/build1') return Response.json({ properties: { status: 'Succeeded', outputImages: [{ repository: 'app', tag: f.sha, digest: 'sha256:' + 'b'.repeat(64) }] } });
    if (u.pathname === app && method === 'PATCH') {
      const body = JSON.parse(String(init?.body)); expect(body.properties.template.containers[0].env).toEqual(runtime);
      image = body.properties.template.containers[0].image; return Response.json({}, { status: 202 });
    }
    const template = { containers: [{ name: 'app', image, env: runtime }] }, rev = image === old ? 'rev-a' : 'rev-b';
    if (u.pathname === app) return Response.json({ id: app, location, tags, systemData: { createdAt: observedCreation(mode, built, healthRead) }, properties: { managedEnvironmentId: mode === 'stale workload' ? managedEnvironmentId + '-replacement' : managedEnvironmentId, template,
      latestRevisionName: rev, latestReadyRevisionName: rev, provisioningState: 'Succeeded', configuration: { activeRevisionsMode: 'Single', ingress: { fqdn: host, traffic: [{ latestRevision: true, weight: 100 }] } } } });
    if (u.pathname === app + '/revisions/' + rev) return Response.json({ id: u.pathname, properties: { active: true, trafficWeight: 100, provisioningState: 'Provisioned', healthState: 'Healthy', template } });
    throw new Error('Unexpected Azure request: ' + u.pathname);
  });
  const result = await f.deploy();
  expect(result.ok, JSON.stringify(result)).toBe(mode === 'ready');
  expect([uploaded, built]).toEqual(Array(2).fill(['ready', 'replaced before switch', 'replaced at completion'].includes(mode)));
  expect(image === next).toBe(['ready', 'replaced at completion'].includes(mode));
  if (mode === 'ready') expect(JSON.stringify(result)).toContain(f.sha);
});

it.each(['worker', 'cron'] as const)('verifies an older %s binding against its exact task revision and current native owner', async kind => {
  const { inspectAwsManualWorkload } = await import('../../adapters/providers/aws/aws-manual-release-target.js');
  const { awsWorkloadRoleArn } = await import('../../adapters/providers/aws/aws-secret-scope.js');
  const { projectSpecSchema } = await import('../../domain/spec/spec.schema.js');
  const resource = prefix + '-background', arn = 'arn:aws:ecs:' + region + ':' + account;
  const familyArn = arn + ':task-definition/' + resource, clusterArn = arn + ':cluster/' + prefix;
  const serviceArn = arn + ':service/' + prefix + '/' + resource;
  const scheduleArn = 'arn:aws:scheduler:' + region + ':' + account + ':schedule/default/' + resource;
  const spec = projectSpecSchema.parse({ version: 1, project: 'site', environments: { testing: { production: false, hosting: { provider: 'aws' },
    services: { background: { workloadKind: kind, startCommand: 'node job.js', ...(kind === 'cron' ? { cronSchedule: '0 5 * * *' } : {}) } } } } });
  const target = { accountId: account, region, prefix, credentials: { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' } };
  const role = awsWorkloadRoleArn(spec, environment, target, 'background', resource);
  const tags = [{ key: 'hv-environment', value: subscription }, { key: 'managed-by', value: 'hypervibe' }];
  const bound = { name: environment, id: 'fresh', projectId: 'project', createdAt: new Date(), updatedAt: new Date(),
    platformBindings: { services: { background: { region, workloadKind: kind, resourceType: kind === 'cron' ? 'ecs-task' : 'ecs-service', clusterArn,
      ...(kind === 'cron' ? { scheduleArn } : {}), serviceId: kind === 'cron' ? familyArn + ':1' : serviceArn, taskDefinitionArn: familyArn + ':1' } } } };
  let roleVerified = true, sameOwner = true;
  const schedule = { Arn: scheduleArn, State: 'ENABLED', Target: { Arn: clusterArn, EcsParameters: { TaskDefinitionArn: familyArn } } };
  vi.spyOn(SchedulerClient.prototype, 'send').mockImplementation(async command => {
    expect(command.constructor.name).toBe('GetScheduleCommand');
    expect((command as any).input).toEqual({ Name: resource, GroupName: 'default' });
    return schedule;
  });
  vi.spyOn(ECSClient.prototype, 'send').mockImplementation(async command => {
    const input = (command as any).input;
    expect(input.include).toEqual(['TAGS']);
    if (command.constructor.name === 'DescribeServicesCommand') return { services: [{ serviceArn, clusterArn, tags, status: 'ACTIVE', taskDefinition: familyArn + ':2' }] };
    expect(command.constructor.name).toBe('DescribeTaskDefinitionCommand');
    const retained = input.taskDefinition === familyArn + ':1';
    expect([familyArn + ':1', kind === 'cron' ? resource : familyArn + ':2']).toContain(input.taskDefinition);
    return { tags: sameOwner || retained ? tags : [], taskDefinition: { family: resource, taskDefinitionArn: familyArn + (retained ? ':1' : ':2'), status: 'ACTIVE',
      containerDefinitions: [{ name: 'app' }], taskRoleArn: roleVerified ? role : 'another-role', executionRoleArn: role } };
  });
  const inspect = () => inspectAwsManualWorkload({ target, environment: bound, spec, name: 'background', resource });
  expect(await inspect()).toMatchObject({ owner: subscription, exact: { clusterArn, taskDefinitionArn: familyArn + ':2' } });
  roleVerified = false;
  await expect(inspect()).rejects.toThrow(/verify/);
  roleVerified = true; sameOwner = false;
  await expect(inspect()).rejects.toThrow(/verify/);
  if (kind === 'cron') {
    sameOwner = true;
    schedule.State = 'DISABLED';
    expect(await inspect()).toMatchObject({ owner: subscription, exact: { clusterArn, taskDefinitionArn: familyArn + ':2' } });
    schedule.State = 'DELETING';
    await expect(inspect()).rejects.toThrow(/verify/);
    schedule.State = 'ENABLED';
    schedule.Target.EcsParameters.TaskDefinitionArn = familyArn + ':1';
    await expect(inspect()).rejects.toThrow(/verify/);
    schedule.Target.EcsParameters.TaskDefinitionArn = familyArn;
    schedule.Target.Arn = clusterArn + '-elsewhere';
    await expect(inspect()).rejects.toThrow(/verify/);
    schedule.Target.Arn = clusterArn;
    schedule.Arn += '-other';
    await expect(inspect()).rejects.toThrow(/verify/);
  }
});
