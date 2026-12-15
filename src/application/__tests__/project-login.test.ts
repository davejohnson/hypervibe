import * as awsLogin from '../aws-sign-in.js';
import * as azureLogin from '../azure-sign-in.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GoogleAuth, UserRefreshClient } from 'google-auth-library';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as google from '../../adapters/providers/gcp/google-browser-signin.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { getDefaultAdminAccessToken } from '../../domain/services/cloud-prepare.execute.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { withProjectLogin } from '../project-login.js';
import { readLocalCloudLogin } from '../cloud-login.js';
import { awsSignIns, signInToAws } from '../aws-sign-in.js';
import { azureSignIns } from '../azure-sign-in.js';
import { operatorLogin, removalOperator } from '../../lib/operator-login.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-login-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => {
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

it('shows each project’s chosen account without opening a browser or returning credentials', async () => {
  const { shop, blog, ctx, browser, answer, login } = fixture();
  const view = (project: string, extra = {}) => createCommandRegistry(ctx).execute('hv_connections', { view: 'project-logins', project, ...extra });
  vi.useFakeTimers({ toFake: ['Date'] });
  expect(await view(shop.id)).toMatchObject({ ok: true, data: { project: 'shop', projectId: shop.id,
    cloudrun: { status: 'default' }, aws: { status: 'default' }, azure: { status: 'default' } } });
  for (const extra of [{ action: 'login', provider: 'aws' }, { confirm: true }, { provider: 'azure' }]) {
    expect((await view(shop.name, extra)).ok).toBe(false);
  }
  expect(browser).not.toHaveBeenCalled();
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  vi.advanceTimersByTime(30 * 60_000);
  answer('bob');
  expect((await login(blog.name)).ok).toBe(true);
  expect((await view(shop.name)).data).toMatchObject({ cloudrun: { account: 'alice@example.org', status: 'signed_in' } });
  vi.advanceTimersByTime(31 * 60_000);
  const [a, b] = await Promise.all([view(shop.id), view(blog.id)]);
  expect(a.data).toMatchObject({ cloudrun: { account: 'alice@example.org', status: 'selected' } });
  expect(b.data).toMatchObject({ cloudrun: { account: 'bob@example.org', status: 'signed_in' } });
  expect(JSON.stringify(a)).not.toMatch(/token-|bob|localLogin/);
  expect(JSON.stringify(b)).not.toMatch(/token-|alice|localLogin/);
  expect(browser).toHaveBeenCalledTimes(2);
});

it('refuses another project’s encrypted choice and keeps identity-only upgrades readable', async () => {
  const { ctx, shop, blog, browser, answer, login } = fixture();
  answer('alice');
  await login(shop.id);
  const other = ctx.repos.projects.findById(shop.id)?.policies['localLogin.cloudrun'];
  ctx.repos.projects.updatePolicies(blog.id, () => ({
    'localLogin.cloudrun': other,
    'localLogin.azure': ctx.secretStore.encryptObject({ projectId: blog.id, provider: 'azure', identity: 'private-id' }),
  }));
  const read = await createCommandRegistry(ctx).execute('hv_connections', { view: 'project-logins', project: blog.name });
  expect(read.data).toMatchObject({ cloudrun: { status: 'unavailable' }, azure: { status: 'selected' } });
  expect(JSON.stringify(read)).not.toMatch(/alice|private-id|token-/);
  expect(browser).toHaveBeenCalledOnce();
});

it('keeps two personal Google logins across commands, renews only the expired one and rejects another account', async () => {
  const { ctx, shop, blog, login, token, browser, answer } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  const ambient = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('wrong login'));
  answer('alice');
  const first = await login(shop.name);
  expect(first).toMatchObject({ ok: true, data: { account: 'alice@example.org' } });
  const reviewKey = () => withProjectLogin(ctx, { project: shop.id }, () => removalOperator(shop, 'cloudrun'));
  const beforeRenewal = reviewKey();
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
  expect(reviewKey()).toBe(beforeRenewal);
  expect(ambient).not.toHaveBeenCalled();
});

it('reuses both Google choices in fresh chat runtimes and refuses an old account after a switch', async () => {
  const { ctx, shop, blog, login, answer, browser } = fixture();
  answer('alice');
  await login(shop.name);
  answer('bob');
  await login(blog.name);
  const original = ctx.repos.projects.findById(shop.id);
  expect(JSON.stringify(original)).not.toMatch(/alice|token-|refresh_token/);
  const previous = withProjectLogin(ctx, { project: shop.id }, () => operatorLogin('cloudrun'));
  vi.resetModules();
  const fresh = await import('../../adapters/providers/gcp/google-operator-login.js');
  const read = (project: string) => withProjectLogin(ctx, { project }, async () => {
    const choice = operatorLogin('cloudrun');
    if (!choice) throw new Error('Missing project choice');
    return fresh.selectedGoogleToken(choice, false);
  });
  expect(await Promise.all([read(shop.id), read(blog.id)])).toEqual(['token-alice-first', 'token-bob-first']);
  answer('charlie');
  await login(shop.name);
  if (!previous) throw new Error('Missing original account');
  await expect(fresh.selectedGoogleToken(previous, false)).rejects.toThrow();
  expect(await Promise.all([read(shop.id), read(blog.id)])).toEqual(['token-charlie-first', 'token-bob-first']);
  expect(browser).toHaveBeenCalledTimes(3);
});

it('refuses copied access from another project or an earlier choice, even for the same user', async () => {
  const { ctx, shop, blog, login, token, answer, browser } = fixture();
  answer('alice');
  await login(shop.id);
  const old = ctx.repos.projects.findById(shop.id)?.policies['localAccess.cloudrun'];
  expect(typeof old).toBe('string');
  for (const project of [blog, shop]) {
    answer('alice', 'second');
    await login(project.id);
    ctx.repos.projects.updatePolicies(project.id, current => ({ ...current.policies, 'localAccess.cloudrun': old }));
    const result = await createCommandRegistry(ctx).execute('hv_connections', { view: 'project-logins', project: project.id });
    expect(result.data).toMatchObject({ cloudrun: { status: 'unavailable' } });
    await expect(token(project.id)).rejects.toThrow(/action="login"/);
  }
  expect(browser).toHaveBeenCalledTimes(3);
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
    expect(await signInToAws({ region: 'us-east-1', context: { project: shop.name } })).toMatchObject({ session: { identityArn: aws('alice').identityArn } });
    const second = azureSignIns.forProject(shop.name);
    expect(() => second.accept(azure('unrelated'))).toThrow(/account/);
    second.accept(azure('home'));
  });
  const encrypted = ctx.repos.projects.findById(shop.id)?.policies['localAccess.azure'];
  if (typeof encrypted !== 'string') throw new Error('Missing Azure access');
  const record = ctx.secretStore.decryptObject(encrypted);
  expect(record).toMatchObject({ access: { accessToken: 'arm', tenantId: 'home' } });
  expect(JSON.stringify(record)).not.toContain('refresh');
  await withProjectLogin(ctx, { project: shop.id }, async () => {
    const result = await signInToAws({ region: 'us-east-1', context: { project: shop.name } });
    if (result.status !== 'signed_in') throw new Error('Missing AWS session');
    awsLogin.discardAwsSignInSession(result.session);
    expect(operatorLogin('aws')?.readAccess?.()).toBeUndefined();
    const view = await createCommandRegistry(ctx).execute('hv_connections', { view: 'project-logins', project: shop.id });
    expect(view.data).toMatchObject({ aws: { status: 'selected' }, azure: { status: 'signed_in', account: 'user' } });
  });
});

it('refuses an AWS review and its pending session after a second chat rejects access', async () => {
  const { ctx, shop } = fixture();
  const session = { identityArn: 'arn:aws:iam::123456789012:user/alice', accountId: '123456789012',
    accessKeyId: 'key', secretAccessKey: 'secret', sessionToken: 'session', expiresAt: new Date(Date.now() + 300_000).toISOString() };
  const selected = ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'aws', identity: session.identityArn });
  ctx.repos.projects.updatePolicies(shop.id, () => ({ 'localLogin.aws': selected }));
  const page = withProjectLogin(ctx, { project: shop.name }, () => awsSignIns.forProject(shop.name));
  page.accept(session);
  page.held.current = session;
  page.held.pending = Promise.resolve({ status: 'failed', message: 'Old page' });
  expect(page.isCurrent?.()).toBe(true);
  withProjectLogin(ctx, { project: shop.name }, () => awsLogin.discardAwsSignInSession({ ...session }));
  const retry = await withProjectLogin(ctx, { project: shop.name }, () =>
    signInToAws({ region: 'us-east-1', context: { project: shop.name }, waitMs: 1, openBrowser: vi.fn() }));
  expect({ review: page.isCurrent?.(), retry: retry.status }).toEqual({ review: false, retry: 'waiting' });
});

it('keeps a newer Microsoft choice when an older browser callback finishes in another chat', async () => {
  const { ctx, shop, login } = fixture();
  let finishOld!: () => void;
  const wait = new Promise<void>(resolve => { finishOld = resolve; });
  const signIn = vi.spyOn(azureLogin, 'signInToAzure');
  for (const user of ['old', 'new']) {
    signIn.mockImplementationOnce(async params => {
      const page = azureSignIns.forProject(shop.name, params.remember);
      if (user === 'old') await wait;
      const session = { tenantId: 'home', userObjectId: user, username: user + '@example.org', accessToken: 'arm-' + user,
        refreshToken: 'private', expiresAt: new Date(Date.now() + 300_000).toISOString() };
      page.accept(session, session.username);
      return { status: 'signed_in', session };
    });
  }
  const old = login(shop.name, { provider: 'azure' });
  await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce());
  expect((await login(shop.id, { provider: 'azure' })).ok).toBe(true);
  finishOld();
  expect((await old).ok).toBe(false);
  azureSignIns.clear();
  const view = await createCommandRegistry(ctx).execute('hv_connections', { view: 'project-logins', project: shop.id });
  expect(view.data).toMatchObject({ azure: { account: 'new@example.org', status: 'signed_in' } });
  expect(JSON.stringify(view)).not.toMatch(/arm-|private|old@example/);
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
});

it.skipIf(process.platform === 'win32')('cleans up an interrupted gcloud sign-in without changing the project account', async () => {
  const { ctx, shop, login } = fixture();
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  vi.stubEnv('PATH', directory);
  writeFileSync(join(directory, 'gcloud'), `#!/bin/sh
echo temporary > application_default_credentials.json
printf '%s' "$PWD" > "${directory}/observed"
exec /bin/sleep 10
`, { mode: 0o700 });
  // Deliver termination only to the login we started, never to the test runner.
  const keepAlive = () => {};
  process.on('SIGTERM', keepAlive);
  const existing = process.listeners('SIGTERM');
  try {
    const pending = login(shop.id);
    await vi.waitFor(() => expect(existsSync(join(directory, 'observed'))).toBe(true));
    const dir = readFileSync(join(directory, 'observed'), 'utf8');
    const handlers = process.listeners('SIGTERM').filter(fn => !existing.includes(fn));
    expect(handlers).toHaveLength(1);
    handlers[0]!('SIGTERM');
    handlers[0]!('SIGTERM');
    expect((await pending).ok).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(process.listeners('SIGTERM')).toEqual(existing);
    expect(ctx.repos.projects.findById(shop.id)?.policies['localLogin.cloudrun']).toBeUndefined();
  } finally {
    process.off('SIGTERM', keepAlive);
  }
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
