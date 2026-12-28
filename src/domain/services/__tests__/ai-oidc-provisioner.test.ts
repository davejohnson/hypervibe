import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTHROPIC_ADMIN_API_VERSION,
  provisionAnthropicWorkloadIdentity,
  provisionOpenAiWorkloadIdentity,
} from '../ai-oidc-provisioner.js';
import {
  ANTHROPIC_WIF_DEFAULT_AUDIENCE,
  GCP_OIDC_ISSUER,
  GITHUB_ACTIONS_OIDC_ISSUER,
  OPENAI_WIF_DEFAULT_AUDIENCE,
} from '../workload-identity-federation.js';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { buildAiOidcSpecPatch, setupAiOidcInBrowser } from '../../../application/ai-oidc-setup.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}

async function startMockServer(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> | null = null;
      if (text.trim()) {
        try {
          body = JSON.parse(text) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

describe('one-click AI OIDC provisioner (OpenAI & Anthropic)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  function createStatefulOpenAiMock(options?: { projects?: Array<{ id: string; name: string; status?: string }> }) {
    const projects = options?.projects ?? [{ id: 'proj_default', name: 'Default project', status: 'active' }];
    const providers: Array<Record<string, unknown>> = [];
    const serviceAccounts: Array<Record<string, unknown>> = [];
    const rules: Array<Record<string, unknown>> = [];
    const deletedKeys: string[] = [];

    return {
      deletedKeys,
      rules,
      handler: (req: RecordedRequest, res: http.ServerResponse) => {
        const pathOnly = req.url.split('?')[0]!;
        if (req.method === 'GET' && pathOnly === '/v1/organization/projects') {
          sendJson(res, 200, { object: 'list', data: projects, has_more: false });
          return;
        }
        if (req.method === 'GET' && pathOnly === '/v1/organization/workload_identity_providers') {
          sendJson(res, 200, { object: 'list', data: providers, has_more: false });
          return;
        }
        if (req.method === 'POST' && pathOnly === '/v1/organization/workload_identity_providers') {
          const created = { id: `idp_${providers.length + 1}`, ...req.body };
          providers.push(created);
          sendJson(res, 200, created);
          return;
        }
        if (req.method === 'GET' && pathOnly === '/v1/organization/projects/proj_default/service_accounts') {
          sendJson(res, 200, { object: 'list', data: serviceAccounts, has_more: false });
          return;
        }
        if (req.method === 'POST' && pathOnly === '/v1/organization/projects/proj_default/service_accounts') {
          const sa = {
            id: `user-sa-${serviceAccounts.length + 1}`,
            name: req.body?.name,
            role: 'member',
            api_key: { id: `key_initial_${serviceAccounts.length + 1}`, value: 'sk-proj-auto-key-should-be-deleted' },
          };
          serviceAccounts.push({ id: sa.id, name: sa.name, role: sa.role });
          sendJson(res, 200, sa);
          return;
        }
        if (req.method === 'DELETE' && pathOnly.startsWith('/v1/organization/projects/proj_default/api_keys/')) {
          const keyId = pathOnly.split('/').pop()!;
          deletedKeys.push(keyId);
          sendJson(res, 200, { id: keyId, deleted: true });
          return;
        }
        if (req.method === 'GET' && /^\/v1\/organization\/workload_identity_providers\/[^/]+\/federation_rules$/.test(pathOnly)) {
          sendJson(res, 200, { object: 'list', data: rules, has_more: false });
          return;
        }
        if (req.method === 'POST' && /^\/v1\/organization\/workload_identity_providers\/[^/]+\/federation_rules$/.test(pathOnly)) {
          const rule = { id: `wifr_${rules.length + 1}`, ...req.body };
          rules.push(rule);
          sendJson(res, 200, rule);
          return;
        }
        sendJson(res, 404, { error: { message: `Unhandled ${req.method} ${req.url}` } });
      },
    };
  }

  it('pins both Google claims in OpenAI and keeps the mapping exclusive to the chosen service', async () => {
    const mock = createStatefulOpenAiMock();
    const server = await startMockServer(mock.handler);
    closers.push(server.close);
    const worker = {
      kind: 'cloudrun' as const, environment: 'production', service: 'worker',
      gcpServiceAccountEmail: 'worker@sample-project.iam.gserviceaccount.com', subject: '123456789012345678901',
    };
    const result = await provisionOpenAiWorkloadIdentity({
      adminApiKey: 'sk-admin-test-secret-123456', projectName: 'demo-app', target: worker, baseUrl: server.baseUrl,
    });
    const rule = server.requests.find(r => r.method === 'POST' && r.url.endsWith('/federation_rules'));
    expect(rule?.body?.attribute_matchers).toEqual({ email: worker.gcpServiceAccountEmail, sub: worker.subject });
    expect(buildAiOidcSpecPatch(result, worker).value).toMatchObject({ environments: ['production'], services: ['worker'] });
    mock.rules.push({ id: 'old-rule', enabled: true, project_id: 'proj_default', service_account_id: 'old-account',
      attribute_matchers: { email: worker.gcpServiceAccountEmail } });
    await expect(provisionOpenAiWorkloadIdentity({
      adminApiKey: 'sk-admin-test-secret-123456', projectName: 'demo-app', target: worker, baseUrl: server.baseUrl,
    })).rejects.toThrow(/email-only/);
  });

  it('provisions OpenAI GitHub Actions OIDC, immediately deletes the initial static API key, and is idempotent on re-run', async () => {
    const mock = createStatefulOpenAiMock();
    const server = await startMockServer(mock.handler);
    closers.push(server.close);

    const first = await provisionOpenAiWorkloadIdentity({
      adminApiKey: 'sk-admin-test-secret-123456',
      projectName: 'demo-app',
      target: { kind: 'github-actions', repository: 'acme/demo' },
      baseUrl: server.baseUrl,
    });
    expect(first).toEqual({
      provider: 'openai',
      identityProviderId: 'idp_1',
      serviceAccountId: 'user-sa-1',
      audience: OPENAI_WIF_DEFAULT_AUDIENCE,
      openaiProjectId: 'proj_default',
      federationRuleId: 'wifr_1',
      staticKeyDeleted: true,
      created: { provider: true, serviceAccount: true, rule: true },
    });
    expect(mock.deletedKeys).toEqual(['key_initial_1']);

    // Verify exact rule payload sent to OpenAI
    const rulePost = server.requests.find((r) => r.method === 'POST' && r.url.endsWith('/federation_rules'));
    expect(rulePost?.body).toMatchObject({
      project_id: 'proj_default',
      service_account_id: 'user-sa-1',
      attribute_matchers: { repository: 'acme/demo' },
      permissions: { type: 'service_account_default' },
      enabled: true,
    });

    // Re-run must reuse every resource with zero duplicate POST mutations
    const beforeCount = server.requests.filter((r) => r.method === 'POST').length;
    const second = await provisionOpenAiWorkloadIdentity({
      adminApiKey: 'sk-admin-test-secret-123456',
      projectName: 'demo-app',
      target: { kind: 'github-actions', repository: 'acme/demo' },
      baseUrl: server.baseUrl,
    });
    expect(second.created).toEqual({ provider: false, serviceAccount: false, rule: false });
    expect(second.identityProviderId).toBe('idp_1');
    expect(second.serviceAccountId).toBe('user-sa-1');
    expect(server.requests.filter((r) => r.method === 'POST').length).toBe(beforeCount);
  });

  it('scrubs OpenAI admin keys echoed in upstream errors and refuses ambiguous multi-project orgs cleanly', async () => {
    const adminSecret = 'sk-admin-never-leak-this-987654';
    const echoServer = await startMockServer((_req, res) => {
      sendJson(res, 500, { error: { message: `Upstream error for key ${adminSecret}` } });
    });
    closers.push(echoServer.close);

    await expect(provisionOpenAiWorkloadIdentity({
      adminApiKey: adminSecret,
      projectName: 'demo',
      target: { kind: 'github-actions', repository: 'acme/demo' },
      baseUrl: echoServer.baseUrl,
    })).rejects.toThrow(/\[redacted\]/);

    try {
      await provisionOpenAiWorkloadIdentity({
        adminApiKey: adminSecret,
        projectName: 'demo',
        target: { kind: 'github-actions', repository: 'acme/demo' },
        baseUrl: echoServer.baseUrl,
      });
    } catch (err) {
      expect(String(err)).not.toContain(adminSecret);
    }

    const multiProjectMock = createStatefulOpenAiMock({
      projects: [
        { id: 'proj_alpha', name: 'Alpha', status: 'active' },
        { id: 'proj_beta', name: 'Beta', status: 'active' },
      ],
    });
    const multiServer = await startMockServer(multiProjectMock.handler);
    closers.push(multiServer.close);

    await expect(provisionOpenAiWorkloadIdentity({
      adminApiKey: adminSecret,
      projectName: 'unrelated',
      target: { kind: 'github-actions', repository: 'acme/demo' },
      baseUrl: multiServer.baseUrl,
    })).rejects.toThrow(/multiple projects/i);
  });

  it('provisions Anthropic OIDC with include_default=true, audience=https://api.anthropic.com, no event_name=push trap, and rejects static keys', async () => {
    // Static Admin API key must be rejected immediately before any network call
    let calledOnStaticKey = false;
    await expect(provisionAnthropicWorkloadIdentity({
      adminOAuthToken: 'sk-ant-admin01-static-key-not-allowed',
      projectName: 'demo',
      target: { kind: 'github-actions', repository: 'acme/demo' },
      fetchImpl: async () => {
        calledOnStaticKey = true;
        throw new Error('should not call fetch');
      },
    })).rejects.toThrow(/rejects static API and Admin keys/i);
    expect(calledOnStaticKey).toBe(false);

    const issuers: Array<Record<string, unknown>> = [];
    const serviceAccounts: Array<Record<string, unknown>> = [];
    const rules: Array<Record<string, unknown>> = [];
    const workspaceMemberships: Array<{ service_account_id: string; workspace_id: string; workspace_role: string }> = [];
    const defaultMembership = {
      service_account_id: 'svac_1', workspace_id: 'wrkspc_default_1', workspace_role: 'workspace_user', implicit: true,
    };

    const server = await startMockServer((req, res) => {
      expect(req.headers['anthropic-version']).toBe(ANTHROPIC_ADMIN_API_VERSION);
      const [pathOnly, query = ''] = req.url.split('?');
      if (req.method === 'GET' && pathOnly === '/v1/organizations/me') {
        sendJson(res, 200, { id: 'c87915ec-cea4-4c4d-8a38-655c1587ddd7', name: 'Acme Org' });
        return;
      }
      if (req.method === 'GET' && pathOnly === '/v1/organizations/workspaces') {
        expect(query).toContain('include_default=true');
        sendJson(res, 200, {
          data: [
            { id: 'wrkspc_default_1', name: 'Default Workspace', archived_at: null },
            { id: 'wrkspc_prod_2', name: 'Production', archived_at: null },
          ],
          has_more: false,
        });
        return;
      }
      if (req.method === 'GET' && pathOnly === '/v1/organizations/service_accounts') {
        sendJson(res, 200, { data: serviceAccounts, next_page: null });
        return;
      }
      if (req.method === 'POST' && pathOnly === '/v1/organizations/service_accounts') {
        const sa = { id: `svac_${serviceAccounts.length + 1}`, ...req.body, archived_at: null };
        serviceAccounts.push(sa);
        sendJson(res, 200, sa);
        return;
      }
      if (pathOnly === '/v1/organizations/service_accounts/svac_1/workspaces') {
        if (req.method === 'GET') {
          sendJson(res, 200, new URLSearchParams(query).get('page') === 'member+/='
            ? { data: workspaceMemberships, next_page: null }
            : { data: [defaultMembership], next_page: workspaceMemberships.length ? 'member+/=' : null });
          return;
        }
        if (!req.body?.workspace_role) {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'workspace_role: Field required' } });
          return;
        }
        const membership = { service_account_id: 'svac_1', workspace_id: 'wrkspc_prod_2', workspace_role: 'workspace_developer' };
        workspaceMemberships.push(membership);
        sendJson(res, 200, membership);
        return;
      }
      if (req.method === 'GET' && pathOnly === '/v1/organizations/federation_issuers') {
        sendJson(res, 200, { data: issuers, next_page: null });
        return;
      }
      if (req.method === 'POST' && pathOnly === '/v1/organizations/federation_issuers') {
        const issuer = { id: `fdis_${issuers.length + 1}`, ...req.body, archived_at: null };
        issuers.push(issuer);
        sendJson(res, 200, issuer);
        return;
      }
      if (req.method === 'GET' && pathOnly === '/v1/organizations/federation_rules') {
        sendJson(res, 200, { data: rules, next_page: null });
        return;
      }
      if (req.method === 'POST' && pathOnly === '/v1/organizations/federation_rules') {
        const rule = { id: `fdrl_${rules.length + 1}`, ...req.body, archived_at: null, applies_to_all_workspaces: false, workspace_ids: [] };
        rules.push(rule);
        sendJson(res, 200, rule);
        return;
      }
      sendJson(res, 404, { error: { message: `Unhandled ${req.method} ${req.url}` } });
    });
    closers.push(server.close);

    const worker = {
      kind: 'cloudrun' as const, environment: 'production', service: 'worker',
      gcpServiceAccountEmail: 'hv-runtime@demo-proj.iam.gserviceaccount.com',
      subject: '123456789012345678901',
    };
    const cloudRunRes = await provisionAnthropicWorkloadIdentity({
      adminOAuthToken: 'sk-ant-oat01-org-admin-token',
      projectName: 'demo-app',
      target: worker,
      workspaceId: 'wrkspc_prod_2',
      baseUrl: server.baseUrl,
    });
    expect(cloudRunRes).toEqual({
      provider: 'anthropic',
      federationRuleId: 'fdrl_1',
      organizationId: 'c87915ec-cea4-4c4d-8a38-655c1587ddd7',
      serviceAccountId: 'svac_1',
      workspaceId: 'wrkspc_prod_2',
      audience: ANTHROPIC_WIF_DEFAULT_AUDIENCE,
      issuerId: 'fdis_1',
      created: { issuer: true, serviceAccount: true, rule: true },
    });
    expect(server.requests.find((r) => r.method === 'POST' && r.url.endsWith('/workspaces'))?.body)
      .toEqual({ workspace_id: 'wrkspc_prod_2', workspace_role: 'workspace_developer' });

    const issuerPost = server.requests.find((r) => r.method === 'POST' && r.url.endsWith('/federation_issuers'));
    expect(issuerPost?.body).toMatchObject({ issuer_url: GCP_OIDC_ISSUER, jwks: { type: 'discovery' } });
    const rulePost = server.requests.find((r) => r.method === 'POST' && r.url.endsWith('/federation_rules'));
    expect(rulePost?.body).toMatchObject({
      issuer_id: 'fdis_1',
      match: {
        audience: ANTHROPIC_WIF_DEFAULT_AUDIENCE,
        claims: { email: 'hv-runtime@demo-proj.iam.gserviceaccount.com', sub: '123456789012345678901' },
      },
      target: { type: 'service_account', service_account_id: 'svac_1' },
      workspace_id: 'wrkspc_prod_2',
      oauth_scope: 'workspace:developer',
    });
    expect((rulePost?.body?.match as { claims?: Record<string, string> })?.claims?.event_name).toBeUndefined();
    expect(buildAiOidcSpecPatch(cloudRunRes, worker).value).toMatchObject({ environments: ['production'], services: ['worker'] });

    // Reusing the workspace must not overwrite a role, even with the same value.
    const postsBefore = server.requests.filter((r) => r.method === 'POST').length;
    const again = (workspaceId = 'wrkspc_prod_2') => provisionAnthropicWorkloadIdentity({
      adminOAuthToken: 'sk-ant-oat01-org-admin-token', projectName: 'demo-app', target: worker,
      workspaceId, baseUrl: server.baseUrl,
    });
    expect((await again()).created).toEqual({ issuer: false, serviceAccount: false, rule: false });
    workspaceMemberships[0]!.workspace_role = 'workspace_restricted_developer';
    await expect(again()).rejects.toThrow(/workspace role/i);
    workspaceMemberships[0]!.workspace_role = 'workspace_developer';
    const original = rules[0]!;
    rules.unshift({ ...original, id: 'other', workspace_id: 'wrkspc_default_1' },
      { ...original, id: 'wrong-scope', oauth_scope: 'org:admin' });
    expect((await again()).federationRuleId).toBe('fdrl_1');
    expect((await again('wrkspc_default_1')).federationRuleId).toBe('other');
    rules.unshift({ ...original, id: 'broad', applies_to_all_workspaces: true },
      { ...original, id: 'multi', workspace_ids: ['wrkspc_prod_2', 'wrkspc_default_1'] });
    original.workspace_id = null;
    original.workspace_ids = ['wrkspc_prod_2'];
    expect((await again()).federationRuleId).toBe('fdrl_1');
    expect(server.requests.filter((r) => r.method === 'POST').length).toBe(postsBefore);
    rules.push({ ...original, id: 'old', match: { claims: { email: worker.gcpServiceAccountEmail } } });
    await expect(again()).rejects.toThrow(/email-only/);
  });

  it('resumes Anthropic setup after account creation and stops on uncertain workspace access', async () => {
    const account = {
      id: 'svac_old', name: 'hypervibe-123456789012345678901-demo-app-production', organization_role: 'developer',
    };
    const membership = { service_account_id: account.id, workspace_id: 'wrkspc_prod', workspace_role: 'workspace_developer' };
    const implicitOnly = {
      data: [{ service_account_id: account.id, workspace_id: 'wrkspc_default', workspace_role: 'workspace_user', implicit: true }],
      next_page: null,
    };
    let memberships: unknown = implicitOnly;
    const otherRule = {
      id: 'other', issuer_id: 'other-issuer', target: { type: 'service_account', service_account_id: account.id },
      applies_to_all_workspaces: true, workspace_ids: [] as string[],
    };
    const rules = [otherRule];
    let response = { status: 409, body: {} };
    const server = await startMockServer((req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      switch (pathname) {
        case '/v1/organizations/me':
          return sendJson(res, 200, { id: 'org_1' });
        case '/v1/organizations/workspaces':
          return sendJson(res, 200, searchParams.get('after_id') === 'wrkspc_other'
            ? { data: [{ id: 'wrkspc_prod', name: 'demo-app' }], has_more: false }
            : { data: [{ id: 'wrkspc_other', name: 'Other' }], has_more: true, last_id: 'wrkspc_other' });
        case '/v1/organizations/service_accounts':
          if (req.method === 'POST') return sendJson(res, 409, {});
          return sendJson(res, 200, searchParams.get('page') === 'sa/2'
            ? { data: [account], next_page: null }
            : { data: [{ ...account, name: 'other', id: 'svac_other' }], next_page: 'sa/2' });
        case '/v1/organizations/service_accounts/svac_old/workspaces':
          return req.method === 'GET' ? sendJson(res, 200, memberships) : sendJson(res, response.status, response.body);
        case '/v1/organizations/federation_rules':
          return sendJson(res, 200, req.method === 'GET' ? { data: rules, next_page: null } : { id: 'created' });
        case '/v1/organizations/federation_issuers':
          return sendJson(res, 200, req.method === 'GET' ? { data: [], next_page: null } : { id: 'created' });
        default:
          return sendJson(res, 404, {});
      }
    });
    closers.push(server.close);
    const resume = () => provisionAnthropicWorkloadIdentity({
      adminOAuthToken: 'org-admin-token', projectName: 'demo-app', baseUrl: server.baseUrl,
      target: { kind: 'cloudrun', environment: 'production', service: 'worker',
        gcpServiceAccountEmail: 'hv-runtime@demo-proj.iam.gserviceaccount.com', subject: '123456789012345678901' },
    });
    const posts = () => server.requests.filter(r => r.method === 'POST').map(r => r.url);
    const add = '/v1/organizations/service_accounts/svac_old/workspaces';
    await expect(resume()).rejects.toThrow(/another federation rule/i);
    otherRule.applies_to_all_workspaces = false;
    otherRule.workspace_ids = ['wrkspc_prod'];
    await expect(resume()).rejects.toThrow(/another federation rule/i);
    expect(posts()).toEqual([]);
    otherRule.workspace_ids = ['wrkspc_other'];
    await expect(resume()).rejects.toThrow(/HTTP 409/);
    expect(posts()).toEqual([add]);
    response = { status: 200, body: { ...membership, workspace_id: 'wrkspc_other' } };
    await expect(resume()).rejects.toThrow(/membership/i);
    expect(posts()).toEqual([add, add]);
    memberships = { data: [{ ...membership, service_account_id: 'svac_other' }], next_page: null };
    await expect(resume()).rejects.toThrow(/membership/i);
    memberships = { data: [] };
    await expect(resume()).rejects.toThrow(/incomplete list/i);
    expect(posts()).toEqual([add, add]);
    memberships = implicitOnly;
    account.organization_role = 'admin';
    await expect(resume()).rejects.toThrow(/developer service account/i);
    expect(posts()).toEqual([add, add]);
    account.organization_role = 'developer';
    response = { status: 200, body: membership };
    expect((await resume()).created).toEqual({ issuer: true, serviceAccount: false, rule: true });
    expect(posts().slice(2)).toEqual([add, '/v1/organizations/federation_issuers', '/v1/organizations/federation_rules']);
  });

  it('runs the local 127.0.0.1 paste page round-trip for OpenAI, returns a valid hv_spec patch, and never leaks the admin key', async () => {
    const mock = createStatefulOpenAiMock();
    const openAiServer = await startMockServer(mock.handler);
    closers.push(openAiServer.close);

    const adminKey = 'sk-admin-local-page-secret-424242';
    let pageUrl = '';
    const setupPromise = setupAiOidcInBrowser({
      provider: 'openai',
      projectName: 'vibe-app',
      target: { kind: 'github-actions', repository: 'acme/vibe-app' },
      baseUrl: openAiServer.baseUrl,
      waitMs: 10_000,
      openBrowser: (url) => { pageUrl = url; },
    });

    // Wait briefly until the local server opens and captures pageUrl
    const deadline = Date.now() + 3000;
    while (!pageUrl && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(pageUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/connect\/[A-Za-z0-9_-]+$/);

    const getRes = await fetch(pageUrl);
    const getHtml = await getRes.text();
    expect(getRes.status).toBe(200);
    expect(getHtml).toContain(GITHUB_ACTIONS_OIDC_ISSUER);
    expect(getHtml).toContain('never saved to disk');

    const nonce = pageUrl.split('/').pop()!;
    const origin = new URL(pageUrl).origin;
    const postRes = await fetch(pageUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: origin,
      },
      body: new URLSearchParams({ nonce, token: adminKey }).toString(),
    });
    const postHtml = await postRes.text();
    expect(postRes.status).toBe(200);
    expect(postHtml).toContain('Keyless OpenAI OIDC is ready');
    expect(postHtml).not.toContain(adminKey);

    const result = await setupPromise;
    expect(result.status).toBe('connected');
    expect(JSON.stringify(result)).not.toContain(adminKey);
    if (result.status === 'connected') {
      expect(result.provisioned.provider).toBe('openai');
      expect(result.specPatch.secretKey).toBe('OPENAI_API_KEY');
      // Verify the returned specPatch parses cleanly through Hypervibe's real projectSpecSchema!
      const parsed = projectSpecSchema.parse({
        version: 1,
        project: 'vibe-app',
        gitRemoteUrl: 'https://github.com/acme/vibe-app.git',
        github: { repository: 'acme/vibe-app' },
        environments: { production: { hosting: { provider: 'cloudrun' }, services: { web: {} } } },
        secrets: {
          [result.specPatch.secretKey]: result.specPatch.value,
        },
      });
      expect(parsed.secrets.OPENAI_API_KEY?.ownership).toBe('federated');
    }
  });
});
