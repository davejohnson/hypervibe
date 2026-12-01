import { expect, it } from 'vitest';
import { awsAlarmNames, readAwsAlarms } from '../aws-alarms.js';
import type { AwsEngineInput } from '../tofu/aws-engine.config.js';
import { addAwsMonitoring } from '../tofu/aws-monitoring.config.js';
import { alarmReport } from '../../../../domain/services/alarm-report.js';
import { projectSpecSchema } from '../../../../domain/spec/spec.schema.js';

const prefix = 'hv-app-live';
const environment = projectSpecSchema.parse({ version: 1, project: 'app', environments: { live: { hosting: { provider: 'aws', engine: 'opentofu' }, alarms: true,
  services: { web: { workloadKind: 'web', startCommand: 'node web.js' }, nightly: { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 3 * * *', public: false } },
  database: { provider: 'rds', engine: 'postgres' }, storage: { files: { provider: 's3', type: 'bucket', region: 'us-west-2', injectInto: ['web'] } } } } }).environments.live!;

it('expects exactly the alarms the configuration creates', () => {
  const image = '111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-live:tag';
  const input = { accountId: '111122223333', region: 'us-west-2', prefix, environmentId: '8193f7f7-48b4-4e0f-81f1-84593b1aded3', nativeMonitoring: true, parameterPath: '/hypervibe/x/', secretKeys: [],
    services: [{ logicalName: 'web', resourceName: prefix + '-web', initialImageUri: image, public: true, env: {} }],
    jobs: [{ logicalName: 'nightly', resourceName: prefix + '-nightly', initialImageUri: image, env: {}, schedule: '0 3 * * *', timeZone: 'UTC' }],
    storage: [{ name: 'files', bucket: prefix + '-files-111122223333' }],
    database: { clusterArn: 'arn:aws:rds:us-west-2:111122223333:cluster:hv-app-shared-postgres', name: 'app_live' } } as unknown as AwsEngineInput;
  const files: Record<string, unknown> = {};
  addAwsMonitoring(input, files as never, {});
  const monitoring = files['runtime-monitoring.tf.json'] as { resource: { aws_cloudwatch_metric_alarm: Record<string, { alarm_name: string }> } };
  const created = Object.values(monitoring.resource.aws_cloudwatch_metric_alarm).map(alarm => alarm.alarm_name).sort();
  expect(awsAlarmNames(prefix, environment, { dedicated: false }).sort()).toEqual(created);
});

it('reports what AWS says about each alarm, firing first', async () => {
  const names = awsAlarmNames(prefix, environment, { dedicated: false });
  const send = async () => ({ MetricAlarms: [
    { AlarmName: prefix + '-application-errors', StateValue: 'OK' }, { AlarmName: prefix + '-files-s3-errors', StateValue: 'INSUFFICIENT_DATA' },
    { AlarmName: prefix + '-failed-jobs', StateValue: 'ALARM', StateUpdatedTimestamp: new Date('2026-12-01T10:00:00Z'), AlarmDescription: 'Inspect stopped tasks.' },
    { AlarmName: prefix + '-shared-db-capacity', StateValue: 'OK' }, { AlarmName: 'someone-elses-alarm', StateValue: 'ALARM' }] });
  const report = alarmReport(names, await readAwsAlarms({ region: 'us-west-2', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } }, names, undefined, { send } as never));
  expect(report).toMatchObject({ state: 'reported', firing: 1 });
  expect(report.state === 'reported' && report.alarms).toEqual([
    { name: prefix + '-failed-jobs', state: 'firing', since: '2026-12-01T10:00:00.000Z', about: 'Inspect stopped tasks.' },
    { name: prefix + '-application-errors', state: 'ok' }, { name: prefix + '-files-s3-errors', state: 'no-data' }, { name: prefix + '-shared-db-capacity', state: 'ok' }]);
});

it('never reports quiet when an expected alarm is missing', () => {
  expect(alarmReport(['a', 'b'], [])).toMatchObject({ state: 'unknown', reason: expect.stringContaining('none of this environment\'s alarms yet') });
  expect(alarmReport(['a', 'b'], [{ name: 'a', state: 'ok' }])).toMatchObject({ state: 'unknown', reason: expect.stringContaining('did not return the alarm b') });
});
