import { createHash, createHmac } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { SqliteAdapter } from '../db/sqlite.adapter.js';
import { getSecretStore, type SecretStore } from './secret-store.js';

export const managedSecretDomain = 'hypervibe.managed-secret.random-base64url-32-v1';
export const databasePasswordDomain = 'hypervibe.database-password.v1';
const hexKey = z.string().regex(/^[a-f0-9]{64}$/);
export const projectDerivationSchema = z.object({ seed: hexKey, legacy: z.record(hexKey, hexKey) }).strict();
type Derivation = z.infer<typeof projectDerivationSchema>;
type Context = Record<string,string>;
type Row = Record<string, string | number | null>;
type Cipher = Pick<SecretStore,'encrypt'|'decrypt'|'deriveSecret'>;

function keyId(domain: string, context: Context): string {
  return createHash('sha256').update(JSON.stringify([domain, Object.keys(context).sort().map(k => [k,context[k]])])).digest('hex');
}
function stored(db: Database.Database, column: 'project_name' | 'project_id', project: string, cipher: Cipher): Derivation | undefined {
  const row = db.prepare('SELECT encrypted FROM project_owner_derivations WHERE ' + column + '=?').get(project) as { encrypted: string } | undefined;
  return row && projectDerivationSchema.parse(JSON.parse(cipher.decrypt(row.encrypted)));
}

/** Existing installations retain their exact HMAC-derived credentials. Enrolled projects use scoped
 * material, so a replacement can generate future values without obtaining the original machine key. */
export function deriveProjectSecret(domain: string, context: Context): Buffer {
  const cipher = getSecretStore();
  const db = SqliteAdapter.currentDatabase();
  const column = domain === managedSecretDomain ? 'project_name' : 'project_id';
  const project = db && stored(db, column, context.project!, cipher);
  if (!project) return cipher.deriveSecret(domain, context);
  const id = keyId(domain, context);
  const retained = project.legacy[id];
  return retained ? Buffer.from(retained, 'hex') : createHmac('sha256', Buffer.from(project.seed, 'hex')).update(id).digest();
}

export function captureProjectDerivation(db: Database.Database, projectId: string, project: string, rows: Record<string, Row[]>, cipher: Cipher): Derivation {
  const existing = stored(db, 'project_id', projectId, cipher);
  if (existing) return existing;
  const seed = cipher.deriveSecret('hypervibe.owner-project.future-derivations.v1', {project:projectId}).toString('hex');
  const legacy: Record<string,string> = {};
  const retain = (domain: string, context: Context) => {
    const id = keyId(domain, context);
    legacy[id] ??= cipher.deriveSecret(domain, context).toString('hex');
  };
  for (const row of rows.project_specs!) {
    const spec = JSON.parse(String(row.document));
    type Slot = { ownership?: string; generation?: number; environments?: string[];
      credential?: { role: string; rotationGeneration?: number; database?: { environment: string; component: string } } };
    for (const [key, slot] of Object.entries((spec.secrets ?? {}) as Record<string,Slot>)) {
      if (slot.ownership === 'hypervibe') {
        for (const environment of (slot.credential ? ['credential-role'] : slot.environments ?? [])) {
          retain(managedSecretDomain, { project, environment, key: slot.credential?.role ?? key, generation: String(slot.generation ?? 1) });
        }
      }
      const descriptor = slot.credential;
      if (descriptor?.rotationGeneration && descriptor.database) {
        const env = rows.environments!.find(e => e.name === descriptor.database!.environment);
        const component = rows.components!.find(c => c.id === descriptor.database!.component && c.environment_id === env?.id);
        if (component && env) retain(databasePasswordDomain, { project:projectId, environment:String(env.id), component:String(component.id),
          role:descriptor.role, generation:String(descriptor.rotationGeneration) });
      }
    }
  }
  return {seed, legacy};
}

export function saveProjectDerivation(db: Database.Database, projectId: string, name: string, value: Derivation, cipher: Cipher): void {
  const prior = stored(db, 'project_id', projectId, cipher);
  if (prior) {
    if (JSON.stringify(prior) !== JSON.stringify(value)) throw new Error('The local project derivation material differs from the reviewed checkpoint.');
    return;
  }
  db.prepare('INSERT INTO project_owner_derivations(project_id, project_name, encrypted) VALUES(?, ?, ?)').run(
    projectId, name, cipher.encrypt(JSON.stringify(projectDerivationSchema.parse(value))));
}
