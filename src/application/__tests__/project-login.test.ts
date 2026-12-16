import * as awsLogin from '../aws-sign-in.js';
import * as azureLogin from '../azure-sign-in.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GoogleAuth, UserRefreshClient } from 'google-auth-library';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as google from '../../adapters/providers/gcp/google-browser-signin.js';
import { resetGoogleLogins } from '../../adapters/providers/gcp/google-operator-login.js';
import { getDb } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { getDefaultAdminAccessToken } from '../../domain/services/cloud-prepare.execute.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { projectGoogleLogin, withProjectLogin } from '../project-login.js';
import { readLocalCloudLogin } from '../cloud-login.js';
import { awsSignIns, signInToAws } from '../aws-sign-in.js';
import { azureSignIns, signInToAzure } from '../azure-sign-in.js';
import { commandSuccess } from '../results.js';
import { saveSignIn } from '../saved-sign-ins.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-login-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => {
  resetGoogleLogins();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const shop = ctx.repos.projects.create({ name: 'shop' });
  const blog = ctx.repos.projects.create({ name: 'blog' });
  const login = (project: string, extra = {}) => commands.execute('hv_connections', { project, provider: 'cloudrun', action: 'login', ...extra });
  const token = (project: string) => withProjectLogin(createCommandContext(), { project }, getDefaultAdminAccessToken);
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test' });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!String(url).endsWith('/userinfo')) throw new Error('Unexpected request');
    const id = init.headers.Authorization.split('-')[1];
    return Response.json({ id, email: id + '@example.org', verified_email: true });
  }));
  const browser = vi.spyOn(google, 'signInWithGoogle');
  const answer = (user: string, suffix = 'first') => browser.mockImplementationOnce(async options => {
    const access = 'token-' + user + '-' + suffix;
    await options.accept!(access, 3600);
    return access;
  });
  return { ctx, shop, blog, login, token, browser, answer };
}

it('keeps two personal Google logins across commands, renews only the expired one and rejects another account', async () => {
  const { ctx, shop, blog, login, token, browser, answer } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  const ambient = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('wrong login'));
  answer('alice');
  const first = await login(shop.name);
  expect(first).toMatchObject({ ok: true, data: { account: 'alice@example.org' } });
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'signed_in', account: 'alice@example.org' });
  vi.advanceTimersByTime(30 * 60_000);
  answer('bob');
  expect(await login(blog.id)).toMatchObject({ ok: true, data: { account: 'bob@example.org' } });
  expect(JSON.stringify([first, ctx.repos.projects.findById(shop.id)])).not.toContain('token-alice');
  expect(JSON.stringify(ctx.repos.projects.findById(shop.id))).not.toContain('alice');
  expect(await Promise.all([token(shop.id), token(blog.name)])).toEqual(['token-alice-first', 'token-bob-first']);
  vi.advanceTimersByTime(31 * 60_000);
  const report = await withProjectLogin(ctx, { project: shop.id }, () => readLocalCloudLogin({ provider: 'gcp', projectId: 'production' }));
  expect(report.status).toBe('not_signed_in');
  expect(browser).toHaveBeenCalledTimes(2);
  answer('bob');
  await expect(token(shop.name)).rejects.toThrow(/choose|chose/);
  answer('alice', 'renewed');
  expect(await Promise.all([token(shop.name), token(blog.id), token(shop.id)])).toEqual(['token-alice-renewed', 'token-bob-first', 'token-alice-renewed']);
  expect(browser).toHaveBeenCalledTimes(4);
  expect(browser.mock.calls[3]![0].loginHint).toBe('alice');
  expect(ambient).not.toHaveBeenCalled();
});

// A status check runs unattended, from the companion apps and from agents.
// Every route to a sign-in page must stop there and say how to sign in.
it('never opens a sign-in page from a read-only command on any cloud', async () => {
  const { ctx, shop, blog, login, token, browser, answer } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('no local login'));
  answer('alice');
  expect((await login(shop.name)).ok).toBe(true);
  // The session is gone, as it is in every newly started server.
  vi.advanceTimersByTime(61 * 60_000);
  const commands = createCommandRegistry(ctx);
  const opened = vi.fn();
  vi.spyOn(commands.get('hv_status')!, 'execute').mockImplementation(async input => commandSuccess({
    google: await getDefaultAdminAccessToken().catch((error: Error) => error.message),
    aws: await signInToAws({ region: 'us-east-1', context: { project: String(input.project) }, openBrowser: opened, waitMs: 0 }),
    azure: await signInToAzure({ context: { project: String(input.project) }, openBrowser: opened, waitMs: 0 }),
  }));
  // shop remembers a personal Google account; blog has no login of any kind.
  for (const project of [shop.name, blog.name]) {
    expect(await commands.execute('hv_status', { project })).toMatchObject({ ok: true, data: {
      google: expect.stringMatching(/action="login" provider="cloudrun"/),
      aws: { status: 'failed', message: expect.stringMatching(/action="login" provider="aws"/) },
      azure: { status: 'failed', message: expect.stringMatching(/action="login" provider="azure"/) },
    } });
  }
  expect(browser).toHaveBeenCalledTimes(1);
  expect(opened).not.toHaveBeenCalled();
  // A command the person asked to change things may still sign them in.
  answer('alice', 'renewed');
  expect(await token(shop.name)).toBe('token-alice-renewed');
});

it('keeps a Google sign-in across a restart, renews it without a browser and ends it on sign-out', async () => {
  const { ctx, shop, blog, login, token, browser } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('no local login'));
  const renewals: string[] = [];
  let refuse = false;
  const userinfo = vi.mocked(fetch).getMockImplementation()!;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
    if (String(url) !== 'https://oauth2.googleapis.com/token') return userinfo(url, init);
    const form = new URLSearchParams(String(init.body));
    renewals.push([form.get('grant_type'), form.get('refresh_token'), form.get('client_id')].join(' '));
    return refuse ? Response.json({ error: 'invalid_grant' }, { status: 400 })
      : Response.json({ access_token: 'token-alice-renewed' + renewals.length, expires_in: 3600 });
  }));
  // Google hands a renewal credential only to a sign-in that asked for one.
  browser.mockImplementationOnce(async options => {
    expect(options.offline).toBe(true);
    await options.accept!('token-alice-first', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-alice' });
    return 'token-alice-first';
  });
  expect((await login(shop.name)).ok).toBe(true);
  const stored = () => getDb().prepare('SELECT status, session_encrypted FROM cloud_sign_ins').all() as { status: string; session_encrypted: string | null }[];
  expect(stored()).toMatchObject([{ status: 'active', session_encrypted: expect.not.stringMatching(/refresh-alice|token-alice|alice@/) }]);

  // A new process: the saved session is used as it is, then renewed once it expires, even by a status check.
  resetGoogleLogins();
  expect(await token(shop.name)).toBe('token-alice-first');
  vi.advanceTimersByTime(61 * 60_000);
  resetGoogleLogins();
  const commands = createCommandRegistry(ctx);
  // Command results redact tokens, so the status check reports what it obtained out of band.
  const status = async (project: string) => {
    let obtained = '';
    vi.spyOn(commands.get('hv_status')!, 'execute').mockImplementationOnce(async () => {
      obtained = await getDefaultAdminAccessToken().catch((error: Error) => error.message);
      return commandSuccess({});
    });
    await commands.execute('hv_status', { project });
    return obtained;
  };
  expect(await status(shop.name)).toBe('token-alice-renewed1');
  expect(renewals).toEqual(['refresh_token refresh-alice test']);
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'signed_in', account: 'alice@example.org' });
  // A project that chose another account has no claim on it and renews only its own.
  browser.mockImplementationOnce(async options => {
    await options.accept!('token-bob-first', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-bob' });
    return 'token-bob-first';
  });
  expect((await login(blog.name)).ok).toBe(true);
  expect(await status(blog.name)).toBe('token-bob-first');
  expect(await status(shop.name)).toBe('token-alice-renewed1');
  expect(stored()).toHaveLength(2);

  // Google refusing renewal asks the person, but never from a status check.
  vi.advanceTimersByTime(61 * 60_000);
  resetGoogleLogins();
  refuse = true;
  expect(await status(shop.name)).toMatch(/action="login"/);
  expect(stored()).toContainEqual({ status: 'needs_person', session_encrypted: null });
  expect(renewals.at(-1)).toBe('refresh_token refresh-alice test');
  expect(browser).toHaveBeenCalledTimes(2);

  // Signing in again restores it; signing out deletes it and ends the copy in memory.
  refuse = false;
  browser.mockImplementationOnce(async options => {
    await options.accept!('token-alice-again', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-alice-2' });
    return 'token-alice-again';
  });
  expect(await token(shop.name)).toBe('token-alice-again');
  expect(await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'cloudrun' })).toMatchObject({ ok: true, data: { status: 'signed_out' } });
  expect(stored()).toHaveLength(1);
  expect(await status(shop.name)).toMatch(/action="login"/);

  // A sign-out by another process, which cannot reach this one's memory, ends the copy held here too.
  expect(await status(blog.name)).toMatch(/renewed/);
  expect(renewals.at(-1)).toBe('refresh_token refresh-bob test');
  getDb().prepare('DELETE FROM cloud_sign_ins').run();
  expect(await status(blog.name)).toMatch(/action="login"/);
});

it('never accepts confirmation or credentials on login, and keeps the previous choice after a cancelled switch', async () => {
  const { shop, login, token, browser, answer } = fixture();
  for (const extra of [{ confirm: true }, { credentials: { key: 'secret' } }, { provider: 'github' }, { scope: '*' }]) {
    expect(await login(shop.name, extra)).toMatchObject({ ok: false });
  }
  expect(browser).not.toHaveBeenCalled();
  answer('alice');
  expect((await login(shop.name)).ok).toBe(true);
  browser.mockRejectedValueOnce(new Error('cancelled'));
  expect((await login(shop.name)).ok).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-first');
  answer('bob');
  expect((await login(shop.name)).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-bob-first');
});

it('refuses a different AWS principal or Microsoft tenant before the sign-in can reach a setup review', async () => {
  const { ctx, shop } = fixture();
  const aws = (user: string) => ({ identityArn: 'arn:aws:iam::123456789012:user/' + user, accountId: '123456789012',
    accessKeyId: 'key', secretAccessKey: 'secret', sessionToken: 'session', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const azure = (tenantId: string) => ({ tenantId, userObjectId: 'person', username: 'user', accessToken: 'arm',
    refreshToken: 'refresh', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const save = (provider: string, identity: string) => ctx.secretStore.encryptObject({ projectId: shop.id, provider, identity });
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.aws': save('aws', aws('alice').identityArn), 'localLogin.azure': save('azure', JSON.stringify(['home', 'person'])),
  }));
  await withProjectLogin(ctx, { project: shop.name }, async () => {
    const first = awsSignIns.forProject(shop.name);
    expect(() => first.accept(aws('bob'))).toThrow(/account/);
    first.accept(aws('alice'));
    first.held.current = aws('alice');
    // A completed sign-in for a chosen account is also saved; one signed out elsewhere would not be reused.
    saveSignIn('aws', aws('alice').identityArn, aws('alice'));
    expect(await signInToAws({ region: 'us-east-1', context: { project: shop.name }, openBrowser: vi.fn(), waitMs: 1 })).toMatchObject({ session: { identityArn: aws('alice').identityArn } });
    const second = azureSignIns.forProject(shop.name);
    expect(() => second.accept(azure('unrelated'))).toThrow(/account/);
    second.accept(azure('home'));
  });
});

it('reopens a named expired Google user file in the browser and refuses an unrelated account', async () => {
  const { shop, token, answer, browser } = fixture();
  const source = join(directory, 'user.json');
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', source);
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'shop');
  vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockRejectedValue(new Error('invalid_grant'));
  const credentials = { type: 'authorized_user', client_id: 'test', client_secret: 'secret', refresh_token: 'expired' };
  writeFileSync(source, JSON.stringify(credentials));
  await expect(token(shop.name)).rejects.toThrow(/action="login"/);
  expect(browser).not.toHaveBeenCalled();
  writeFileSync(source, JSON.stringify({ ...credentials, account: 'alice@example.org' }));
  answer('bob');
  await expect(token(shop.name)).rejects.toThrow(/account/);
  answer('alice');
  await expect(token(shop.name)).resolves.toBe('token-alice-first');
  expect(browser.mock.calls[1]![0].loginHint).toBe('alice@example.org');
  answer('alice', 'chosen');
  const commands = createCommandRegistry(createCommandContext());
  expect((await commands.execute('hv_connections', { action: 'login', project: shop.name, provider: 'cloudrun' })).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-alice-chosen');
  expect(JSON.parse(readFileSync(source, 'utf8')).refresh_token).toBe('expired');
});

it.skipIf(process.platform === 'win32')('isolates an installed gcloud browser login from the shell and removes its temporary ADC', async () => {
  const { shop, login, token, browser } = fixture();
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  const cli = join(directory, 'gcloud');
  writeFileSync(cli, `#!/bin/sh
set -eu
test "$*" = 'auth application-default login --launch-browser --disable-quota-project --quiet'
test -z "\${GOOGLE_APPLICATION_CREDENTIALS-}"
test "$CLOUDSDK_CONFIG" = "$PWD"
printf '%s' "$PWD" > "${directory}/observed"
printf '%s' '{"type":"authorized_user","client_id":"fake","client_secret":"fake","refresh_token":"temporary"}' > application_default_credentials.json
`, { mode: 0o700 });
  vi.stubEnv('PATH', directory);
  vi.stubEnv('CLOUDSDK_CONFIG', directory);
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'existing-file');
  vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockImplementation(async function (this: UserRefreshClient) {
    this.credentials.expiry_date = Date.now() + 3_600_000;
    return { token: 'token-alice-cli' };
  });
  expect(await login(shop.id)).toMatchObject({ ok: true, data: { account: 'alice@example.org' } });
  expect(browser).not.toHaveBeenCalled();
  expect(process.env.CLOUDSDK_CONFIG).toBe(directory);
  expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBe('existing-file');
  expect(existsSync(readFileSync(join(directory, 'observed'), 'utf8'))).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-cli');
  // The temporary file is gone; what renews the sign-in is kept only encrypted.
  expect(getDb().prepare('SELECT status, session_encrypted FROM cloud_sign_ins').all())
    .toMatchObject([{ status: 'active', session_encrypted: expect.not.stringMatching(/temporary|token-alice/) }]);
});

it('keeps the first completed choice if an older browser tab finishes later', async () => {
  const { shop, login, token, browser, answer } = fixture();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  browser.mockImplementationOnce(async options => {
    await wait;
    await options.accept!('token-old-login', 3600);
    return 'token-old-login';
  });
  const old = login(shop.id);
  await vi.waitFor(() => expect(browser).toHaveBeenCalledOnce());
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  finish();
  expect((await old).ok).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-first');
});

it.each(['aws', 'azure'])('picks up the pending %s login when the agent retries', async provider => {
  const { login, shop, blog } = fixture();
  const options = { openBrowser: vi.fn(), waitMs: 1 };
  const aws = awsLogin.signInToAws;
  const azure = azureLogin.signInToAzure;
  vi.spyOn(awsLogin, 'signInToAws').mockImplementation(params => aws({ ...params, ...options }));
  vi.spyOn(azureLogin, 'signInToAzure').mockImplementation(params => azure({ ...params, ...options }));
  const first = await login(shop.name, { provider });
  expect(first).toMatchObject({ ok: true, data: { status: 'waiting' } });
  const other = await login(blog.name, { provider });
  expect(other.data).not.toEqual(first.data);
  expect((await login(shop.id, { provider })).data).toEqual(first.data);
  expect(options.openBrowser).toHaveBeenCalledTimes(2);
});

it('recovers an unreadable project choice through a fresh login without using another account', async () => {
  const { ctx, shop, token, login, answer, browser } = fixture();
  ctx.repos.projects.updatePolicies(shop.id, () => ({ 'localLogin.cloudrun': 'corrupt' }));
  await expect(token(shop.name)).rejects.toThrow(/action="login"/);
  expect(browser).not.toHaveBeenCalled();
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-alice-first');
});

it.skipIf(process.platform === 'win32')('distinguishes missing gcloud from a sign-in that did not produce credentials', async () => {
  const { shop, login } = fixture();
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  vi.stubEnv('PATH', directory);
  expect(JSON.stringify(await login(shop.id))).toContain('install the Google Cloud CLI');
  writeFileSync(join(directory, 'gcloud'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const failed = await login(shop.id);
  expect(failed.ok).toBe(false);
  expect(JSON.stringify(failed)).toContain('sign-in did not finish');
  expect(JSON.stringify(failed)).not.toContain('install the Google Cloud CLI');
});
