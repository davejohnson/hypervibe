/** Only raised when the provider rejected the same saved key that is still in Connections. */
export class RejectedCloudCredential extends Error {
  static reason(error: unknown, fallback: string): string {
    return error instanceof RejectedCloudCredential ? error.message : fallback;
  }

  constructor(provider: string) {
    super(`${provider} rejected the saved deployment key. Reconnect ${provider} in Connections and retry.`);
    this.name = 'RejectedCloudCredential';
  }
}

/** A newly created Google key can briefly fail signature verification while it propagates. */
export const invalidGoogleSignature = 'Token exchange failed: 400 (Invalid JWT Signature.)';
