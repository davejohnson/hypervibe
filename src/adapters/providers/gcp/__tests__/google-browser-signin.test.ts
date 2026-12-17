import { describe, expect, it, vi } from 'vitest';
import { signInWithGoogle } from '../google-browser-signin.js';

async function startFromContextPage(pageUrl: string): Promise<{ pageHtml: string; authUrl: string }> {
  const pageResponse = await fetch(pageUrl);
  expect(pageResponse.status).toBe(200);
  const pageHtml = await pageResponse.text();
  const startUrl = pageUrl.replace('/connect/', '/start/');
  const redirect = await fetch(startUrl, { redirect: 'manual' });
  expect(redirect.status).toBe(302);
  const authUrl = redirect.headers.get('location')!;
  return { pageHtml, authUrl };
}

function callbackFrom(authUrl: string, overrides: Record<string, string | null> = {}): string {
  const auth = new URL(authUrl);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'auth-code');
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) callback.searchParams.delete(key); else callback.searchParams.set(key, value);
  }
  return callback.toString();
}

describe('Google browser sign-in', () => {
  it('shows Hypervibe project context first, redirects with PKCE and keeps only an in-memory access token', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      return Response.json({ access_token: 'admin-token' });
    });
    let pageUrl = '';
    let pageHtml = '';
    let authUrl = '';
    let callbackDone: Promise<void> | undefined;
    let callbackHtml = '';
    let callbackHeaders: Headers | undefined;
    const token = await signInWithGoogle({
      client: { clientId: 'client.apps.googleusercontent.com' },
      loginHint: 'alice@example.org',
      context: { agent: 'Claude Code', project: 'acme-web', repository: 'acme/web', purpose: 'plan staging on Google Cloud' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser: (url) => {
        pageUrl = url;
        callbackDone = startFromContextPage(url).then(async (started) => {
          pageHtml = started.pageHtml;
          authUrl = started.authUrl;
          const res = await fetch(callbackFrom(authUrl));
          callbackHeaders = res.headers;
          callbackHtml = await res.text();
        });
      },
    });
    await callbackDone;
    expect(token).toBe('admin-token');
    expect(pageUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/connect\/[A-Za-z0-9_-]+$/);
    expect(pageHtml).toContain('Sign in to Google Cloud · acme-web');
    expect(pageHtml).toContain('Claude Code');
    expect(pageHtml).toContain('acme-web (acme/web)');
    expect(pageHtml).toContain('alice@example.org');
    expect(pageHtml).toContain('Sign in with Google');
    expect(callbackHtml).toContain('class="local-mast"');
    expect(callbackHtml).toContain('class="task-panel"');
    expect(callbackHeaders?.get('x-content-type-options')).toBe('nosniff');
    expect(callbackHeaders?.get('x-frame-options')).toBe('DENY');
    expect(callbackHeaders?.get('content-security-policy')).not.toContain('unsafe-inline');
    const params = new URL(authUrl).searchParams;
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('access_type')).toBe('online');
    expect(params.get('login_hint')).toBe('alice@example.org');
  });

  it('ignores a callback with the wrong state and fails cleanly when the user cancels', async () => {
    const fetchImpl = vi.fn();
    await expect(signInWithGoogle({
      client: { clientId: 'client' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser: async (url) => {
        const { authUrl } = await startFromContextPage(url);
        const forged = await fetch(callbackFrom(authUrl, { state: 'forged' }));
        expect(forged.status).toBe(400);
        await fetch(callbackFrom(authUrl, { code: null, error: 'access_denied' }));
      },
    })).rejects.toThrow(/cancelled/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('asks Google for a renewal credential only for a sign-in that will be kept, and hands it on', async () => {
  const accept = vi.fn();
  let authUrl = '';
  let page: Promise<string> | undefined;
  await signInWithGoogle({
    client: { clientId: 'client', clientSecret: 'shh' }, offline: true, accept,
    fetchImpl: (async () => Response.json({ access_token: 'access', refresh_token: 'renew-me', expires_in: 3600 })) as typeof fetch,
    openBrowser: url => {
      page = startFromContextPage(url).then(async (started) => {
        authUrl = started.authUrl;
        return (await fetch(callbackFrom(authUrl))).text();
      });
    },
  });
  const params = new URL(authUrl).searchParams;
  expect(params.get('access_type')).toBe('offline');
  expect(params.get('prompt')).toContain('consent');
  expect(accept).toHaveBeenCalledWith('access', 3600, expect.any(Function), { clientId: 'client', clientSecret: 'shh', refreshToken: 'renew-me' });
  expect(await page).toContain('saved encrypted on this computer');
  expect(await page).not.toMatch(/renew-me|shh/);

  // Google returned nothing to renew with: the page does not claim the sign-in is saved.
  await signInWithGoogle({
    client: { clientId: 'client' }, offline: true, accept,
    fetchImpl: (async () => Response.json({ access_token: 'access' })) as typeof fetch,
    openBrowser: url => {
      page = startFromContextPage(url).then(async (started) => (await fetch(callbackFrom(started.authUrl))).text());
    },
  });
  expect(await page).toContain('Signed in');
  expect(await page).not.toContain('saved encrypted on this computer');
});

it('cannot save a Google login when the person cancelled during the token exchange', async () => {
  let pageUrl = '';
  let release!: (value: Response) => void;
  const exchange = new Promise<Response>(resolve => { release = resolve; });
  const accept = vi.fn();
  const fetchImpl = vi.fn(() => exchange);
  const signIn = signInWithGoogle({ client: { clientId: 'test' }, openBrowser: value => { pageUrl = value; }, fetchImpl, accept });
  const cancelled = expect(signIn).rejects.toThrow(/cancelled/);
  await vi.waitFor(() => expect(pageUrl).not.toBe(''));
  const { authUrl } = await startFromContextPage(pageUrl);
  const callback = fetch(callbackFrom(authUrl));
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
  expect((await fetch(callbackFrom(authUrl))).status).toBe(409);
  expect(fetchImpl).toHaveBeenCalledOnce();
  await fetch(callbackFrom(authUrl, { code: null, error: 'access_denied' }));
  release(Response.json({ access_token: 'late' }));
  await Promise.all([cancelled, callback]);
  expect(accept).not.toHaveBeenCalled();
});
