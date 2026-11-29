import { DescribeExpressGatewayServiceCommand, DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, type Tag } from '@aws-sdk/client-ecs';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import { workloadBinding, workloadOwnerTag } from '../../../domain/ports/workload-diagnostics.port.js';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { awsWebServiceArn, webServiceUrl, type AwsReleaseTarget } from './aws-release.client.js';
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

/** Older exports identify an Express endpoint or exact task revision. Its native owner must agree with the build project's tag. */
export async function inspectAwsManualWorkload(input: {
  target: AwsReleaseTarget; environment: Environment; spec: ProjectSpec; name: string; resource: string; expectedOwner?: string;
}) {
  const { target, environment, spec, name, resource, expectedOwner } = input;
  const bound = workloadBinding(environment, name);
  const service = spec.environments[environment.name]!.services[name]!;
  const kind = service.workloadKind ?? 'web';
  const type = kind === 'cron' ? 'ecs-task' : kind === 'web' && (service.public ?? true) ? 'ecs-express' : 'ecs-service';
  const clusterArn = `arn:aws:ecs:${target.region}:${target.accountId}:cluster/${target.prefix}`;
  const serviceArn = awsWebServiceArn(target, resource);
  if (expectedOwner && bound.ownerEnvironmentId && expectedOwner !== bound.ownerEnvironmentId) throw new Error(refused);
  const ownerToMatch = bound.ownerEnvironmentId ?? expectedOwner;
  if (bound.region !== target.region || bound.workloadKind !== kind || bound.resourceType !== type
    || (type !== 'ecs-task' && bound.serviceId !== serviceArn) || (bound.clusterArn && bound.clusterArn !== clusterArn)) throw new Error(refused);
  const ecs = new ECSClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  if (type === 'ecs-express') {
    const observed = (await ecs.send(new DescribeExpressGatewayServiceCommand({ serviceArn, include: ['TAGS'] }))).service;
    if (observed?.serviceArn !== serviceArn || observed.status?.statusCode !== 'ACTIVE'
      || (bound.url && webServiceUrl(observed) !== bound.url)) throw new Error(refused);
    const owner = taggedOwner(observed.tags);
    if ((ownerToMatch !== undefined && ownerToMatch !== owner) || (!ownerToMatch && !bound.url && owner !== environment.id)) throw new Error(refused);
    return { owner, web: observed };
  }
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
      || live.status !== 'ACTIVE' || taskDefinitionIdentity(live.taskDefinition)?.familyArn !== recorded.familyArn || taggedOwner(live.tags) !== owner) throw new Error(refused);
    currentId = live.taskDefinition!;
  }
  const current = currentId === bound.taskDefinitionArn ? snapshot : await read(currentId);
  const task = current.taskDefinition, id = task?.taskDefinitionArn;
  const role = awsWorkloadRoleArn(spec, environment.name, target, name, resource);
  if (!id || taskDefinitionIdentity(id)?.familyArn !== recorded.familyArn || (type === 'ecs-service' && id !== currentId)
    || taggedOwner(current.tags) !== owner || task?.status !== 'ACTIVE' || task.taskRoleArn !== role || task.executionRoleArn !== role
    || !task.containerDefinitions?.some(container => container.name === 'app')) throw new Error(refused);
  return { owner, exact: { taskDefinitionArn: id, clusterArn, ...(type === 'ecs-service' ? { serviceArn } : {}) } };
}
