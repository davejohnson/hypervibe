export interface MonitoredGcpService {
  serviceId: string;
  workloadKind: 'web' | 'worker' | 'cron';
  region: string;
}

/** Native cloud alarms and a dashboard exist for an environment that enables alarms. */
export function monitorsEnvironment(environment: { alarms?: boolean } | undefined): boolean {
  return Boolean(environment?.alarms);
}
