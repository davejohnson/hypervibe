import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { resolvePlanActionAuthority } from '../../plan/action-authority.js';
import { orderActions } from '../../plan/converge.executor.js';
import {
  aiOidcVerifyJobId,
  applyGitHubDelegatedSecret,
  applyGitHubFederatedVariables,
  compileManagedGitHubFiles,
  GITHUB_AI_OIDC_VERIFY_WORKFLOW,
  GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION,
  GITHUB_FEDERATED_VARIABLE_OPERATION,
  planGitHubInfrastructure,
} from '../github-infrastructure.service.js';
import {
  ANTHROPIC_WIF_SETUP_URL,
  ANTHROPIC_WIF_TOKEN_ENDPOINT,
  buildKeylessCredentialGuidance,
  desiredFederatedVariables,
  explainWorkloadIdentityError,
  GEMINI_WIF_SETUP_URL,
  GITHUB_ACTIONS_OIDC_ISSUER,
  OPENAI_WIF_DEFAULT_AUDIENCE,
  OPENAI_WIF_SETUP_URL,
  OPENAI_WIF_TOKEN_ENDPOINT,
} from '../workload-identity-federation.js';
import { PINNED_ACTIONS } from '../pinned-actions.js';
import * as githubOps from '../github-ops.service.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import type { Project } from '../../entities/project.entity.js';

const execFileAsync = promisify(execFile);

function extractNodeHeredoc(workflow: string, stepName: string): string {
  const stepStart = workflow.indexOf(`      - name: ${stepName}\n`);
  expect(stepStart).toBeGreaterThan(-1);
  const startMarker = "node <<'EOF'\n";
  const scriptStart = workflow.indexOf(startMarker, stepStart);
  expect(scriptStart).toBeGreaterThan(-1);
  const bodyStart = scriptStart + startMarker.length;
  const endMarker = '\n          EOF';
  const scriptEnd = workflow.indexOf(endMarker, bodyStart);
  expect(scriptEnd).toBeGreaterThan(-1);
  return workflow
    .slice(bodyStart, scriptEnd)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n');
}

async function runEmbeddedScript(params: {
  script: string;
  env: Record<string, string | undefined>;
  vendorHost: string;
  oidcHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  vendorHandler: (body: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void;
}) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hv-wif-test-'));
  const outputPath = path.join(tmpDir, 'github_output.txt');
  writeFileSync(outputPath, '');
  const scriptPath = path.join(tmpDir, 'exchange.cjs');
  writeFileSync(scriptPath, params.script);

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/oidc')) {
      params.oidcHandler(req, res);
      return;
    }
    if (req.url === '/vendor-token') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        params.vendorHandler(parsed, req, res);
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Test-only preload routes the hardcoded vendor HTTPS endpoint to the local mock server.
  const preloadPath = path.join(tmpDir, 'preload.mjs');
  writeFileSync(
    preloadPath,
    `const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url === ${JSON.stringify(params.vendorHost)}) {
    return origFetch(${JSON.stringify(`${baseUrl}/vendor-token`)}, init);
  }
  return origFetch(input, init);
};
`
  );

  try {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith('OPENAI_') && !k.startsWith('ANTHROPIC_') && !k.startsWith('ACTIONS_ID_TOKEN')) {
        cleanEnv[k] = v;
      }
    }
    Object.assign(cleanEnv, {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${baseUrl}/oidc?sig=test`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
      GITHUB_OUTPUT: outputPath,
    });
    for (const [k, v] of Object.entries(params.env)) {
      if (v === undefined) delete cleanEnv[k];
      else cleanEnv[k] = v;
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--import', preloadPath, scriptPath],
        { env: cleanEnv }
      );
      return {
        exitCode: 0,
        stdout,
        stderr,
        githubOutput: readFileSync(outputPath, 'utf8'),
      };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: err.code ?? 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
        githubOutput: readFileSync(outputPath, 'utf8'),
      };
    }
  } finally {
    server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function baseProjectSpec(overrides: Record<string, unknown> = {}) {
  return projectSpecSchema.parse({
    version: 1,
    project: 'example',
    gitRemoteUrl: 'https://github.com/acme/demo.git',
    github: {
      repository: 'acme/demo',
      actions: {
        tests: {
          kind: 'check',
          category: 'test',
          runtime: { kind: 'node', version: '22', installCommand: 'npm ci' },
          commands: ['npm test'],
          failureArtifacts: ['test-results/**'],
          triggers: { pullRequest: true },
        },
        'fix-tests': { kind: 'autofix', sources: ['tests'] },
        review: { kind: 'pull-request-review' },
        audit: { kind: 'code-audit', schedule: { cron: '0 5 * * 1' } },
      },
    },
    environments: { production: { hosting: { provider: 'railway' }, services: { web: {} } } },
    ...overrides,
  });
}

function fakeProject(): Project {
  const now = new Date();
  return {
    id: 'proj_1',
    name: 'example',
    defaultPlatform: 'railway',
    gitRemoteUrl: 'https://github.com/acme/demo.git',
    policies: {},
    createdAt: now,
    updatedAt: now,
  };
}

describe('workload identity federation (keyless OpenAI & Anthropic)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('spec schema validation', () => {
    it('accepts valid OpenAI and Anthropic federated credentials and keeps delegated specs working', () => {
      const spec = baseProjectSpec({
        secrets: {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            githubActions: { repository: true },
            federation: {
              identityProviderId: 'wip_123456',
              serviceAccountId: 'sa_abcdef',
            },
          },
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            githubActions: { repository: true, environments: ['production'] },
            federation: {
              federationRuleId: 'fdrl_01abc',
              organizationId: '00000000-0000-0000-0000-000000000000',
              serviceAccountId: 'svac_01xyz',
              workspaceId: 'wrkspc_01main',
            },
          },
          LEGACY_TOKEN: {
            principal: 'github:dave',
            githubActions: { repository: true },
          },
        },
      });
      const openai = spec.secrets.OPENAI_API_KEY!;
      expect(openai.ownership).toBe('federated');
      if (openai.ownership === 'federated' && openai.provider === 'openai') {
        expect(openai.federation.audience).toBe(OPENAI_WIF_DEFAULT_AUDIENCE);
      }
      expect(spec.secrets.LEGACY_TOKEN?.ownership).toBe('delegated');
    });

    it('rejects static API keys pasted into non-secret federation fields', () => {
      expect(() => baseProjectSpec({
        secrets: {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            githubActions: { repository: true },
            federation: {
              identityProviderId: 'sk-proj-secretvalue123456',
              serviceAccountId: 'sa_123',
            },
          },
        },
      })).toThrow(/Static API keys cannot be stored/i);

      expect(() => baseProjectSpec({
        secrets: {
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            githubActions: { repository: true },
            federation: {
              federationRuleId: 'fdrl_123',
              organizationId: 'sk-ant-api03-secretvalue123456',
            },
          },
        },
      })).toThrow(/Static API keys cannot be stored/i);
    });

    it('rejects Railway environments (no workload identity) and service scoping without runtime environments', () => {
      expect(() => baseProjectSpec({
        secrets: {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            environments: ['production'],
            githubActions: { repository: true },
            federation: {
              identityProviderId: 'wip_123',
              serviceAccountId: 'sa_123',
            },
          },
        },
      })).toThrow(/has no workload identity/i);

      expect(() => baseProjectSpec({
        secrets: {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            services: ['web'],
            githubActions: { repository: true },
            federation: {
              identityProviderId: 'wip_123',
              serviceAccountId: 'sa_123',
            },
          },
        },
      })).toThrow(/requires at least one runtime environment/i);
    });
  });

  describe('generated workflows for both static-key and keyless modes', () => {
    it('keeps static secrets.OPENAI_API_KEY by default with no id-token: write', () => {
      const spec = baseProjectSpec();
      const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], 'acme/demo');
      for (const name of ['hypervibe-fix-tests.yml', 'hypervibe-review.yml', 'hypervibe-audit.yml']) {
        const content = files.find((file) => file.path.endsWith(name))!.content;
        expect(content).toContain('openai-api-key: ${{ secrets.OPENAI_API_KEY }}');
        expect(content).not.toContain('id-token: write');
        expect(content).not.toContain('vars.OPENAI_IDENTITY_PROVIDER_ID');
      }
      expect(files.find((file) => file.path === GITHUB_AI_OIDC_VERIFY_WORKFLOW)).toBeUndefined();
    });

    it('emits id-token: write, vars.OPENAI_*, and zero secrets.OPENAI_API_KEY in federated mode with least-privilege job scoping', () => {
      const spec = baseProjectSpec();
      const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], 'acme/demo', {
        openaiAuthMode: 'federated',
        federatedVerifyTargets: {
          openai: [{ scope: 'repository' }],
          anthropic: [{ scope: 'repository' }],
        },
      });

      const autofix = files.find((file) => file.path.endsWith('hypervibe-fix-tests.yml'))!.content;
      expect(autofix).not.toContain('secrets.OPENAI_API_KEY');
      expect(autofix).toContain('openai-api-key: ${{ steps.openai_wif.outputs.token }}');
      expect(autofix).toContain('OPENAI_WIF_AUDIENCE: ${{ vars.OPENAI_WIF_AUDIENCE }}');
      expect(autofix).toContain('OPENAI_IDENTITY_PROVIDER_ID: ${{ vars.OPENAI_IDENTITY_PROVIDER_ID }}');
      expect(autofix).toContain('OPENAI_SERVICE_ACCOUNT_ID: ${{ vars.OPENAI_SERVICE_ACCOUNT_ID }}');
      // id-token: write YAML permission only appears on generate_fix, not validate_fix or open_pr
      expect(autofix.match(/^      id-token: write$/gm)).toHaveLength(1);

      const review = files.find((file) => file.path.endsWith('hypervibe-review.yml'))!.content;
      expect(review).not.toContain('secrets.OPENAI_API_KEY');
      expect(review).toContain('openai-api-key: ${{ steps.openai_wif.outputs.token }}');
      expect(review.match(/^      id-token: write$/gm)).toHaveLength(1);

      const audit = files.find((file) => file.path.endsWith('hypervibe-audit.yml'))!.content;
      expect(audit).not.toContain('secrets.OPENAI_API_KEY');
      expect(audit).toContain('openai-api-key: ${{ steps.openai_wif.outputs.token }}');
      expect(audit.match(/^      id-token: write$/gm)).toHaveLength(1);

      const verify = files.find((file) => file.path === GITHUB_AI_OIDC_VERIFY_WORKFLOW)!.content;
      expect(verify).toContain('workflow_dispatch:');
      expect(verify).toContain('verify_openai_repository:');
      expect(verify).toContain('verify_anthropic_repository:');
      expect(verify).toContain('ANTHROPIC_FEDERATION_RULE_ID: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}');
      expect(verify).toContain('ANTHROPIC_ORGANIZATION_ID: ${{ vars.ANTHROPIC_ORGANIZATION_ID }}');
      expect(verify).not.toContain('secrets.OPENAI_API_KEY');
      expect(verify).not.toContain('secrets.ANTHROPIC_API_KEY');
    });
  });

  describe('executable OIDC token-exchange scripts (DG-023)', () => {
    it('executes the embedded OpenAI exchange script end-to-end against local HTTP endpoints and handles errors in plain words', async () => {
      const spec = baseProjectSpec();
      const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], 'acme/demo', {
        openaiAuthMode: 'federated',
      });
      const reviewWorkflow = files.find((file) => file.path.endsWith('hypervibe-review.yml'))!.content;
      const script = extractNodeHeredoc(reviewWorkflow, 'Exchange GitHub OIDC token for OpenAI access');

      let seenAudience = '';
      let seenPayload: Record<string, unknown> = {};
      const ok = await runEmbeddedScript({
        script,
        vendorHost: OPENAI_WIF_TOKEN_ENDPOINT,
        env: {
          OPENAI_WIF_AUDIENCE: 'https://api.openai.com/v1',
          OPENAI_IDENTITY_PROVIDER_ID: 'wip_test_1',
          OPENAI_SERVICE_ACCOUNT_ID: 'sa_test_2',
        },
        oidcHandler: (req, res) => {
          const u = new URL(req.url!, 'http://127.0.0.1');
          seenAudience = u.searchParams.get('audience') ?? '';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: 'gh.jwt.subject_token_secret' }));
        },
        vendorHandler: (body, _req, res) => {
          seenPayload = body;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'oa_short_lived_minted_token', token_type: 'Bearer', expires_in: 3600 }));
        },
      });

      expect(ok.exitCode).toBe(0);
      expect(seenAudience).toBe('https://api.openai.com/v1');
      expect(seenPayload).toEqual({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        subject_token: 'gh.jwt.subject_token_secret',
        identity_provider_id: 'wip_test_1',
        service_account_id: 'sa_test_2',
      });
      expect(ok.stdout).toContain('::add-mask::gh.jwt.subject_token_secret');
      expect(ok.stdout).toContain('::add-mask::oa_short_lived_minted_token');
      expect(ok.githubOutput).toContain('oa_short_lived_minted_token');

      // Plain-language error on mapping mismatch (invalid_grant)
      const fail = await runEmbeddedScript({
        script,
        vendorHost: OPENAI_WIF_TOKEN_ENDPOINT,
        env: {
          OPENAI_WIF_AUDIENCE: 'https://api.openai.com/v1',
          OPENAI_IDENTITY_PROVIDER_ID: 'wip_test_1',
          OPENAI_SERVICE_ACCOUNT_ID: 'sa_wrong',
        },
        oidcHandler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: 'gh.jwt.subject_token_secret' }));
        },
        vendorHandler: (_body, _req, res) => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'No matching service account mapping' }));
        },
      });
      expect(fail.exitCode).not.toBe(0);
      expect(fail.stderr).toContain('OpenAI did not match a service account mapping');
      expect(fail.stderr).toContain('OPENAI_SERVICE_ACCOUNT_ID');
      expect(fail.githubOutput).toBe('');
    });

    it('executes the embedded Anthropic exchange script, detects static-key conflict, and explains workspace errors', async () => {
      const spec = baseProjectSpec();
      const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], 'acme/demo', {
        federatedVerifyTargets: { anthropic: [{ scope: 'repository' }] },
      });
      const verifyWorkflow = files.find((file) => file.path === GITHUB_AI_OIDC_VERIFY_WORKFLOW)!.content;
      const script = extractNodeHeredoc(verifyWorkflow, 'Verify Anthropic OIDC token exchange');

      // Conflict check: fails immediately if static ANTHROPIC_API_KEY is present
      let vendorCalled = false;
      const conflict = await runEmbeddedScript({
        script,
        vendorHost: ANTHROPIC_WIF_TOKEN_ENDPOINT,
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-stale-static-key',
          ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_123',
          ANTHROPIC_ORGANIZATION_ID: '00000000-0000-0000-0000-000000000000',
        },
        oidcHandler: (_req, res) => {
          vendorCalled = true;
          res.writeHead(200).end('{}');
        },
        vendorHandler: (_body, _req, res) => {
          vendorCalled = true;
          res.writeHead(200).end('{}');
        },
      });
      expect(conflict.exitCode).not.toBe(0);
      expect(vendorCalled).toBe(false);
      expect(conflict.stderr).toContain('overrides Anthropic workload identity federation');

      // Success path with workspace_id & service_account_id
      let seenPayload: Record<string, unknown> = {};
      const ok = await runEmbeddedScript({
        script,
        vendorHost: ANTHROPIC_WIF_TOKEN_ENDPOINT,
        env: {
          ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_01abc',
          ANTHROPIC_ORGANIZATION_ID: '00000000-0000-0000-0000-000000000000',
          ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_01xyz',
          ANTHROPIC_WORKSPACE_ID: 'wrkspc_01main',
        },
        oidcHandler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: 'gh.jwt.anthropic_subject' }));
        },
        vendorHandler: (body, _req, res) => {
          seenPayload = body;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'sk-ant-oat01-shortlived', token_type: 'Bearer', expires_in: 600 }));
        },
      });
      expect(ok.exitCode).toBe(0);
      expect(seenPayload).toEqual({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: 'gh.jwt.anthropic_subject',
        federation_rule_id: 'fdrl_01abc',
        organization_id: '00000000-0000-0000-0000-000000000000',
        service_account_id: 'svac_01xyz',
        workspace_id: 'wrkspc_01main',
      });
      expect(ok.stdout).toContain('::add-mask::sk-ant-oat01-shortlived');
      expect(ok.githubOutput).toContain('sk-ant-oat01-shortlived');

      // Missing workspace_id error path
      const workspaceErr = await runEmbeddedScript({
        script,
        vendorHost: ANTHROPIC_WIF_TOKEN_ENDPOINT,
        env: {
          ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_01abc',
          ANTHROPIC_ORGANIZATION_ID: '00000000-0000-0000-0000-000000000000',
        },
        oidcHandler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: 'gh.jwt.anthropic_subject' }));
        },
        vendorHandler: (_body, _req, res) => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_request', error_description: 'workspace_id is required for multi-workspace federation rule' }));
        },
      });
      expect(workspaceErr.exitCode).not.toBe(0);
      expect(workspaceErr.stderr).toContain('ANTHROPIC_WORKSPACE_ID');
    });
  });

  describe('planner and applier behavior (keyless-first guidance, variable sync, and conflict removal)', () => {
    function stubGitHub(overrides: {
      repoSecrets?: string[];
      repoVars?: Record<string, string>;
      varUpdatedAt?: string;
      failSecrets?: boolean;
      failVars?: boolean;
      verifyRuns?: Array<{
        id: number;
        status?: string;
        conclusion?: string | null;
        event?: string;
        head_branch?: string;
        created_at?: string;
        updated_at?: string;
        jobs: Array<{
          id: number;
          name: string;
          status: string;
          conclusion: string | null;
          started_at: string | null;
          completed_at?: string | null;
        }>;
      }>;
      delegatedBindings?: Array<{
        name: string;
        target: string;
        principal: string;
        valueHash: string;
        actionId: string;
        syncedAt: string;
      }>;
    } = {}) {
      const secrets = new Set(overrides.repoSecrets ?? []);
      let defaultUpdatedAt = overrides.varUpdatedAt ?? '2026-12-08T00:00:00Z';
      const vars = new Map<string, { value: string; updated_at: string }>(
        Object.entries(overrides.repoVars ?? {}).map(([k, v]) => [k, { value: v, updated_at: defaultUpdatedAt }])
      );
      const runs = overrides.verifyRuns ?? [];
      const adapter = {
        getFileContent: vi.fn(async () => null),
        listRepositorySecrets: vi.fn(async () => {
          if (overrides.failSecrets) throw new Error('HTTP 500 secrets unavailable');
          return [...secrets];
        }),
        listEnvironmentSecrets: vi.fn(async () => []),
        deleteSecret: vi.fn(async (_o: string, _r: string, name: string) => { secrets.delete(name); }),
        deleteEnvironmentSecret: vi.fn(async () => {}),
        getRepositoryVariable: vi.fn(async (_o: string, _r: string, name: string) => {
          if (overrides.failVars) throw new Error('HTTP 500 vars unavailable');
          const entry = vars.get(name);
          return entry ? { name, value: entry.value, updated_at: entry.updated_at } : null;
        }),
        setRepositoryVariable: vi.fn(async (_o: string, _r: string, name: string, value: string) => {
          vars.set(name, { value, updated_at: defaultUpdatedAt });
        }),
        deleteRepositoryVariable: vi.fn(async (_o: string, _r: string, name: string) => {
          vars.delete(name);
        }),
        getEnvironmentVariable: vi.fn(async () => null),
        setEnvironmentVariable: vi.fn(async () => {}),
        deleteEnvironmentVariable: vi.fn(async () => {}),
        listWorkflowRuns: vi.fn(async () => ({
          total_count: runs.length,
          workflow_runs: runs.map((run) => ({
            id: run.id,
            status: run.status ?? 'completed',
            conclusion: run.conclusion ?? 'success',
            event: run.event ?? 'workflow_dispatch',
            head_branch: run.head_branch ?? 'main',
            created_at: run.created_at ?? '2026-12-08T01:00:00Z',
            updated_at: run.updated_at ?? '2026-12-08T01:01:00Z',
          })),
        })),
        getRepository: vi.fn(async () => ({ default_branch: 'main' })),
        listWorkflowRunJobs: vi.fn(async (_o: string, _r: string, runId: number) => {
          const match = runs.find((run) => run.id === runId);
          return {
            total_count: match?.jobs.length ?? 0,
            jobs: (match?.jobs ?? []).map((job) => ({
              ...job,
              run_id: runId,
              completed_at: job.completed_at ?? '2026-12-08T01:00:30Z',
              html_url: `https://github.com/acme/demo/actions/runs/${runId}/job/${job.id}`,
            })),
          };
        }),
      };
      vi.spyOn(githubOps, 'getGitHubAdapter').mockReturnValue({
        adapter: adapter as unknown as ReturnType<typeof githubOps.getGitHubAdapter> extends { adapter: infer A } ? A : never,
        connectionScope: 'acme/demo',
      });
      vi.spyOn(EnvironmentRepository.prototype, 'findByProjectId').mockReturnValue([]);
      vi.spyOn(EnvironmentRepository.prototype, 'findByProjectAndName').mockReturnValue({
        id: 'env_prod',
        projectId: 'proj_1',
        name: 'production',
        platformBindings: overrides.delegatedBindings
          ? { github: { delegatedActionsBindings: overrides.delegatedBindings } }
          : {},
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ReturnType<EnvironmentRepository['findByProjectAndName']>);
      vi.spyOn(EnvironmentRepository.prototype, 'updatePlatformBindings').mockImplementation(() => undefined as never);
      return {
        adapter,
        secrets,
        vars,
        runs,
        setVarUpdatedAt: (iso: string) => { defaultUpdatedAt = iso; },
      };
    }

    it('offers keyless OIDC setup first when OpenAI is needed but undeclared', async () => {
      stubGitHub();
      const spec = baseProjectSpec();
      const planned = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      expect(planned.blocked).toHaveLength(1);
      expect(planned.blocked[0]!.reason).toContain(OPENAI_WIF_SETUP_URL);
      expect(planned.blocked[0]!.reason).toContain(GITHUB_ACTIONS_OIDC_ISSUER);
      expect(planned.blocked[0]!.reason).toContain(OPENAI_WIF_DEFAULT_AUDIENCE);
      expect(planned.blocked[0]!.reason).toContain('repository == "acme/demo"');
      expect(planned.blocked[0]!.reason).toContain('Keyless option (recommended)');
      expect(planned.blocked[0]!.reason).toContain('Fallback:');

      const anthropicGuidance = buildKeylessCredentialGuidance({
        provider: 'anthropic',
        repository: 'acme/demo',
        environments: ['production'],
      });
      expect(anthropicGuidance.setupUrl).toBe(ANTHROPIC_WIF_SETUP_URL);
      expect(anthropicGuidance.issuer).toBe(GITHUB_ACTIONS_OIDC_ISSUER);
      expect(anthropicGuidance.claimsToTrust.join(' ')).toContain('repository == "acme/demo"');
      expect(anthropicGuidance.claimsToTrust.join(' ')).toContain('environment in ["production"]');
    });

    it('never asks for a static key when keyless is recorded, syncs variables first while keeping keys intact, deletes keys only after passing verification, and converges to noop', async () => {
      const { adapter, secrets, vars, runs } = stubGitHub({
        repoSecrets: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
        repoVars: { ANTHROPIC_WORKSPACE_ID: 'wrkspc_old_unused' },
        varUpdatedAt: '2026-12-08T00:10:00Z',
        // Also simulate OPENAI_API_KEY having been previously managed as a delegated GitHub secret.
        delegatedBindings: [{
          name: 'OPENAI_API_KEY',
          target: 'repository',
          principal: 'github:dave',
          valueHash: 'sha256:old',
          actionId: 'github:secret:repository:OPENAI_API_KEY',
          syncedAt: '2026-12-07T00:00:00Z',
        }],
      });
      const spec = baseProjectSpec({
        secrets: {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            githubActions: { repository: true },
            federation: {
              identityProviderId: 'wip_live_1',
              serviceAccountId: 'sa_live_2',
              audience: 'https://api.openai.com/v1',
            },
          },
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            githubActions: { repository: true },
            federation: {
              federationRuleId: 'fdrl_live_1',
              organizationId: '11111111-1111-1111-1111-111111111111',
            },
          },
        },
      });

      // Phase 1: variables are not synced yet, so NO static secrets (not even formerly delegated ones) are deleted yet.
      const phase1 = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      expect(phase1.blocked).toEqual([]);
      expect(phase1.inputRequired).toEqual([]);
      expect(phase1.actions.some((action) => action.type === 'destroy' && action.resource.kind === 'secret')).toBe(false);
      expect(phase1.warnings.some((warning) => warning.includes('kept intact'))).toBe(true);

      // Apply variable sync for OpenAI and Anthropic.
      const varActions = phase1.actions.filter(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_VARIABLE_OPERATION
      );
      expect(varActions).toHaveLength(2);
      for (const action of varActions) {
        expect(action.type).toBe('update');
        expect(resolvePlanActionAuthority(action)?.capability).toBe('github.federated-variable.sync');
        const applied = await applyGitHubFederatedVariables({
          project: fakeProject(),
          spec,
          environmentName: 'production',
          action,
        });
        expect(applied.success).toBe(true);
      }

      // Non-secret variables written and unused optional ANTHROPIC_WORKSPACE_ID unset (never blanked).
      expect(vars.get('OPENAI_IDENTITY_PROVIDER_ID')?.value).toBe('wip_live_1');
      expect(vars.get('OPENAI_SERVICE_ACCOUNT_ID')?.value).toBe('sa_live_2');
      expect(vars.get('OPENAI_WIF_AUDIENCE')?.value).toBe('https://api.openai.com/v1');
      expect(vars.get('ANTHROPIC_FEDERATION_RULE_ID')?.value).toBe('fdrl_live_1');
      expect(vars.get('ANTHROPIC_ORGANIZATION_ID')?.value).toBe('11111111-1111-1111-1111-111111111111');
      expect(vars.has('ANTHROPIC_WORKSPACE_ID')).toBe(false);
      expect(adapter.deleteRepositoryVariable).toHaveBeenCalledWith('acme', 'demo', 'ANTHROPIC_WORKSPACE_ID');

      // Phase 2a: stale run (started before varUpdatedAt), untrusted feature-branch run, and wrong-provider pass (OpenAI only) must NOT authorize deleting Anthropic.
      runs.push({
        id: 499,
        head_branch: 'untrusted-branch',
        event: 'workflow_dispatch',
        created_at: '2026-12-08T01:30:00Z',
        updated_at: '2026-12-08T01:31:00Z',
        jobs: [
          { id: 4991, name: 'verify_anthropic_repository', status: 'completed', conclusion: 'success', started_at: '2026-12-08T01:30:05Z' },
        ],
      });
      runs.push({
        id: 498,
        head_branch: 'main',
        event: 'push',
        created_at: '2026-12-08T01:35:00Z',
        updated_at: '2026-12-08T01:36:00Z',
        jobs: [
          { id: 4981, name: 'verify_anthropic_repository', status: 'completed', conclusion: 'success', started_at: '2026-12-08T01:35:05Z' },
        ],
      });
      runs.push({
        id: 500,
        created_at: '2026-12-08T00:05:00Z',
        updated_at: '2026-12-08T00:06:00Z',
        jobs: [
          { id: 5001, name: 'verify_anthropic_repository', status: 'completed', conclusion: 'success', started_at: '2026-12-08T00:05:10Z' },
        ],
      });
      // Distinct environment names that normalize to the same slug must produce distinct verification job IDs.
      expect(aiOidcVerifyJobId('openai', { scope: 'environment', environment: 'prod-1' }))
        .not.toBe(aiOidcVerifyJobId('openai', { scope: 'environment', environment: 'prod_1' }));
      runs.push({
        id: 501,
        created_at: '2026-12-08T01:00:00Z',
        updated_at: '2026-12-08T01:01:00Z',
        jobs: [
          { id: 5011, name: 'verify_openai_repository', status: 'completed', conclusion: 'success', started_at: '2026-12-08T01:00:05Z' },
          { id: 5012, name: 'verify_anthropic_repository', status: 'completed', conclusion: 'failure', started_at: '2026-12-08T01:00:05Z' },
        ],
      });
      const partialVerifyPlan = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      const partialDestroys = partialVerifyPlan.actions.filter(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION
      );
      // Only OpenAI passed after varUpdatedAt; Anthropic keys remain protected.
      expect(partialDestroys.map((action) => action.resource.name)).toEqual(['OPENAI_API_KEY']);

      // Phase 2b: Anthropic verification also succeeds after varUpdatedAt.
      runs.push({
        id: 502,
        created_at: '2026-12-08T02:00:00Z',
        updated_at: '2026-12-08T02:01:00Z',
        jobs: [
          { id: 5021, name: 'verify_anthropic_repository', status: 'completed', conclusion: 'success', started_at: '2026-12-08T02:00:05Z' },
        ],
      });
      const verifiedPlan = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      const conflictDestroys = verifiedPlan.actions.filter(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION
      );
      expect(conflictDestroys.map((action) => action.resource.name).sort()).toEqual([
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'OPENAI_API_KEY',
      ]);
      // Every conflict destroy depends on its corresponding variable sync action and orders strictly after it.
      const ordered = orderActions(verifiedPlan.actions);
      for (const action of conflictDestroys) {
        expect(action.requiresConfirm).toBe(true);
        expect(action.dependsOn).toHaveLength(1);
        expect(resolvePlanActionAuthority(action)?.capability).toBe('github.delegated-secret.sync');
        const varIndex = ordered.findIndex((item) => item.id === action.dependsOn![0]);
        const destroyIndex = ordered.findIndex((item) => item.id === action.id);
        expect(varIndex).toBeGreaterThanOrEqual(0);
        expect(destroyIndex).toBeGreaterThan(varIndex);
      }
      expect(verifiedPlan.warnings.some((warning) => warning.includes('overrides Anthropic workload identity federation'))).toBe(true);

      // Apply confirmed conflicting secret deletions after verification passed.
      for (const destroyAction of conflictDestroys) {
        const res = await applyGitHubDelegatedSecret({
          project: fakeProject(),
          spec,
          environmentName: 'production',
          action: destroyAction,
        });
        expect(res.success).toBe(true);
      }
      expect(secrets.size).toBe(0);

      // Re-plan converges cleanly to noop for federated variables with zero conflicts.
      const replanned = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      const replannedVars = replanned.actions.filter(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_VARIABLE_OPERATION
      );
      expect(replannedVars.every((action) => action.type === 'noop')).toBe(true);
      expect(replanned.actions.some(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION
      )).toBe(false);
    });

    it('keeps existing GitHub static secrets intact when variables are unsynced or OIDC verification fails, and deletes only after a passing verification run for the same provider and target', async () => {
      const { secrets, vars } = stubGitHub({
        repoSecrets: ['ANTHROPIC_API_KEY'],
        repoVars: {
          ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_live_1',
          ANTHROPIC_ORGANIZATION_ID: '11111111-1111-1111-1111-111111111111',
        },
        varUpdatedAt: '2026-12-08T00:00:00Z',
        verifyRuns: [{
          id: 701,
          conclusion: 'failure',
          jobs: [{
            id: 901,
            name: 'verify_anthropic_repository',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-12-08T01:00:05Z',
          }],
        }],
      });

      const spec = baseProjectSpec({
        secrets: {
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            githubActions: { repository: true },
            federation: {
              federationRuleId: 'fdrl_live_1',
              organizationId: '11111111-1111-1111-1111-111111111111',
            },
          },
        },
      });

      const failedExchangePlan = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      expect(failedExchangePlan.actions.some(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION
      )).toBe(false);
      expect(secrets.has('ANTHROPIC_API_KEY')).toBe(true);
      expect(vars.get('ANTHROPIC_FEDERATION_RULE_ID')?.value).toBe('fdrl_live_1');

      // Direct apply of a conflict-secret destroy must also refuse when verification has not succeeded.
      const blockedApply = await applyGitHubDelegatedSecret({
        project: fakeProject(),
        spec,
        environmentName: 'production',
        action: {
          id: 'github:secret:repository:ANTHROPIC_API_KEY:federated-conflict-destroy',
          type: 'destroy',
          resource: { kind: 'secret', name: 'ANTHROPIC_API_KEY', provider: 'github' },
          verified: true,
          requiresConfirm: true,
          reason: 'Remove conflicting GitHub Actions secret',
          metadata: {
            operation: GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION,
            repository: 'acme/demo',
            targetScope: 'repository',
            provider: 'anthropic',
            slotKey: 'ANTHROPIC_API_KEY',
          },
        },
      });
      expect(blockedApply.success).toBe(false);
      expect(blockedApply.status).toBe('blocked');
      expect(secrets.has('ANTHROPIC_API_KEY')).toBe(true);
    });

    it('blocks honestly when GitHub secret or variable observation is unknown', async () => {
      stubGitHub({ failSecrets: true });
      const spec = baseProjectSpec({
        secrets: {
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            githubActions: { repository: true },
            federation: {
              federationRuleId: 'fdrl_live_1',
              organizationId: '11111111-1111-1111-1111-111111111111',
            },
          },
        },
      });
      const planned = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      const action = planned.actions.find(
        (item) => item.metadata?.operation === GITHUB_FEDERATED_VARIABLE_OPERATION
      )!;
      expect(action.verified).toBe(false);
      expect(action.metadata?.blockedReason).toBe('github_secret_observation_unknown');
      const applied = await applyGitHubFederatedVariables({
        project: fakeProject(),
        spec,
        environmentName: 'production',
        action,
      });
      expect(applied.success).toBe(false);
      expect(applied.status).toBe('blocked');
    });
  });

  describe('keyless Gemini (Vertex AI) in GitHub Actions', () => {
    const providerResource = 'projects/123456789012/locations/global/workloadIdentityPools/hypervibe-github/providers/github';

    it('validates GitHub Actions Gemini federation schema, rejects AIza static keys, and syncs/unsets non-secret variables', () => {
      const spec = baseProjectSpec({
        secrets: {
          GEMINI_API_KEY: {
            ownership: 'federated',
            provider: 'gemini',
            githubActions: { repository: true },
            federation: {
              projectId: 'demo-vertex-proj',
              location: 'us-central1',
              workloadIdentityProvider: providerResource,
              serviceAccountEmail: 'gemini-ci@demo-vertex-proj.iam.gserviceaccount.com',
            },
          },
        },
      });
      const slot = spec.secrets.GEMINI_API_KEY!;
      expect(slot.ownership).toBe('federated');
      if (slot.ownership === 'federated' && slot.provider === 'gemini') {
        expect(desiredFederatedVariables(slot)).toEqual({
          set: {
            GOOGLE_GENAI_USE_VERTEXAI: 'true',
            GOOGLE_CLOUD_PROJECT: 'demo-vertex-proj',
            GOOGLE_CLOUD_LOCATION: 'us-central1',
            GCP_WORKLOAD_IDENTITY_PROVIDER: providerResource,
            GCP_SERVICE_ACCOUNT_EMAIL: 'gemini-ci@demo-vertex-proj.iam.gserviceaccount.com',
          },
          unset: ['GCP_WIF_AUDIENCE'],
        });
      }

      // GitHub Actions requires both projectId and workloadIdentityProvider
      expect(() => baseProjectSpec({
        secrets: {
          GEMINI_API_KEY: {
            ownership: 'federated',
            provider: 'gemini',
            githubActions: { repository: true },
            federation: { location: 'global' },
          },
        },
      })).toThrow(/requires federation\.projectId/i);

      // Static Google AI Studio API keys (AIza...) are refused in federation fields
      expect(() => baseProjectSpec({
        secrets: {
          GEMINI_API_KEY: {
            ownership: 'federated',
            provider: 'gemini',
            githubActions: { repository: true },
            federation: {
              projectId: 'demo-vertex-proj',
              workloadIdentityProvider: providerResource,
              audience: 'AIzaSyD1234567890abcdefghijkLMNOPQRSTU',
            },
          },
        },
      })).toThrow(/Static API keys cannot be stored/i);

      // Duplicate federated credentials for the same provider at the same GitHub scope are rejected
      expect(() => baseProjectSpec({
        secrets: {
          GEMINI_API_KEY: {
            ownership: 'federated',
            provider: 'gemini',
            githubActions: { repository: true },
            federation: {
              projectId: 'demo-vertex-proj',
              workloadIdentityProvider: providerResource,
            },
          },
          GOOGLE_API_KEY: {
            ownership: 'federated',
            provider: 'gemini',
            githubActions: { repository: true },
            federation: {
              projectId: 'demo-vertex-proj',
              workloadIdentityProvider: providerResource,
            },
          },
        },
      })).toThrow(/Only one federated gemini credential can target GitHub Actions repository scope/i);
    });

    it('offers keyless Vertex AI WIF guidance and translates Google Cloud errors in plain language', () => {
      const guidance = buildKeylessCredentialGuidance({
        provider: 'gemini',
        repository: 'acme/demo',
        targetBranch: 'main',
      });
      expect(guidance.setupUrl).toBe(GEMINI_WIF_SETUP_URL);
      expect(guidance.issuer).toBe(GITHUB_ACTIONS_OIDC_ISSUER);
      expect(guidance.conflictingSecrets).toEqual(['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
      expect(guidance.summary).toContain('roles/aiplatform.user');
      expect(guidance.summary).toContain('GEMINI_API_KEY or GOOGLE_API_KEY');

      expect(explainWorkloadIdentityError('gemini', 403, { error: { message: 'PERMISSION_DENIED on aiplatform' } }))
        .toContain('roles/aiplatform.user');
      expect(explainWorkloadIdentityError('gemini', 400, { error: 'invalid_grant', error_description: 'audience mismatch' }))
        .toContain('GCP_WORKLOAD_IDENTITY_PROVIDER');
    });

    it('emits pinned google-github-actions/auth + setup-gcloud + countTokens verifier with custom audience, deduplicates jobs, and executes the verifier script', async () => {
      const spec = baseProjectSpec();
      const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], 'acme/demo', {
        federatedVerifyTargets: {
          gemini: [
            { scope: 'repository', serviceAccount: true, hasAudience: true },
            { scope: 'repository', serviceAccount: true, hasAudience: true },
            { scope: 'environment', environment: 'staging' },
          ],
        },
      });
      const verify = files.find((file) => file.path === GITHUB_AI_OIDC_VERIFY_WORKFLOW)!.content;
      expect(verify.match(/^  verify_gemini_repository:$/gm)).toHaveLength(1);
      expect(verify).toContain(`uses: ${PINNED_ACTIONS.googleAuth}`);
      expect(verify).toContain(`uses: ${PINNED_ACTIONS.setupGcloud}`);
      expect(verify).toContain('workload_identity_provider: ${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}');
      expect(verify).toContain('service_account: ${{ vars.GCP_SERVICE_ACCOUNT_EMAIL }}');
      expect(verify).toContain('audience: ${{ vars.GCP_WIF_AUDIENCE }}');
      expect(verify).toContain('Verify Vertex AI Gemini access (countTokens)');
      expect(verify).toContain('gcloud auth print-access-token');
      expect(verify).not.toContain('secrets.GEMINI_API_KEY');
      expect(verify).not.toContain('secrets.GOOGLE_API_KEY');

      const preflight = extractNodeHeredoc(verify, 'Verify Gemini (Vertex AI) federation variables');
      const runNode = async (script: string, env: Record<string, string>) => {
        try {
          const { stdout, stderr } = await execFileAsync(process.execPath, ['-e', script], { env: { PATH: process.env.PATH ?? '', ...env } });
          return { exitCode: 0, stdout, stderr };
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string };
          return { exitCode: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
        }
      };

      const ok = await runNode(preflight, {
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'demo-vertex-proj',
        GOOGLE_CLOUD_LOCATION: 'us-central1',
        GCP_WORKLOAD_IDENTITY_PROVIDER: providerResource,
      });
      expect(ok.exitCode).toBe(0);

      const conflict = await runNode(preflight, {
        GEMINI_API_KEY: 'AIzaSyFakeConflictKey1234567890abcdef',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'demo-vertex-proj',
        GOOGLE_CLOUD_LOCATION: 'us-central1',
        GCP_WORKLOAD_IDENTITY_PROVIDER: providerResource,
      });
      expect(conflict.exitCode).not.toBe(0);
      expect(conflict.stderr).toContain('Static GEMINI_API_KEY or GOOGLE_API_KEY');

      // Execute the extracted Vertex AI countTokens verifier script against a local HTTP server
      const countTokensScript = extractNodeHeredoc(verify, 'Verify Vertex AI Gemini access (countTokens)');
      const seenRequests: Array<{ url: string; auth: string }> = [];
      let respondStatus = 200;
      let respondBody: unknown = { totalTokens: 2 };
      const server = http.createServer((req, res) => {
        seenRequests.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
        res.writeHead(respondStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(respondBody));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const rewrittenScript = countTokensScript
        .replace('https://${host}', baseUrl);
      try {
        const passGlobal = await runNode(rewrittenScript, {
          GOOGLE_CLOUD_PROJECT: 'demo-vertex-proj',
          GOOGLE_CLOUD_LOCATION: 'global',
          VERTEX_ACCESS_TOKEN: 'ya29.test_access_token',
        });
        expect(passGlobal.exitCode).toBe(0);
        expect(passGlobal.stdout).toContain('countTokens=2');
        expect(seenRequests[0]).toEqual({
          url: '/v1/projects/demo-vertex-proj/locations/global/publishers/google/models/gemini-2.5-flash:countTokens',
          auth: 'Bearer ya29.test_access_token',
        });

        // Permission denied blocks verification so static key deletion is never unlocked
        respondStatus = 403;
        respondBody = { error: { status: 'PERMISSION_DENIED', message: 'Permission aiplatform.endpoints.predict denied' } };
        const denied = await runNode(rewrittenScript, {
          GOOGLE_CLOUD_PROJECT: 'demo-vertex-proj',
          GOOGLE_CLOUD_LOCATION: 'us-central1',
          VERTEX_ACCESS_TOKEN: 'ya29.test_access_token',
        });
        expect(denied.exitCode).not.toBe(0);
        expect(denied.stderr).toContain('roles/aiplatform.user');
        expect(denied.stderr).toContain('aiplatform.googleapis.com');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
