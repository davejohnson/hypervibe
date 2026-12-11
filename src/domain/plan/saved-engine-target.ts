import type { ReportCloudTarget } from './plan-report.js';
import type { PlanAction } from './plan.types.js';

export const AWS_FINAL_SNAPSHOT_ACTION_ID = 'database-snapshot:final';
export const AWS_PREVIOUS_SNAPSHOT_ACTION_ID = 'database-snapshot:previous';
export const AWS_SNAPSHOT_DELETE_OPERATION = 'awsSnapshotDelete';

export function isAwsSnapshotActionId(id: string): boolean {
  return id === AWS_FINAL_SNAPSHOT_ACTION_ID || id === AWS_PREVIOUS_SNAPSHOT_ACTION_ID;
}

/** A snapshot belongs to the account that reviewed this exact, confirmed deletion. */
export function isReviewedAwsSnapshotDeletion(action: PlanAction, accountId: string): boolean {
  const { metadata, resource } = action;
  return isAwsSnapshotActionId(action.id) && action.type === 'destroy'
    && action.verified && action.dataBearing === true && action.requiresConfirm === true && !action.background
    && resource.provider === 'aws' && resource.kind === 'database' && resource.name.trim().length > 0
    && metadata?.operation === AWS_SNAPSHOT_DELETE_OPERATION && metadata.accountId === accountId
    && metadata.identifier === resource.name && Object.keys(metadata).length === 3;
}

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
