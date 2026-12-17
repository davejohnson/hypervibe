import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GoogleAuth } from 'google-auth-library';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as google from '../../adapters/providers/gcp/google-browser-signin.js';
import { resetGoogleLogins } from '../../adapters/providers/gcp/google-operator-login.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { withProjectLogin } from '../project-login.js';
import { resolveRecaptchaConnection } from '../recaptcha-connection.js';
import '../providers.js';

const projectId = 'captcha-source';
const exact = 'sample/app#gcp:captcha-source';
const token = 'synthetic-control-plane-token';
const privateKey = 'synthetic-google-service-account-private-key';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-recaptcha-connect-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  resetGoogleLogins();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'first-app', gitRemoteUrl: 'https://github.com/Sample/App', defaultPlatform: 'railway' });
  const delegated = { ownership: 'delegated', environments: ['staging'], principal: 'app-owner' };
  new SpecStore().replace(project, { version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl,
    secrets: { SITE_KEY: delegated, SERVER_KEY: delegated }, environments: { staging: {
      hosting: { provider: 'railway' }, services: { web: {} },
      recaptcha: { googleProjectId: projectId, allowedDomains: ['app.example.org'], siteKeySlot: 'SITE_KEY', legacySecretSlot: 'SERVER_KEY' },
    } } });
  const command = createCommandRegistry(ctx);
  const GoogleToken = vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockResolvedValue(token);
  const api = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    expect(init?.method ?? 'GET').toBe('GET');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
    if (u.hostname === 'cloudresourcemanager.googleapis.com' && u.pathname === '/v3/projects/' + projectId) {
      return Response.json({ name: 'projects/12345', projectId, state: 'ACTIVE' });
    }
    if (u.hostname === 'recaptchaenterprise.googleapis.com' && u.pathname === '/v1/projects/' + projectId + '/keys') return Response.json({});
    throw new Error('Unexpected Google request');
  });
  vi.stubGlobal('fetch', api);
  const input = { project: project.name, environment: 'staging', provider: 'google-recaptcha', action: 'add' };
  const add = (overrides = {}) => command.execute('hv_connections', { ...input, ...overrides });
  const account = { type: 'service_account', project_id: projectId, client_email: 'key-reader@captcha-source.iam.gserviceaccount.com', private_key: privateKey };
  async function selectGoogleLogin() {
    vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test' });
    vi.spyOn(google, 'signInWithGoogle').mockImplementationOnce(async options => {
      if (!options.accept) throw new Error('Missing account verification');
      await options.accept(token, 3600);
      return token;
    }).mockRejectedValue(new Error('Sign-in cancelled'));
    api.mockResolvedValueOnce(Response.json({ id: 'company', email: 'company@example.org', verified_email: true }));
    expect(await command.execute('hv_connections', { project: project.name, action: 'login', provider: 'cloudrun' }))
      .toMatchObject({ ok: true, data: { account: 'company@example.org' } });
  }
  const verify = () => command.execute('hv_connections', { ...input, action: 'verify' });
  const resolve = () => withProjectLogin(ctx, { project: project.name }, () => resolveRecaptchaConnection(ctx, project, projectId));
  return { ctx, project, add, api, GoogleToken, account, selectGoogleLogin, verify, resolve };
}
describe('first-time Google key access on an app hosted by another provider', () => {
  it('uses the app login to recheck a saved default connection and manage keys after the machine account changes', async () => {
    const f = fixture();
    expect((await f.add()).ok).toBe(true);
    await f.selectGoogleLogin();
    f.GoogleToken.mockClear().mockResolvedValue('personal-token');
    const checked = await f.verify();
    expect(checked).toMatchObject({ ok: true, data: { scope: exact, status: 'verified' } });
    expect(await f.resolve()).toEqual({ token, quotaProject: projectId });
    expect(f.GoogleToken).not.toHaveBeenCalled();
    expect(JSON.stringify(checked)).not.toContain(token);
  });
  it('does not try the machine account when the chosen account cannot renew', async () => {
    const f = fixture();
    await f.selectGoogleLogin();
    resetGoogleLogins();
    f.api.mockClear();
    expect((await f.add()).ok).toBe(false);
    expect(f.GoogleToken).not.toHaveBeenCalled();
    expect(f.api).not.toHaveBeenCalled();
  });
  it('refuses to use the current checkout’s chosen login for another repository’s exact scope', async () => {
    const f = fixture();
    await f.selectGoogleLogin();
    f.api.mockClear();
    execFileSync('git', ['init', '-q'], { cwd: directory });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/Sample/App'], { cwd: directory });
    const result = await runWithWorkspaceDirectories([directory], () => createCommandRegistry(f.ctx).execute('hv_connections', {
      action: 'add', provider: 'google-recaptcha', scope: 'other/app#gcp:captcha-source',
    }));
    expect(result.ok).toBe(false);
    expect(f.api).not.toHaveBeenCalled();
    expect(f.GoogleToken).not.toHaveBeenCalled();
  });
  it('asks for the app outside a checkout before using machine credentials for a repository with a chosen login', async () => {
    const f = fixture();
    await f.selectGoogleLogin();
    f.api.mockClear();
    const result = await runWithWorkspaceDirectories([], () => createCommandRegistry(f.ctx).execute('hv_connections', {
      action: 'add', provider: 'google-recaptcha', scope: exact,
    }));
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/project/i) } });
    expect(f.GoogleToken).not.toHaveBeenCalled();
    expect(f.api).not.toHaveBeenCalled();
  });
  it('keeps an explicitly supplied service account when the app also has a Google login', async () => {
    const f = fixture();
    await f.selectGoogleLogin();
    vi.stubEnv('HV_TEST_GOOGLE_OPERATOR', JSON.stringify(f.account));
    expect((await f.add({ credentialsRef: 'env:HV_TEST_GOOGLE_OPERATOR' })).ok).toBe(true);
    expect(await f.resolve()).toEqual({ token });
    expect(f.GoogleToken).toHaveBeenCalledTimes(2);
  });
  it.each(['adc', 'service account'])('connects using %s through the public command and resolves only the verified repository and Google project', async method => {
    const f = fixture();
    vi.stubEnv('HV_TEST_GOOGLE_OPERATOR', JSON.stringify(f.account));
    const result = await f.add(method === 'adc' ? {} : { credentialsRef: 'env:HV_TEST_GOOGLE_OPERATOR' });
    expect(result).toMatchObject({ ok: true, data: { provider: 'google-recaptcha', scope: exact, status: 'verified' } });
    const row = f.ctx.repos.connections.findByProviderAndScope('google-recaptcha', exact)!;
    expect(row).toBeTruthy();
    expect(f.ctx.repos.connections.findByProviderAndScope('cloudrun', exact)).toBeNull();
    expect(f.api).toHaveBeenCalledTimes(2);
    const auth = f.GoogleToken.mock.contexts[0] as GoogleAuth;
    expect(auth.jsonContent).toEqual(method === 'adc' ? null : f.account);
    for (const [, init] of f.api.mock.calls) expect(new Headers(init?.headers).get('x-goog-user-project')).toBe(method === 'adc' ? projectId : null);
    for (const value of [token, privateKey]) expect(JSON.stringify([result, row])).not.toContain(value);
    expect(await resolveRecaptchaConnection(f.ctx, f.project, projectId)).toEqual({ token, ...(method === 'adc' && { quotaProject: projectId }) });
    expect(await resolveRecaptchaConnection(f.ctx, f.project, 'other-project')).toBeUndefined();
    expect(await resolveRecaptchaConnection(f.ctx, { ...f.project, gitRemoteUrl: 'https://github.com/other/app' }, projectId)).toBeUndefined();
  });
  it('accepts an explicitly selected exact scope without app setup, and refuses wildcards and global connections', async () => {
    const f = fixture();
    const command = createCommandRegistry(f.ctx);
    const add = (scope: string) => command.execute('hv_connections', { provider: 'google-recaptcha', action: 'add', scope });
    expect(await add('global')).toMatchObject({ ok: false });
    expect(await add('sample/*#gcp:captcha-source')).toMatchObject({ ok: false });
    expect(f.GoogleToken).not.toHaveBeenCalled();
    expect(await add('Sample/App#gcp:captcha-source')).toMatchObject({ ok: true, data: { scope: exact } });
    expect(await resolveRecaptchaConnection(f.ctx, f.project, projectId)).toMatchObject({ token });
  });
  it('refuses a mismatched destination or Google account before saving or contacting Google', async () => {
    const f = fixture();
    expect(await f.add({ scope: 'other/app#gcp:captcha-source' })).toMatchObject({ ok: false });
    expect(await f.add({ scope: 'sample/app#gcp:other-source' })).toMatchObject({ ok: false });
    vi.stubEnv('HV_TEST_GOOGLE_OPERATOR', JSON.stringify({ ...f.account, project_id: 'other-source' }));
    expect(await f.add({ credentialsRef: 'env:HV_TEST_GOOGLE_OPERATOR' })).toMatchObject({ ok: false });
    vi.stubEnv('HV_TEST_GOOGLE_OPERATOR', JSON.stringify({ ...f.account, client_email: 'key-reader@another-project.iam.gserviceaccount.com' }));
    expect(await f.add({ credentialsRef: 'env:HV_TEST_GOOGLE_OPERATOR' })).toMatchObject({ ok: false });
    expect(f.ctx.repos.connections.findAllByProvider('google-recaptcha')).toEqual([]);
    expect(f.GoogleToken).not.toHaveBeenCalled();
    expect(f.api).not.toHaveBeenCalled();
  });
  it('preserves an authenticated disabled-API message and refuses a failed saved connection', async () => {
    const f = fixture();
    f.api.mockResolvedValueOnce(Response.json({ name: 'projects/12345', projectId, state: 'ACTIVE' }));
    f.api.mockResolvedValueOnce(Response.json({ error: { message: privateKey, details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED',
      metadata: { service: 'recaptchaenterprise.googleapis.com', consumer: 'projects/12345' },
    }] } }, { status: 403 }));
    const result = await f.add();
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('hv_connections action="prepare" provider="google-recaptcha"');
    expect(result.error?.message).toContain('scope="sample/app#gcp:captcha-source"');
    expect(JSON.stringify(result)).not.toContain(privateKey);
    expect(await resolveRecaptchaConnection(f.ctx, f.project, projectId)).toHaveProperty('blocked');
  });
});
