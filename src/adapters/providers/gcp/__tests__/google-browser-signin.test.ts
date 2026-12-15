import { describe, expect, it, vi } from 'vitest';
import { signInWithGoogle } from '../google-browser-signin.js';

function callbackFrom(url: string, overrides: Record<string, string | null> = {}): string {
  const auth = new URL(url);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'auth-code');
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) callback.searchParams.delete(key); else callback.searchParams.set(key, value);
  }
  return callback.toString();
}

describe('Google browser sign-in', () => {
  it('exchanges the code with PKCE over a loopback redirect and keeps only an in-memory access token', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      return Response.json({ access_token: 'admin-token' });
    });
    let authUrl = '';
    let callbackDone: Promise<void> | undefined;
    let callbackHtml = '';
    let callbackHeaders: Headers | undefined;
    const token = await signInWithGoogle({
      client: { clientId: 'client.apps.googleusercontent.com' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser: (url) => {
        authUrl = url;
        callbackDone = fetch(callbackFrom(url)).then(async (res) => { callbackHeaders = res.headers; callbackHtml = await res.text(); });
      },
    });
    await callbackDone;
    expect(token).toBe('admin-token');
    expect(callbackHtml).toContain('class="local-mast"');
    expect(callbackHtml).toContain('class="task-panel"');
    expect(callbackHeaders?.get('x-content-type-options')).toBe('nosniff');
    expect(callbackHeaders?.get('x-frame-options')).toBe('DENY');
    expect(callbackHeaders?.get('content-security-policy')).not.toContain('unsafe-inline');
    const params = new URL(authUrl).searchParams;
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('access_type')).toBe('online');
  });

  it('ignores a callback with the wrong state and fails cleanly when the user cancels', async () => {
    const fetchImpl = vi.fn();
    await expect(signInWithGoogle({
      client: { clientId: 'client' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser: async (url) => {
        const forged = await fetch(callbackFrom(url, { state: 'forged' }));
        expect(forged.status).toBe(400);
        await fetch(callbackFrom(url, { code: null, error: 'access_denied' }));
      },
    })).rejects.toThrow(/cancelled/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('cannot save a Google login when the person cancelled during the token exchange', async () => {
  let url = '';
  let release!: (value: Response) => void;
  const exchange = new Promise<Response>(resolve => { release = resolve; });
  const accept = vi.fn();
  const fetchImpl = vi.fn(() => exchange);
  const signIn = signInWithGoogle({ client: { clientId: 'test' }, openBrowser: value => { url = value; }, fetchImpl, accept });
  const cancelled = expect(signIn).rejects.toThrow(/cancelled/);
  await vi.waitFor(() => expect(url).not.toBe(''));
  const callback = fetch(callbackFrom(url));
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
  expect((await fetch(callbackFrom(url))).status).toBe(409);
  expect(fetchImpl).toHaveBeenCalledOnce();
  await fetch(callbackFrom(url, { code: null, error: 'access_denied' }));
  release(Response.json({ access_token: 'late' }));
  await Promise.all([cancelled, callback]);
  expect(accept).not.toHaveBeenCalled();
});
