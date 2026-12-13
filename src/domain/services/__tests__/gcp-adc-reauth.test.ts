import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth, UserRefreshClient } from 'google-auth-library';
import * as browserSignIn from '../../../adapters/providers/gcp/google-browser-signin.js';
import { getDefaultAdminAccessToken } from '../cloud-prepare.execute.js';

beforeEach(() => {
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', undefined);
  vi.stubEnv('google_application_credentials', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('a Google login selected for one Hypervibe process', () => {
  it.each(['GOOGLE_APPLICATION_CREDENTIALS', 'google_application_credentials'])('keeps %s selected through a missing file and sign-in renewal', async variable => {
    const folder = mkdtempSync(join(tmpdir(), 'hv-google-session-'));
    try {
      const file = join(folder, 'application_default_credentials.json');
      vi.stubEnv('CLOUDSDK_CONFIG', folder);
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'session-project');
      vi.stubEnv(variable, file);
      vi.spyOn(browserSignIn, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'available' });
      const browser = vi.spyOn(browserSignIn, 'signInWithGoogle').mockResolvedValue('other-account');
      const refresh = vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockImplementation(async function (this: UserRefreshClient) {
        if (this.credentials.refresh_token !== 'renewed') throw new Error('invalid_grant private-google-details');
        return { token: 'selected-account' };
      });
      const renew = (refresh_token: string) => writeFileSync(file, JSON.stringify({
        type: 'authorized_user', client_id: 'test-client', client_secret: 'test-secret', refresh_token,
      }), { mode: 0o600 });
      for (const state of ['missing', 'expired']) {
        if (state === 'expired') renew(state);
        await expect(getDefaultAdminAccessToken()).rejects.toThrow(/GOOGLE_APPLICATION_CREDENTIALS/);
        expect(browser).not.toHaveBeenCalled();
      }
      renew('renewed');
      expect(await getDefaultAdminAccessToken()).toBe('selected-account');
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(browser).not.toHaveBeenCalled();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('getDefaultAdminAccessToken error clarity (#1223)', () => {
  it('tells the user to reauthenticate gcloud when local ADC tokens expired or require reauth', async () => {
    vi.spyOn(browserSignIn, 'configuredGoogleOAuthClient').mockReturnValue(undefined);
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue({
      getAccessToken: async () => {
        const error = new Error('invalid_scope: Bad Request (Reauthentication required)');
        (error as Error & { response?: unknown }).response = {
          data: { error: 'invalid_scope', error_description: 'Bad Request' },
        };
        throw error;
      },
    } as never);

    await expect(getDefaultAdminAccessToken()).rejects.toThrow(/gcloud auth application-default login/i);
    await expect(getDefaultAdminAccessToken()).rejects.not.toThrow(/no local Google login was found/i);
  });

  it('keeps the missing-login message when no local ADC credentials exist at all', async () => {
    vi.spyOn(browserSignIn, 'configuredGoogleOAuthClient').mockReturnValue(undefined);
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(
      new Error('Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started')
    );

    await expect(getDefaultAdminAccessToken()).rejects.toThrow(/no local Google login was found/i);
  });
});
