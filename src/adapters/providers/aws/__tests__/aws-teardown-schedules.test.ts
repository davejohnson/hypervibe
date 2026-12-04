import { afterEach, expect, it, vi } from 'vitest';
import { IAMClient } from '@aws-sdk/client-iam';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SchedulerClient, ResourceNotFoundException } from '@aws-sdk/client-scheduler';
import { SFNClient, StateMachineDoesNotExist } from '@aws-sdk/client-sfn';
import { removeLeftovers } from '../aws-engine.client.js';

afterEach(() => vi.restoreAllMocks());
const accountId = '111122223333', region = 'us-west-2', prefix = 'hv-demo';
const access = { region, credentials: { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' } };
const cron = `arn:aws:scheduler:${region}:${accountId}:schedule/default/${prefix}-daily`;
const workflow = `arn:aws:states:${region}:${accountId}:stateMachine:${prefix}-worker-waker`;

it.each([cron, workflow])('retains the environment when AWS still has %s or cannot confirm removal', async arn => {
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async () => ({ Parameters: [] }));
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async () => ({ Roles: [] }));
  const metadata = { prefix, accountId, parameterPath: '/hypervibe/demo/', families: [], logGroups: [], teardownResourceIds: [arn] };
  const schedules = vi.spyOn(SchedulerClient.prototype, 'send').mockImplementation(async () => ({ Arn: cron, State: 'DISABLED' }));
  const workflows = vi.spyOn(SFNClient.prototype, 'send').mockImplementation(async () => ({ stateMachineArn: workflow, status: 'DELETING' }));
  expect(await removeLeftovers(access, metadata)).toMatchObject({ success: false, message: expect.stringContaining(arn) });
  const read = arn === cron ? schedules : workflows;
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ input: arn === cron
    ? { GroupName: 'default', Name: prefix + '-daily' } : { stateMachineArn: workflow, includedData: 'METADATA_ONLY' } }));
  read.mockRejectedValueOnce(Object.assign(new Error('private provider details'), { name: 'AccessDeniedException' }));
  const unknown = await removeLeftovers(access, metadata);
  expect(unknown).toMatchObject({ success: false, status: 'blocked' });
  expect(unknown.message).not.toContain('private provider details');
  read.mockRejectedValueOnce(arn === cron
    ? new ResourceNotFoundException({ Message: 'gone', message: 'gone', $metadata: { httpStatusCode: 404 } })
    : new StateMachineDoesNotExist({ message: 'gone', $metadata: { httpStatusCode: 400 } }));
  expect(await removeLeftovers(access, metadata)).toMatchObject({ success: true });
});
