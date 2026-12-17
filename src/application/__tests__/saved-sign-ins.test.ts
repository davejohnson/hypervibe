import crypto from 'crypto';
import http from 'http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getDb, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { readOnlyScope } from '../../lib/operator-login.js';
import { awsSignIns, signInToAws } from '../aws-sign-in.js';
import { resetAzureSignIn, signInToAzure } from '../azure-sign-in.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { withProjectLogin } from '../project-login.js';
import { keepOnlySignIns, removeSignIn, saveSignIn, savedSession } from '../saved-sign-ins.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-saved-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => {
  resetAzureSignIn();
  awsSignIns.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const get = (port: number, path: string, host = `127.0.0.1:${port}`) => new Promise<{ status: number; location?: string }>((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path, headers: { host } }, res => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode ?? 0, ...(res.headers.location ? { location: res.headers.location } : {}) }));
  }).on('error', reject).end();
});

/** A project whose Azure account is chosen, plus a stand-in for Microsoft's token endpoint. */
function fixture() {
  const ctx = createCommandContext();
  const shop = ctx.repos.projects.create({ name: 'shop' });
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.azure': ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'azure', identity: JSON.stringify(['t1', 'alice']) }),
  }));
  const grants: string[] = [];
  let answer: (grant: URLSearchParams) => Response = grant => json(200, {
    access_token: 'arm-' + (grants.length), refresh_token: 'rt-' + grants.length, expires_in: 3600,
    ...(grant.get('grant_type') === 'authorization_code' ? { id_token: idToken({ tid: 't1', oid: 'alice', preferred_username: 'alice@example.org' }) } : {}),
  });
  const fetchImpl: typeof fetch = async (_url, init) => {
    const grant = new URLSearchParams(String(init?.body));
    grants.push(grant.get('grant_type') === 'refresh_token' ? 'renew:' + grant.get('refresh_token') : 'code');
    return answer(grant);
  };
  const opened = vi.fn();
  const signIn = () => withProjectLogin(createCommandContext(), { project: shop.name },
    () => signInToAzure({ context: { project: shop.name }, waitMs: 1, openBrowser: opened, fetchImpl }));
  const finishInBrowser = async () => {
    const waiting = await signIn();
    if (waiting.status !== 'waiting') throw new Error('Expected a sign-in page, got ' + waiting.status);
    const page = new URL(waiting.url);
    const port = Number(page.port);
    const start = await get(port, page.pathname.replace('/connect/', '/start/'));
    const state = new URL(start.location!).searchParams.get('state');
    expect((await get(port, '/?code=x&state=' + state, 'localhost:' + port)).status).toBe(200);
  };
  const stored = () => getDb().prepare('SELECT status, version, session_encrypted FROM cloud_sign_ins').all() as { status: string; version: number; session_encrypted: string | null }[];
  return { ctx, shop, grants, opened, signIn, finishInBrowser, stored, refuse: () => { answer = () => json(400, { error: 'invalid_grant' }); },
    fail: () => { answer = () => { throw new Error('offline'); }; } };
}

it('keeps an Azure sign-in across a restart and renews it without a browser, even for a read-only command', async () => {
  const { signIn, finishInBrowser, grants, opened, stored } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  await finishInBrowser();
  expect(opened).toHaveBeenCalledTimes(1);
  // Nothing readable is left beside the record: no token, no account.
  expect(stored()[0]!.session_encrypted).toEqual(expect.not.stringMatching(/arm-1|rt-1|alice/));
  for (const file of readdirSync(directory).filter(name => name.startsWith('test.db'))) {
    expect(readFileSync(join(directory, file)).toString('latin1')).not.toMatch(/arm-1|rt-1|alice/);
  }

  // A new process starts with nothing in memory.
  resetAzureSignIn();
  expect(await signIn()).toMatchObject({ status: 'signed_in', session: { accessToken: 'arm-1', username: 'alice@example.org' } });
  expect(grants).toEqual(['code']);

  // Past expiry the saved credential is exchanged for a new one, and the newest is what is kept.
  vi.advanceTimersByTime(61 * 60_000);
  resetAzureSignIn();
  expect(await readOnlyScope.run(true, signIn)).toMatchObject({ status: 'signed_in', session: { accessToken: 'arm-2', refreshToken: 'rt-2' } });
  resetAzureSignIn();
  vi.advanceTimersByTime(61 * 60_000);
  expect(await signIn()).toMatchObject({ status: 'signed_in', session: { accessToken: 'arm-3' } });
  expect(grants).toEqual(['code', 'renew:rt-1', 'renew:rt-2']);
  expect(opened).toHaveBeenCalledTimes(1);
  // The version counts every write, and a renewal is two: taking the turn, then the answer.
  expect(stored()).toMatchObject([{ status: 'active', version: 5 }]);
});

it('asks the person only when Microsoft refuses renewal, and never from a read-only command', async () => {
  const { signIn, finishInBrowser, grants, opened, stored, refuse } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  await finishInBrowser();
  vi.advanceTimersByTime(61 * 60_000);
  resetAzureSignIn();
  refuse();
  expect(await readOnlyScope.run(true, signIn)).toMatchObject({ status: 'failed', message: expect.stringMatching(/action="login" provider="azure"/) });
  expect(stored()).toEqual([{ status: 'needs_person', version: 3, session_encrypted: null }]);
  // The refusal is remembered: the dead credential is not offered to Microsoft again.
  expect((await signIn()).status).toBe('waiting');
  expect(grants).toEqual(['code', 'renew:rt-1']);
  expect(opened).toHaveBeenCalledTimes(2);
});

it('treats an unreachable Microsoft as a failed check, not as a reason to sign in again', async () => {
  const { signIn, finishInBrowser, opened, stored, fail } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  await finishInBrowser();
  const before = stored();
  vi.advanceTimersByTime(61 * 60_000);
  resetAzureSignIn();
  fail();
  expect(await signIn()).toMatchObject({ status: 'failed', message: 'offline' });
  // The same sign-in, still active; only the turn was taken and given back.
  expect(stored()).toEqual([{ ...before[0], version: 3 }]);
  expect(opened).toHaveBeenCalledTimes(1);
});

it('lets one renewal reach the cloud at a time, and never undoes a newer sign-in', async () => {
  const session = z.object({ token: z.string(), expiresAt: z.string() });
  const fresh = (token: string) => ({ token, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const expired = { token: 'old', expiresAt: new Date(0).toISOString() };
  const cloud = { schema: session, identity: () => 'alice' };
  const never = async () => { throw new Error('a second renewal reached the cloud'); };
  const kept = async () => savedSession('azure', 'alice', { ...cloud, renew: never }, 0);
  const holding = () => {
    let release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    return { held, release };
  };

  // A renewal credential may work only once, so a second caller waits for the first one's answer.
  for (const answer of [fresh('first'), 'refused' as const]) {
    saveSignIn('azure', 'alice', expired);
    const { held, release } = holding();
    const first = savedSession('azure', 'alice', { ...cloud, renew: async () => { await held; return answer; } }, 0);
    const second = kept();
    await new Promise(done => setTimeout(done, 250));
    release();
    const expected = answer === 'refused' ? undefined : { token: 'first' };
    expect(await first).toEqual(expected && expect.objectContaining(expected));
    expect(await second).toEqual(expected && expect.objectContaining(expected));
  }

  // A browser sign-in finished during a renewal is newer and stands.
  saveSignIn('azure', 'alice', expired);
  const during = holding();
  const slow = savedSession('azure', 'alice', { ...cloud, renew: async () => { await during.held; return fresh('slow'); } }, 0);
  saveSignIn('azure', 'alice', fresh('browser'));
  during.release();
  expect(await slow).toMatchObject({ token: 'browser' });
  expect(await kept()).toMatchObject({ token: 'browser' });

  // A renewal that never got an answer gives its turn back at once.
  saveSignIn('azure', 'alice', expired);
  await expect(savedSession('azure', 'alice', { ...cloud, renew: async () => { throw new Error('offline'); } }, 0)).rejects.toThrow('offline');
  expect(await savedSession('azure', 'alice', { ...cloud, renew: async () => fresh('retried') }, 0)).toMatchObject({ token: 'retried' });

  // A process that stopped mid-renewal holds its turn only briefly.
  saveSignIn('azure', 'alice', expired);
  getDb().prepare('UPDATE cloud_sign_ins SET renewal_claimed_at = ?').run(new Date(Date.now() - 31_000).toISOString());
  expect(await savedSession('azure', 'alice', { ...cloud, renew: async () => fresh('taken over') }, 0)).toMatchObject({ token: 'taken over' });

  // A sign-out during a renewal wins: nothing is handed out and nothing comes back.
  saveSignIn('azure', 'alice', expired);
  let finish!: () => void;
  const waiting = new Promise<void>(done => { finish = done; });
  const late = savedSession('azure', 'alice', { ...cloud, renew: async () => { await waiting; return fresh('late'); } }, 0);
  removeSignIn('azure', 'alice');
  finish();
  expect(await late).toBeUndefined();
  expect(await kept()).toBeUndefined();

  // A record filed under one account never serves another.
  saveSignIn('azure', 'bob', fresh('alices'));
  expect(await savedSession('azure', 'bob', { ...cloud, renew: async () => 'refused' as const }, 0)).toBeUndefined();
});

it('signs out by deleting the saved sign-in and keeping the account choice', async () => {
  const { ctx, shop, signIn, finishInBrowser, opened, stored } = fixture();
  await finishInBrowser();
  const commands = createCommandRegistry(ctx);
  expect(await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'azure' }))
    .toMatchObject({ ok: true, data: { status: 'signed_out' } });
  expect(stored()).toEqual([]);
  expect(ctx.repos.projects.findById(shop.id)?.policies['localLogin.azure']).toBeTruthy();
  expect((await signIn()).status).toBe('waiting');
  expect(opened).toHaveBeenCalledTimes(2);
  // Nothing is chosen for AWS on this project, so there is nothing to sign out of.
  expect(await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'aws' })).toMatchObject({ ok: false });
});

it('keeps an AWS sign-in across a restart, renews it with the credential AWS last issued and stops when AWS ends the session', async () => {
  const ctx = createCommandContext();
  const shop = ctx.repos.projects.create({ name: 'shop' });
  const alice = 'arn:aws:iam::123456789012:user/alice';
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.aws': ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'aws', identity: alice }),
  }));
  const requests: string[] = [];
  let ended = false;
  let down = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://us-east-1.signin.aws.amazon.com/v1/token');
    // AWS accepts a request only with a proof signed by the key the sign-in started with.
    const [header, payload, signature] = String((init.headers as Record<string, string>).DPoP).split('.');
    const jwk = JSON.parse(Buffer.from(header!, 'base64url').toString()).jwk;
    expect(crypto.verify('sha256', Buffer.from(`${header}.${payload}`), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
    const body = JSON.parse(String(init.body)) as { grantType: string; refreshToken?: string };
    requests.push([body.grantType, body.refreshToken, jwk.x].filter(Boolean).join(' '));
    if (down) return json(500, { error: 'server_error', message: 'try later' });
    if (ended) return json(400, { error: 'TOKEN_EXPIRED', message: 'session ended' });
    const n = requests.length;
    return json(200, { tokenOutput: { accessToken: { accessKeyId: 'AK' + n, secretAccessKey: 'secret' + n, sessionToken: 'st' + n }, refreshToken: 'rt-' + n, expiresIn: 900,
      ...(body.grantType === 'authorization_code' ? { idToken: idToken({ sub: alice }) } : {}) } });
  }));
  const opened = vi.fn();
  const signIn = () => withProjectLogin(createCommandContext(), { project: shop.name },
    () => signInToAws({ region: 'us-east-1', context: { project: shop.name }, waitMs: 1, openBrowser: opened }));
  const stored = () => getDb().prepare('SELECT status, session_encrypted FROM cloud_sign_ins').all() as { status: string; session_encrypted: string | null }[];
  vi.useFakeTimers({ toFake: ['Date'] });

  const waiting = await signIn();
  if (waiting.status !== 'waiting') throw new Error('Expected a sign-in page, got ' + waiting.status);
  const page = new URL(waiting.url);
  const port = Number(page.port);
  const start = await get(port, page.pathname.replace('/connect/', '/start/'));
  expect((await get(port, '/oauth/callback?code=x&state=' + new URL(start.location!).searchParams.get('state'))).status).toBe(200);
  expect(stored()).toMatchObject([{ status: 'active', session_encrypted: expect.not.stringMatching(/rt-1|secret1|alice|"d"/) }]);
  const key = requests[0]!.split(' ').at(-1);

  // A new process, 15 minutes on: renewed without a browser, with the same key, even from a status check.
  awsSignIns.clear();
  vi.advanceTimersByTime(16 * 60_000);
  expect(await readOnlyScope.run(true, signIn)).toMatchObject({ status: 'signed_in', session: { accessKeyId: 'AK2', identityArn: alice, accountId: '123456789012' } });
  // AWS replaces the renewal credential each time; the next renewal must send the new one.
  awsSignIns.clear();
  vi.advanceTimersByTime(16 * 60_000);
  expect(await signIn()).toMatchObject({ status: 'signed_in', session: { accessKeyId: 'AK3' } });
  expect(requests).toEqual([`authorization_code ${key}`, `refresh_token rt-1 ${key}`, `refresh_token rt-2 ${key}`]);
  expect(opened).toHaveBeenCalledTimes(1);

  // AWS being unreachable changes nothing and opens nothing.
  awsSignIns.clear();
  vi.advanceTimersByTime(16 * 60_000);
  down = true;
  expect(await signIn()).toMatchObject({ status: 'failed', message: expect.stringMatching(/did not renew/) });
  expect(stored()).toMatchObject([{ status: 'active' }]);
  expect(opened).toHaveBeenCalledTimes(1);

  // After the console session ends (12 hours unless the administrator changed it) only the person can continue.
  down = false;
  ended = true;
  expect(await readOnlyScope.run(true, signIn)).toMatchObject({ status: 'failed', message: expect.stringMatching(/action="login"/) });
  expect(stored()).toEqual([{ status: 'needs_person', session_encrypted: null }]);
  expect(opened).toHaveBeenCalledTimes(1);
  expect((await signIn()).status).toBe('waiting');
  expect(opened).toHaveBeenCalledTimes(2);

  expect(await createCommandRegistry(ctx).execute('hv_connections', { action: 'logout', project: shop.name, provider: 'aws' }))
    .toMatchObject({ ok: true, data: { status: 'signed_out' } });
  expect(stored()).toEqual([]);
});

it('ends a sign-in held by another running process once the person signs out', async () => {
  const { signIn, finishInBrowser, opened, stored } = fixture();
  await finishInBrowser();
  expect((await signIn()).status).toBe('signed_in');
  // Another process deletes the record; this one still holds the session in memory.
  removeSignIn('azure', JSON.stringify(['t1', 'alice']));
  expect(stored()).toEqual([]);
  expect((await signIn()).status).toBe('waiting');
  expect(opened).toHaveBeenCalledTimes(2);
});

it('deletes the saved sign-in of an account no project uses any more', async () => {
  const { finishInBrowser, stored } = fixture();
  await finishInBrowser();
  const alice = JSON.stringify(['t1', 'alice']);
  // Still some project's account: kept. Nobody's: deleted.
  keepOnlySignIns('azure', [alice, JSON.stringify(['t1', 'bob'])]);
  expect(stored()).toHaveLength(1);
  keepOnlySignIns('azure', [JSON.stringify(['t1', 'bob'])]);
  expect(stored()).toEqual([]);
});

it('lists a project\'s sign-ins from the saved record, without contacting a cloud or opening a browser', async () => {
  const { ctx, shop, finishInBrowser, opened, grants, refuse, signIn } = fixture();
  const list = async () => (await createCommandRegistry(ctx).execute('hv_connections', { view: 'sign-ins', project: shop.name })).data;
  ctx.repos.projects.updatePolicies(shop.id, current => ({ ...current.policies,
    'localLogin.aws': ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'aws', identity: 'arn:aws:iam::123456789012:user/alice' }) }));
  // Chosen but never signed in on AWS; nothing chosen on Google.
  expect(await list()).toEqual({ gcp: { status: 'no_account' }, aws: { status: 'sign_in_needed', account: 'user/alice · 123456789012' }, azure: { status: 'sign_in_needed' } });
  await finishInBrowser();
  const calls = grants.length;
  // After a restart, and past expiry: still signed in, because the next command renews it.
  resetAzureSignIn();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.advanceTimersByTime(2 * 3_600_000);
  expect(await list()).toMatchObject({ azure: { status: 'signed_in', account: 'alice@example.org' } });
  expect(grants).toHaveLength(calls);
  refuse();
  await readOnlyScope.run(true, signIn);
  expect(await list()).toMatchObject({ azure: { status: 'sign_in_needed' } });
  expect(opened).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await list())).not.toMatch(/arm-|rt-/);
});
