import { expect, it, vi } from 'vitest';
import { projectAwsWorkloadBindings } from '../../adapters/providers/aws/aws-diagnostics.client.js';
import { projectAzureSharedApps, projectAzureWorkloadBindings } from '../../adapters/providers/azure/azure-diagnostics.client.js';
import { recordEngineWorkloadBindings } from '../engine-workload-bindings.js';
const state = (entries: Record<string, Record<string, unknown>>) => ({ format_version: '1.0', values: { root_module: { resources: Object.entries(entries).map(([address, values]) => ({ address, values })) } } });
const owner = '378ad40c-d240-4f04-93b0-e2ff5cd34727';
const tags = { 'managed-by': 'hypervibe', 'hv-environment': owner, unrelated: 'private-state-secret' };
const accountId = '111122223333'; const region = 'eu-west-1'; const ecs = `arn:aws:ecs:${region}:${accountId}`;
it('projects exact retained AWS native identities and log destinations for web, worker, and job, excluding private state', () => {
  const native = state({
    'aws_ecs_express_gateway_service.web': { tags_all: tags, service_arn: `${ecs}:service/historical/historical-native-web`, ingress_paths: [{ access_type: 'PUBLIC', endpoint: 'historical-native-web.ecs.eu-west-1.on.aws' }],
      primary_container: [{ aws_logs_configuration: [{ log_group: '/exact/logs', log_stream_prefix: 'native-web' }], secret: [{ name: 'SECRET', value_from: 'private-state-secret' }] }] },
    'aws_ecs_cluster.main': { arn: `${ecs}:cluster/historical` },
    'aws_ecs_service.worker': { id: `${ecs}:service/historical/worker` },
    'aws_ecs_task_definition.worker': { arn: `${ecs}:task-definition/worker:5`, container_definitions: JSON.stringify([{ name: 'app', secrets: [{ valueFrom: 'private-state-secret' }], logConfiguration: { options: { 'awslogs-group': '/exact/logs', 'awslogs-stream-prefix': 'native-worker' } } }]) },
    'aws_scheduler_schedule.nightly': { arn: `arn:aws:scheduler:${region}:${accountId}:schedule/default/job` },
    'aws_ecs_task_definition.nightly': { arn: `${ecs}:task-definition/job:3`, container_definitions: '[]' },
  });
  const result = projectAwsWorkloadBindings(native, { web: {}, worker: { workloadKind: 'worker' }, nightly: { workloadKind: 'cron' } }, { accountId, region });
  expect(result.worker).toMatchObject({ serviceId: `${ecs}:service/historical/worker`, clusterArn: `${ecs}:cluster/historical`, taskDefinitionArn: `${ecs}:task-definition/worker:5`, logGroup: '/exact/logs', logStreamPrefix: 'native-worker/app/' });
  expect(result.nightly!.resourceType).toBe('ecs-task'); expect(result.web).toEqual({ serviceId: `${ecs}:service/historical/historical-native-web`, workloadKind: 'web', resourceType: 'ecs-express', region, clusterArn: `${ecs}:cluster/historical`,
    logGroup: '/exact/logs', logStreamPrefix: 'native-web/Main/', url: 'https://historical-native-web.ecs.eu-west-1.on.aws' });
  const manual = projectAwsWorkloadBindings(native, { web: {}, nightly: { workloadKind: 'cron' } }, { accountId, region, includeReleaseOwner: true });
  expect(manual.nightly?.scheduleArn).toBe(`arn:aws:scheduler:${region}:${accountId}:schedule/default/job`);
  expect(manual.web?.ownerEnvironmentId).toBe(owner);
  expect(JSON.stringify(manual)).not.toContain('private-state-secret');
  expect(JSON.stringify(result)).not.toContain('private-state-secret');
  expect(() => projectAwsWorkloadBindings(native, { web: {} }, { accountId, region: 'us-west-2' })).toThrow(/outside/);
});
it('projects Azure app, worker, and job ARM identities and workspace UUID without leaking state secrets', () => {
  const subscriptionId = '11111111-1111-4111-8111-111111111111'; const resourceGroup = 'hv-demo'; const group = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}`;
  const native = state({
    'azurerm_container_app_environment.main': { id: `${group}/providers/Microsoft.App/managedEnvironments/exact` },
    'azurerm_log_analytics_workspace.logs': { workspace_id: '22222222-2222-4222-8222-222222222222', primary_shared_key: 'private-state-secret' },
    'azurerm_container_app.web': { tags, id: `${group}/providers/Microsoft.App/containerApps/historical-web`, container_app_environment_id: `${group}/providers/Microsoft.App/managedEnvironments/exact`, ingress: [{ fqdn: 'web.example' }], secret: [{ value: 'private-state-secret' }] },
    'azurerm_container_app.worker': { id: `${group}/providers/Microsoft.App/containerApps/historical-worker` },
    'azurerm_container_app_job.nightly': { id: `${group}/providers/Microsoft.App/jobs/historical-job` },
  });
  // The app environment and its logs are shared by the project's testing environments, so they come from the shared state.
  const shared = projectAzureSharedApps(native);
  const result = projectAzureWorkloadBindings(native, { web: {}, worker: { workloadKind: 'worker' }, nightly: { workloadKind: 'cron' } }, { subscriptionId, resourceGroup, location: 'northeurope' }, shared);
  const manual = projectAzureWorkloadBindings(native, { web: {} }, { subscriptionId, resourceGroup, location: 'northeurope', includeReleaseOwner: true }, shared);
  expect(manual.web?.ownerEnvironmentId).toBe(owner);
  expect(JSON.stringify(manual)).not.toContain('private-state-secret');
  expect(result.web).not.toHaveProperty('ownerEnvironmentId');
  expect(result.web).toMatchObject({ url: 'https://web.example', workspaceId: '22222222-2222-4222-8222-222222222222', region: 'northeurope', managedEnvironmentId: `${group}/providers/Microsoft.App/managedEnvironments/exact` });
  // A workload that state does not place in that environment gets neither its identity nor its logs.
  expect(result.worker).not.toHaveProperty('managedEnvironmentId'); expect(result.worker).not.toHaveProperty('workspaceId');
  expect(result.nightly!.resourceType).toBe('container-job'); expect(JSON.stringify(result)).not.toContain('private-state-secret');
  expect(() => projectAzureWorkloadBindings(native, { web: {} }, { subscriptionId, resourceGroup: 'hv-other', location: 'northeurope' })).toThrow(/outside/);
});
it('repairs bindings from existing state and preserves recovery identities on unavailable state', async () => {
  const environment = { id: 'env', platformBindings: { services: { retained: { serviceId: 'old' } }, engine: { existing: true } } };
  const update = vi.fn(); const ctx = { repos: { environments: { findById: () => environment, updatePlatformBindings: update } } } as never;
  const engine = { inspectState: vi.fn(async () => ({ ok: true, present: true, value: { web: { serviceId: 'native', resourceType: 'ecs-express', workloadKind: 'web', region: 'eu-west-1' } } })) };
  const params = { environment, backend: {}, auth: { env: {}, redact: [] }, state: {}, provider: 'aws', projectId: accountId, environmentId: region, project: () => ({}) } as never;
  expect(await recordEngineWorkloadBindings(ctx, engine as never, params)).toEqual({ ok: true });
  expect(update).toHaveBeenCalledWith('env', expect.objectContaining({ services: { retained: { serviceId: 'old' }, web: expect.objectContaining({ serviceId: 'native' }) }, engine: { existing: true, kind: 'opentofu' } }));
  update.mockClear(); engine.inspectState.mockResolvedValue({ ok: false, error: 'secret' } as never);
  expect(await recordEngineWorkloadBindings(ctx, engine as never, params)).toMatchObject({ ok: false }); expect(update).not.toHaveBeenCalled();
});
it('retires a removed engine workload only after a complete apply to the same target', async () => {
  const previous = { serviceId: ecs + ':service/historical/removed', resourceType: 'ecs-service', workloadKind: 'worker', region };
  const other = { admin: 'external' };
  const environment = { id: 'env', platformBindings: { provider: 'aws', projectId: accountId, environmentId: region, engine: { kind: 'opentofu' },
    services: { old: previous, desired: previous, external: other } } };
  const update = vi.fn();
  const ctx = { repos: { environments: { findById: () => environment, updatePlatformBindings: update } } } as never;
  const engine = { inspectState: vi.fn().mockResolvedValue({ ok: true, present: true, value: {} }) };
  const params = { environment, backend: {}, auth: { env: {}, redact: [] }, state: {}, provider: 'aws', projectId: accountId, environmentId: region, project: () => ({}) };
  for (const target of [{ ...params }, { ...params, projectId: '000011112222', desiredServices: ['desired'] }]) {
    await recordEngineWorkloadBindings(ctx, engine as never, target as never);
    expect(update.mock.lastCall![1].services).toEqual(environment.platformBindings.services);
  }
  await recordEngineWorkloadBindings(ctx, engine as never, { ...params, desiredServices: ['desired'] } as never);
  expect(update.mock.lastCall![1].services).toEqual({ desired: previous, external: other });
  update.mockClear();
  engine.inspectState.mockResolvedValue({ ok: true, present: false });
  await recordEngineWorkloadBindings(ctx, engine as never, { ...params, desiredServices: [] } as never);
  expect(update).not.toHaveBeenCalled();
});

it('accepts a changed creation time only for an explicitly recreated engine address', async () => {
  const native = { serviceId: ecs + ':service/same/web', resourceType: 'ecs-express', workloadKind: 'web', region };
  const environment = { id: owner, platformBindings: { services: { web: { ...native, resourceCreatedAt: '2025-01-01T00:00:00Z' } } } };
  const update = vi.fn();
  const ctx = { repos: { environments: { findById: () => environment, updatePlatformBindings: update } } } as never;
  const engine = { inspectState: vi.fn(async () => ({ ok: true, present: true, value: { web: { ...native } } })) } as never;
  const address = 'aws_ecs_express_gateway_service.web', createdAt = '2026-01-01T00:00:00Z';
  const segment = { id: 'native', engine: 'opentofu', planDigest: 'digest', addresses: ['unrelated.address'] };
  const params = { environment, provider: 'aws', desiredServices: ['web'], readCreation: async () => ({ address, createdAt }),
    appliedActions: [{ id: 'service:web', type: 'replace', metadata: { engineSegment: segment } }] } as never;
  expect(await recordEngineWorkloadBindings(ctx, engine, params)).toMatchObject({ ok: false });
  expect(update).not.toHaveBeenCalled();
  segment.addresses = [address];
  expect(await recordEngineWorkloadBindings(ctx, engine, params)).toMatchObject({ ok: true });
  expect(update).toHaveBeenCalledWith(owner, expect.objectContaining({ services: { web: { ...native, resourceCreatedAt: createdAt } } }));
});
