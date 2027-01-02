import { afterEach, expect, it, vi } from 'vitest';
import { DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { releaseTask } from '../aws-release.client.js';

afterEach(() => vi.restoreAllMocks());

it.each(['ready', 'switched off', 'retargeted', 'retargeted after registration', 'superseded'])('checks the actual schedule before and after registering a rollback revision (%s)', async mode => {
  const region = 'us-east-1', accountId = '123456789012', prefix = 'hv-books-test', resource = prefix + '-nightly';
  const scope = `arn:aws:ecs:${region}:${accountId}`, family = `${scope}:task-definition/${resource}`, cluster = `${scope}:cluster/${prefix}`;
  const expectedCreatedAt = '2026-05-01T00:00:00.000Z', image = `registry.example/app@sha256:${'a'.repeat(64)}`;
  const configuration = { pidMode: 'task', enableFaultInjection: true, placementConstraints: [{ type: 'distinctInstance' }] };
  const sidecar = { name: 'sidecar', image: 'registry.example/monitor:previous', essential: false };
  let registered = false;
  vi.spyOn(SchedulerClient.prototype, 'send').mockImplementation(async command => {
    expect(command).toBeInstanceOf(GetScheduleCommand);
    expect(command.input).toEqual({ GroupName: 'default', Name: resource });
    const changed = mode === 'retargeted' || registered && mode === 'retargeted after registration';
    return { Arn: `arn:aws:scheduler:${region}:${accountId}:schedule/default/${resource}`, CreationDate: new Date(expectedCreatedAt), State: mode === 'switched off' ? 'DISABLED' : 'ENABLED',
      Target: { Arn: cluster, EcsParameters: { TaskDefinitionArn: changed ? family + '-other' : family } } };
  });
  vi.spyOn(ECSClient.prototype, 'send').mockImplementation(async command => {
    if (command instanceof DescribeTaskDefinitionCommand) {
      const revision = registered ? mode === 'superseded' ? 3 : 2 : 1;
      return { taskDefinition: { taskDefinitionArn: family + ':' + revision, family: resource, revision, status: 'ACTIVE', ...configuration, containerDefinitions: [{ name: 'app', image: 'previous', command: ['sleep', '60'] }, sidecar] } };
    }
    expect(command).toBeInstanceOf(RegisterTaskDefinitionCommand);
    expect(command.input).toEqual({ family: resource, ...configuration, containerDefinitions: [{ name: 'app', image, command: ['sleep', '60'] }, sidecar] });
    registered = true;
    return { taskDefinition: { taskDefinitionArn: family + ':2' } };
  });
  const target = { region, accountId, prefix, credentials: { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' } };
  const result = await releaseTask(target, 'nightly', resource, image, false, { clusterArn: cluster, taskDefinitionArn: family + ':1', expectedCreatedAt }, undefined, mode === 'switched off' ? { cronPaused: true } : undefined);
  expect(registered).toBe(mode !== 'retargeted');
  // A schedule that is switched off is still the same schedule: its job can be rolled back like any other.
  expect(result.status).toBe(mode === 'ready' || mode === 'switched off' ? 'released' : 'unknown');
  if (mode === 'switched off') expect(result.message).toContain('Its schedule remains paused (cronPaused: true).');
});
