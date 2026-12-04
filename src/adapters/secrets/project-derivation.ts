import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { SqliteAdapter } from '../db/sqlite.adapter.js';
import { getSecretStore } from './secret-store.js';

export const managedSecretDomain = 'hypervibe.managed-secret.random-base64url-32-v1';
export const databasePasswordDomain = 'hypervibe.database-password.v1';
const hexKey = z.string().regex(/^[a-f0-9]{64}$/);
const savedDerivation = z.object({ seed: hexKey, legacy: z.record(hexKey, hexKey) }).strict();

/** Earlier versions saved project-specific derivation keys. Keep using those keys so an
 * upgrade preserves the app's generated credentials and subsequent rotation generations. */
export function deriveProjectSecret(domain: string, context: Record<string, string>): Buffer {
  const cipher = getSecretStore();
  const db = SqliteAdapter.currentDatabase();
  const lookup = domain === managedSecretDomain
    ? `SELECT d.encrypted FROM projects AS p
       JOIN project_owner_derivations AS d ON d.project_id = p.id AND d.project_name = p.name
       WHERE p.name = ?`
    : 'SELECT encrypted FROM project_owner_derivations WHERE project_id = ?';
  const row = db?.prepare(lookup).get(context.project) as { encrypted: string } | undefined;
  if (!row) return cipher.deriveSecret(domain, context);

  const project = savedDerivation.parse(JSON.parse(cipher.decrypt(row.encrypted)));
  const fields = Object.keys(context).sort().map(key => [key, context[key]]);
  const id = createHash('sha256').update(JSON.stringify([domain, fields])).digest('hex');
  const retained = project.legacy[id];
  if (retained) return Buffer.from(retained, 'hex');
  return createHmac('sha256', Buffer.from(project.seed, 'hex')).update(id).digest();
}
