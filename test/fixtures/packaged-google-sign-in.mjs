// Run from an extracted test package, using its regular administrator sign-in entry point.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { GoogleAuth } from 'google-auth-library';

const [clientId, clientSecret] = process.argv.slice(2);
delete process.env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_ID;
delete process.env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_SECRET;
// This fixture simulates a desktop terminal even when an agent runs the suite.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CODEX_') && key !== 'CODEX_HOME') delete process.env[key];
}
for (const key of ['HYPERVIBE_NO_BROWSER', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'ANTIGRAVITY_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'OPENCODE', 'OPENCODE_SESSION']) {
  delete process.env[key];
}
if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) process.env.DISPLAY = ':0';
const loopbackFetch = globalThis.fetch;
childProcess.execFile = (opener, [url]) => {
  assert.ok(['open', 'xdg-open', 'explorer'].includes(opener));
  const localPage = new URL(url);
  assert.equal(localPage.hostname, '127.0.0.1');
  assert.match(localPage.pathname, /^\/connect\/[A-Za-z0-9_-]+$/);
  void (async () => {
    const contextResponse = await loopbackFetch(url);
    assert.equal(contextResponse.status, 200);
    const contextHtml = await contextResponse.text();
    assert.match(contextHtml, /Sign in with Google/);
    const redirect = await loopbackFetch(url.replace('/connect/', '/start/'), { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    const consent = new URL(redirect.headers.get('location'));
    assert.equal(consent.origin, 'https://accounts.google.com');
    assert.equal(consent.searchParams.get('client_id'), clientId);
    const callback = new URL(consent.searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1');
    callback.searchParams.set('state', consent.searchParams.get('state'));
    callback.searchParams.set('code', 'test-code');
    await loopbackFetch(callback);
  })();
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

// Force a real OS bind error, then retry the same installed sign-in without restarting.
const occupied = net.createServer().listen(0, '127.0.0.1');
await once(occupied, 'listening');
const listen = http.Server.prototype.listen;
try {
  http.Server.prototype.listen = function (_port, ...args) {
    return listen.call(this, occupied.address().port, ...args);
  };
  await assert.rejects(getDefaultAdminAccessToken(), /local callback.*retry/i);
} finally {
  http.Server.prototype.listen = listen;
  await new Promise(resolve => occupied.close(resolve));
}
assert.equal(await getDefaultAdminAccessToken(), 'test-access');
