import { isDeepStrictEqual } from 'node:util';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { bootstrapProjectAddress, configuredBootstrapProject, selectedProjectBilling, type ObservedLinkedProject } from './project-state-recovery.js';

export interface ProjectRenameReview extends ObservedLinkedProject {
  before: string;
  after: string;
}

/** Preserve the exact installed bootstrap contribution, including its resources, region and ownership labels. */
export function withGcpProjectDisplayName(retained: EngineConfiguration, projectId: string, payer: string, displayName: string): EngineConfiguration | undefined {
  const account = selectedProjectBilling(retained, projectId);
  if (!account || payer !== 'billingAccounts/' + account) return;
  const configuration = structuredClone(retained);
  configuredBootstrapProject(configuration).name = displayName;
  return configuration;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hasUnknown(value: unknown): boolean {
  if (value === undefined || value === false) return false;
  return value === null || typeof value !== 'object' || Object.values(value).some(hasUnknown);
}

/** A rename may update only the name on the one observed, protected, billed project. */
export function verifyProjectRenamePlan(document: unknown, review: ProjectRenameReview): boolean {
  const rows = record(document).resource_changes;
  if (!Array.isArray(rows)) return false;
  let found = false;
  for (const value of rows) {
    const row = record(value);
    const change = record(row.change);
    if (change.importing || row.previous_address || 'deposed' in row || 'deposed_key' in row) return false;
    if (row.address !== bootstrapProjectAddress) {
      if (!isDeepStrictEqual(change.actions, ['no-op'])) return false;
      continue;
    }
    const before = record(change.before);
    if (found || row.mode !== 'managed' || row.type !== 'google_project' || row.name !== 'hypervibe' || 'index' in row ||
        row.provider_name !== 'registry.opentofu.org/hashicorp/google' || before.id !== 'projects/' + review.projectId ||
        before.project_id !== review.projectId || before.number !== review.projectNumber || before.deletion_policy !== 'PREVENT' ||
        'billingAccounts/' + before.billing_account !== review.billingAccountName || before.name !== review.before ||
        !isDeepStrictEqual(change.actions, [review.before === review.after ? 'no-op' : 'update']) ||
        hasUnknown(change.after_unknown) || !isDeepStrictEqual(change.after, { ...before, name: review.after })) return false;
    found = true;
  }
  return found;
}
