/**
 * Browser sign-in to GitHub through Hypervibe's GitHub App, using the device flow.
 *
 * The app holds no secret: the person enters a short code on github.com and GitHub hands back access that lasts
 * eight hours plus a single-use renewal token. The person chooses which repositories the app may touch when they
 * install it. Flow: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
 */
export const GITHUB_APP_CLIENT_ID = 'Iv23liDBaWk9dziYAUQ6';
export const GITHUB_APP_SLUG = 'hypervibe-auth';
export const GITHUB_DEVICE_URL = 'https://github.com/login/device';
/** Where the person chooses the account and repositories Hypervibe may use. */
export const GITHUB_APP_INSTALL_URL = `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`;

export interface GitHubDeviceCode { deviceCode: string; userCode: string; verificationUrl: string; expiresAt: string; intervalSeconds: number }

export interface GitHubAccess { accessToken: string; refreshToken: string; accessExpiresAt: string; refreshExpiresAt: string }

export type GitHubAccessAnswer =
  | { state: 'granted'; access: GitHubAccess }
  /** Not approved yet. `slowDown` means GitHub asked for longer gaps between checks. */
  | { state: 'pending'; slowDown: boolean }
  /** The code ran out, was declined, or the renewal token is no longer accepted. A new sign-in is needed. */
  | { state: 'ended'; reason: 'expired' | 'declined' | 'rejected' }
  /** GitHub could not be reached or answered unexpectedly. Nothing is known; try again. */
  | { state: 'unknown' };

type Fetch = typeof fetch;

async function post(url: string, fields: Record<string, string>, fetchImpl: Fetch): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
    const body = await response.json() as unknown;
    return body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

const positive = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

export async function requestGitHubDeviceCode(now = new Date(), fetchImpl: Fetch = fetch): Promise<GitHubDeviceCode | undefined> {
  const body = await post('https://github.com/login/device/code', { client_id: GITHUB_APP_CLIENT_ID }, fetchImpl);
  const expiresIn = positive(body?.expires_in);
  if (!body || typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || !expiresIn) return undefined;
  return { deviceCode: body.device_code, userCode: body.user_code, verificationUrl: GITHUB_DEVICE_URL,
    expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(), intervalSeconds: positive(body.interval) ?? 5 };
}

function answer(body: Record<string, unknown> | undefined, now: Date): GitHubAccessAnswer {
  if (!body) return { state: 'unknown' };
  if (typeof body.access_token === 'string' && body.access_token) {
    const expiresIn = positive(body.expires_in);
    const refreshExpiresIn = positive(body.refresh_token_expires_in);
    // An app set never to expire its access would hand back no renewal token; Hypervibe's app always expires it.
    if (typeof body.refresh_token !== 'string' || !body.refresh_token || !expiresIn || !refreshExpiresIn) return { state: 'unknown' };
    return { state: 'granted', access: { accessToken: body.access_token, refreshToken: body.refresh_token,
      accessExpiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(),
      refreshExpiresAt: new Date(now.getTime() + refreshExpiresIn * 1000).toISOString() } };
  }
  switch (body.error) {
    case 'authorization_pending': return { state: 'pending', slowDown: false };
    case 'slow_down': return { state: 'pending', slowDown: true };
    case 'expired_token': return { state: 'ended', reason: 'expired' };
    case 'access_denied': return { state: 'ended', reason: 'declined' };
    case 'bad_refresh_token': case 'incorrect_client_credentials': case 'unauthorized_client': return { state: 'ended', reason: 'rejected' };
    default: return { state: 'unknown' };
  }
}

/** Asks GitHub once whether the person has approved the code. */
export async function exchangeGitHubDeviceCode(deviceCode: string, now = new Date(), fetchImpl: Fetch = fetch): Promise<GitHubAccessAnswer> {
  return answer(await post('https://github.com/login/oauth/access_token', { client_id: GITHUB_APP_CLIENT_ID, device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, fetchImpl), now);
}

/** Trades the renewal token for new access. GitHub retires the old renewal token, so the result must be saved. */
export async function renewGitHubAccess(refreshToken: string, now = new Date(), fetchImpl: Fetch = fetch): Promise<GitHubAccessAnswer> {
  const result = answer(await post('https://github.com/login/oauth/access_token', { client_id: GITHUB_APP_CLIENT_ID, grant_type: 'refresh_token',
    refresh_token: refreshToken }, fetchImpl), now);
  // "Pending" has no meaning for a renewal.
  return result.state === 'pending' ? { state: 'unknown' } : result;
}

/** `userId` is GitHub's number for the account: a name can be renamed and later claimed by someone else, the number cannot. */
export interface GitHubAppReach { login: string; userId: number; installations: Array<{ id: number; account: string; allRepositories: boolean }> }

/** Who signed in, and which accounts they have let the app into. Undefined when GitHub could not be read. */
export async function readGitHubAppReach(accessToken: string, fetchImpl: Fetch = fetch): Promise<GitHubAppReach | undefined> {
  const get = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(`https://api.github.com${path}`, { redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!response.ok) throw new Error('unreadable');
    return response.json();
  };
  try {
    const user = await get('/user') as { login?: unknown; id?: unknown };
    const listed = await get('/user/installations?per_page=100') as { installations?: unknown };
    if (typeof user.login !== 'string' || typeof user.id !== 'number' || !Number.isSafeInteger(user.id) || user.id <= 0
      || !Array.isArray(listed.installations)) return undefined;
    return { login: user.login, userId: user.id, installations: (listed.installations as Array<{ id?: unknown; account?: { login?: unknown }; repository_selection?: unknown }>)
      .flatMap(entry => typeof entry.id === 'number' && typeof entry.account?.login === 'string'
        ? [{ id: entry.id, account: entry.account.login, allRepositories: entry.repository_selection === 'all' }] : []) };
  } catch { return undefined; }
}

/** True when the signed-in access can see the repository; false when GitHub hides it; undefined when unknown. */
export async function gitHubRepositoryReachable(accessToken: string, repository: string, fetchImpl: Fetch = fetch): Promise<boolean | undefined> {
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) return undefined;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { redirect: 'error',
      signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    return response.ok ? true : response.status === 404 || response.status === 403 ? false : undefined;
  } catch { return undefined; }
}
