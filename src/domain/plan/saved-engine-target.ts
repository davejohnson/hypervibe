import type { ReportCloudTarget } from './plan-report.js';

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function savedEngineTarget(engine: Record<string, unknown> | undefined): { target?: string; cloudTarget?: ReportCloudTarget } {
  const aws = engine?.aws as Record<string, unknown> | undefined;
  const azure = engine?.azure as Record<string, unknown> | undefined;
  const stateProvider = (engine?.state as { provider?: unknown } | undefined)?.provider;
  const gcpProject = engine?.gcpProjectId;
  const account = aws?.accountId ?? engine?.accountId;
  const subscription = azure?.subscriptionId ?? engine?.subscriptionId;
  const target = optionalString(gcpProject ?? aws?.accountId ?? azure?.subscriptionId ?? account ?? subscription);
  // Older plans sometimes stored only a bare target. Show it as text when the provider is ambiguous.
  const owners = [gcpProject != null, aws != null || account != null, azure != null || subscription != null].filter(Boolean);
  const conflictingLegacyId = [engine?.accountId, engine?.subscriptionId].some(id => id != null && id !== target);
  if (!target?.trim() || owners.length !== 1 || conflictingLegacyId) return { target };
  if (gcpProject && (stateProvider == null || stateProvider === 'gcp')) {
    return { target, cloudTarget: { provider: 'gcp', projectId: target } };
  }
  if (account && (stateProvider === 'aws' || (stateProvider == null && aws?.accountId))) {
    return { target, cloudTarget: { provider: 'aws', accountId: target,
      region: optionalString(aws?.region ?? engine?.region), partition: optionalString(aws?.partition) } };
  }
  if (subscription && (stateProvider === 'azure' || (stateProvider == null && azure?.subscriptionId))) {
    return { target, cloudTarget: { provider: 'azure', subscriptionId: target,
      resourceGroup: optionalString(azure?.resourceGroup ?? engine?.resourceGroup), tenantId: optionalString(azure?.tenantId) } };
  }
  return { target };
}
