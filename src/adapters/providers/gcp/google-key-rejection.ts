import { RejectedCloudCredential } from '../../../domain/errors/rejected-cloud-credential.js';

export const invalidGoogleSignature = 'Token exchange failed: 400 (Invalid JWT Signature.)';

function rejectedSignature(value: unknown): boolean {
  const body = value as { error?: unknown; error_description?: unknown } | null;
  return body?.error === 'invalid_grant' && body.error_description === 'Invalid JWT Signature.';
}

export async function googleTokenError(response: Response, onCredentialRejected?: () => boolean): Promise<Error> {
  if (response.status === 400 && !response.redirected && rejectedSignature(await response.json().catch(() => undefined))) {
    if (onCredentialRejected?.()) return new RejectedCloudCredential('Google Cloud');
    return new Error(invalidGoogleSignature);
  }
  return new Error(`Token exchange failed: ${response.status}`);
}

/** Auth-library also reports errors from Google APIs and application-default credentials. Only the saved key's token exchange qualifies. */
export function googleAuthError(error: unknown, onCredentialRejected?: () => boolean): unknown {
  const response = (error as { response?: { status?: number; url?: string; redirected?: boolean; data?: unknown } } | null)?.response;
  if (response?.status === 400 && response.url === 'https://oauth2.googleapis.com/token' && response.redirected === false &&
    rejectedSignature(response.data) && onCredentialRejected?.()) return new RejectedCloudCredential('Google Cloud');
  return error;
}
