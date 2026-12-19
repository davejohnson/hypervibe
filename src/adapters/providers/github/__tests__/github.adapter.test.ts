import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubAdapter } from '../github.adapter.js';
import { GitHubActionsOperationsAdapter } from '../github-devops.adapter.js';
import { providerRegistry } from '../../../../domain/registry/provider.registry.js';

function response(body: unknown, status = 200): Response {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    statusText: status === 404 ? 'Not Found' : 'OK',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
  });
}

function connectedAdapter(): GitHubAdapter {
  const adapter = new GitHubAdapter();
  adapter.connect({ apiToken: 'test-token' });
  return adapter;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GitHub provider inspection', () => {
  it('changes only merged-branch cleanup and Dependabot security fixes on the selected repository', async () => {
    const adapter = connectedAdapter();
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ delete_branch_on_merge: true }))
      .mockResolvedValueOnce(response(undefined, 204))
      .mockResolvedValueOnce(response({ enabled: true, paused: false }))
      .mockResolvedValueOnce(response({ message: 'Forbidden' }, 403));
    await adapter.enableMergedBranchCleanup('owner', 'app');
    await adapter.enableSecurityUpdates('owner', 'app');
    expect(await adapter.getSecurityUpdatesEnabled('owner', 'app')).toBe(true);
    await expect(adapter.getSecurityUpdatesEnabled('owner', 'app')).rejects.toThrow();
    expect(request.mock.calls.map(([url, init]) => [String(url).replace('https://api.github.com', ''), init?.method, init?.body]))
      .toEqual([
        ['/repos/owner/app', 'PATCH', '{"delete_branch_on_merge":true}'],
        ['/repos/owner/app/automated-security-fixes', 'PUT', undefined],
        ['/repos/owner/app/automated-security-fixes', 'GET', undefined],
        ['/repos/owner/app/automated-security-fixes', 'GET', undefined],
      ]);
  });

  it('distinguishes a fresh CodeQL repository with no analysis from a hidden resource', async () => {
    const adapter = connectedAdapter();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ message: 'no analysis found' }, 404))
      .mockResolvedValueOnce(response({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(response([{id: 123}]));
    expect(await adapter.hasCodeQLAnalysis('owner', 'app')).toBe(false);
    await expect(adapter.hasCodeQLAnalysis('owner', 'app')).rejects.toThrow('Not Found');
    expect(await adapter.hasCodeQLAnalysis('owner', 'app')).toBe(true);
  });

  it('reports missing branch protection as absent instead of present with null data', async () => {
    // No classic protection and no rulesets: GitHub answers 404 and an empty rule list.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => String(input).includes('/rules/branches/')
      ? response([])
      : response({ message: 'Branch not protected' }, 404));
    const inspection = providerRegistry.get('github')!.inspection!;

    await expect(inspection.inspect(connectedAdapter(), {
      resource: 'branch-protection',
      scope: 'dave/app',
      name: 'main',
      limit: 25,
    })).resolves.toMatchObject({
      observation: 'absent',
      branch: 'main',
      protection: null,
    });
  });
});

describe('GitHub Actions environment variables', () => {
  it('returns null when an environment variable is absent', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      response({ message: 'Not Found' }, 404)
    );

    await expect(
      connectedAdapter().getEnvironmentVariable(
        'dave',
        'app',
        'staging',
        'HYPERVIBE_APPLIED_SPEC_HASH'
      )
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/environments/staging/variables/HYPERVIBE_APPLIED_SPEC_HASH',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('classifies absence by the provider status instead of error-message text', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ message: 'resource unavailable' }, 404))
      .mockResolvedValueOnce(response({ message: 'Not Found' }, 403));
    const adapter = connectedAdapter();

    await expect(adapter.getEnvironmentVariable(
      'dave',
      'app',
      'staging',
      'MISSING'
    )).resolves.toBeNull();
    await expect(adapter.getEnvironmentVariable(
      'dave',
      'app',
      'staging',
      'FORBIDDEN'
    )).rejects.toMatchObject({ status: 403 });
  });

  it('creates a missing GitHub environment and its hash variable', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(response({ id: 1 }))
      .mockResolvedValueOnce(response({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(response(undefined, 204));

    await connectedAdapter().setEnvironmentVariable(
      'dave',
      'app',
      'staging',
      'HYPERVIBE_APPLIED_SPEC_HASH',
      'abc123'
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/dave/app/environments/staging',
      expect.objectContaining({ method: 'PUT', body: '{}' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      'https://api.github.com/repos/dave/app/environments/staging/variables',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: 'abc123' }),
      })
    );
  });

  it('updates an existing environment variable', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ id: 1 }))
      .mockResolvedValueOnce(response({
        name: 'HYPERVIBE_APPLIED_SPEC_HASH',
        value: 'old',
      }))
      .mockResolvedValueOnce(response(undefined, 204));

    await connectedAdapter().setEnvironmentVariable(
      'dave',
      'app',
      'production',
      'HYPERVIBE_APPLIED_SPEC_HASH',
      'new'
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://api.github.com/repos/dave/app/environments/production/variables/HYPERVIBE_APPLIED_SPEC_HASH',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: 'new' }),
      })
    );
  });
});

describe('GitHub Actions environment secrets', () => {
  it('deletes an environment-scoped secret', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(undefined, 204));

    await connectedAdapter().deleteEnvironmentSecret(
      'dave',
      'app',
      'production/us',
      'MATCH_PASSWORD'
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/environments/production%2Fus/secrets/MATCH_PASSWORD',
      expect.objectContaining({ method: 'DELETE' })
    );
  });
});

describe('GitHub Actions release evidence', () => {
  it('uses a workflow filename as the encoded route id for run reads and dispatches', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ total_count: 0, workflow_runs: [] }))
      .mockResolvedValueOnce(response(undefined, 204));
    const adapter = connectedAdapter();

    await adapter.listWorkflowRuns('dave', 'app', '.github/workflows/hypervibe deploy.yml');
    await adapter.triggerWorkflow('dave', 'app', '.github/workflows/hypervibe deploy.yml', 'main');

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/dave/app/actions/workflows/hypervibe%20deploy.yml/runs',
      expect.objectContaining({ method: 'GET' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/dave/app/actions/workflows/hypervibe%20deploy.yml/dispatches',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ref: 'main', inputs: {} }),
      })
    );
  });

  it('scopes artifact reads to the exact workflow run', async () => {
    const payload = {
      total_count: 1,
      artifacts: [{
        id: 7,
        name: 'hypervibe-server-release-production-0123456789abcdef0123456789abcdef01234567',
        expired: false,
        created_at: '2026-07-31T10:00:00Z',
        updated_at: '2026-07-31T10:00:00Z',
        workflow_run: {
          id: 42,
          repository_id: 1,
          head_repository_id: 1,
          head_branch: 'main',
          head_sha: '0123456789abcdef0123456789abcdef01234567',
        },
      }],
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(payload));

    await expect(
      connectedAdapter().listWorkflowRunArtifacts('dave', 'app', 42)
    ).resolves.toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/actions/runs/42/artifacts?per_page=100',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('follows the canonical repository and binds job details to the exact attempt', async () => {
    const repository = { provider: 'github', nativeId: '1', instanceScope: 'https://github.com', canonicalScope: 'https://github.com/dave/app',
      path: 'dave/app', defaultBranch: 'main', webUrl: 'https://github.com/dave/app', cloneUrls: ['https://github.com/dave/app.git'] };
    const run = { id: 42, run_attempt: 2, repository: { full_name: 'dave/app' }, head_sha: 'abc', head_branch: 'main',
      path: '.github/workflows/deploy.yml', status: 'completed', conclusion: 'success' };
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(run))
      .mockResolvedValueOnce(response({ total_count: 1, jobs: [
        { id: 12, run_id: 42, run_attempt: 2, head_sha: 'abc', name: 'Release', status: 'completed', conclusion: 'success' },
      ] }))
      .mockResolvedValueOnce(response({ ...run, run_attempt: 3 }));
    const operations = new GitHubActionsOperationsAdapter(connectedAdapter());
    await expect(operations.progress(repository, '42')).resolves.toMatchObject({ phase: 'succeeded', attempt: '2', jobs: [{ id: '12' }] });
    await expect(operations.progress(repository, '42', '2')).rejects.toThrow(/attempt 2.*attempt 3.*github.com\/dave\/app\/actions\/runs\/42\/attempts\/2/i);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/dave/app/actions/runs/42',
      'https://api.github.com/repos/dave/app/actions/runs/42/attempts/2/jobs?per_page=100',
      'https://api.github.com/repos/dave/app/actions/runs/42',
    ]);
  });

  it('honors the canonical artifact limit for a run-scoped read', async () => {
    const artifacts = [1, 2, 3].map((id) => ({
      id,
      name: `artifact-${id}`,
      expired: false,
      created_at: '2026-07-31T10:00:00Z',
      updated_at: '2026-07-31T10:00:00Z',
      workflow_run: {
        id: 42,
        repository_id: 1,
        head_repository_id: 1,
        head_branch: 'main',
        head_sha: 'a'.repeat(40),
      },
    }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ total_count: 3, artifacts }));
    const operations = new GitHubActionsOperationsAdapter(connectedAdapter());

    await expect(operations.listArtifacts({
      provider: 'github',
      nativeId: '1',
      instanceScope: 'https://github.com',
      canonicalScope: 'https://github.com/dave/app',
      path: 'dave/app',
      defaultBranch: 'main',
      webUrl: 'https://github.com/dave/app',
      cloneUrls: ['https://github.com/dave/app.git'],
    }, '42', 2)).resolves.toEqual([
      expect.objectContaining({ id: '1' }),
      expect.objectContaining({ id: '2' }),
    ]);
  });
});

describe('GitHub repository infrastructure', () => {
  const unicodeWorkflow = 'Deployment blocked — Hypervibe reconciliation required 🚧\n';

  it('writes Unicode file content as UTF-8 Base64', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ sha: 'existing-sha', content: '' }))
      .mockResolvedValueOnce(response({ content: { sha: 'updated-sha' } }));

    await connectedAdapter().createOrUpdateFile(
      'dave',
      'app',
      '.github/workflows/deploy.yml',
      unicodeWorkflow,
      'Update deploy workflow'
    );

    const request = fetchMock.mock.calls[1]?.[1];
    const body = JSON.parse(String(request?.body));
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe(unicodeWorkflow);
  });

  it.each([
    { ref: undefined, suffix: '' },
    { ref: 'release/next', suffix: '?ref=release%2Fnext' },
  ])('reads UTF-8 file content at the selected ref ($ref)', async ({ ref, suffix }) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({
      content: Buffer.from(unicodeWorkflow, 'utf8').toString('base64'),
    }));

    await expect(
      connectedAdapter().getFileContent('dave', 'app', '.github/workflows/deploy.yml', ref)
    ).resolves.toBe(unicodeWorkflow);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.github.com/repos/dave/app/contents/.github/workflows/deploy.yml${suffix}`,
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('reads branch-scoped Unicode file content from UTF-8 Base64', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({
      sha: 'workflow-sha',
      content: Buffer.from(unicodeWorkflow, 'utf8').toString('base64'),
    }));

    await expect(
      connectedAdapter().getFile('dave', 'app', '.github/workflows/deploy.yml', 'managed')
    ).resolves.toEqual({ sha: 'workflow-sha', content: unicodeWorkflow });
  });

  it('fast-forwards managed refs without force', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(undefined, 204));

    await connectedAdapter().updateRef('dave', 'app', 'heads/hypervibe/github-infrastructure', 'abc123');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/git/refs/heads%2Fhypervibe%2Fgithub-infrastructure',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ sha: 'abc123', force: false }),
      })
    );
  });

  it('force-updates a managed ref only when explicitly requested', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(undefined, 204));

    await connectedAdapter().updateRef(
      'dave',
      'app',
      'heads/hypervibe/github-infrastructure',
      'base123',
      { force: true }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/git/refs/heads%2Fhypervibe%2Fgithub-infrastructure',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ sha: 'base123', force: true }),
      })
    );
  });

  it('returns pull request provenance for an exact managed head and base', async () => {
    const pull = {
      number: 56,
      html_url: 'https://github.com/dave/app/pull/56',
      title: '[Hypervibe] Sync GitHub infrastructure',
      body: 'Hypervibe generated this pull request.',
      state: 'closed',
      merged_at: '2026-07-28T01:42:56Z',
      head: { ref: 'hypervibe/github-infrastructure', sha: 'head123' },
      base: { ref: 'main', sha: 'base-at-open' },
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response([pull]));

    await expect(connectedAdapter().listPullRequests('dave', 'app', {
      state: 'closed',
      head: 'dave:hypervibe/github-infrastructure',
      base: 'main',
    })).resolves.toEqual([pull]);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/pulls?state=closed&per_page=100&head=dave%3Ahypervibe%2Fgithub-infrastructure&base=main',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('discovers live publication refs and paginates open reviews', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response([]));
    const adapter = connectedAdapter();
    await adapter.listMatchingRefs('dave', 'app', 'heads/hypervibe/managed-ci-example');
    await adapter.listPullRequests('dave', 'app', { state: 'open', page: 2 });
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/dave/app/git/matching-refs/heads/hypervibe/managed-ci-example',
      'https://api.github.com/repos/dave/app/pulls?state=open&per_page=100&page=2',
    ]);
  });

  it('sends branch-scoped file deletion metadata', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(undefined, 204));

    await connectedAdapter().deleteFile('dave', 'app', '.github/old.yml', 'deadbeef', 'Remove old file', 'managed');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/dave/app/contents/.github/old.yml',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ message: 'Remove old file', sha: 'deadbeef', branch: 'managed' }),
      })
    );
  });

  it('preserves default workflow permissions while allowing Actions pull requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }))
      .mockResolvedValueOnce(response(undefined, 204));

    await connectedAdapter().allowActionsPullRequests('dave', 'app');

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/dave/app/actions/permissions/workflow',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: true }),
      })
    );
  });

  it('paginates workflow summaries when total_count exceeds the default page', async () => {
    const wf = (id: number) => ({
      id,
      name: `Workflow ${id}`,
      path: `.github/workflows/wf-${id}.yml`,
      state: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ total_count: 3, workflows: [wf(1)] }))
      .mockResolvedValueOnce(response({ total_count: 3, workflows: [wf(1), wf(2)] }))
      .mockResolvedValueOnce(response({ total_count: 3, workflows: [wf(3)] }));

    await expect(connectedAdapter().listWorkflowSummaries('dave', 'app')).resolves.toEqual([
      { id: 1, name: 'Workflow 1', path: '.github/workflows/wf-1.yml', state: 'active' },
      { id: 2, name: 'Workflow 2', path: '.github/workflows/wf-2.yml', state: 'active' },
      { id: 3, name: 'Workflow 3', path: '.github/workflows/wf-3.yml', state: 'active' },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/dave/app/actions/workflows',
      'https://api.github.com/repos/dave/app/actions/workflows?per_page=100&page=1',
      'https://api.github.com/repos/dave/app/actions/workflows?per_page=100&page=2',
    ]);
  });
});
