/** One cloud alarm as hv_status reports it. `no-data` is the cloud saying it cannot tell yet, which is not `ok`. */
export interface AlarmReading { name: string; state: 'firing' | 'ok' | 'no-data'; since?: string; about?: string }

/**
 * The alarms of one environment, read from the cloud when asked. `off` means the environment has not asked for
 * alarms. `unknown` means it has and the cloud could not be read, or has not created them yet; it never means quiet.
 */
export type AlarmReport =
  | { state: 'reported'; checkedAt: string; firing: number; alarms: AlarmReading[] }
  | { state: 'off' | 'unknown'; checkedAt: string; reason: string };

export const alarmsOff = (): AlarmReport => ({ state: 'off', checkedAt: new Date().toISOString(),
  reason: 'Alarms are not turned on for this environment. Set "alarms": true on it, then plan and apply, to create them.' });
export const unknownAlarms = (reason: string): AlarmReport => ({ state: 'unknown', checkedAt: new Date().toISOString(), reason });

/** Every expected alarm must be accounted for: one the cloud does not return is not a quiet alarm. */
export function alarmReport(expected: string[], read: AlarmReading[]): AlarmReport {
  const found = new Map(read.map(alarm => [alarm.name, alarm]));
  const missing = expected.filter(name => !found.has(name));
  if (!read.length) return unknownAlarms('The cloud has none of this environment\'s alarms yet. Run hv_plan and hv_apply to create them.');
  if (missing.length) return unknownAlarms(`The cloud did not return ${missing.length === 1 ? 'the alarm' : 'the alarms'} ${missing.join(', ')}. Run hv_plan to see whether ${missing.length === 1 ? 'it needs' : 'they need'} to be created.`);
  const alarms = expected.map(name => found.get(name)!).sort((a, b) => Number(b.state === 'firing') - Number(a.state === 'firing') || a.name.localeCompare(b.name));
  return { state: 'reported', checkedAt: new Date().toISOString(), firing: alarms.filter(alarm => alarm.state === 'firing').length, alarms };
}
