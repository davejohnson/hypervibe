import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import type { EnvironmentSpec } from '../../../domain/spec/spec.schema.js';
import type { AlarmReading } from '../../../domain/services/alarm-report.js';

/** The alarms the AWS engine creates for an environment, by the names it gives them (see aws-monitoring.config.ts). */
export function awsAlarmNames(prefix: string, environment: EnvironmentSpec, database?: { dedicated: boolean }): string[] {
  const services = Object.values(environment.services);
  return [
    ...(services.length ? [`${prefix}-application-errors`] : []),
    ...(services.some(service => service.workloadKind === 'cron') ? [`${prefix}-failed-jobs`] : []),
    ...Object.keys(environment.storage ?? {}).sort().map(name => `${prefix}-${name}-s3-errors`),
    ...(environment.database && database ? [prefix + (database.dedicated ? '-db-capacity' : '-shared-db-capacity')] : []),
  ];
}

const STATES = { ALARM: 'firing', OK: 'ok', INSUFFICIENT_DATA: 'no-data' } as const;

/** Reads exactly the named alarms. A name AWS does not return is left out for the caller to report as missing. */
export async function readAwsAlarms(target: { region: string; credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } },
  names: string[], signal?: AbortSignal, client: Pick<CloudWatchClient, 'send'> = new CloudWatchClient({ region: target.region, credentials: target.credentials, maxAttempts: 2 })): Promise<AlarmReading[]> {
  const read: AlarmReading[] = [];
  for (let i = 0; i < names.length; i += 100) {
    const page = await client.send(new DescribeAlarmsCommand({ AlarmNames: names.slice(i, i + 100), AlarmTypes: ['MetricAlarm'] }), { abortSignal: signal });
    for (const alarm of page.MetricAlarms ?? []) {
      const state = STATES[alarm.StateValue as keyof typeof STATES];
      if (!alarm.AlarmName || !names.includes(alarm.AlarmName) || !state) continue;
      read.push({ name: alarm.AlarmName, state, ...(alarm.StateUpdatedTimestamp ? { since: alarm.StateUpdatedTimestamp.toISOString() } : {}),
        ...(alarm.AlarmDescription ? { about: alarm.AlarmDescription } : {}) });
    }
  }
  return read;
}
