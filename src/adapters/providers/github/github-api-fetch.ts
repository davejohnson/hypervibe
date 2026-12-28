export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly documentationUrl?: string,
    readonly retryAfterSeconds?: number,
    readonly rateLimited?: boolean
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export class RejectedGitHubToken extends GitHubApiError {
  constructor() {
    super('GitHub rejected the saved access token. Replace the failed GitHub token in Connections and retry.', 401);
  }
}

/** Only used for authenticated requests to api.github.com. Download URLs use a separate, unauthenticated fetch. */
export function gitHubApiFetch(onCredentialRejected?: () => boolean): typeof fetch {
  return async (url, init) => {
    const response = await fetch(url, init);
    // A redirected response may come from a destination that never received the Authorization header.
    if (onCredentialRejected && response.status === 401 && !response.redirected) {
      const body = await response.clone().json().catch(() => undefined) as { message?: string } | undefined;
      if (body?.message === 'Bad credentials' && onCredentialRejected()) throw new RejectedGitHubToken();
    }
    return response;
  };
}
