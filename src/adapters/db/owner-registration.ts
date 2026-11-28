import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ownerScopeSchema, ownerVaultSchema, type OwnerScope, type OwnerVault } from '../../domain/plan/owner-state.contract.js';

export const ownerLocator = z.object({ version: z.literal(1), scope: ownerScopeSchema, vault: ownerVaultSchema, nativeId: z.string().min(1).max(512) }).strict();
export type OwnerLocator = z.infer<typeof ownerLocator>;
export interface OwnerRegistration {
  project: string; projectId: string; scope: OwnerScope; vault: OwnerVault; nativeId: string;
  revision: string | null; digest: string | null; status: 'enrolling' | 'restoring' | 'active' | 'writing'; pendingProof: string | null;
}
export function registrations(db: Database.Database): OwnerRegistration[] {
  const rows = db.prepare('SELECT * FROM project_owner_journals').all() as Array<{
    project_name: string; project_id: string; locator: string; revision: string | null; checkpoint_digest: string | null;
    status: OwnerRegistration['status']; pending_proof: string | null;
  }>;
  return rows.map(row => {
    const parsed = ownerLocator.parse(JSON.parse(row.locator));
    if (parsed.scope.project !== row.project_name || !['enrolling', 'restoring', 'active', 'writing'].includes(row.status)) throw new Error('The local owner journal registration is unreadable.');
    return { project: row.project_name, projectId: row.project_id, ...parsed, revision: row.revision, digest: row.checkpoint_digest,
      status: row.status, pendingProof: row.pending_proof };
  });
}
export function reserveOwner(db: Database.Database, projectId: string, locator: OwnerLocator, status: 'enrolling' | 'restoring'): void {
  db.prepare('INSERT INTO project_owner_journals (project_name, project_id, locator, status) VALUES (?, ?, ?, ?)')
    .run(locator.scope.project, projectId, JSON.stringify(ownerLocator.parse(locator)), status);
}
export function reserveMutation(db: Database.Database, registration: OwnerRegistration, encryptedProof: string): void {
  const changed = db.prepare("UPDATE project_owner_journals SET status='writing', pending_proof=? WHERE project_id=? AND status='active' AND revision=?")
    .run(encryptedProof, registration.projectId, registration.revision);
  if (changed.changes !== 1) throw new Error('Another local command is working on this owner checkpoint.');
}
export function activatedOwner(db: Database.Database, projectId: string, revision: string, digest: string, previousStatus: OwnerRegistration['status']): void {
  const changed = db.prepare("UPDATE project_owner_journals SET status='active', revision=?, checkpoint_digest=?, pending_proof=NULL WHERE project_id=? AND status=?")
    .run(revision, digest, projectId, previousStatus);
  if (changed.changes !== 1) throw new Error('The local owner checkpoint changed before its revision was saved.');
}

export function reserveRefresh(db: Database.Database, before: OwnerRegistration): void {
  const result = db.prepare("UPDATE project_owner_journals SET status='restoring' WHERE project_id=? AND status=? AND revision IS ?")
    .run(before.projectId, before.status, before.revision);
  if (!result.changes) throw new Error('The local owner revision changed while preparing the restore.');
}
