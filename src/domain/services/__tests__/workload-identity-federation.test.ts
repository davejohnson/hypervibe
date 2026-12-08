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
import {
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
  GITHUB_ACTIONS_OIDC_ISSUER,
  OPENAI_WIF_DEFAULT_AUDIENCE,
  OPENAI_WIF_SETUP_URL,
  OPENAI_WIF_TOKEN_ENDPOINT,
} from '../workload-identity-federation.js';
import * as githubOps from '../github-ops.service.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import type { Project } from '../../entities/project.entity.js';

const execFileAsync = promisify(execFile);

function extractNodeHeredoc(workflow: string, stepName: string): string {
  const stepStart = workflow.indexOf(`      - name: ${stepName}\n`);
  expect(stepStart).toBeGreaterThan(-1);
  const startMarker = "          node <<'EOF'\n";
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
      failSecrets?: boolean;
      failVars?: boolean;
    } = {}) {
      const secrets = new Set(overrides.repoSecrets ?? []);
      const vars = new Map<string, string>(Object.entries(overrides.repoVars ?? {}));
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
          return vars.has(name) ? { name, value: vars.get(name)! } : null;
        }),
        setRepositoryVariable: vi.fn(async (_o: string, _r: string, name: string, value: string) => {
          vars.set(name, value);
        }),
        deleteRepositoryVariable: vi.fn(async (_o: string, _r: string, name: string) => {
          vars.delete(name);
        }),
        getEnvironmentVariable: vi.fn(async () => null),
        setEnvironmentVariable: vi.fn(async () => {}),
        deleteEnvironmentVariable: vi.fn(async () => {}),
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
        platformBindings: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ReturnType<EnvironmentRepository['findByProjectAndName']>);
      vi.spyOn(EnvironmentRepository.prototype, 'updatePlatformBindings').mockImplementation(() => undefined as never);
      return { adapter, secrets, vars };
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

    it('never asks for a static key when keyless is recorded, syncs variables, removes conflicting static secrets on confirm, and converges to noop', async () => {
      const { adapter, secrets, vars } = stubGitHub({
        repoSecrets: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
        repoVars: { ANTHROPIC_WORKSPACE_ID: 'wrkspc_old_unused' },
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

      const planned = await planGitHubInfrastructure({
        project: fakeProject(),
        spec,
        environmentName: 'production',
      });
      expect(planned.blocked).toEqual([]);
      expect(planned.inputRequired).toEqual([]);

      // Conflicting static secrets are surfaced with confirmation-gated destroy actions + warnings
      const conflictDestroys = planned.actions.filter(
        (action) => action.metadata?.operation === GITHUB_FEDERATED_CONFLICT_SECRET_DESTROY_OPERATION
      );
      expect(conflictDestroys.map((action) => action.resource.name).sort()).toEqual([
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'OPENAI_API_KEY',
      ]);
      for (const action of conflictDestroys) {
        expect(action.requiresConfirm).toBe(true);
        expect(resolvePlanActionAuthority(action)?.capability).toBe('github.delegated-secret.sync');
      }
      expect(planned.warnings.some((warning) => warning.includes('overrides Anthropic workload identity federation'))).toBe(true);

      // Variable sync actions for OpenAI and Anthropic
      const varActions = planned.actions.filter(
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

      // Non-secret variables written and unused optional ANTHROPIC_WORKSPACE_ID unset (never blanked)
      expect(vars.get('OPENAI_IDENTITY_PROVIDER_ID')).toBe('wip_live_1');
      expect(vars.get('OPENAI_SERVICE_ACCOUNT_ID')).toBe('sa_live_2');
      expect(vars.get('OPENAI_WIF_AUDIENCE')).toBe('https://api.openai.com/v1');
      expect(vars.get('ANTHROPIC_FEDERATION_RULE_ID')).toBe('fdrl_live_1');
      expect(vars.get('ANTHROPIC_ORGANIZATION_ID')).toBe('11111111-1111-1111-1111-111111111111');
      expect(vars.has('ANTHROPIC_WORKSPACE_ID')).toBe(false);
      expect(adapter.deleteRepositoryVariable).toHaveBeenCalledWith('acme', 'demo', 'ANTHROPIC_WORKSPACE_ID');

      // Apply confirmed conflicting secret deletions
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

      // Re-plan converges cleanly to noop for federated variables with zero conflicts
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
});
