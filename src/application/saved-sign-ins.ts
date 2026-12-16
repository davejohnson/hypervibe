import { z } from 'zod';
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
  /** The account a session belongs to, in the form a project records its choice. */
  identity: (session: TSession) => string;
  /** A new session from the saved one, or 'refused' when the cloud will not renew it. Throws when the cloud could not be reached. */
  renew: (session: TSession) => Promise<TSession | 'refused'>;
}

export function saveSignIn(provider: LoginProvider, identity: string, session: { expiresAt: string }): void {
  repository.save(provider, identity, getSecretStore().encryptObject(session));
}

export function removeSignIn(provider: LoginProvider, identity: string): boolean {
  return repository.remove(provider, identity);
}

/** Drops saved sign-ins that no project uses, after an account switch or a deleted project. */
export function keepOnlySignIns(provider: LoginProvider, identities: string[]): void {
  repository.removeExcept(provider, identities);
}

/** False once the person signed out anywhere on this computer, or the cloud refused renewal. */
export function signInIsSaved(provider: LoginProvider, identity: string): boolean {
  return repository.find(provider, identity)?.status === 'active';
}

/**
 * The name to show for a saved sign-in, or undefined when the person must sign in. Reads only:
 * a session past its expiry still counts, because the next command renews it quietly.
 */
export function savedSignInName(provider: LoginProvider, identity: string): string | undefined {
  const row = repository.find(provider, identity);
  if (!row || row.sessionEncrypted === null) return undefined;
  let stored: unknown;
  try { stored = getSecretStore().decryptObject(row.sessionEncrypted); } catch { return undefined; }
  const names = z.object({ email: z.string().optional(), username: z.string().optional(), identityArn: z.string().optional() }).safeParse(stored);
  if (!names.success) return undefined;
  return names.data.email || names.data.username || (names.data.identityArn && awsName(names.data.identityArn)) || undefined;
}

/** arn:aws:iam::123456789012:user/alice reads as "user/alice · 123456789012". */
export const awsName = (arn: string) => `${arn.split(':').slice(5).join(':')} · ${arn.split(':')[4]}`;

function read<TSession extends { expiresAt: string }>(provider: LoginProvider, identity: string, cloud: SavedSignInCloud<TSession>) {
  const row = repository.find(provider, identity);
  if (!row || row.sessionEncrypted === null) return undefined;
  // A record written by another version or under another key is the same as none: the person signs in again.
  let stored: unknown;
  try { stored = getSecretStore().decryptObject(row.sessionEncrypted); } catch { return undefined; }
  const session = cloud.schema.safeParse(stored);
  // The record must hold the account it is filed under, whatever put it there.
  return session.success && cloud.identity(session.data) === identity ? { row, session: session.data } : undefined;
}

const usable = (session: { expiresAt: string }, marginMs: number) => Date.parse(session.expiresAt) - Date.now() > marginMs;

/** The saved session for this account, renewed if it is close to expiry. Undefined when the person must sign in. */
export async function savedSession<TSession extends { expiresAt: string }>(
  provider: LoginProvider, identity: string, cloud: SavedSignInCloud<TSession>, marginMs: number,
): Promise<TSession | undefined> {
  // A second round only when a claim turned out to be free or abandoned after waiting on it.
  for (let round = 0; round < 2; round++) {
    const saved = read(provider, identity, cloud);
    if (!saved) return undefined;
    if (usable(saved.session, marginMs)) return saved.session;
    const { id, version } = saved.row;
    if (repository.claimRenewal(id, version, new Date(Date.now() - CLAIM_MS).toISOString())) {
      let renewed: TSession | 'refused';
      try { renewed = await cloud.renew(saved.session); } catch (error) {
        repository.releaseRenewal(id, version + 1);
        throw error;
      }
      const written = repository.replaceIfUnchanged(id, version + 1, renewed === 'refused' ? null : getSecretStore().encryptObject(renewed));
      if (written) return renewed === 'refused' ? undefined : renewed;
      // A sign-out or a fresh browser sign-in happened meanwhile and stands; this renewal is dropped.
      const latest = read(provider, identity, cloud);
      return latest && usable(latest.session, marginMs) ? latest.session : undefined;
    }
    // Another caller is renewing. Its answer is the only one the cloud will give, so wait for it.
    for (let step = 0; step < CLAIM_MS / WAIT_MS; step++) {
      await new Promise(done => setTimeout(done, WAIT_MS));
      const now = read(provider, identity, cloud);
      if (!now) return undefined;
      if (usable(now.session, marginMs)) return now.session;
      if (!now.row.renewalClaimedAt || Date.parse(now.row.renewalClaimedAt) < Date.now() - CLAIM_MS) break;
    }
  }
  return undefined;
}

/** Longer than any cloud's renewal call may take, so a live claim is never taken over. */
const CLAIM_MS = 30_000;
const WAIT_MS = 100;
