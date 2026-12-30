import { describe, expect, it } from 'vitest';
import { planRunDocumentSchema } from '../converge.executor.js';
import { databaseImportAction } from '../database-import.contract.js';

const action = databaseImportAction({
  operation: 'postgresArchiveImport', projectId: 'project', environmentId: 'environment', environmentName: 'production',
  cloudProject: 'example-prod', region: 'us-west1', instance: 'example-sql', createdAt: '2026-04-01T12:00:00Z',
  database: 'app', oid: '16384', version: 18, fileName: 'historical.dump', bytes: 1200, sha256: 'a'.repeat(64),
});
const plan = { kind: 'hv_plan', scope: 'database-import', specRevision: 1, environmentName: 'production',
  observedFingerprint: null, actions: [action], reviewConfirmActions: [action.id], postgresArchiveEncrypted: 'sealed' };

describe('initial database import authority', () => {
  it('retains older plans and permits only the isolated reviewed import', () => {
    expect(planRunDocumentSchema.safeParse({ kind: 'hv_plan', scope: 'full', specRevision: 1,
      observedFingerprint: null, environmentName: 'production', actions: [] }).success).toBe(true);
    expect(planRunDocumentSchema.safeParse(plan).success).toBe(true);
    for (const changed of [{ scope: 'full' }, { environmentName: 'other' }, { actions: [action, action] },
      { reviewConfirmActions: [] }, { reviewConfirmActions: ['*'] }, { postgresArchiveEncrypted: undefined },
      { overrides: {} }, { actions: [{ ...action, reason: 'Check a database' }] },
      { actions: [{ ...action, requiresConfirm: false }] }]) {
      expect(planRunDocumentSchema.safeParse({ ...plan, ...changed }).success).toBe(false);
    }
  });
  it.each(['sha256', 'environmentId', 'cloudProject', 'createdAt', 'oid', 'projectId', 'instance'])('binds %s to consent', field => {
    const metadata = { ...action.metadata, [field]: field === 'sha256' ? 'b'.repeat(64) : '123456' };
    expect(planRunDocumentSchema.safeParse({ ...plan, actions: [{ ...action, metadata }] }).success).toBe(false);
  });
});
