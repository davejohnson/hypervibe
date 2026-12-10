import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import * as browserSignIn from '../../../adapters/providers/gcp/google-browser-signin.js';
import { getDefaultAdminAccessToken } from '../cloud-prepare.execute.js';

afterEach(() => {
  vi.restoreAllMocks();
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
