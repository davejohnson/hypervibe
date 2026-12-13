import type { ReportCloudTarget } from './plan-report.js';

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const present = (value: unknown) => typeof value === 'string' && value.trim().length > 0;

/** Older accounts remain readable even when the native location needed for apply is missing. */
export function savedEngineTarget(engine: Record<string, unknown> | undefined): {
  target?: string; cloudTarget?: ReportCloudTarget; complete: boolean;
} {
  if (!engine || engine.projectManagement) return { complete: false };
  const aws = engine.aws as Record<string, unknown> | undefined;
  const azure = engine.azure as Record<string, unknown> | undefined;
  const stateProvider = (engine.state as { provider?: unknown } | undefined)?.provider;
  const gcpProject = engine.gcpProjectId;
  const account = aws?.accountId ?? engine.accountId;
  const subscription = azure?.subscriptionId ?? engine.subscriptionId;
  const target = optionalString(gcpProject ?? aws?.accountId ?? azure?.subscriptionId ?? account ?? subscription);
  // Older plans sometimes stored only a bare target. Show it as text when the provider is ambiguous.
  const providersWithTargets = [gcpProject, aws ?? account, azure ?? subscription].filter(id => id != null);
  const conflictingLegacyId = [engine.accountId, engine.subscriptionId].some(id => id != null && id !== target);
  if (!target?.trim() || providersWithTargets.length !== 1 || conflictingLegacyId) return { target, complete: false };
  if (gcpProject && (stateProvider == null || stateProvider === 'gcp')) {
    return { target, complete: present(engine.region), cloudTarget: { provider: 'gcp', projectId: target } };
  }
  if (account && (stateProvider === 'aws' || (stateProvider == null && aws?.accountId))) {
    return { target, complete: aws?.accountId === target && present(aws.region) && present(aws.prefix),
      cloudTarget: { provider: 'aws', accountId: target,
        region: optionalString(aws?.region ?? engine.region), partition: optionalString(aws?.partition) } };
  }
  if (subscription && (stateProvider === 'azure' || (stateProvider == null && azure?.subscriptionId))) {
    return { target, complete: azure?.subscriptionId === target && present(azure.resourceGroup) && present(azure.prefix),
      cloudTarget: { provider: 'azure', subscriptionId: target,
        resourceGroup: optionalString(azure?.resourceGroup ?? engine.resourceGroup), tenantId: optionalString(azure?.tenantId) } };
  }
  return { target, complete: false };
}
