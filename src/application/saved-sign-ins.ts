import type { z } from 'zod';
import { CloudSignInRepository } from '../adapters/db/repositories/cloud-sign-in.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import type { LoginProvider } from '../lib/operator-login.js';

/**
 * Cloud sign-ins shared by every Hypervibe process on this computer, so a
 * sign-in outlives the process that made it. A record is `active` (usable or
 * renewable) or `needs_person` (the cloud refused renewal); signing out deletes
 * it. Renewal never changes whose record it is: the cloud issues the new
 * credential for the same account.
 */
const repository = new CloudSignInRepository();

export interface SavedSignInCloud<TSession extends { expiresAt: string }> {
  schema: z.ZodType<TSession>;
  /** A new session from the saved one, or 'refused' when the cloud will not renew it. Throws when the cloud could not be reached. */
  renew: (session: TSession) => Promise<TSession | 'refused'>;
}

export function saveSignIn(provider: LoginProvider, identity: string, session: { expiresAt: string }): void {
  repository.save(provider, identity, getSecretStore().encryptObject(session));
}

export function removeSignIn(provider: LoginProvider, identity: string): boolean {
  return repository.remove(provider, identity);
}

function read<TSession extends { expiresAt: string }>(provider: LoginProvider, identity: string, schema: z.ZodType<TSession>) {
  const row = repository.find(provider, identity);
  if (!row || row.sessionEncrypted === null) return undefined;
  // A record written by another version or under another key is the same as none: the person signs in again.
  let stored: unknown;
  try { stored = getSecretStore().decryptObject(row.sessionEncrypted); } catch { return undefined; }
  const session = schema.safeParse(stored);
  return session.success ? { row, session: session.data } : undefined;
}

const usable = (session: { expiresAt: string }, marginMs: number) => Date.parse(session.expiresAt) - Date.now() > marginMs;

/** The saved session for this account, renewed if it is close to expiry. Undefined when the person must sign in. */
export async function savedSession<TSession extends { expiresAt: string }>(
  provider: LoginProvider, identity: string, cloud: SavedSignInCloud<TSession>, marginMs: number,
): Promise<TSession | undefined> {
  const saved = read(provider, identity, cloud.schema);
  if (!saved) return undefined;
  if (usable(saved.session, marginMs)) return saved.session;
  const renewed = await cloud.renew(saved.session);
  // Another process may have renewed or signed in meanwhile. Its record is newer than what this renewal started from, so it stands.
  const written = repository.replaceIfUnchanged(saved.row.id, saved.row.version,
    renewed === 'refused' ? null : getSecretStore().encryptObject(renewed));
  if (written) return renewed === 'refused' ? undefined : renewed;
  const latest = read(provider, identity, cloud.schema);
  if (latest && usable(latest.session, marginMs)) return latest.session;
  return renewed === 'refused' ? undefined : renewed;
}
