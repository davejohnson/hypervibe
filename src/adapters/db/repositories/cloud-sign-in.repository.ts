import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import type { LoginProvider } from '../../../lib/operator-login.js';
import { getDb } from '../sqlite.adapter.js';

const row = z.object({
  id: z.string(), version: z.number().int(),
  status: z.enum(['active', 'needs_person']), session_encrypted: z.string().nullable(),
}).transform(saved => ({ id: saved.id, version: saved.version, status: saved.status, sessionEncrypted: saved.session_encrypted }));

export type CloudSignInRow = z.infer<typeof row>;

/** The account's own ID never sits beside its credentials in readable form. */
const hash = (provider: LoginProvider, identity: string) =>
  createHash('sha256').update(JSON.stringify([provider, identity])).digest('hex');

export class CloudSignInRepository {
  find(provider: LoginProvider, identity: string): CloudSignInRow | null {
    const found = getDb().prepare('SELECT id, version, status, session_encrypted FROM cloud_sign_ins WHERE provider = ? AND identity_hash = ?')
      .get(provider, hash(provider, identity));
    return found ? row.parse(found) : null;
  }

  /** A completed browser sign-in is the newest truth for its account, whatever was saved before. */
  save(provider: LoginProvider, identity: string, sessionEncrypted: string): void {
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO cloud_sign_ins (id, provider, identity_hash, session_encrypted, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT (provider, identity_hash) DO UPDATE SET
        session_encrypted = excluded.session_encrypted, status = 'active', version = version + 1, updated_at = excluded.updated_at`)
      .run(randomUUID(), provider, hash(provider, identity), sessionEncrypted, now, now);
  }

  /** Writes only when nobody else has written since `version` was read. A null session records that the cloud refused renewal. */
  replaceIfUnchanged(id: string, version: number, sessionEncrypted: string | null): boolean {
    return getDb().prepare(`UPDATE cloud_sign_ins SET session_encrypted = ?, status = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND version = ?`)
      .run(sessionEncrypted, sessionEncrypted === null ? 'needs_person' : 'active', new Date().toISOString(), id, version).changes === 1;
  }

  /** Deletes sign-ins for accounts no project points at any more. */
  removeExcept(provider: LoginProvider, identities: string[]): void {
    const keep = new Set(identities.map(identity => hash(provider, identity)));
    const db = getDb();
    const rows = z.array(z.object({ id: z.string(), identity_hash: z.string() }))
      .parse(db.prepare('SELECT id, identity_hash FROM cloud_sign_ins WHERE provider = ?').all(provider));
    for (const saved of rows) if (!keep.has(saved.identity_hash)) db.prepare('DELETE FROM cloud_sign_ins WHERE id = ?').run(saved.id);
  }

  remove(provider: LoginProvider, identity: string): boolean {
    return getDb().prepare('DELETE FROM cloud_sign_ins WHERE provider = ? AND identity_hash = ?')
      .run(provider, hash(provider, identity)).changes === 1;
  }
}
