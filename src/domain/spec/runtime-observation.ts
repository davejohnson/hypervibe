import type { ProjectSpec } from './spec.schema.js';

export interface MonitoredGcpService {
  serviceId: string;
  workloadKind: 'web' | 'worker' | 'cron';
  region: string;
}

/** Native cloud alarms and a dashboard exist for an environment that enables alarms. */
export function monitorsEnvironment(environment: { alarms?: boolean } | undefined): boolean {
  return Boolean(environment?.alarms);
}

/** Offer delivery even on projects created before automatic monitoring. Never infer consent from billing or sign-in. */
export function incidentEmailSuggestions(spec: ProjectSpec, environment?: string): string[] {
  const names = Object.entries(spec.environments).filter(([name, env]) =>
    (!environment || environment === name) && env.hosting.provider === 'cloudrun'
    && env.alarms !== false && env.alarmEmail === undefined && (env.alarms || spec.projectCare?.alarms !== false)
    && (Object.keys(env.services).length || env.database || env.cache || Object.keys(env.storage ?? {}).length || Object.keys(env.queues ?? {}).length))
    .map(([name]) => name);
  if (!names.length) return [];
  return [incidentEmailOffer(spec.project, names.join(', '))];
}

export function incidentEmailOffer(project: string, environments: string): string {
  return `${project} (${environments}) — Would you like incident emails when problems start and end? `
    + 'HTTP alerts start at three server errors per service in five minutes. Google may charge for monitoring. '
    + 'Choose a team inbox that can appear in the repository, or keep current settings. Delivery starts only after approval.';
}
