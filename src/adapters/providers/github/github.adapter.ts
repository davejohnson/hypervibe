import { gitHubApiFetch, GitHubApiError, RejectedGitHubToken } from './github-api-fetch.js';
import {
  classifyErrorToDiagnostic,
  classifyHttpFailure,
  failureDiagnostic,
  parseRetryAfterSeconds,
  type FailureDiagnostic,
} from '../../../domain/errors/failure-diagnostic.js';
import { workflowProgress } from './github-actions-progress.js';
export { GitHubApiError } from './github-api-fetch.js';
import type { GitHubCodeScanningReader, GitHubRepositoryInfo } from '../../../domain/ports/github-scanning.port.js';
import type { ReleaseArtifact, ReleaseRun, RollbackHistoryReader, WorkflowAttemptJob, WorkflowHistory } from '../../../domain/ports/github-workflow-history.port.js';
import { localConnectionRoleInputs } from '../../../domain/services/connection-roles.js';
import { z } from 'zod';
import { GITHUB_PULL_REQUEST_PAGE_SIZE, type GitHubPullRequestSummary, type GitHubWorkflowPublicationPort } from '../../../domain/ports/github-workflow-publication.port.js';
export type { GitHubPullRequestSummary } from '../../../domain/ports/github-workflow-publication.port.js';
import { createRequire } from 'module';
import { readBoundedArtifactBody, readReleaseArtifactFilesZip, RELEASE_ARTIFACT_LIMIT } from './github-artifact.js';
import { readGitHubSourceArchive } from './github-source.js';
import { githubPackageReadCredentialUpdate } from './github-credential-update.js';
import {
  providerRegistry,
  type ProviderInspectionRequest,
} from '../../../domain/registry/provider.registry.js';

import {
  effectiveBranchProtection,
  planRulesetWrites,
  type BranchRule,
  type ClassicBranchProtection,
  type Ruleset,
} from './github-branch-rulesets.js';

const GITHUB_API_URL = 'https://api.github.com';
const GITHUB_API_VERSION = '2026-03-10';
const require = createRequire(import.meta.url);

function encodeFileContent(content: string): string {
  return Buffer.from(content, 'utf8').toString('base64');
}

function decodeFileContent(content: string): string {
  return Buffer.from(content.replace(/\n/g, ''), 'base64').toString('utf8');
}

function workflowRouteId(workflowId: string | number): string {
  const value = String(workflowId);
  return encodeURIComponent(value.slice(value.lastIndexOf('/') + 1));
}

// Credentials schema for self-registration
export const GitHubCredentialsSchema = z.object({
  apiToken: z.string().min(1, 'API token is required'),
  login: z.string().min(1).optional(),
  username: z.string().min(1).optional(),
  packageReadToken: z.string().min(1).optional(),
  // Set by the browser sign-in (src/application/github-sign-in.ts); apiToken is then renewed access, not a pasted key.
  refreshToken: z.string().min(1).optional(),
  // GitHub's number for the signed-in account. A pasted package key stays only with this account.
  userId: z.number().int().positive().safe().optional(),
  accessExpiresAt: z.iso.datetime().optional(),
  refreshExpiresAt: z.iso.datetime().optional(),
}).strict();

export type GitHubCredentials = z.infer<typeof GitHubCredentialsSchema>;

export interface GitHubUser {
  login: string;
  id: number;
  name?: string;
  email?: string;
}

export interface GitHubVerifyResult {
  success: boolean;
  error?: string;
  id?: number;
  login?: string;
  scopes?: string[];
  diagnostic?: FailureDiagnostic;
}

export interface GitHubLabel {
  name: string;
  color: string;
  description?: string | null;
}

export interface GitHubActionsVariable {
  name: string;
  value: string;
  created_at?: string;
  updated_at?: string;
}

function gitHubRateLimitDetails(
  status: number,
  headers: Headers | undefined,
  message: string
): { rateLimited: boolean; retryAfterSeconds?: number } {
  const retryAfterHeader = parseRetryAfterSeconds(headers?.get?.('retry-after'));
  const remaining = headers?.get?.('x-ratelimit-remaining') ?? null;
  const resetHeader = headers?.get?.('x-ratelimit-reset') ?? null;
  const rateLimited = status === 429
    || (status === 403 && (remaining === '0' || retryAfterHeader !== undefined || /rate limit/i.test(message)));
  if (!rateLimited) return { rateLimited: false };
  if (retryAfterHeader !== undefined) return { rateLimited: true, retryAfterSeconds: retryAfterHeader };
  if (remaining === '0' && resetHeader && /^\d+$/.test(resetHeader.trim())) {
    const resetEpoch = Number(resetHeader.trim());
    const delta = Math.max(0, Math.min(86400, resetEpoch - Math.floor(Date.now() / 1000)));
    return { rateLimited: true, retryAfterSeconds: delta };
  }
  return { rateLimited: true };
}

function isGitHubNotFound(error: unknown): error is GitHubApiError {
  return error instanceof GitHubApiError && error.status === 404;
}

const GITHUB_REQUEST_TIMEOUT_MS = 60_000;

export class GitHubAdapter implements GitHubWorkflowPublicationPort, RollbackHistoryReader, GitHubCodeScanningReader {
  readonly name = 'github';
  private credentials: GitHubCredentials | null = null;

  private fetchApi = gitHubApiFetch();
  private onCredentialRejected?: () => boolean;

  connect(credentials: unknown, onCredentialRejected?: () => boolean): void {
    this.credentials = credentials as GitHubCredentials;
    // The sign-in renewal path owns the durable status of a refreshable credential.
    this.onCredentialRejected = this.credentials?.refreshToken ? undefined : onCredentialRejected;
    this.fetchApi = gitHubApiFetch(this.onCredentialRejected);
  }

  readSourceArchive(repository: string, revision: string) {
    if (!this.credentials) throw new Error('The GitHub repository connection is unavailable.');
    return readGitHubSourceArchive(this.credentials.apiToken, repository, revision, this.fetchApi);
  }

  /** This month's Actions usage for the account that owns the repository. Read-only; never throws. */
  async readActionsUsage(owner: string, repo: string, now = new Date()): Promise<import('./github-actions-usage.js').ActionsUsageReport> {
    if (!this.credentials) return { state: 'unknown', reason: 'The GitHub repository connection is unavailable.' };
    const { readGitHubActionsUsage } = await import('./github-actions-usage.js');
    return readGitHubActionsUsage({ token: this.credentials.apiToken, owner, repo, now, fetchImpl: this.fetchApi });
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: Record<string, unknown>,
    responseOptions?: { acceptEmpty202?: boolean; acceptEmpty201?: boolean; expectedStatus?: number }
  ): Promise<T> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.credentials.apiToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    };

    if (body) {
      headers['Content-Type'] = 'application/json';
    }

    const options: RequestInit = {
      method,
      headers,
      // No request waits forever on a stalled connection.
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    };

    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
      options.body = JSON.stringify(body);
    }

    const response = await this.fetchApi(`${GITHUB_API_URL}${endpoint}`, options);

    if (!response.ok) {
      let errorMessage = `GitHub API error: ${response.status} ${response.statusText}`;
      let documentationUrl: string | undefined;
      try {
        const errorBody = await response.json() as { message?: string; documentation_url?: string };
        if (errorBody.message) {
          errorMessage = `GitHub API error: ${errorBody.message}`;
        }
        documentationUrl = errorBody.documentation_url;
      } catch {
        // Ignore JSON parse errors
      }
      const rateLimit = gitHubRateLimitDetails(response.status, response.headers, errorMessage);
      throw new GitHubApiError(
        errorMessage,
        response.status,
        documentationUrl,
        rateLimit.retryAfterSeconds,
        rateLimit.rateLimited ? true : undefined
      );
    }

    if (responseOptions?.expectedStatus !== undefined && response.status !== responseOptions.expectedStatus) {
      throw new GitHubApiError('GitHub returned an unexpected acknowledgment', response.status);
    }
    if (response.status === 204 || (response.status === 202 && responseOptions?.acceptEmpty202)
      || (response.status === 201 && responseOptions?.acceptEmpty201)) {
      return {} as T;
    }

    return response.json() as Promise<T>;
  }

  private async requestText(
    method: 'GET',
    endpoint: string
  ): Promise<string> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const response = await this.fetchApi(`${GITHUB_API_URL}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.credentials.apiToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      let errorMessage = `GitHub API error: ${response.status} ${response.statusText}`;
      try {
        const errorBody = await response.json() as { message?: string };
        if (errorBody.message) {
          errorMessage = `GitHub API error: ${errorBody.message}`;
        }
      } catch {
        // Ignore JSON parse errors
      }
      throw new Error(errorMessage);
    }

    return await response.text();
  }

  async verify(): Promise<GitHubVerifyResult> {
    try {
      if (!this.credentials) {
        throw new Error('Not connected. Call connect() first.');
      }
      const response = await this.fetchApi(`${GITHUB_API_URL}/user`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${this.credentials.apiToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
        },
      });
      if (!response.ok) {
        let errorMessage = `GitHub API error: ${response.status} ${response.statusText}`;
        try {
          const errorBody = await response.json() as { message?: string };
          if (errorBody.message) {
            errorMessage = `GitHub API error: ${errorBody.message}`;
          }
        } catch {
          // Ignore JSON parse errors.
        }
        const rateLimit = gitHubRateLimitDetails(response.status, response.headers, errorMessage);
        return {
          success: false,
          error: errorMessage,
          diagnostic: failureDiagnostic({
            category: rateLimit.rateLimited ? 'rate_limit' : classifyHttpFailure(response.status),
            provider: 'github',
            operation: 'verify',
            httpStatus: response.status,
            ...(rateLimit.retryAfterSeconds !== undefined ? { retryAfterSeconds: rateLimit.retryAfterSeconds } : {}),
          }),
        };
      }
      const user = await response.json() as GitHubUser;
      const scopes = (response.headers.get('x-oauth-scopes') ?? '')
        .split(',')
        .map((scope) => scope.trim())
        .filter(Boolean);
      return { success: true, login: user.login, ...(typeof user.id === 'number' ? { id: user.id } : {}), ...(scopes.length > 0 ? { scopes } : {}) };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        diagnostic: classifyErrorToDiagnostic(error, { provider: 'github', operation: 'verify' }),
      };
    }
  }

  /**
   * Create or update a file in a repository via the Contents API.
   */
  async getFileContent(
    owner: string,
    repo: string,
    path: string,
    ref?: string
  ): Promise<string | null> {
    return (await this.getFile(owner, repo, path, ref))?.content ?? null;
  }

  async getRepository(owner: string, repo: string): Promise<GitHubRepositoryInfo> {
    return this.request('GET', `/repos/${owner}/${repo}`);
  }

  async listMatchingRefs(owner: string, repo: string, prefix: string): Promise<Array<{ref: string; object: {sha: string}}>> {
    return this.request('GET', `/repos/${owner}/${repo}/git/matching-refs/${prefix.split('/').map(encodeURIComponent).join('/')}`);
  }

  async getRef(owner: string, repo: string, ref: string): Promise<{ ref: string; object: { sha: string; type?: string } } | null> {
    try {
      return await this.request<{ ref: string; object: { sha: string } }>(
        'GET',
        `/repos/${owner}/${repo}/git/ref/${encodeURIComponent(ref)}`
      );
    } catch (error) {
      if (isGitHubNotFound(error)) return null;
      throw error;
    }
  }

  /** Materialize a complete commit before publishing any branch. Never move a ref here. */
  async createPublicationCommit(owner: string, repo: string, parentSha: string, message: string,
    files: Array<{ path: string; content: string | null }>): Promise<string> {
    const prefix = `/repos/${owner}/${repo}/git`;
    const parent = await this.request<{sha: string; tree: {sha: string}; committer: {date: string}}>('GET', prefix + '/commits/' + parentSha);
    if (parent.sha !== parentSha || !/^[a-f0-9]{40}$/.test(parent.tree?.sha)
        || !Number.isFinite(Date.parse(parent.committer?.date))) throw new Error('Cannot verify the base commit for publication.');
    const tree = await this.request<{sha: string}>('POST', prefix + '/trees', {base_tree: parent.tree.sha,
      tree: files.map(file => ({path: file.path, mode: '100644', type: 'blob', ...(file.content === null ? {sha: null} : {content: file.content})}))});
    if (!/^[a-f0-9]{40}$/.test(tree.sha)) throw new Error('Cannot verify the publication tree.');
    // A retry materializes the same object even if GitHub lost the first response.
    const author = {name: 'Hypervibe', email: 'hypervibe@users.noreply.github.com', date: parent.committer.date};
    const commit = await this.request<{sha: string; tree: {sha: string}; parents: Array<{sha: string}>}>('POST', prefix + '/commits',
      {message, tree: tree.sha, parents: [parentSha], author, committer: author});
    if (!/^[a-f0-9]{40}$/.test(commit.sha) || commit.tree?.sha !== tree.sha
        || commit.parents?.length !== 1 || commit.parents[0].sha !== parentSha) throw new Error('Cannot verify the complete publication commit.');
    return commit.sha;
  }

  async createRef(owner: string, repo: string, ref: string, sha: string): Promise<void> {
    await this.request('POST', `/repos/${owner}/${repo}/git/refs`, { ref, sha });
  }

  async updateRef(
    owner: string,
    repo: string,
    ref: string,
    sha: string,
    options: { force?: boolean } = {}
  ): Promise<void> {
    await this.request('PATCH', `/repos/${owner}/${repo}/git/refs/${encodeURIComponent(ref)}`, {
      sha,
      force: options.force ?? false,
    });
  }

  async getFile(
    owner: string,
    repo: string,
    path: string,
    ref?: string
  ): Promise<{ sha: string; content: string } | null> {
    try {
      const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      const existing = await this.request<{ sha: string; content: string }>(
        'GET',
        `/repos/${owner}/${repo}/contents/${path}${suffix}`
      );
      return { sha: existing.sha, content: decodeFileContent(existing.content) };
    } catch (error) {
      if (isGitHubNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Create or update a file in a repository via the Contents API.
   */
  async createOrUpdateFile(
    owner: string,
    repo: string,
    path: string,
    content: string,
    commitMessage: string,
    branch?: string
  ): Promise<{ created: boolean; updated: boolean }> {
    const contentBase64 = encodeFileContent(content);

    // Check if file already exists
    try {
      const existing = await this.request<{ sha: string; content: string }>(
        'GET',
        `/repos/${owner}/${repo}/contents/${path}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`
      );

      // Update existing file
      await this.request<unknown>('PUT', `/repos/${owner}/${repo}/contents/${path}`, {
        message: commitMessage,
        content: contentBase64,
        sha: existing.sha,
        ...(branch ? { branch } : {}),
      });

      return { created: false, updated: true };
    } catch (error) {
      if (isGitHubNotFound(error)) {
        // Create new file
        await this.request<unknown>('PUT', `/repos/${owner}/${repo}/contents/${path}`, {
          message: commitMessage,
          content: contentBase64,
          ...(branch ? { branch } : {}),
        });

        return { created: true, updated: false };
      }
      throw error;
    }
  }

  async deleteFile(
    owner: string,
    repo: string,
    path: string,
    sha: string,
    commitMessage: string,
    branch: string
  ): Promise<void> {
    await this.request('DELETE', `/repos/${owner}/${repo}/contents/${path}`, {
      message: commitMessage,
      sha,
      branch,
    });
  }

  async recentMergeActivity(owner: string, repo: string) {
    // Pull request authors and the people or bots that merged them can differ.
    const result = await this.request<unknown>('POST', '/graphql', {
      query: `query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          nameWithOwner
          defaultBranchRef { name target { oid } }
          pullRequests(states: [MERGED], first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
            nodes { number mergedAt mergedBy { login } mergeCommit { oid } }
          }
        }
      }`,
      variables: { owner, repo },
    });
    const { data } = z.object({ errors: z.never().optional(), data: z.object({ repository: z.object({
      nameWithOwner: z.string(),
      defaultBranchRef: z.object({
        name: z.string().min(1), target: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/) }),
      }).nullable(),
      pullRequests: z.object({ nodes: z.array(z.object({
        number: z.int().positive(), mergedAt: z.iso.datetime(),
        mergedBy: z.object({ login: z.string().max(100) }).nullable(),
        mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/) }).nullable(),
      })) }),
    }) }) }).parse(result);
    if (data.repository.nameWithOwner.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) throw new Error('GitHub repository changed.');
    return { merges: data.repository.pullRequests.nodes, branch: data.repository.defaultBranchRef };
  }

  async recentWorkflowRuns(owner: string, repo: string) {
    const result = await this.request<unknown>('GET', `/repos/${owner}/${repo}/actions/runs?per_page=50`);
    return z.object({ workflow_runs: z.array(z.object({
      id: z.int().positive(), path: z.string(), event: z.string(), head_sha: z.string(),
      workflow_id: z.int().positive(), name: z.string().nullable(), head_branch: z.string().nullable(), created_at: z.iso.datetime(),
      status: z.string(), conclusion: z.string().nullable(), updated_at: z.iso.datetime(),
    })) }).parse(result).workflow_runs;
  }

  async listPullRequests(
    owner: string,
    repo: string,
    options: { state?: 'open' | 'closed' | 'all'; head?: string; base?: string; page?: number } = {}
  ): Promise<GitHubPullRequestSummary[]> {
    const params = new URLSearchParams({ state: options.state ?? 'open', per_page: String(GITHUB_PULL_REQUEST_PAGE_SIZE) });
    if (options.page) params.set('page', String(options.page));
    if (options.head) params.set('head', options.head);
    if (options.base) params.set('base', options.base);
    return this.request('GET', `/repos/${owner}/${repo}/pulls?${params.toString()}`);
  }

  async createPullRequest(owner: string, repo: string, input: {
    title: string;
    head: string;
    base: string;
    body: string;
    draft: boolean;
  }): Promise<{ number: number; html_url: string }> {
    return this.request('POST', `/repos/${owner}/${repo}/pulls`, input);
  }

  async compareCommits(
    owner: string,
    repo: string,
    base: string,
    head: string
  ): Promise<{ status: 'ahead' | 'behind' | 'diverged' | 'identical'; ahead_by: number; behind_by: number }> {
    return this.request(
      'GET',
      `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`
    );
  }

  async listRepositorySecrets(owner: string, repo: string): Promise<string[]> {
    return this.listSecretNames(`/repos/${owner}/${repo}/actions/secrets`);
  }

  /**
   * GitHub answers 404 both for a missing environment and for one this token may not see.
   * Absence is accepted only from a complete environment list that does not contain the name.
   */
  private async requireEnvironmentAbsent(owner: string, repo: string, environmentName: string): Promise<void> {
    const unconfirmed = new Error(`Whether the GitHub environment "${environmentName}" exists cannot be confirmed with this connection. Nothing was changed.`);
    const names: string[] = [];
    try {
      for (let page = 1; page <= 10; page++) {
        const response = await this.request<{ total_count?: number; environments?: Array<{ name: string }> }>('GET', `/repos/${owner}/${repo}/environments?per_page=100&page=${page}`);
        const environments = response.environments ?? [];
        names.push(...environments.map((item) => item.name));
        if (typeof response.total_count !== 'number') throw unconfirmed;
        if (names.length >= response.total_count) break;
        if (environments.length === 0 || page === 10) throw unconfirmed;
      }
    } catch {
      throw unconfirmed;
    }
    if (names.some((name) => name.toLowerCase() === environmentName.toLowerCase())) throw unconfirmed;
  }

  /** Every secret name at an endpoint. A list that never reaches GitHub's stated total is refused, never returned as if complete. */
  private async listSecretNames(endpoint: string): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await this.request<{ total_count?: number; secrets?: Array<{ name: string }> }>('GET', `${endpoint}?per_page=100&page=${page}`);
      const secrets = response.secrets ?? [];
      names.push(...secrets.map((secret) => secret.name));
      const total = response.total_count ?? names.length;
      if (names.length >= total) return names;
      if (secrets.length === 0) break;
    }
    throw new Error('GitHub returned an incomplete list of Actions secrets.');
  }

  /** Inventory is strictly read-only. A 404 alone cannot distinguish hidden
   * resources from deleted ones; absence requires a complete environment list. */
  async observeSecretInventory(owner: string, repo: string, environmentName?: string): Promise<{
    state: 'present' | 'absent' | 'unknown';
    environmentId?: number;
    secrets: Array<{ name: string; created_at: string; updated_at: string }>;
  }> {
    try {
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const identitySchema = z.object({ id: z.number().int().positive().safe(), name: z.string().min(1) });
      const secretSchema = z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        created_at: z.string().datetime({ offset: true }), updated_at: z.string().datetime({ offset: true }) });
      const list = async <T>(endpoint: string, field: string, schema: z.ZodType<T>, identity: (item: T) => string): Promise<T[]> => {
        const result: T[] = []; const seen = new Set<string>(); let total: number | undefined;
        for (let page = 1; page <= 10; page++) {
          const response = z.object({ total_count: z.number().int().min(0).max(1000),
            [field]: z.array(schema).max(100) }).parse(await this.request('GET', `${endpoint}?per_page=100&page=${page}`));
          const count = response.total_count as number;
          if (total !== undefined && total !== count) throw new Error('Inventory changed');
          total = count;
          const items = response[field] as T[];
          for (const item of items) {
            const key = identity(item).toLowerCase();
            if (seen.has(key)) throw new Error('Duplicate identity');
            seen.add(key); result.push(item);
          }
          if (result.length > total) throw new Error('Invalid count');
          if (result.length === total) return result;
          if (items.length < 100) throw new Error('Incomplete inventory');
        }
        throw new Error('Inventory limit');
      };
      let environment: z.infer<typeof identitySchema> | undefined;
      if (environmentName !== undefined) {
        const environments = await list(`${base}/environments`, 'environments', identitySchema, item => item.name);
        environment = environments.find(item => item.name.toLowerCase() === environmentName.toLowerCase());
        if (!environment) return { state: 'absent', secrets: [] };
      }
      const scope = environment ? `${base}/environments/${encodeURIComponent(environment.name)}` : `${base}/actions`;
      const secrets = await list(`${scope}/secrets`, 'secrets', secretSchema, item => item.name);
      if (environment) {
        const current = identitySchema.parse(await this.request('GET', scope));
        if (current.id !== environment.id || current.name.toLowerCase() !== environment.name.toLowerCase()) {
          throw new Error('Environment replaced');
        }
      }
      return { state: 'present', ...(environment ? { environmentId: environment.id } : {}), secrets };
    } catch {
      return { state: 'unknown', secrets: [] };
    }
  }

  async enableMergedBranchCleanup(owner: string, repo: string): Promise<void> {
    await this.request('PATCH', `/repos/${owner}/${repo}`, { delete_branch_on_merge: true });
  }

  async hasCodeQLAnalysis(owner: string, repo: string): Promise<boolean> {
    try {
      const analyses = z.array(z.object({ id: z.number() })).parse(await this.request(
        'GET', `/repos/${owner}/${repo}/code-scanning/analyses?tool_name=CodeQL&per_page=1`));
      return analyses.length > 0;
    } catch (error) {
      if (isGitHubNotFound(error) && /^GitHub API error: no analysis found$/i.test(error.message)) return false;
      throw error;
    }
  }

  async getVulnerabilityAlertsEnabled(owner: string, repo: string): Promise<boolean> {
    try {
      await this.request('GET', `/repos/${owner}/${repo}/vulnerability-alerts`);
      return true;
    } catch (error) {
      if (isGitHubNotFound(error)) return false;
      throw error;
    }
  }

  async getSecurityUpdatesEnabled(owner: string, repo: string): Promise<boolean> {
    try {
      return z.object({ enabled: z.boolean() }).parse(await this.request(
        'GET', `/repos/${owner}/${repo}/automated-security-fixes`)).enabled;
    } catch (error) {
      if (isGitHubNotFound(error)) return false;
      throw error;
    }
  }

  async enableSecurityUpdates(owner: string, repo: string): Promise<void> {
    await this.request('PUT', `/repos/${owner}/${repo}/automated-security-fixes`);
  }

  async enableVulnerabilityAlerts(owner: string, repo: string): Promise<void> {
    await this.request('PUT', `/repos/${owner}/${repo}/vulnerability-alerts`);
  }

  async updateRepositorySecurity(owner: string, repo: string, settings: {
    advancedSecurity?: boolean;
    secretScanning?: boolean;
    pushProtection?: boolean;
    dependabotSecurityUpdates?: boolean;
  }): Promise<void> {
    const security_and_analysis: Record<string, { status: 'enabled' }> = {};
    if (settings.advancedSecurity) security_and_analysis.advanced_security = { status: 'enabled' };
    if (settings.secretScanning) security_and_analysis.secret_scanning = { status: 'enabled' };
    if (settings.pushProtection) security_and_analysis.secret_scanning_push_protection = { status: 'enabled' };
    if (settings.dependabotSecurityUpdates) security_and_analysis.dependabot_security_updates = { status: 'enabled' };
    await this.request('PATCH', `/repos/${owner}/${repo}`, { security_and_analysis });
  }

  async getCodeScanningDefaultSetup(owner: string, repo: string): Promise<{ state?: string } | null> {
    try {
      return await this.request('GET', `/repos/${owner}/${repo}/code-scanning/default-setup`);
    } catch (error) {
      if (isGitHubNotFound(error)) return null;
      throw error;
    }
  }

  async enableCodeScanningDefaultSetup(owner: string, repo: string): Promise<void> {
    await this.request('PATCH', `/repos/${owner}/${repo}/code-scanning/default-setup`, { state: 'configured' });
  }

  async getWorkflowPermissions(owner: string, repo: string): Promise<{
    default_workflow_permissions: 'read' | 'write';
    can_approve_pull_request_reviews: boolean;
  }> {
    return this.request('GET', `/repos/${owner}/${repo}/actions/permissions/workflow`);
  }

  async allowActionsPullRequests(owner: string, repo: string): Promise<void> {
    const current = await this.getWorkflowPermissions(owner, repo);
    await this.request('PUT', `/repos/${owner}/${repo}/actions/permissions/workflow`, {
      default_workflow_permissions: current.default_workflow_permissions,
      can_approve_pull_request_reviews: true,
    });
  }

  /**
   * Set a repository secret for GitHub Actions.
   * Uses the repo public key to encrypt the value via libsodium sealed box.
   * Requires tweetnacl and tweetnacl-sealedbox-js to be available.
   */
  async setRepositorySecret(
    owner: string,
    repo: string,
    secretName: string,
    secretValue: string
  ): Promise<void> {
    // Get the repo public key for encrypting secrets
    const publicKeyResponse = await this.request<{
      key_id: string;
      key: string;
    }>('GET', `/repos/${owner}/${repo}/actions/secrets/public-key`);

    // GitHub expects libsodium sealed-box encryption for Actions secrets.
    const sealedBox = require('tweetnacl-sealedbox-js') as {
      seal: (message: Uint8Array, publicKey: Uint8Array) => Uint8Array;
    };
    const encrypted = Buffer.from(
      sealedBox.seal(Buffer.from(secretValue), Buffer.from(publicKeyResponse.key, 'base64'))
    ).toString('base64');

    // Set the secret
    await this.request<unknown>('PUT', `/repos/${owner}/${repo}/actions/secrets/${secretName}`, {
      encrypted_value: encrypted,
      key_id: publicKeyResponse.key_id,
    });
  }

  /**
   * List Actions secret names scoped to a GitHub environment. Secret values
   * are never returned by GitHub or exposed by this adapter.
   */
  async listEnvironmentSecrets(
    owner: string,
    repo: string,
    environmentName: string
  ): Promise<string[]> {
    const environment = encodeURIComponent(environmentName);
    try {
      return await this.listSecretNames(`/repos/${owner}/${repo}/environments/${environment}/secrets`);
    } catch (error) {
      if (!isGitHubNotFound(error)) throw error;
      await this.requireEnvironmentAbsent(owner, repo, environmentName);
      return [];
    }
  }

  /** Read-only, value-free evidence for an existing alternate iOS build scope. */
  async observeBuildCredentialsEnvironment(
    owner: string,
    repo: string,
    environmentName: string,
    requiredSecretNames: readonly string[]
  ): Promise<{ id: number; name: string; secretNames: string[]; customProtectionRuleIds: number[] }> {
    const failure = 'Cannot verify the existing GitHub build credentials environment.';
    try {
      const key = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
      const requested = z.array(key).max(1000).parse(requiredSecretNames);
      if (typeof environmentName !== 'string' || !environmentName.trim() || environmentName.length > 255
          || environmentName !== environmentName.trim() || /[\u0000-\u001f\u007f]/.test(environmentName)
          || environmentName.includes('${{')) throw new Error(failure);
      const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
      const identity = z.object({id: positiveId, name: z.string().min(1)});
      const endpoint = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/environments/${encodeURIComponent(environmentName)}`;
      const environment = identity.parse(await this.request('GET', endpoint));
      if (environment.name.toLowerCase() !== environmentName.toLowerCase()) throw new Error(failure);

      const pageSchema = z.object({
        total_count: z.number().int().min(0).max(1000),
        secrets: z.array(z.object({name: key, created_at: z.string().datetime({offset: true}), updated_at: z.string().datetime({offset: true})})).max(100),
      });
      const observed = new Set<string>();
      let total: number | undefined;
      for (let page = 1; page <= 10; page++) {
        const listed = pageSchema.parse(await this.request('GET', `${endpoint}/secrets?per_page=100&page=${page}`));
        if (total !== undefined && total !== listed.total_count) throw new Error(failure);
        total = listed.total_count;
        for (const secret of listed.secrets) {
          const name = secret.name.toUpperCase();
          if (observed.has(name)) throw new Error(failure);
          observed.add(name);
        }
        if (observed.size > total) throw new Error(failure);
        if (observed.size === total) break;
        if (listed.secrets.length < 100) throw new Error(failure);
      }
      if (observed.size !== total) throw new Error(failure);

      // This endpoint lists enabled custom rules only; the ordinary environment
      // protection_rules field covers built-in rules and may be omitted.
      const custom = z.object({
        total_count: z.number().int().min(0).max(100),
        custom_deployment_protection_rules: z.array(z.object({
          id: positiveId, node_id: z.string().min(1), enabled: z.literal(true),
          app: z.object({id: positiveId, node_id: z.string().min(1), slug: z.string().min(1), integration_url: z.string().url()}),
        })).max(100),
      }).parse(await this.request('GET', `${endpoint}/deployment_protection_rules`));
      const customProtectionRuleIds = custom.custom_deployment_protection_rules.map(rule => rule.id).sort((a, b) => a - b);
      if (custom.total_count !== customProtectionRuleIds.length || new Set(customProtectionRuleIds).size !== customProtectionRuleIds.length) throw new Error(failure);
      const current = identity.parse(await this.request('GET', endpoint));
      if (current.id !== environment.id || current.name.toLowerCase() !== environment.name.toLowerCase()) throw new Error(failure);
      return {
        id: environment.id,
        name: environment.name,
        secretNames: [...new Set(requested)].filter(name => observed.has(name.toUpperCase())).sort(),
        customProtectionRuleIds,
      };
    } catch {
      // Provider errors and malformed observations may contain credentials or
      // unrelated names. Only this fixed, value-free failure crosses the port.
      throw new Error(failure);
    }
  }

  /**
   * Create or update an Actions secret scoped to a GitHub environment.
   */
  async setEnvironmentSecret(
    owner: string,
    repo: string,
    environmentName: string,
    secretName: string,
    secretValue: string,
    options?: { expectedEnvironmentId: number }
  ): Promise<void> {
    const environment = encodeURIComponent(environmentName);
    try {
      const current = await this.request<{ id: number }>('GET', `/repos/${owner}/${repo}/environments/${environment}`);
      if (options && current.id !== options.expectedEnvironmentId) throw new Error('The reviewed GitHub environment identity changed.');
    } catch (error) {
      if (options) throw new Error('The reviewed GitHub environment cannot be verified.');
      if (!isGitHubNotFound(error)) throw error;
      await this.requireEnvironmentAbsent(owner, repo, environmentName);
      await this.request<unknown>('PUT', `/repos/${owner}/${repo}/environments/${environment}`, {});
    }
    const publicKeyResponse = await this.request<{ key_id: string; key: string }>(
      'GET',
      `/repos/${owner}/${repo}/environments/${environment}/secrets/public-key`
    );
    const sealedBox = require('tweetnacl-sealedbox-js') as {
      seal: (message: Uint8Array, publicKey: Uint8Array) => Uint8Array;
    };
    const encrypted = Buffer.from(
      sealedBox.seal(Buffer.from(secretValue), Buffer.from(publicKeyResponse.key, 'base64'))
    ).toString('base64');
    await this.request<unknown>(
      'PUT',
      `/repos/${owner}/${repo}/environments/${environment}/secrets/${encodeURIComponent(secretName)}`,
      { encrypted_value: encrypted, key_id: publicKeyResponse.key_id }
    );
  }

  /**
   * Delete an Actions secret scoped to a GitHub environment.
   */
  async deleteEnvironmentSecret(
    owner: string,
    repo: string,
    environmentName: string,
    secretName: string
  ): Promise<void> {
    const environment = encodeURIComponent(environmentName);
    await this.request<unknown>(
      'DELETE',
      `/repos/${owner}/${repo}/environments/${environment}/secrets/${encodeURIComponent(secretName)}`
    );
  }

  // ============= Repository Secrets =============

  /**
   * List repository secrets (names only - values are never exposed).
   */
  async listSecrets(owner: string, repo: string): Promise<{
    total_count: number;
    secrets: Array<{ name: string; created_at: string; updated_at: string }>;
  }> {
    return await this.request<{
      total_count: number;
      secrets: Array<{ name: string; created_at: string; updated_at: string }>;
    }>('GET', `/repos/${owner}/${repo}/actions/secrets`);
  }

  /**
   * Delete a repository secret.
   */
  async deleteSecret(owner: string, repo: string, secretName: string): Promise<void> {
    await this.request<void>('DELETE', `/repos/${owner}/${repo}/actions/secrets/${encodeURIComponent(secretName)}`);
  }

  // ============= Repository Variables =============

  /**
   * Read an Actions variable scoped to a repository.
   * Returns null when the variable has not been created yet.
   */
  async getRepositoryVariable(
    owner: string,
    repo: string,
    variableName: string
  ): Promise<GitHubActionsVariable | null> {
    const variable = encodeURIComponent(variableName);
    try {
      return await this.request<GitHubActionsVariable>(
        'GET',
        `/repos/${owner}/${repo}/actions/variables/${variable}`
      );
    } catch (error) {
      if (isGitHubNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Create or update an Actions variable scoped to a repository.
   */
  async setRepositoryVariable(
    owner: string,
    repo: string,
    variableName: string,
    value: string
  ): Promise<void> {
    const variable = encodeURIComponent(variableName);
    const endpoint = `/repos/${owner}/${repo}/actions/variables`;
    const existing = await this.getRepositoryVariable(owner, repo, variableName);
    if (existing) {
      await this.request<void>('PATCH', `${endpoint}/${variable}`, { name: variableName, value });
      return;
    }
    await this.request<void>('POST', endpoint, { name: variableName, value });
  }

  /**
   * Delete an Actions variable scoped to a repository.
   */
  async deleteRepositoryVariable(
    owner: string,
    repo: string,
    variableName: string
  ): Promise<void> {
    const variable = encodeURIComponent(variableName);
    await this.request<void>('DELETE', `/repos/${owner}/${repo}/actions/variables/${variable}`);
  }

  // ============= Environment Variables =============

  /**
   * Read an Actions variable scoped to a GitHub environment.
   * Returns null when the variable has not been created yet.
   */
  async getEnvironmentVariable(
    owner: string,
    repo: string,
    environmentName: string,
    variableName: string
  ): Promise<GitHubActionsVariable | null> {
    const environment = encodeURIComponent(environmentName);
    const variable = encodeURIComponent(variableName);
    try {
      return await this.request<GitHubActionsVariable>(
        'GET',
        `/repos/${owner}/${repo}/environments/${environment}/variables/${variable}`
      );
    } catch (error) {
      if (isGitHubNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Create or update an Actions variable scoped to a GitHub environment.
   */
  async setEnvironmentVariable(
    owner: string,
    repo: string,
    environmentName: string,
    variableName: string,
    value: string
  ): Promise<void> {
    const environment = encodeURIComponent(environmentName);
    const variable = encodeURIComponent(variableName);
    const endpoint = `/repos/${owner}/${repo}/environments/${environment}/variables`;
    try {
      await this.request<unknown>('GET', `/repos/${owner}/${repo}/environments/${environment}`);
    } catch (error) {
      if (!isGitHubNotFound(error)) {
        throw error;
      }
      await this.request<unknown>('PUT', `/repos/${owner}/${repo}/environments/${environment}`, {});
    }
    const existing = await this.getEnvironmentVariable(owner, repo, environmentName, variableName);
    if (existing) {
      await this.request<void>('PATCH', `${endpoint}/${variable}`, { name: variableName, value });
      return;
    }
    await this.request<void>('POST', endpoint, { name: variableName, value });
  }

  /**
   * Delete an Actions variable scoped to a GitHub environment.
   */
  async deleteEnvironmentVariable(
    owner: string,
    repo: string,
    environmentName: string,
    variableName: string
  ): Promise<void> {
    const environment = encodeURIComponent(environmentName);
    const variable = encodeURIComponent(variableName);
    await this.request<void>(
      'DELETE',
      `/repos/${owner}/${repo}/environments/${environment}/variables/${variable}`
    );
  }

  // ============= Repository Labels =============

  async listLabels(owner: string, repo: string): Promise<GitHubLabel[]> {
    return await this.request<GitHubLabel[]>('GET', `/repos/${owner}/${repo}/labels?per_page=100`);
  }

  async createOrUpdateLabel(
    owner: string,
    repo: string,
    label: { name: string; color: string; description?: string }
  ): Promise<{ created: boolean; updated: boolean }> {
    const encodedName = encodeURIComponent(label.name);
    const color = label.color.replace(/^#/, '').toLowerCase();
    const description = label.description ?? '';
    try {
      const existing = await this.request<GitHubLabel>('GET', `/repos/${owner}/${repo}/labels/${encodedName}`);
      const currentColor = existing.color.replace(/^#/, '').toLowerCase();
      const currentDescription = existing.description ?? '';
      if (currentColor === color && currentDescription === description) {
        return { created: false, updated: false };
      }
      await this.request<GitHubLabel>('PATCH', `/repos/${owner}/${repo}/labels/${encodedName}`, {
        name: label.name,
        color,
        description,
      });
      return { created: false, updated: true };
    } catch (error) {
      if (isGitHubNotFound(error)) {
        await this.request<GitHubLabel>('POST', `/repos/${owner}/${repo}/labels`, {
          name: label.name,
          color,
          description,
        });
        return { created: true, updated: false };
      }
      throw error;
    }
  }

  // ============= Workflows =============

  async getWorkflow(owner: string, repo: string, definition: string): Promise<{ id: number; path: string; state: string }> {
    const identity = definition.startsWith('.github/workflows/') ? definition.slice('.github/workflows/'.length) : definition;
    if (!identity.trim() || identity.includes('/')) throw new Error('Exact workflow id or file name is required.');
    return this.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(identity)}`);
  }

  async listWorkflowSummaries(owner: string, repo: string) {
    const first = await this.listWorkflows(owner, repo);
    let workflows = first.workflows;
    if (first.total_count > first.workflows.length) {
      const seen = new Set<number>();
      workflows = [];
      for (let page = 1; workflows.length < first.total_count && page <= 10; page += 1) {
        const next = await this.listWorkflows(owner, repo, page);
        if (next.workflows.length === 0) break;
        for (const workflow of next.workflows) {
          if (!seen.has(workflow.id)) {
            seen.add(workflow.id);
            workflows.push(workflow);
          }
        }
      }
    }
    return workflows.map(({ id, name, path, state }) => ({ id, name, path, state }));
  }

  /**
   * List workflows in a repository.
   */
  async listWorkflows(owner: string, repo: string, page?: number): Promise<{
    total_count: number;
    workflows: Array<{
      id: number;
      name: string;
      path: string;
      state: string;
      created_at: string;
      updated_at: string;
    }>;
  }> {
    return await this.request<{
      total_count: number;
      workflows: Array<{
        id: number;
        name: string;
        path: string;
        state: string;
        created_at: string;
        updated_at: string;
      }>;
    }>('GET', `/repos/${owner}/${repo}/actions/workflows${page === undefined ? '' : `?per_page=100&page=${page}`}`);
  }

  /**
   * List workflow runs for a specific workflow.
   */
  async listWorkflowRuns(
    owner: string,
    repo: string,
    workflowId: string | number,
    options?: { status?: string; per_page?: number; page?: number }
  ): Promise<WorkflowHistory> {
    const params = new URLSearchParams();
    if (options?.status) params.set('status', options.status);
    if (options?.per_page) params.set('per_page', String(options.per_page));
    if (options?.page) params.set('page', String(options.page));
    const query = params.toString() ? `?${params.toString()}` : '';

    return this.request<WorkflowHistory>('GET', `/repos/${owner}/${repo}/actions/workflows/${workflowRouteId(workflowId)}/runs${query}`);
  }

  /**
   * List artifact metadata. Release authorization additionally validates the
   * exact run's artifact contents; names alone do not prove a released build.
   */
  async listArtifacts(owner: string, repo: string, perPage = 100): Promise<{ total_count: number; artifacts: ReleaseArtifact[] }> {
    return this.request(
      'GET',
      `/repos/${owner}/${repo}/actions/artifacts?per_page=${Math.max(1, Math.min(perPage, 100))}`
    );
  }

  /**
   * List artifacts emitted by one workflow run. Scoping the read to a durable
   * run id lets operational commands prove provenance without trusting a
   * repository-wide artifact name match.
   */
  async listWorkflowRunArtifacts(owner: string, repo: string, runId: string | number): Promise<{ total_count: number; artifacts: ReleaseArtifact[] }> {
    return this.request(
      'GET',
      `/repos/${owner}/${repo}/actions/runs/${runId}/artifacts?per_page=100`
    );
  }

  workflowProgress(owner: string, repo: string, runId: string, attempt?: string) {
    return workflowProgress(this, owner, repo, runId, attempt);
  }

  async getWorkflowRun(owner: string, repo: string, runId: number): Promise<ReleaseRun> {
    if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('Invalid workflow run id.');
    return this.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`);
  }

  /** Exact-attempt endpoint; callers must reject incomplete or unsuccessful evidence. */
  async listWorkflowRunAttemptJobs(owner: string, repo: string, runId: number, attempt: number): Promise<{ total_count: number; jobs: WorkflowAttemptJob[] }> {
    if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0) {
      throw new Error('Invalid workflow run id or attempt.');
    }
    return this.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  }

  /** Authenticated redirect discovery, then credential-free bounded ZIP read. */
  async readArtifactFiles(owner: string, repo: string, artifactId: number, kind?: 'runtime-report'): Promise<Record<string, string>> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    if (!Number.isSafeInteger(artifactId) || artifactId <= 0) throw new Error('Invalid artifact id.');
    const signal = AbortSignal.timeout(15_000);
    let redirect: Response;
    try {
      redirect = await this.fetchApi(`${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${artifactId}/zip`, {
        method: 'GET', redirect: 'manual', signal,
        headers: { Authorization: `Bearer ${this.credentials.apiToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': GITHUB_API_VERSION },
      });
    } catch (error) {
      if (error instanceof RejectedGitHubToken) throw error;
      throw new Error('Could not read the release artifact download receipt.');
    }
    if (redirect.status !== 302) throw new Error(`Artifact download unavailable (${redirect.status}).`);
    let location: URL;
    try {
      location = new URL(redirect.headers.get('location') ?? '');
      if (location.protocol !== 'https:' || location.username || location.password || location.hash) throw new Error();
    } catch {
      throw new Error('Invalid release artifact download location.');
    }
    let body: Response;
    try {
      // The signed URL is provider-returned, expires quickly, and must never be
      // logged or receive the repository's API token.
      body = await fetch(location.toString(), { method: 'GET', redirect: 'error', signal });
    } catch {
      throw new Error('Could not download the release artifact.');
    }
    if (body.status !== 200) throw new Error(`Artifact body unavailable (${body.status}).`);
    const expandedLimit = kind === 'runtime-report' ? 8 * 1024 * 1024 : RELEASE_ARTIFACT_LIMIT;
    const archive = await readBoundedArtifactBody(body, signal, { maxBytes: expandedLimit + 65_536, name: kind ? 'Observation report' : 'Release artifact' });
    return readReleaseArtifactFilesZip(archive, expandedLimit);
  }

  async readJsonArtifact(owner: string, repo: string, artifactId: number, filename: string, kind?: 'runtime-report'): Promise<unknown> {
    const files = await this.readArtifactFiles(owner, repo, artifactId, kind);
    try {
      if (Object.keys(files).length !== 1 || !Object.hasOwn(files, filename)) throw new Error();
      return JSON.parse(files[filename]);
    } catch { throw new Error('Invalid release artifact: expected one bounded JSON file in a valid ZIP.'); }
  }

  /**
   * List jobs and steps for a workflow run.
   */
  async listWorkflowRunJobs(
    owner: string,
    repo: string,
    runId: string | number,
    options?: { per_page?: number }
  ): Promise<{
    total_count: number;
    jobs: Array<{
      id: number;
      run_id: number;
      name: string;
      status: string;
      conclusion: string | null;
      started_at: string | null;
      completed_at: string | null;
      html_url: string;
      steps?: Array<{
        name: string;
        status: string;
        conclusion: string | null;
        number: number;
        started_at: string | null;
        completed_at: string | null;
      }>;
    }>;
  }> {
    const params = new URLSearchParams();
    if (options?.per_page) params.set('per_page', String(options.per_page));
    const query = params.toString() ? `?${params.toString()}` : '';

    return await this.request<{
      total_count: number;
      jobs: Array<{
        id: number;
        run_id: number;
        name: string;
        status: string;
        conclusion: string | null;
        started_at: string | null;
        completed_at: string | null;
        html_url: string;
        steps?: Array<{
          name: string;
          status: string;
          conclusion: string | null;
          number: number;
          started_at: string | null;
          completed_at: string | null;
        }>;
      }>;
    }>('GET', `/repos/${owner}/${repo}/actions/runs/${runId}/jobs${query}`);
  }

  /**
   * Download plain text logs for a workflow job.
   */
  async getWorkflowJobLogs(owner: string, repo: string, jobId: string | number): Promise<string> {
    return await this.requestText('GET', `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`);
  }

  /**
   * Trigger a workflow dispatch event.
   */
  async triggerWorkflow(
    owner: string,
    repo: string,
    workflowId: string | number,
    ref: string,
    inputs?: Record<string, string>
  ): Promise<void> {
    await this.request<void>('POST', `/repos/${owner}/${repo}/actions/workflows/${workflowRouteId(workflowId)}/dispatches`, {
      ref,
      inputs: inputs ?? {},
    });
  }

  // ============= Branch Protection =============

  /**
   * Get the rules GitHub enforces on a branch: classic branch protection
   * combined with any active rulesets that apply to it.
   */
  async getBranchProtection(owner: string, repo: string, branch: string): Promise<ClassicBranchProtection | null> {
    const classic = await this.getClassicBranchProtection(owner, repo, branch);
    const rules = await this.listBranchRules(owner, repo, branch);
    if (rules.length === 0) return classic;
    return effectiveBranchProtection(classic, rules, await this.getRulesetsFor(owner, repo, rules));
  }

  private async getClassicBranchProtection(owner: string, repo: string, branch: string): Promise<ClassicBranchProtection | null> {
    try {
      return await this.request<ClassicBranchProtection>('GET', `/repos/${owner}/${repo}/branches/${branch}/protection`);
    } catch (error) {
      // 404 means no classic protection; rulesets are read separately.
      if (isGitHubNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  /** Every active ruleset rule that applies to the branch, from any level. */
  private async listBranchRules(owner: string, repo: string, branch: string): Promise<BranchRule[]> {
    const rules: BranchRule[] = [];
    for (let page = 1; ; page += 1) {
      const batch = await this.request<BranchRule[]>(
        'GET',
        `/repos/${owner}/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch)) throw new Error('GitHub returned an unreadable list of branch rules');
      rules.push(...batch);
      if (batch.length < 100) return rules;
    }
  }

  /** Details of the repository-owned rulesets behind the given rules. */
  private async getRulesetsFor(owner: string, repo: string, rules: BranchRule[]): Promise<Map<number, Ruleset>> {
    const ids = new Set(rules
      .filter((rule) => rule.ruleset_source_type === 'Repository' && typeof rule.ruleset_id === 'number')
      .map((rule) => rule.ruleset_id as number));
    const rulesets = new Map<number, Ruleset>();
    for (const id of ids) {
      rulesets.set(id, await this.request<Ruleset>('GET', `/repos/${owner}/${repo}/rulesets/${id}`));
    }
    return rulesets;
  }

  /**
   * Update branch protection rules.
   */
  async updateBranchProtection(
    owner: string,
    repo: string,
    branch: string,
    rules: {
      requireReviews?: boolean;
      requiredReviewers?: number;
      dismissStaleReviews?: boolean;
      requireCodeOwnerReviews?: boolean;
      requireStatusChecks?: boolean;
      statusChecks?: string[];
      strictStatusChecks?: boolean;
      enforceAdmins?: boolean;
      preserveStatusChecks?: boolean;
      requireLinearHistory?: boolean;
      allowForcePushes?: boolean;
      allowDeletions?: boolean;
    }
  ): Promise<void> {
    const classic = await this.getClassicBranchProtection(owner, repo, branch);
    const branchRules = await this.listBranchRules(owner, repo, branch);
    if (branchRules.length > 0) {
      const rulesets = await this.getRulesetsFor(owner, repo, branchRules);
      const namesDefaultBranch = [...rulesets.values()].some((ruleset) =>
        ruleset.conditions?.ref_name?.include?.includes('~DEFAULT_BRANCH'));
      const isDefaultBranch = namesDefaultBranch
        && (await this.getRepository(owner, repo)).default_branch === branch;
      // Planned in full first, so a ruleset Hypervibe will not edit stops the change before any write.
      const writes = planRulesetWrites({
        branch, isDefaultBranch, classicExists: classic !== null, rules: branchRules, rulesets, desired: rules,
      });
      if (classic) await this.putClassicBranchProtection(owner, repo, branch, rules, classic);
      for (const write of writes) {
        if (write.id === undefined) await this.request('POST', `/repos/${owner}/${repo}/rulesets`, write.body);
        else await this.request('PUT', `/repos/${owner}/${repo}/rulesets/${write.id}`, write.body);
      }
      return;
    }
    await this.putClassicBranchProtection(owner, repo, branch, rules, classic);
  }

  private async putClassicBranchProtection(
    owner: string,
    repo: string,
    branch: string,
    rules: Parameters<GitHubAdapter['updateBranchProtection']>[3],
    existing: ClassicBranchProtection | null,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      enforce_admins: rules.enforceAdmins ?? false,
      required_linear_history: rules.requireLinearHistory ?? false,
      allow_force_pushes: rules.allowForcePushes ?? false,
      allow_deletions: rules.allowDeletions ?? false,
      restrictions: null, // We don't restrict who can push
    };

    if (rules.preserveStatusChecks) {
      const current = existing?.required_status_checks;
      const contexts = current?.contexts?.length
        ? current.contexts
        : current?.checks?.map((check) => check.context).filter(Boolean) ?? [];
      body.required_status_checks = current
        ? { strict: current.strict, contexts }
        : null;
    } else if (rules.requireStatusChecks && rules.statusChecks && rules.statusChecks.length > 0) {
      body.required_status_checks = {
        strict: rules.strictStatusChecks ?? true,
        contexts: rules.statusChecks,
      };
    } else {
      body.required_status_checks = null;
    }

    if (rules.requireReviews) {
      body.required_pull_request_reviews = {
        required_approving_review_count: rules.requiredReviewers ?? 1,
        dismiss_stale_reviews: rules.dismissStaleReviews ?? false,
        require_code_owner_reviews: rules.requireCodeOwnerReviews ?? false,
      };
    } else {
      body.required_pull_request_reviews = null;
    }

    await this.request<void>('PUT', `/repos/${owner}/${repo}/branches/${branch}/protection`, body);
  }

}

function repositoryFromInspectionScope(scope?: string): { owner: string; repo: string } {
  const normalized = scope
    ?.trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = normalized?.split('/').filter(Boolean) ?? [];
  if (parts.length < 2) {
    throw new Error('GitHub inspection requires scope="owner/repo" or a Hypervibe project with a GitHub remote.');
  }
  return { owner: parts[parts.length - 2], repo: parts[parts.length - 1] };
}

async function inspectGitHubResources(
  adapter: GitHubAdapter,
  request: ProviderInspectionRequest
): Promise<Record<string, unknown>> {
  const { owner, repo } = repositoryFromInspectionScope(request.scope);
  const resource = request.resource ?? 'repository';
  if (resource === 'repository') {
    return {
      observation: 'present',
      resource,
      repository: { owner, repo, ...await adapter.getRepository(owner, repo) },
    };
  }
  if (resource === 'ref' || resource === 'branch') {
    const selected = request.id ?? request.name;
    if (!selected) throw new Error(`GitHub ${resource} inspection requires id or name.`);
    const refName = selected.replace(/^refs\//, '').replace(/^branches\//, 'heads/');
    const ref = await adapter.getRef(owner, repo, refName.startsWith('heads/') || refName.startsWith('tags/')
      ? refName
      : `heads/${refName}`);
    return {
      observation: ref ? 'present' : 'absent',
      resource,
      repository: `${owner}/${repo}`,
      ...(ref ? { ref: { name: ref.ref, sha: ref.object.sha } } : { name: selected }),
    };
  }
  if (resource === 'pull-request') {
    const listed = await adapter.listPullRequests(owner, repo, {
      state: 'all',
      ...(request.name ? { head: `${owner}:${request.name}` } : {}),
    });
    const pullRequests = listed.map((pullRequest) => ({
      id: String(pullRequest.number),
      name: pullRequest.head.ref,
      ...pullRequest,
    }));
    return {
      observation: pullRequests.length > 0 ? 'present' : 'absent',
      resource,
      repository: `${owner}/${repo}`,
      pullRequests: pullRequests.slice(0, request.limit),
      ...(pullRequests.length === 0 && request.name ? { name: request.name } : {}),
      truncated: pullRequests.length > request.limit,
      partial: pullRequests.length >= GITHUB_PULL_REQUEST_PAGE_SIZE,
    };
  }
  if (resource === 'branch-protection') {
    const branch = request.id ?? request.name;
    if (!branch) throw new Error('GitHub branch-protection inspection requires id or name.');
    const protection = await adapter.getBranchProtection(owner, repo, branch);
    return {
      observation: protection ? 'present' : 'absent',
      resource,
      repository: `${owner}/${repo}`,
      branch,
      protection,
    };
  }
  throw new Error(`Unsupported GitHub inspection resource "${resource}".`);
}

// Self-register with provider registry
providerRegistry.register({
  metadata: {
    name: 'github',
    displayName: 'GitHub',
    category: 'deployment',
    credentialsSchema: GitHubCredentialsSchema,
    credentials: {
      defaultScalarKey: 'apiToken',
      guidedSetupAction: 'connect',
      localEnvInputs: localConnectionRoleInputs('github'),
      // Written only by the browser sign-in; never asked for or accepted in a form.
      agentManagedKeys: ['refreshToken', 'userId', 'accessExpiresAt', 'refreshExpiresAt'],
    },
  },
  factory: (credentials, onCredentialRejected) => {
    const adapter = new GitHubAdapter();
    adapter.connect(credentials, onCredentialRejected);
    return adapter;
  },
  credentialUpdate: githubPackageReadCredentialUpdate(async apiToken => {
    const adapter = new GitHubAdapter();
    adapter.connect({ apiToken });
    return adapter.verify();
  }),
  inspection: {
    resources: ['repository', 'ref', 'branch', 'pull-request', 'branch-protection'],
    defaultResource: 'repository',
    selectors: {
      repository: { mode: 'provider-resource', oneOf: [['scope', 'project']], optional: ['scope', 'project'] },
      ref: { mode: 'provider-resource', oneOf: [['scope', 'project'], ['id', 'name']], optional: ['scope', 'project', 'id', 'name'], mutuallyExclusive: [['id', 'name']] },
      branch: { mode: 'provider-resource', oneOf: [['scope', 'project'], ['id', 'name']], optional: ['scope', 'project', 'id', 'name'], mutuallyExclusive: [['id', 'name']] },
      'pull-request': { mode: 'provider-resource', oneOf: [['scope', 'project']], optional: ['scope', 'project', 'name', 'limit'], list: true, collectionKey: 'pullRequests' },
      'branch-protection': { mode: 'provider-resource', oneOf: [['scope', 'project'], ['id', 'name']], optional: ['scope', 'project', 'id', 'name'], mutuallyExclusive: [['id', 'name']] },
    },
    inspect: (adapter, request) => inspectGitHubResources(adapter as GitHubAdapter, request),
  },
});
