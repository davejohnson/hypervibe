/** Only raised when the provider rejected the same saved key that is still in Connections. */
export class RejectedCloudCredential extends Error {
  static reason(error: unknown, fallback: string): string {
    return error instanceof RejectedCloudCredential ? error.message : fallback;
  }

  constructor(provider: string) {
    super(`${provider} rejected the saved deployment key. Reconnect ${provider} in Connections and retry.`);
  }
}
