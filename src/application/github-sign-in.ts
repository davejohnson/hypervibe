import fs from 'node:fs';
import path from 'node:path';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { getDataDir, PRIVATE_FILE_MODE } from '../adapters/storage/paths.js';
import {
  exchangeGitHubDeviceCode, gitHubRepositoryReachable, GITHUB_APP_INSTALL_URL, readGitHubAppReach, renewGitHubAccess, requestGitHubDeviceCode,
  type GitHubAccess, type GitHubAccessAnswer, type GitHubAppReach, type GitHubDeviceCode,
} from '../adapters/providers/github/github-app-auth.js';
import type { Connection } from '../domain/entities/connection.entity.js';
import { launchBrowserPage, openInBrowser } from './local-paste-page.js';

/**
 * Connecting GitHub by signing in through the browser, and keeping that access renewed.
 *
 * Sign-in states. A pending code is kept encrypted in the data directory, so a later command (a second CLI run)
 * continues the same sign-in instead of starting over:
 *   none -> waiting (a code was issued)        connect, when nothing is saved
 *   waiting -> none + saved connection         GitHub granted access
 *   waiting -> none                            the code ran out or the person declined; the next connect issues a new code
 * There is one saved sign-in per computer, stored as the unscoped GitHub connection, so every project uses it.
 *
 * Renewal states: due -> renewing (lock held; GitHub cancels the old renewal token as it answers) -> stored.
 * What must stay true: once GitHub has answered, its new access and renewal token reach the saved row, even when
 * another write changed that row meanwhile (a package key being added). Renewal replaces only the access fields of
 * the sign-in it renewed; a row that now holds a different sign-in or a pasted key is left alone. Only the holder
 * of the renewal lock may call GitHub. A renewal token GitHub rejects marks the connection failed, which asks the
 * person to sign in again.
 */
export interface GitHubSignInCredentials {
  apiToken: string;
  login: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  /** GitHub's number for the account. Absent on a sign-in saved before it was recorded. */
  userId?: number;
  /** Pasted separately, only for a host that pulls the app's private image (Railway). */
  packageReadToken?: string;
}

export type GitHubRepositoryAccess =
  | { state: 'ready'; repository: string }
  /** Signed in, but the person has not let Hypervibe into this repository yet. */
  | { state: 'choose'; repository: string; chooseUrl: string }
  | { state: 'unknown'; repository: string };

export type GitHubConnectResult =
  | { status: 'waiting'; userCode: string; verificationUrl: string; expiresAt: string }
  | { status: 'connected'; login: string; accounts: string[]; repositoryAccess?: GitHubRepositoryAccess; chooseUrl: string }
  | { status: 'failed'; message: string };

export interface GitHubSignInDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  openBrowser: (url: string) => void;
  requestCode: (now: Date) => Promise<GitHubDeviceCode | undefined>;
  exchange: (deviceCode: string, now: Date) => Promise<GitHubAccessAnswer>;
  renew: (refreshToken: string, now: Date) => Promise<GitHubAccessAnswer>;
  reach: (accessToken: string) => Promise<GitHubAppReach | undefined>;
  reachable: (accessToken: string, repository: string) => Promise<boolean | undefined>;
}

const defaults: GitHubSignInDeps = {
  now: () => new Date(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  openBrowser: openInBrowser,
  requestCode: now => requestGitHubDeviceCode(now),
  exchange: (deviceCode, now) => exchangeGitHubDeviceCode(deviceCode, now),
  renew: (refreshToken, now) => renewGitHubAccess(refreshToken, now),
  reach: accessToken => readGitHubAppReach(accessToken),
  reachable: (accessToken, repository) => gitHubRepositoryReachable(accessToken, repository),
};

type PendingSignIn = GitHubDeviceCode & { nextCheckAt: number };

const pendingFile = () => path.join(getDataDir(), 'github-sign-in.pending');

/** The device code can be exchanged for access, so it is only ever written encrypted. */
function readPending(): PendingSignIn | undefined {
  try {
    const pending = getSecretStore().decryptObject<Partial<PendingSignIn>>(fs.readFileSync(pendingFile(), 'utf8'));
    if (typeof pending.deviceCode === 'string' && typeof pending.userCode === 'string' && typeof pending.verificationUrl === 'string'
      && typeof pending.expiresAt === 'string' && typeof pending.intervalSeconds === 'number' && typeof pending.nextCheckAt === 'number') {
      return pending as PendingSignIn;
    }
  } catch { /* Missing or unreadable: there is no sign-in to continue. */ }
  return undefined;
}

function writePending(pending: PendingSignIn): void {
  const file = pendingFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, getSecretStore().encryptObject(pending), { mode: PRIVATE_FILE_MODE });
  fs.renameSync(temporary, file);
}

function clearPending(): void {
  try { fs.unlinkSync(pendingFile()); } catch { /* Already gone. */ }
}

/** Forgets a sign-in that is waiting for approval. */
export function resetGitHubSignIn(): void { clearPending(); }

/** The saved browser sign-in, if the unscoped GitHub connection is one. Older pasted keys have no renewal token. */
export function savedGitHubSignIn(): { connection: Connection; credentials: GitHubSignInCredentials } | undefined {
  const connection = new ConnectionRepository().findByProviderAndScope('github', null);
  if (!connection) return undefined;
  let credentials: Partial<GitHubSignInCredentials>;
  try { credentials = getSecretStore().decryptObject<Partial<GitHubSignInCredentials>>(connection.credentialsEncrypted); }
  catch { return undefined; }
  if (typeof credentials.apiToken !== 'string' || typeof credentials.refreshToken !== 'string' || typeof credentials.login !== 'string'
    || typeof credentials.accessExpiresAt !== 'string' || typeof credentials.refreshExpiresAt !== 'string') return undefined;
  return { connection, credentials: credentials as GitHubSignInCredentials };
}

const encrypt = (credentials: GitHubSignInCredentials): string => getSecretStore().encryptObject(credentials);

const accessFields = (access: GitHubAccess) => ({ apiToken: access.accessToken, refreshToken: access.refreshToken,
  accessExpiresAt: access.accessExpiresAt, refreshExpiresAt: access.refreshExpiresAt });

/**
 * The read:packages key Railway needs is pasted separately onto this connection. A new sign-in keeps it only for
 * the same GitHub account, judged by GitHub's number for it: a name can be renamed and claimed by someone else.
 * A saved sign-in with no recorded number cannot prove whose key it is, so the key is not carried over.
 */
function savedPackageKey(userId: number): string | undefined {
  const connection = new ConnectionRepository().findByProviderAndScope('github', null);
  if (!connection) return undefined;
  try {
    const saved = getSecretStore().decryptObject<{ userId?: unknown; packageReadToken?: unknown }>(connection.credentialsEncrypted);
    return typeof saved.userId === 'number' && saved.userId === userId && typeof saved.packageReadToken === 'string' ? saved.packageReadToken : undefined;
  } catch { return undefined; }
}

/**
 * Changes the saved row of the sign-in whose renewal token was just used, keeping whatever else another write put
 * on that row meanwhile. False when that sign-in is no longer the one saved.
 */
function updateRenewedSignIn(spentRefreshToken: string, status: 'verified' | 'failed', access?: GitHubAccess): boolean {
  const repository = new ConnectionRepository();
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = savedGitHubSignIn();
    if (!current || current.connection.status !== 'verified' || current.credentials.refreshToken !== spentRefreshToken) return false;
    const next = access ? encrypt({ ...current.credentials, ...accessFields(access) }) : current.connection.credentialsEncrypted;
    if (repository.recordVerificationIfUnchanged(current.connection, status, next)) return true;
  }
  return false;
}

async function connected(accessToken: string, reach: GitHubAppReach, repository: string | undefined, deps: GitHubSignInDeps): Promise<GitHubConnectResult> {
  const base = { status: 'connected' as const, login: reach.login, accounts: reach.installations.map(entry => entry.account), chooseUrl: GITHUB_APP_INSTALL_URL };
  if (!repository) return base;
  const visible = await deps.reachable(accessToken, repository);
  return { ...base, repositoryAccess: visible === true ? { state: 'ready', repository }
    : visible === false ? { state: 'choose', repository, chooseUrl: GITHUB_APP_INSTALL_URL } : { state: 'unknown', repository } };
}

/**
 * Starts or continues a GitHub sign-in. The first call returns the code straight away so it can be shown;
 * later calls wait up to `waitMs` for the person to approve it.
 */
export async function connectGitHub(params: { repository?: string; waitMs?: number; deps?: Partial<GitHubSignInDeps> } = {}): Promise<GitHubConnectResult> {
  const deps = { ...defaults, ...params.deps };
  let waiting = readPending();
  if (waiting && Date.parse(waiting.expiresAt) <= deps.now().getTime()) { clearPending(); waiting = undefined; }
  if (!waiting) {
    await renewGitHubSignInIfDue(deps);
    const saved = savedGitHubSignIn();
    if (saved?.connection.status === 'verified') {
      const reach = await deps.reach(saved.credentials.apiToken);
      // An unreadable answer is not proof the sign-in is gone; report what is known and keep it.
      if (reach) return connected(saved.credentials.apiToken, reach, params.repository, deps);
      return { status: 'failed', message: 'GitHub could not be reached to check the saved sign-in. Try again in a moment.' };
    }
    const code = await deps.requestCode(deps.now());
    if (!code) return { status: 'failed', message: 'GitHub did not issue a sign-in code. Try again in a moment.' };
    writePending({ ...code, nextCheckAt: deps.now().getTime() + code.intervalSeconds * 1000 });
    launchBrowserPage(code.verificationUrl, deps.openBrowser);
    return { status: 'waiting', userCode: code.userCode, verificationUrl: code.verificationUrl, expiresAt: code.expiresAt };
  }
  const deadline = deps.now().getTime() + (params.waitMs ?? 20_000);
  for (;;) {
    // Another process may have checked since: its next allowed time and slower pace apply here too.
    const current: PendingSignIn | undefined = readPending();
    if (!current || current.deviceCode !== waiting.deviceCode) {
      // Finished elsewhere. Report what was saved instead of polling a code that no longer exists.
      const saved = savedGitHubSignIn();
      const reach = saved?.connection.status === 'verified' ? await deps.reach(saved.credentials.apiToken) : undefined;
      if (saved && reach) return connected(saved.credentials.apiToken, reach, params.repository, deps);
      return { status: 'failed', message: 'The GitHub sign-in ended before it was approved. Start the connection again to get a new code.' };
    }
    waiting = current;
    const pause = current.nextCheckAt - deps.now().getTime();
    if (pause > 0) {
      if (deps.now().getTime() + pause > deadline) break;
      await deps.sleep(pause);
    }
    // Claim this check before asking, so two processes do not poll GitHub at once.
    writePending({ ...current, nextCheckAt: deps.now().getTime() + current.intervalSeconds * 1000 });
    const result = await deps.exchange(current.deviceCode, deps.now());
    if (result.state === 'granted') {
      const reach = await deps.reach(result.access.accessToken);
      clearPending();
      if (!reach) {
        // GitHub granted access but would not say whose it is. Saving it unnamed would hide later mistakes.
        return { status: 'failed', message: 'GitHub approved the sign-in but the account could not be read. Start the connection again.' };
      }
      const packageReadToken = savedPackageKey(reach.userId);
      new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: encrypt({
        ...accessFields(result.access), login: reach.login, userId: reach.userId, ...(packageReadToken ? { packageReadToken } : {}) }) }]);
      return connected(result.access.accessToken, reach, params.repository, deps);
    }
    if (result.state === 'ended') {
      clearPending();
      return { status: 'failed', message: result.reason === 'declined' ? 'The GitHub sign-in was declined. Start the connection again to get a new code.'
        : 'The GitHub sign-in code ran out before it was approved. Start the connection again to get a new code.' };
    }
    const intervalSeconds = current.intervalSeconds + (result.state === 'pending' && result.slowDown ? 5 : 0);
    if (Date.parse(current.expiresAt) <= deps.now().getTime()) {
      clearPending();
      return { status: 'failed', message: 'The GitHub sign-in code ran out before it was approved. Start the connection again to get a new code.' };
    }
    writePending({ ...current, intervalSeconds, nextCheckAt: deps.now().getTime() + intervalSeconds * 1000 });
  }
  return { status: 'waiting', userCode: waiting.userCode, verificationUrl: waiting.verificationUrl, expiresAt: waiting.expiresAt };
}

/** Renew when less than this much of the eight hours is left, so a long command does not outlive its access. */
const RENEW_WHEN_LEFT_MS = 60 * 60_000;
const LOCK_STALE_MS = 60_000;

const due = (credentials: GitHubSignInCredentials, now: Date) => Date.parse(credentials.accessExpiresAt) - now.getTime() < RENEW_WHEN_LEFT_MS;

function takeRenewalLock(now: Date): (() => void) | undefined {
  const file = path.join(getDataDir(), 'github-renewal.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.closeSync(fs.openSync(file, 'wx', PRIVATE_FILE_MODE));
      return () => { try { fs.unlinkSync(file); } catch { /* Already released. */ } };
    } catch {
      // A holder that died leaves the file behind; a live renewal takes seconds.
      try { if (now.getTime() - fs.statSync(file).mtimeMs < LOCK_STALE_MS) return undefined; fs.unlinkSync(file); }
      catch { /* Released between the two looks; try once more. */ }
    }
  }
  return undefined;
}

/**
 * Renews the saved GitHub sign-in when it is close to running out. Runs before each command and never throws:
 * a renewal that cannot be decided leaves the saved access as it is.
 */
export async function renewGitHubSignInIfDue(overrides: Partial<GitHubSignInDeps> = {}): Promise<'not-needed' | 'renewed' | 'ended' | 'unknown'> {
  const deps = { ...defaults, ...overrides };
  try {
    const first = savedGitHubSignIn();
    if (!first || first.connection.status !== 'verified' || !due(first.credentials, deps.now())) return 'not-needed';
    let release: (() => void) | undefined;
    for (let waited = 0; !(release = takeRenewalLock(deps.now())); waited += 500) {
      // Another process is renewing. Its result is what this one needs too.
      if (waited >= 15_000) return 'unknown';
      await deps.sleep(500);
      const other = savedGitHubSignIn();
      if (!other || other.connection.status !== 'verified' || !due(other.credentials, deps.now())) return 'not-needed';
    }
    try {
      const saved = savedGitHubSignIn();
      if (!saved || saved.connection.status !== 'verified' || !due(saved.credentials, deps.now())) return 'not-needed';
      const spent = saved.credentials.refreshToken;
      const result: GitHubAccessAnswer = Date.parse(saved.credentials.refreshExpiresAt) <= deps.now().getTime()
        ? { state: 'ended', reason: 'expired' } : await deps.renew(spent, deps.now());
      // 'renewed' and 'ended' are reported only once the saved row says so.
      if (result.state === 'granted') return updateRenewedSignIn(spent, 'verified', result.access) ? 'renewed' : 'unknown';
      if (result.state === 'ended') return updateRenewedSignIn(spent, 'failed') ? 'ended' : 'unknown';
      return 'unknown';
    } finally { release(); }
  } catch { return 'unknown'; }
}
