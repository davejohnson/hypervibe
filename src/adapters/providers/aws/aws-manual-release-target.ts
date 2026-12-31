import { DescribeExpressGatewayServiceCommand, DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, type Tag } from '@aws-sdk/client-ecs';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import { workloadBinding, workloadOwnerTag, type EngineWorkloadBinding } from '../../../domain/ports/workload-diagnostics.port.js';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../../../domain/spec/worker-mode.js';
import { awsWebServiceArn, webServiceUrl, type AwsReleaseTarget } from './aws-release.client.js';
import { awsWorkerWakeArn } from './tofu/aws-engine.config.js';
import { awsWorkloadRoleArn } from './aws-secret-scope.js';
import { taskDefinitionIdentity } from './aws-task-identity.js';

const refused = 'AWS could not verify the bound workload, its owner and the selected deployment scope. Check the committed bindings and AWS access before deploying.';

function taggedOwner(tags: Tag[] | undefined) {
  const values = (key: string) => tags?.filter(tag => tag.key === key).map(tag => tag.value) ?? [];
  const managed = values('managed-by'), owners = values('hv-environment');
  const id = workloadOwnerTag({ 'managed-by': managed[0], 'hv-environment': owners[0] });
  if (managed.length !== 1 || owners.length !== 1 || !id) throw new Error(refused);
  return id;
}

/** Read the creation time from ECS, which can reuse a service ARN and endpoint after deletion. */
export async function observeAwsExpressIdentity(target: Pick<AwsReleaseTarget, 'region' | 'credentials'>, bound: EngineWorkloadBinding) {
  const ecs = new ECSClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  const service = (await ecs.send(new DescribeExpressGatewayServiceCommand({ serviceArn: bound.serviceId, include: ['TAGS'] }))).service;
  if (service?.serviceArn !== bound.serviceId || service.status?.statusCode !== 'ACTIVE' || !service.createdAt
    || (bound.url && webServiceUrl(service) !== bound.url)) throw new Error(refused);
  const owner = taggedOwner(service.tags);
  if (bound.ownerEnvironmentId && bound.ownerEnvironmentId !== owner) throw new Error(refused);
  return { service, owner, createdAt: service.createdAt.toISOString() };
}

export async function observeAwsServiceIdentity(target: Pick<AwsReleaseTarget, 'region' | 'credentials'>, bound: EngineWorkloadBinding) {
  if (!bound.clusterArn || !bound.ownerEnvironmentId) throw new Error(refused);
  const ecs = new ECSClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  const result = await ecs.send(new DescribeServicesCommand({ cluster: bound.clusterArn, services: [bound.serviceId], include: ['TAGS'] }));
  const service = result.services?.[0];
  if (result.failures?.length || result.services?.length !== 1 || service?.serviceArn !== bound.serviceId
    || service.clusterArn !== bound.clusterArn || service.status !== 'ACTIVE' || !service.createdAt
    || taggedOwner(service.tags) !== bound.ownerEnvironmentId) throw new Error(refused);
  return { createdAt: service.createdAt.toISOString() };
}

/** A retained task revision or an applied service creation time ties the release to its native workload. */
export async function inspectAwsManualWorkload(input: {
  target: AwsReleaseTarget; environment: Environment; spec: ProjectSpec; name: string; resource: string; expectedOwner?: string;
}) {
  const { target, environment, spec, name, resource, expectedOwner } = input;
  const bound = workloadBinding(environment, name);
  const service = spec.environments[environment.name]!.services[name]!;
  const kind = service.workloadKind ?? 'web';
  const queueOnDemand = isQueueOnDemandWorker(service);
  const type = kind === 'cron' || queueOnDemand ? 'ecs-task' : kind === 'web' && (service.public ?? true) ? 'ecs-express' : 'ecs-service';
  const clusterArn = `arn:aws:ecs:${target.region}:${target.accountId}:cluster/${target.prefix}`;
  const serviceArn = awsWebServiceArn(target, resource);
  if (expectedOwner && bound.ownerEnvironmentId && expectedOwner !== bound.ownerEnvironmentId) throw new Error(refused);
  const ownerToMatch = bound.ownerEnvironmentId ?? expectedOwner;
  if (bound.region !== target.region || bound.workloadKind !== kind || bound.resourceType !== type
    || (type !== 'ecs-task' && bound.serviceId !== serviceArn) || (bound.clusterArn && bound.clusterArn !== clusterArn)) throw new Error(refused);
  if (type === 'ecs-express') {
    const observed = await observeAwsExpressIdentity(target, bound);
    if (observed.createdAt !== bound.resourceCreatedAt || ownerToMatch && ownerToMatch !== observed.owner) throw new Error(refused);
    return { owner: observed.owner, web: observed.service };
  }
  const ecs = new ECSClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  const recorded = taskDefinitionIdentity(bound.taskDefinitionArn);
  if (bound.clusterArn !== clusterArn || recorded?.family !== resource || recorded.familyArn !== `arn:aws:ecs:${target.region}:${target.accountId}:task-definition/${resource}`
    || (type === 'ecs-task' && bound.serviceId !== bound.taskDefinitionArn)) throw new Error(refused);
  const read = async (id: string) => ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: id, include: ['TAGS'] }));
  const snapshot = await read(bound.taskDefinitionArn!);
  if (snapshot.taskDefinition?.taskDefinitionArn !== bound.taskDefinitionArn) throw new Error(refused);
  const owner = taggedOwner(snapshot.tags);
  if (ownerToMatch !== undefined && owner !== ownerToMatch) throw new Error(refused);
  let currentId: string = recorded.family;
  if (type === 'ecs-service') {
    const found = await ecs.send(new DescribeServicesCommand({ cluster: clusterArn, services: [serviceArn], include: ['TAGS'] }));
    const live = found.services?.[0];
    if (found.failures?.length || found.services?.length !== 1 || live?.serviceArn !== serviceArn || live.clusterArn !== clusterArn
      || live.status !== 'ACTIVE' || taskDefinitionIdentity(live.taskDefinition)?.familyArn !== recorded.familyArn || taggedOwner(live.tags) !== owner
      || (bound.resourceCreatedAt && live.createdAt?.toISOString() !== bound.resourceCreatedAt)) throw new Error(refused);
    currentId = live.taskDefinition!;
  } else {
    const scheduleName = queueOnDemand ? `${resource}-fallback` : resource;
    const expectedArn = `arn:aws:scheduler:${target.region}:${target.accountId}:schedule/default/${scheduleName}`;
    if (bound.scheduleArn !== expectedArn) throw new Error(refused);
    const scheduler = new SchedulerClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
    const schedule = await scheduler.send(new GetScheduleCommand({ Name: scheduleName, GroupName: 'default' }));
    if (queueOnDemand) {
      const wakeArn = awsWorkerWakeArn(target.accountId, target.region, resource);
      if (schedule.Arn !== expectedArn || schedule.State !== 'ENABLED' || schedule.Target?.Arn !== wakeArn) throw new Error(refused);
    } else if (schedule.Arn !== expectedArn || (schedule.State !== 'ENABLED' && schedule.State !== 'DISABLED')
      || schedule.Target?.Arn !== clusterArn
      || schedule.Target.EcsParameters?.TaskDefinitionArn !== recorded.familyArn) throw new Error(refused);
  }
  const current = currentId === bound.taskDefinitionArn ? snapshot : await read(currentId);
  const task = current.taskDefinition, id = task?.taskDefinitionArn;
  const role = awsWorkloadRoleArn(spec, environment.name, target, name, resource);
  if (!id || taskDefinitionIdentity(id)?.familyArn !== recorded.familyArn || (type === 'ecs-service' && id !== currentId)
    || taggedOwner(current.tags) !== owner || task?.status !== 'ACTIVE' || task.taskRoleArn !== role || task.executionRoleArn !== role
    || !task.containerDefinitions?.some(container => container.name === 'app')) throw new Error(refused);
  return { owner, exact: { taskDefinitionArn: id, clusterArn, ...(type === 'ecs-service' ? { serviceArn, expectedCreatedAt: bound.resourceCreatedAt } : {}) } };
}
