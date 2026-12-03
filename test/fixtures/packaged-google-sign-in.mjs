// Run from an extracted test package, using its regular administrator sign-in entry point.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { GoogleAuth } from 'google-auth-library';

const [clientId, clientSecret] = process.argv.slice(2);
delete process.env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_ID;
delete process.env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_SECRET;
const loopbackFetch = globalThis.fetch;
childProcess.execFile = (opener, [url]) => {
  assert.ok(['open', 'xdg-open', 'explorer'].includes(opener));
  const consent = new URL(url);
  assert.equal(consent.origin, 'https://accounts.google.com');
  assert.equal(consent.searchParams.get('client_id'), clientId);
  const callback = new URL(consent.searchParams.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  callback.searchParams.set('state', consent.searchParams.get('state'));
  callback.searchParams.set('code', 'test-code');
  void loopbackFetch(callback);
};
syncBuiltinESMExports();
globalThis.fetch = async (url, { body }) => {
  assert.equal(url, 'https://oauth2.googleapis.com/token');
  assert.equal(body.get('client_id'), clientId);
  assert.equal(body.get('client_secret'), clientSecret);
  assert.equal(body.get('code'), 'test-code');
  return Response.json({ access_token: 'test-access' });
};

const { getDefaultAdminAccessToken } = await import('./dist/domain/services/cloud-prepare.execute.js');
const { configuredGoogleOAuthClient } = await import('./dist/adapters/providers/gcp/google-browser-signin.js');
assert.deepEqual(configuredGoogleOAuthClient({ HYPERVIBE_GOOGLE_OAUTH_CLIENT_ID: 'operator-override' }), { clientId: 'operator-override' });
GoogleAuth.prototype.getClient = async () => ({ getAccessToken: async () => ({ token: 'existing-login' }) });
assert.equal(await getDefaultAdminAccessToken(), 'existing-login');
GoogleAuth.prototype.getClient = async () => { throw new Error('No existing Google credentials'); };
assert.equal(await getDefaultAdminAccessToken(), 'test-access');
