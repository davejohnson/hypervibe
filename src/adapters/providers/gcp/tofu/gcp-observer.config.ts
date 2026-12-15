import { createHash } from 'node:crypto';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';

export const observerKey = (projectId: string, environment: string) =>
  'observer_' + createHash('sha256').update(JSON.stringify([projectId, environment])).digest('hex').slice(0, 16);

// Google soft-deletes WIF pools and providers. Disable any legacy observer identity cleanly during upgrade or removal.
export function disableGcpObserverConfiguration(previous: EngineConfiguration, key: string): EngineConfiguration {
  const config = structuredClone(previous);
  const owned = config.files[key.replaceAll('_', '-') + '.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> } | undefined;
  if (owned && !owned.resource.google_service_account?.[key]) throw new Error('The saved Google observer setup has no matching owned identity.');
  for (const [type, entries] of Object.entries(owned?.resource ?? {})) {
    if (['google_iam_workload_identity_pool_provider', 'google_iam_workload_identity_pool', 'google_service_account'].includes(type)) {
      entries[key]!.disabled = true;
    } else if (type === 'google_project_iam_custom_role') continue;
    else if (['google_project_iam_member', 'google_service_account_iam_member', 'google_cloud_run_v2_job_iam_member'].includes(type)) {
      for (const label of Object.keys(entries)) delete config.resources[type + '.' + label];
      delete owned!.resource[type];
    } else throw new Error('The saved observer includes an unknown resource. Preserve its setup.');
  }
  const dashboardFile = `observer-dashboard-${key.replaceAll('_', '-')}.tf.json`;
  const dashboard = config.files[dashboardFile] as { resource: Record<string, Record<string, unknown>> } | undefined;
  for (const [type, entries] of Object.entries(dashboard?.resource ?? {})) {
    if (!['google_monitoring_alert_policy', 'google_monitoring_dashboard', 'google_monitoring_notification_channel'].includes(type)) throw new Error('The saved observer dashboard includes an unknown resource.');
    for (const label of Object.keys(entries)) delete config.resources[type + '.' + label];
  }
  delete config.files[dashboardFile];
  return config;
}

// Project-setup saves its desired manifest before native apply. Keep the mappings for removed, previously owned
// resources so a partial removal can be reviewed and retried against the remaining Google state.
export function retainObserverRemovals(config: EngineConfiguration, previous: EngineConfiguration | undefined, key: string, alsoOwned: string[] = []): string[] {
  if (!previous) return [];
  const declared = new Set(Object.values(config.files).flatMap(document => {
    const resources = (document as { resource?: Record<string, Record<string, unknown>> }).resource ?? {};
    return Object.entries(resources).flatMap(([type, labels]) => Object.keys(labels).map(label => type + '.' + label));
  }));
  if (!/^observer_[0-9a-f]{16}$/.test(key)) throw new Error('Invalid Google observer owner.');
  const ownAddress = new RegExp('^(?:(?:google_service_account_iam_member|google_project_iam_member|google_monitoring_dashboard)\\.' + key
    + '|(?:google_cloud_run_v2_job_iam_member|google_monitoring_alert_policy|google_monitoring_notification_channel)\\.' + key + '_[0-9a-f]{16})$');
  const removed = Object.keys(previous.resources).filter(address => !declared.has(address));
  for (const address of removed) {
    if (!ownAddress.test(address) && !alsoOwned.includes(address)) {
      throw new Error('An unrecognized resource would be removed from Google observer setup. Preserve the existing state.');
    }
    config.resources[address] = previous.resources[address]!;
  }
  return removed.sort();
}
