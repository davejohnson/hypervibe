import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { SecretStore, getSecretStore } from '../../adapters/secrets/secret-store.js';
import { exchangeGitHubDeviceCode, readGitHubAppReach, renewGitHubAccess, requestGitHubDeviceCode, type GitHubAccess, type GitHubAccessAnswer } from '../../adapters/providers/github/github-app-auth.js';
import { connectGitHub, renewGitHubSignInIfDue, resetGitHubSignIn, savedGitHubSignIn, type GitHubSignInDeps } from '../github-sign-in.js';
import { getGitHubAdapter } from '../../domain/services/github-ops.service.js';

let directory: string;
let clock: number;
const at = (ms: number) => new Date(ms).toISOString();
const access = (label: string, from = clock): GitHubAccess => ({ accessToken: `access-${label}`, refreshToken: `renew-${label}`,
  accessExpiresAt: at(from + 8 * 3600_000), refreshExpiresAt: at(from + 180 * 24 * 3600_000) });

function deps(overrides: Partial<GitHubSignInDeps> = {}): GitHubSignInDeps {
  return {
    now: () => new Date(clock),
    sleep: async ms => { clock += ms; },
    openBrowser: vi.fn(),
    requestCode: vi.fn(async () => ({ deviceCode: 'device', userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device', expiresAt: at(clock + 900_000), intervalSeconds: 5 })),
    exchange: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'pending', slowDown: false })),
    renew: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'granted', access: access('second') })),
    reach: vi.fn(async () => ({ login: 'dave', userId: 7001, installations: [{ id: 7, account: 'dave', allRepositories: false }] })),
    reachable: vi.fn(async () => true),
    ...overrides,
  };
}

const save = (value: GitHubAccess, status: 'verified' | 'failed' = 'verified') => {
  const repository = new ConnectionRepository();
  const [row] = repository.upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: getSecretStore().encryptObject({
    apiToken: value.accessToken, login: 'dave', refreshToken: value.refreshToken, accessExpiresAt: value.accessExpiresAt, refreshExpiresAt: value.refreshExpiresAt }) }]);
  if (status === 'failed') repository.updateStatus(row!.id, 'failed');
};

/** A new process: nothing in memory, the same data directory. */
async function freshProcess() {
  vi.resetModules();
  (await import('../../adapters/db/sqlite.adapter.js')).SqliteAdapter.getInstance(path.join(directory, 'test.db'));
  return (await import('../github-sign-in.js')).connectGitHub;
}

beforeEach(() => {
  clock = Date.parse('2026-12-02T12:00:00Z');
  directory = mkdtempSync(path.join(tmpdir(), 'hv-github-sign-in-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  resetGitHubSignIn();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance(); rmSync(directory, { recursive: true, force: true });
});

describe('connecting GitHub in the browser', () => {
  it('shows a code first, then saves one sign-in every project can use once it is approved', async () => {
    const d = deps();
    expect(await connectGitHub({ repository: 'dave/shop', deps: d })).toEqual({ status: 'waiting', userCode: 'ABCD-1234',
      verificationUrl: 'https://github.com/login/device', expiresAt: at(clock + 900_000) });
    expect(d.openBrowser).toHaveBeenCalledWith('https://github.com/login/device');
    expect(d.exchange).not.toHaveBeenCalled();

    // Not approved yet: the same code is still the one to enter, and no second code is issued.
    expect(await connectGitHub({ repository: 'dave/shop', deps: d })).toMatchObject({ status: 'waiting', userCode: 'ABCD-1234' });
    expect(d.requestCode).toHaveBeenCalledTimes(1);
    expect(savedGitHubSignIn()).toBeUndefined();

    vi.mocked(d.exchange).mockResolvedValue({ state: 'granted', access: access('first') });
    expect(await connectGitHub({ repository: 'dave/shop', deps: d })).toEqual({ status: 'connected', login: 'dave', accounts: ['dave'],
      chooseUrl: 'https://github.com/apps/hypervibe-auth/installations/new', repositoryAccess: { state: 'ready', repository: 'dave/shop' } });
    expect(savedGitHubSignIn()).toMatchObject({ connection: { scope: null, status: 'verified' }, credentials: { apiToken: 'access-first', login: 'dave' } });
    // The rest of Hypervibe finds it for any repository, with no key pasted.
    expect('adapter' in getGitHubAdapter('dave/shop')).toBe(true);
    expect('adapter' in getGitHubAdapter('acme/other')).toBe(true);
  });

  it('lets a second process finish a sign-in the first one started, with the same code', async () => {
    const d = deps();
    expect(await (await freshProcess())({ deps: d })).toMatchObject({ status: 'waiting', userCode: 'ABCD-1234' });

    // `hypervibe connections ...` run again: a new process, the same data directory.
    expect(await (await freshProcess())({ deps: d, waitMs: 0 })).toMatchObject({ status: 'waiting', userCode: 'ABCD-1234' });
    expect(d.requestCode).toHaveBeenCalledTimes(1);
    // It waited its turn: the first process asked GitHub to be polled no faster than every five seconds.
    expect(d.exchange).not.toHaveBeenCalled();

    vi.mocked(d.exchange).mockResolvedValue({ state: 'granted', access: access('first') });
    expect(await (await freshProcess())({ deps: d })).toMatchObject({ status: 'connected', login: 'dave' });
    expect(vi.mocked(d.exchange).mock.calls[0]![0]).toBe('device');

    // Nothing is left behind, and the code is never stored readable.
    const leftovers = readdirSync(directory).filter(name => name.includes('sign-in'));
    expect(leftovers).toEqual([]);
  });

  it('keeps a pending sign-in code encrypted on disk and drops it when it runs out or is declined', async () => {
    const d = deps();
    await connectGitHub({ deps: d });
    const files = readdirSync(directory).filter(name => name.includes('sign-in'));
    expect(files).toHaveLength(1);
    const raw = readFileSync(path.join(directory, files[0]!), 'utf8');
    expect(raw).not.toContain('device');
    expect(raw).not.toContain('ABCD-1234');

    vi.mocked(d.exchange).mockResolvedValue({ state: 'ended', reason: 'declined' });
    expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'failed' });
    expect(readdirSync(directory).filter(name => name.includes('sign-in'))).toEqual([]);

    await connectGitHub({ deps: d });
    clock += 901_000;
    const again = await freshProcess();
    // The old code ran out: a new one is issued instead of polling a dead one.
    expect(await again({ deps: d })).toMatchObject({ status: 'waiting' });
    expect(d.requestCode).toHaveBeenCalledTimes(3);
  });

  it('checks GitHub no faster than it asks, and slows down when told to', async () => {
    const d = deps();
    await connectGitHub({ deps: d });
    vi.mocked(d.exchange).mockResolvedValueOnce({ state: 'pending', slowDown: true });
    const before = clock;
    await connectGitHub({ waitMs: 16_000, deps: d });
    // First check after 5 seconds, the next only 10 seconds later, so one more fits in 16 seconds.
    expect(d.exchange).toHaveBeenCalledTimes(2);
    expect(clock - before).toBe(15_000);
  });

  it('sends the person to choose repositories when the signed-in account has not let Hypervibe into this one', async () => {
    const d = deps({ reachable: vi.fn(async () => false) });
    await connectGitHub({ repository: 'dave/private', deps: d });
    vi.mocked(d.exchange).mockResolvedValue({ state: 'granted', access: access('first') });
    expect(await connectGitHub({ repository: 'dave/private', deps: d })).toMatchObject({ status: 'connected',
      repositoryAccess: { state: 'choose', repository: 'dave/private', chooseUrl: 'https://github.com/apps/hypervibe-auth/installations/new' } });
    // After they choose, asking again re-checks with the saved sign-in instead of issuing a new code.
    vi.mocked(d.reachable).mockResolvedValue(true);
    expect(await connectGitHub({ repository: 'dave/private', deps: d })).toMatchObject({ status: 'connected', repositoryAccess: { state: 'ready' } });
    expect(d.requestCode).toHaveBeenCalledTimes(1);
  });

  it('keeps "could not check" apart from "not allowed"', async () => {
    save(access('first'));
    expect(await connectGitHub({ repository: 'dave/shop', deps: deps({ reachable: vi.fn(async () => undefined) }) }))
      .toMatchObject({ status: 'connected', repositoryAccess: { state: 'unknown' } });
    expect(await connectGitHub({ deps: deps({ reach: vi.fn(async () => undefined) }) })).toMatchObject({ status: 'failed' });
    expect(savedGitHubSignIn()?.connection.status).toBe('verified');
  });

  it('issues a new code after the old one runs out or is declined, and saves nothing', async () => {
    for (const reason of ['expired', 'declined'] as const) {
      const d = deps();
      await connectGitHub({ deps: d });
      vi.mocked(d.exchange).mockResolvedValue({ state: 'ended', reason });
      expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'failed', message: expect.stringContaining(reason === 'declined' ? 'declined' : 'ran out') });
      expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'waiting' });
      expect(d.requestCode).toHaveBeenCalledTimes(2);
      resetGitHubSignIn();
    }
    const d = deps();
    await connectGitHub({ deps: d });
    clock += 901_000;
    expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'waiting' });
    expect(d.requestCode).toHaveBeenCalledTimes(2);
    expect(savedGitHubSignIn()).toBeUndefined();
  });

  it('does not save access it cannot attribute to an account', async () => {
    const d = deps();
    await connectGitHub({ deps: d });
    vi.mocked(d.exchange).mockResolvedValue({ state: 'granted', access: access('first') });
    vi.mocked(d.reach).mockResolvedValue(undefined);
    expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'failed' });
    expect(savedGitHubSignIn()).toBeUndefined();
  });
});

describe('keeping the GitHub sign-in renewed', () => {
  it('leaves fresh access alone and renews it in the last hour', async () => {
    save(access('first'));
    const d = deps();
    clock += 6 * 3600_000;
    expect(await renewGitHubSignInIfDue(d)).toBe('not-needed');
    expect(d.renew).not.toHaveBeenCalled();
    clock += 61 * 60_000;
    expect(await renewGitHubSignInIfDue(d)).toBe('renewed');
    expect(d.renew).toHaveBeenCalledWith('renew-first', expect.any(Date));
    expect(savedGitHubSignIn()).toMatchObject({ connection: { status: 'verified' }, credentials: { apiToken: 'access-second', refreshToken: 'renew-second', login: 'dave' } });
    // The single-use renewal token is not spent twice.
    expect(await renewGitHubSignInIfDue(d)).toBe('not-needed');
    expect(d.renew).toHaveBeenCalledTimes(1);
  });

  it('asks for a new sign-in when GitHub rejects the renewal, instead of still showing it as working', async () => {
    save(access('first'));
    clock += 8 * 3600_000;
    expect(await renewGitHubSignInIfDue(deps({ renew: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'ended', reason: 'rejected' })) }))).toBe('ended');
    expect(savedGitHubSignIn()?.connection.status).toBe('failed');
    expect(getGitHubAdapter('dave/shop')).toHaveProperty('error');
    // Connecting again starts a fresh sign-in.
    expect(await connectGitHub({ deps: deps() })).toMatchObject({ status: 'waiting' });
  });

  it('keeps the saved access when GitHub cannot be reached', async () => {
    save(access('first'));
    clock += 7.5 * 3600_000;
    expect(await renewGitHubSignInIfDue(deps({ renew: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'unknown' })) }))).toBe('unknown');
    expect(savedGitHubSignIn()).toMatchObject({ connection: { status: 'verified' }, credentials: { apiToken: 'access-first' } });
  });

  it('does not call GitHub once the renewal token itself has run out', async () => {
    save(access('first'));
    clock += 181 * 24 * 3600_000;
    const d = deps();
    expect(await renewGitHubSignInIfDue(d)).toBe('ended');
    expect(d.renew).not.toHaveBeenCalled();
  });

  it('lets only one process renew: a second one waits and uses the first one\'s result', async () => {
    save(access('first'));
    clock += 7.5 * 3600_000;
    const lock = path.join(directory, 'github-renewal.lock');
    writeFileSync(lock, '');
    utimesSync(lock, new Date(clock), new Date(clock));
    const d = deps({ sleep: async ms => { clock += ms; if (existsSync(lock)) { save(access('other-process')); rmSync(lock); } } });
    expect(await renewGitHubSignInIfDue(d)).toBe('not-needed');
    expect(d.renew).not.toHaveBeenCalled();
    expect(savedGitHubSignIn()?.credentials.apiToken).toBe('access-other-process');
  });

  it('takes over a lock left by a process that died, and gives up quietly behind a live one', async () => {
    save(access('first'));
    clock += 7.5 * 3600_000;
    const lock = path.join(directory, 'github-renewal.lock');
    writeFileSync(lock, '');
    utimesSync(lock, new Date(clock - 61_000), new Date(clock - 61_000));
    expect(await renewGitHubSignInIfDue(deps())).toBe('renewed');
    expect(existsSync(lock)).toBe(false);

    save(access('first', clock - 7.5 * 3600_000));
    writeFileSync(lock, '');
    const d = deps({ sleep: async ms => { clock += ms; utimesSync(lock, new Date(clock), new Date(clock)); } });
    utimesSync(lock, new Date(clock), new Date(clock));
    expect(await renewGitHubSignInIfDue(d)).toBe('unknown');
    expect(d.renew).not.toHaveBeenCalled();
  });

  it('does not overwrite a sign-in that changed while GitHub was answering', async () => {
    save(access('first'));
    clock += 7.5 * 3600_000;
    const d = deps({ renew: vi.fn(async (): Promise<GitHubAccessAnswer> => { save(access('signed-in-again')); return { state: 'ended', reason: 'rejected' }; }) });
    await renewGitHubSignInIfDue(d);
    expect(savedGitHubSignIn()).toMatchObject({ connection: { status: 'verified' }, credentials: { apiToken: 'access-signed-in-again' } });
  });

  it('keeps the pasted Railway image key through renewals and a new sign-in by the same account', async () => {
    const stored = () => getSecretStore().decryptObject<Record<string, unknown>>(savedGitHubSignIn()!.connection.credentialsEncrypted);
    const first = access('first');
    const row = new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: getSecretStore().encryptObject({
      apiToken: first.accessToken, login: 'dave', refreshToken: first.refreshToken, accessExpiresAt: first.accessExpiresAt,
      refreshExpiresAt: first.refreshExpiresAt, userId: 7001, packageReadToken: 'package-key' }) }])[0]!;

    clock += 7.5 * 3600_000;
    expect(await renewGitHubSignInIfDue(deps())).toBe('renewed');
    expect(stored()).toMatchObject({ apiToken: 'access-second', packageReadToken: 'package-key' });

    // Renewal ended: the same person signs in again and does not have to paste the key again.
    new ConnectionRepository().updateStatus(row.id, 'failed');
    const again = deps({ exchange: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'granted', access: access('third') })) });
    await connectGitHub({ deps: again });
    expect(await connectGitHub({ deps: again })).toMatchObject({ status: 'connected' });
    expect(stored()).toMatchObject({ apiToken: 'access-third', packageReadToken: 'package-key' });

    // A different account must not inherit a key that belongs to someone else.
    new ConnectionRepository().updateStatus(row.id, 'failed');
    resetGitHubSignIn();
    const other = deps({ exchange: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'granted', access: access('fourth') })),
      reach: vi.fn(async () => ({ login: 'erin', userId: 7002, installations: [] })) });
    await connectGitHub({ deps: other });
    await connectGitHub({ deps: other });
    expect(stored()).toMatchObject({ apiToken: 'access-fourth', login: 'erin' });
    expect(stored()).not.toHaveProperty('packageReadToken');
  });

  it('gives the Railway image key only to the same GitHub account, judged by its number and not its name', async () => {
    const stored = () => getSecretStore().decryptObject<Record<string, unknown>>(savedGitHubSignIn()!.connection.credentialsEncrypted);
    const seed = (extra: Record<string, unknown>) => {
      const first = access('first');
      const [row] = new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: getSecretStore().encryptObject({
        apiToken: first.accessToken, login: 'dave', refreshToken: first.refreshToken, accessExpiresAt: first.accessExpiresAt,
        refreshExpiresAt: first.refreshExpiresAt, packageReadToken: 'package-key', ...extra }) }]);
      new ConnectionRepository().updateStatus(row!.id, 'failed');
      resetGitHubSignIn();
    };
    const signIn = async (who: { login: string; userId: number }) => {
      const d = deps({ exchange: vi.fn(async (): Promise<GitHubAccessAnswer> => ({ state: 'granted', access: access('next') })),
        reach: vi.fn(async () => ({ ...who, installations: [] })) });
      await connectGitHub({ deps: d });
      expect(await connectGitHub({ deps: d })).toMatchObject({ status: 'connected' });
    };

    // GitHub lets someone else take a name after its owner renames: same name, different account.
    seed({ userId: 81 });
    await signIn({ login: 'dave', userId: 999 });
    expect(stored()).not.toHaveProperty('packageReadToken');
    expect(stored()).toMatchObject({ apiToken: 'access-next', userId: 999 });

    // The same account under a new name keeps its key.
    seed({ userId: 81 });
    await signIn({ login: 'dave-renamed', userId: 81 });
    expect(stored()).toMatchObject({ login: 'dave-renamed', userId: 81, packageReadToken: 'package-key' });

    // A sign-in saved before the account number was recorded cannot prove whose key it is.
    seed({});
    await signIn({ login: 'dave', userId: 81 });
    expect(stored()).not.toHaveProperty('packageReadToken');
  });

  it('stores the renewed access even when a package key is added while GitHub is answering', async () => {
    const stored = () => getSecretStore().decryptObject<Record<string, unknown>>(
      new ConnectionRepository().findByProviderAndScope('github', null)!.credentialsEncrypted);
    save(access('first'));
    clock += 7.5 * 3600_000;
    const renew = vi.fn(async (): Promise<GitHubAccessAnswer> => {
      // Another process adds the Railway image key between the read and the write.
      const repository = new ConnectionRepository();
      const row = repository.findByProviderAndScope('github', null)!;
      repository.updateVerifiedCredentialsIfUnchanged(row, getSecretStore().encryptObject({ ...stored(), packageReadToken: 'package-key' }),
        { action: 'connection.credentials.updated', resourceType: 'connection', resourceId: row.id, details: {} }, true);
      return { state: 'granted', access: access('second') };
    });
    expect(await renewGitHubSignInIfDue(deps({ renew }))).toBe('renewed');
    // GitHub has already cancelled the old renewal token, so the new one must be the one saved.
    expect(stored()).toMatchObject({ apiToken: 'access-second', refreshToken: 'renew-second', packageReadToken: 'package-key' });
    expect(new ConnectionRepository().findByProviderAndScope('github', null)!.status).toBe('verified');
  });

  it('does not write renewed access over a different sign-in that replaced it meanwhile', async () => {
    save(access('first'));
    clock += 7.5 * 3600_000;
    const renew = vi.fn(async (): Promise<GitHubAccessAnswer> => { save(access('someone-else')); return { state: 'granted', access: access('second') }; });
    expect(await renewGitHubSignInIfDue(deps({ renew }))).not.toBe('renewed');
    expect(savedGitHubSignIn()!.credentials.apiToken).toBe('access-someone-else');
  });

  it('ignores a pasted key, which has nothing to renew', async () => {
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'ghp_pasted' }) }]);
    const d = deps();
    expect(await renewGitHubSignInIfDue(d)).toBe('not-needed');
    expect(d.renew).not.toHaveBeenCalled();
  });
});

describe('GitHub sign-in requests', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const now = new Date('2026-12-02T12:00:00Z');

  it('identifies the signed-in account by GitHub\'s number for it, and reads nothing without one', async () => {
    // https://docs.github.com/en/rest/users/users#get-the-authenticated-user returns both `login` and the stable `id`.
    const reply = (user: unknown) => (async (url: string) => json(String(url).endsWith('/user') ? user : { installations: [] })) as unknown as typeof fetch;
    expect(await readGitHubAppReach('a', reply({ login: 'dave', id: 7001 }))).toEqual({ login: 'dave', userId: 7001, installations: [] });
    expect(await readGitHubAppReach('a', reply({ login: 'dave' }))).toBeUndefined();
  });

  it('asks for a code and reads the grant without any client secret', async () => {
    const sent: Array<[string, URLSearchParams]> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      sent.push([url, new URLSearchParams(String(init?.body))]);
      return url.endsWith('/device/code') ? json({ device_code: 'd', user_code: 'ABCD-1234', expires_in: 900, interval: 5 })
        : json({ access_token: 'a', refresh_token: 'r', expires_in: 28800, refresh_token_expires_in: 15724800 });
    }) as typeof fetch;
    expect(await requestGitHubDeviceCode(now, fetchImpl)).toEqual({ deviceCode: 'd', userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device',
      expiresAt: '2026-12-02T12:15:00.000Z', intervalSeconds: 5 });
    expect(await exchangeGitHubDeviceCode('d', now, fetchImpl)).toEqual({ state: 'granted', access: { accessToken: 'a', refreshToken: 'r',
      accessExpiresAt: '2026-12-02T20:00:00.000Z', refreshExpiresAt: '2027-06-02T12:00:00.000Z' } });
    await renewGitHubAccess('r', now, fetchImpl);
    expect(sent.map(([url, form]) => [url, Object.fromEntries(form)])).toEqual([
      ['https://github.com/login/device/code', { client_id: 'Iv23liDBaWk9dziYAUQ6' }],
      ['https://github.com/login/oauth/access_token', { client_id: 'Iv23liDBaWk9dziYAUQ6', device_code: 'd', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }],
      ['https://github.com/login/oauth/access_token', { client_id: 'Iv23liDBaWk9dziYAUQ6', grant_type: 'refresh_token', refresh_token: 'r' }],
    ]);
  });

  it('reads each of GitHub\'s answers as what it means', async () => {
    const answer = (body: unknown) => exchangeGitHubDeviceCode('d', now, (async () => json(body)) as typeof fetch);
    expect(await answer({ error: 'authorization_pending' })).toEqual({ state: 'pending', slowDown: false });
    expect(await answer({ error: 'slow_down' })).toEqual({ state: 'pending', slowDown: true });
    expect(await answer({ error: 'expired_token' })).toEqual({ state: 'ended', reason: 'expired' });
    expect(await answer({ error: 'access_denied' })).toEqual({ state: 'ended', reason: 'declined' });
    expect(await answer({ error: 'something_new' })).toEqual({ state: 'unknown' });
    // Access with no way to renew it is not accepted as a sign-in.
    expect(await answer({ access_token: 'a' })).toEqual({ state: 'unknown' });
    expect(await exchangeGitHubDeviceCode('d', now, (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toEqual({ state: 'unknown' });
    expect(await renewGitHubAccess('r', now, (async () => json({ error: 'bad_refresh_token' })) as typeof fetch)).toEqual({ state: 'ended', reason: 'rejected' });
  });
});
