import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyErrorToDiagnostic,
  failureDiagnostic,
  failureDiagnosticSchema,
  FailureDiagnosticError,
} from '../../domain/errors/failure-diagnostic.js';
import { RejectedCloudCredential } from '../../domain/errors/rejected-cloud-credential.js';
import { fingerprintObservedState } from '../../domain/plan/converge.executor.js';
import type { ObservedState } from '../../domain/ports/observe.port.js';
import { rateLimitObservationBlocker } from '../apply-plan.js';
import { observeCloudflareWebDomainDrift } from '../cloudflare-domain-drift.js';
import { environmentSpecSchema } from '../../domain/spec/spec.schema.js';
import { registerBuiltinCloudflareIntegration } from '../../domain/registry/cloudflare-integration.registry.js';
import { loadCloudflarePluginModule } from '../../test/cloudflare-plugin-fixture.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { AzureWorkloadDiagnostics } from '../../adapters/providers/azure/azure-diagnostics.client.js';
import { AwsWorkloadDiagnostics } from '../../adapters/providers/aws/aws-diagnostics.client.js';
import * as awsBackend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { ECSClient } from '@aws-sdk/client-ecs';
import { PlanService } from '../../domain/plan/plan.service.js';
import { inspectProvider } from '../inspect-provider.js';
import { HvError } from '../results.js';
import { fetchProviderLogs, ProviderLogsReadError } from '../../domain/services/provider-logs.service.js';
import { collectProjectDeploymentHealth } from '../../domain/services/health.service.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { verifyConnection } from '../../domain/services/connection-ops.service.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import type { Environment } from '../../domain/entities/environment.entity.js';
import type { Project } from '../../domain/entities/project.entity.js';

const now = new Date('2026-12-28T00:00:00.000Z');

afterEach(() => {
  registerBuiltinCloudflareIntegration(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
});

describe('PR 2 structured failure diagnostics boundary regressions', () => {
  it('triggers rate-limit blocker from structured diagnostics regardless of warning wording and excludes diagnostics from ObservedState fingerprint', () => {
    const base: ObservedState = {
      provider: 'aws',
      observedAt: '2026-12-28T00:00:00.000Z',
      projectExists: true,
      services: [],
      databases: [],
      caches: [],
      storage: [],
      partial: true,
      warnings: ['Provider temporarily throttled observation'],
    };
    const withDiag: ObservedState = {
      ...base,
      diagnostics: [
        failureDiagnostic({
          category: 'rate_limit',
          provider: 'aws',
          operation: 'observe_hosting',
          httpStatus: 429,
          providerCode: 'ThrottlingException',
          retryAfterSeconds: 45,
        }),
      ],
    };

    // Fingerprint ignores diagnostics just like warnings and observedAt
    expect(fingerprintObservedState(withDiag)).toBe(fingerprintObservedState(base));

    // Rate-limit blocker uses structured diagnostic even without "429" or "rate limit" in warning prose
    expect(rateLimitObservationBlocker(withDiag, 'gcp')).toEqual({
      provider: 'aws',
      reason: 'Provider aws API rate limit exceeded (HTTP 429). Wait about 45 seconds, then re-run hv_plan and hv_apply. Live infrastructure was not modified.',
    });
  });

  it('preserves structured HTTP, providerCode, Retry-After, and network diagnostics on GitHub verify without losing status', async () => {
    const adapter = new GitHubAdapter();
    adapter.connect({ apiToken: 'ghp_secretCanaryToken1234567890abcdefgh' });

    // 429 with JSON message and Retry-After header must preserve status 429 + retryAfterSeconds
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ message: 'API rate limit exceeded' }),
      { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } }
    )));
    const throttled = await adapter.verify();
    expect(throttled.success).toBe(false);
    expect(throttled.diagnostic).toMatchObject({
      category: 'rate_limit',
      provider: 'github',
      operation: 'verify',
      httpStatus: 429,
      retryAfterSeconds: 120,
    });

    // Nested network error preserves allowlisted causeCode
    const netErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw netErr; }));
    const networkFail = await adapter.verify();
    expect(networkFail.success).toBe(false);
    expect(networkFail.diagnostic).toMatchObject({
      category: 'network',
      provider: 'github',
      operation: 'verify',
      causeCode: 'ECONNRESET',
    });
  });

  it('populates CloudflareApiError providerCodes and attaches structured diagnostics on Cloudflare verify failures', async () => {
    const { CloudflareAdapter } = await loadCloudflarePluginModule();
    const adapter = new CloudflareAdapter();
    adapter.connect({ apiToken: 'cf_secret_canary_value_999' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    )));
    const authFail = await adapter.verify();
    expect(authFail.success).toBe(false);
    expect(authFail.diagnostic).toMatchObject({
      category: 'authorization',
      provider: 'cloudflare',
      operation: 'verify',
      httpStatus: 403,
      providerCode: '10000',
    });

    // 503 transient failure attaches execution diagnostic with httpStatus 503
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ success: false, errors: [{ code: 5003, message: 'Service unavailable' }], messages: [], result: null }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    )));
    const serverFail = await adapter.verify();
    expect(serverFail.success).toBe(false);
    expect(serverFail.diagnostic).toMatchObject({
      category: 'execution',
      provider: 'cloudflare',
      operation: 'verify',
      httpStatus: 503,
      providerCode: '5003',
    });
  });

  it('tightens Cloud Run Cloud Logging error copy (no raw upstream text leak) and preserves structured diagnostics', async () => {
    const secretCanary = 'RAW_UPSTREAM_BODY_SECRET_CANARY_777';
    const adapter = new CloudRunAdapter();
    await adapter.connect({
      projectId: 'demo-gcp-proj',
      region: 'us-central1',
      credentials: JSON.stringify({
        type: 'service_account',
        client_email: 'hv-deploy@demo-gcp-proj.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n',
      }),
    });
    vi.spyOn(adapter as unknown as { getAccessToken(): Promise<string> }, 'getAccessToken').mockResolvedValue('ya29.fake-access-token');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: `Permission denied for all log views (${secretCanary})`,
        },
      }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    )));

    const env: Environment = {
      id: 'env-1',
      projectId: 'proj-1',
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'demo-gcp-proj',
        environmentId: 'us-central1',
        services: { web: { serviceId: 'demo-web' } },
      },
      createdAt: now,
      updatedAt: now,
    };

    const err = await adapter.readProviderLogs({ environment: env, serviceName: 'web', limit: 20 })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FailureDiagnosticError);
    const fde = err as FailureDiagnosticError;
    expect(fde.message).toContain('roles/logging.viewer');
    expect(fde.message).toContain('roles/logging.viewAccessor');
    expect(fde.message).toContain('hv_connections action="prepare"');
    expect(fde.message).not.toContain(secretCanary);
    expect(JSON.stringify(fde.diagnostic)).not.toContain(secretCanary);
    expect(fde.diagnostic).toMatchObject({
      category: 'authorization',
      provider: 'cloudrun',
      operation: 'read_logs',
      httpStatus: 403,
      providerCode: 'PERMISSION_DENIED',
    });
  });

  it('preserves Azure HTTP/ARM/Log Analytics error diagnostics and scrubs secrets while preserving RejectedCloudCredential', async () => {
    const clientSecret = 'azure_client_secret_canary_888';
    const subId = '11111111-1111-1111-1111-111111111111';
    const rg = 'hv-rg';
    const appId = `/subscriptions/${subId}/resourceGroups/${rg}/providers/Microsoft.App/containerApps/demo-web`;
    const envId = `/subscriptions/${subId}/resourceGroups/${rg}/providers/Microsoft.App/managedEnvironments/demo-env`;
    const workspaceId = '22222222-2222-2222-2222-222222222222';
    const env: Environment = {
      id: 'env-az',
      projectId: 'proj-az',
      name: 'staging',
      platformBindings: {
        provider: 'azure',
        services: {
          web: {
            serviceId: appId,
            workloadKind: 'web',
            resourceType: 'container-app',
            region: 'eastus',
            managedEnvironmentId: envId,
            workspaceId,
          },
        },
      },
      createdAt: now,
      updatedAt: now,
    };

    // 1. ARM 429 with Retry-After + error code
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('oauth2/v2.0/token')) {
        return Response.json({ access_token: 'az_bearer_canary_123', expires_in: 3600 });
      }
      return new Response(
        JSON.stringify({ error: { code: 'TooManyRequests', message: `Throttled ${clientSecret}` } }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } }
      );
    }));
    const client = new AzureWorkloadDiagnostics({
      tenantId: '33333333-3333-3333-3333-333333333333',
      clientId: '44444444-4444-4444-4444-444444444444',
      deployPrincipalId: '55555555-5555-5555-5555-555555555555',
      clientSecret,
      clientSecretExpiresAt: '2027-01-01T00:00:00.000Z',
      subscriptionId: subId,
      resourceGroup: rg,
      location: 'eastus',
    });

    const err = await client.readDeployment(env, 'web').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FailureDiagnosticError);
    const fde = err as FailureDiagnosticError;
    expect(JSON.stringify(fde.diagnostic)).not.toContain(clientSecret);
    expect(fde.message).not.toContain(clientSecret);
    expect(fde.diagnostic).toMatchObject({
      category: 'rate_limit',
      provider: 'azure',
      operation: 'read_deployment',
      httpStatus: 429,
      providerCode: 'TooManyRequests',
      retryAfterSeconds: 30,
    });

    // 2. RejectedCloudCredential stays untouched
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'invalid_client', error_codes: [7000215] }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    )));
    const rejectingClient = new AzureWorkloadDiagnostics({
      tenantId: '33333333-3333-3333-3333-333333333333',
      clientId: '44444444-4444-4444-4444-444444444444',
      deployPrincipalId: '55555555-5555-5555-5555-555555555555',
      clientSecret,
      clientSecretExpiresAt: '2027-01-01T00:00:00.000Z',
      subscriptionId: subId,
      resourceGroup: rg,
      location: 'eastus',
    }, () => true);
    await expect(rejectingClient.readDeployment(env, 'web')).rejects.toBeInstanceOf(RejectedCloudCredential);
  });

  it('forwards structured FailureDiagnostic through ProviderLogsReadError and collectProjectDeploymentHealth', async () => {
    const project: Project = { id: 'p1', name: 'demo', defaultPlatform: 'aws', policies: {}, createdAt: now, updatedAt: now };
    const env: Environment = {
      id: 'e1',
      projectId: 'p1',
      name: 'staging',
      platformBindings: { provider: 'aws', services: { web: { serviceId: 'arn:aws:ecs:us-east-1:123456789012:service/c/web' } } },
      createdAt: now,
      updatedAt: now,
    };
    const diag = failureDiagnostic({
      category: 'authorization',
      provider: 'aws',
      operation: 'read_logs',
      httpStatus: 403,
      providerCode: 'AccessDeniedException',
    });

    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        readProviderLogs: vi.fn(async () => { throw new FailureDiagnosticError(diag, 'Access denied'); }),
        readDeployment: vi.fn(async () => { throw new FailureDiagnosticError({ ...diag, operation: 'read_deployment' }, 'Access denied'); }),
      } as never,
    });

    const logErr = await fetchProviderLogs('aws', project, env, 'web', 10).then(() => null, (e: unknown) => e);
    expect(logErr).toBeInstanceOf(ProviderLogsReadError);
    expect((logErr as ProviderLogsReadError).details.diagnostic).toEqual(diag);

    const health = await collectProjectDeploymentHealth({
      project,
      environments: [env],
      desiredServiceNamesByEnvironment: { staging: ['web'] },
    });
    expect(health.environments[0]?.services[0]?.diagnostic).toMatchObject({
      category: 'authorization',
      provider: 'aws',
      operation: 'read_deployment',
      httpStatus: 403,
      providerCode: 'AccessDeniedException',
    });
  });

  it('distinguishes transient vs authorization verify failures in hv_connections hints without weakening fail-closed status', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-conn-hints-'));
    try {
      SqliteAdapter.getInstance(path.join(dbDir, 'state.db')).migrate();
      const conn = new ConnectionRepository().create({
        provider: 'github',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'ghp_secretTokenCanary0987654321' }),
      });

      const ctx = createCommandContext();
      const registry = new CommandRegistry();
      registerConnectionsTools(registry, ctx);

      // 1. Transient 503 failure -> advises retry, says credential not proven invalid, keeps status='failed'
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: 'Service Unavailable' }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      )));
      const transientRes = await registry.execute('hv_connections', { provider: 'github', action: 'verify' }) as {
        ok: boolean;
        hint?: string;
        error?: { details?: { diagnostic?: unknown } };
      };
      expect(transientRes.ok).toBe(false);
      expect(transientRes.error?.details?.diagnostic).toMatchObject({
        category: 'execution',
        provider: 'github',
        operation: 'verify',
        httpStatus: 503,
      });
      expect(transientRes.hint).toMatch(/not proven invalid/i);
      expect(transientRes.hint).not.toMatch(/with corrected credentials/i);
      expect(new ConnectionRepository().findById(conn.id)?.status).toBe('failed');

      // Audit details store code-only diagnostic without secrets
      const audits = new AuditRepository().findByResource('connection', conn.id);
      expect(audits[0]?.details.diagnostic).toMatchObject({ category: 'execution', httpStatus: 503 });
      expect(JSON.stringify(audits)).not.toContain('ghp_secretTokenCanary0987654321');

      // 2. Authorization 401 failure -> keeps credential replacement guidance and status='failed'
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: 'Bad credentials' }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )));
      const authRes = await registry.execute('hv_connections', { provider: 'github', action: 'verify' }) as {
        ok: boolean;
        hint?: string;
        error?: { details?: { diagnostic?: unknown } };
      };
      expect(authRes.ok).toBe(false);
      expect(authRes.error?.details?.diagnostic).toMatchObject({
        category: 'authorization',
        provider: 'github',
        operation: 'verify',
        httpStatus: 401,
      });
      expect(authRes.hint).toMatch(/with corrected credentials/i);
      expect(new ConnectionRepository().findById(conn.id)?.status).toBe('failed');
    } finally {
      SqliteAdapter.resetInstance();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('surfaces honest warnings and structured diagnostics when Cloudflare proxy/SSL drift check is unreachable or unauthorized', async () => {
    const secretCanary = 'cf_secret_drift_token_42';
    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'app.example.com',
      dns: {
        provider: 'cloudflare',
        zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) },
        policy: { proxy: 'on' },
      },
    });

    const netErr = Object.assign(new Error(`request failed with ${secretCanary}`), {
      cause: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    });
    registerBuiltinCloudflareIntegration({
      owner: 'test:cloudflare',
      observeWebDomainPosture: vi.fn().mockRejectedValue(netErr),
    });

    const drift = await observeCloudflareWebDomainDrift({ environmentSpec: envSpec });
    expect(drift.checks).toEqual([]);
    expect(drift.warnings).toHaveLength(1);
    expect(drift.warnings[0]).toContain('app.example.com');
    expect(drift.warnings[0]).not.toContain(secretCanary);
    expect(drift.diagnostics).toHaveLength(1);
    expect(() => failureDiagnosticSchema.parse(drift.diagnostics![0])).not.toThrow();
    expect(drift.diagnostics![0]).toMatchObject({
      category: 'timeout',
      provider: 'cloudflare',
      operation: 'observe_domain_drift',
      causeCode: 'ETIMEDOUT',
    });
  });

  it('verifyConnection preserves diagnostic when adapter returns one', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-conn-verify-'));
    try {
      SqliteAdapter.getInstance(path.join(dbDir, 'state.db')).migrate();
      new ConnectionRepository().create({
        provider: 'github',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'ghp_test1234567890' }),
      });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: 'Forbidden' }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )));
      const res = await verifyConnection('github');
      expect(res.kind).toBe('failed');
      if (res.kind !== 'failed') throw new Error('expected failed');
      expect(res.diagnostic).toMatchObject({ category: 'authorization', provider: 'github', httpStatus: 403 });
    } finally {
      SqliteAdapter.resetInstance();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('extracts AWS SDK metadata, providerCode, and network causeCode before redacting and preserves RejectedCloudCredential', async () => {
    const awsSecret = 'AWS_SECRET_CANARY_VALUE_XYZ123';
    const awsKeyId = 'AKIACANARYTEST000001';
    const env: Environment = {
      id: 'env-aws',
      projectId: 'proj-aws',
      name: 'staging',
      platformBindings: {
        provider: 'aws',
        services: {
          web: {
            serviceId: 'arn:aws:ecs:us-east-1:123456789012:service/hv-cluster/demo-web',
            workloadKind: 'web',
            resourceType: 'ecs-express',
            region: 'us-east-1',
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/hv-cluster',
            logGroup: '/ecs/demo-web',
            logStreamPrefix: 'web/Main/',
          },
        },
      },
      createdAt: now,
      updatedAt: now,
    };
    const creds = {
      accountId: '123456789012',
      region: 'us-east-1',
      accessKeyId: awsKeyId,
      secretAccessKey: awsSecret,
      roleArn: 'arn:aws:iam::123456789012:role/hv-deploy',
    };

    vi.spyOn(awsBackend, 'awsEngineAuthentication').mockResolvedValue({
      env: {
        AWS_ACCESS_KEY_ID: 'ASIA_TEMP_KEY_1',
        AWS_SECRET_ACCESS_KEY: 'TEMP_SECRET_CANARY_999',
        AWS_SESSION_TOKEN: 'TEMP_SESSION_CANARY_999',
      },
      redact: ['TEMP_SECRET_CANARY_999', 'TEMP_SESSION_CANARY_999', awsSecret],
    });

    // 1. ThrottlingException (429) on CloudWatch logs scrubs secret and preserves diagnostic
    const throttleErr = Object.assign(new Error(`Rate exceeded for ${awsSecret} using ${awsKeyId}`), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 429 },
    });
    vi.spyOn(CloudWatchLogsClient.prototype, 'send').mockRejectedValueOnce(throttleErr as never);
    const awsDiag = new AwsWorkloadDiagnostics(creds);
    const logErr = await awsDiag.readProviderLogs({ environment: env, serviceName: 'web', limit: 20 })
      .then(() => null, (e: unknown) => e);
    expect(logErr).toBeInstanceOf(FailureDiagnosticError);
    expect((logErr as FailureDiagnosticError).message).not.toContain(awsSecret);
    expect((logErr as FailureDiagnosticError).message).not.toContain(awsKeyId);
    expect((logErr as FailureDiagnosticError).diagnostic).toMatchObject({
      category: 'rate_limit',
      provider: 'aws',
      operation: 'read_logs',
      httpStatus: 429,
      providerCode: 'ThrottlingException',
    });

    // 2. Network ECONNRESET on ECS readDeployment preserves causeCode
    const netErr = Object.assign(new Error('socket closed'), {
      cause: Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }),
    });
    vi.spyOn(ECSClient.prototype, 'send').mockRejectedValueOnce(netErr as never);
    const depErr = await awsDiag.readDeployment(env, 'web').then(() => null, (e: unknown) => e);
    expect(depErr).toBeInstanceOf(FailureDiagnosticError);
    expect((depErr as FailureDiagnosticError).diagnostic).toMatchObject({
      category: 'network',
      provider: 'aws',
      operation: 'read_deployment',
      causeCode: 'ECONNRESET',
    });

    // 3. RejectedCloudCredential passes through untouched
    vi.spyOn(awsBackend, 'awsEngineAuthentication').mockRejectedValueOnce(new RejectedCloudCredential('AWS'));
    await expect(awsDiag.readDeployment(env, 'web')).rejects.toBeInstanceOf(RejectedCloudCredential);
  });

  it('classifies PlanService.observeEnvironment failures into observed.diagnostics and preserves inspectProvider diagnostics', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-obs-inspect-'));
    try {
      SqliteAdapter.getInstance(path.join(dbDir, 'state.db')).migrate();
      const planService = new PlanService();
      const project: Project = { id: 'p-obs', name: 'obs-app', defaultPlatform: 'cloudrun', policies: {}, createdAt: now, updatedAt: now };
      const env: Environment = {
        id: 'e-obs',
        projectId: 'p-obs',
        name: 'staging',
        platformBindings: { provider: 'cloudrun', projectId: 'gcp-1', environmentId: 'us-central1' },
        createdAt: now,
        updatedAt: now,
      };
      const envSpec = environmentSpecSchema.parse({ hosting: { provider: 'cloudrun', region: 'us-central1' } });
      const throttle = new FailureDiagnosticError(
        failureDiagnostic({ category: 'rate_limit', provider: 'cloudrun', operation: 'observe_hosting', httpStatus: 429, retryAfterSeconds: 60 }),
        'Quota exceeded'
      );
      vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
        success: true,
        adapter: {
          capabilities: { supportsObserve: true },
          observe: vi.fn().mockRejectedValue(throttle),
        } as never,
      });

      const { observed } = await planService.observeEnvironment(project, env, envSpec);
      expect(observed?.partial).toBe(true);
      expect(observed?.diagnostics).toEqual([throttle.diagnostic]);
      expect(rateLimitObservationBlocker(observed, 'cloudrun')).toMatchObject({
        provider: 'cloudrun',
        reason: expect.stringContaining('Wait about 60 seconds'),
      });

      // inspectProvider preserves diagnostic end-to-end on real GitHubAdapter 429 with Retry-After
      vi.restoreAllMocks();
      const ghConn = new ConnectionRepository().create({
        provider: 'github',
        scope: 'acme/app',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'ghp_inspect_test' }),
      });
      new ConnectionRepository().updateStatus(ghConn.id, 'verified');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: 'Rate limited' }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '90' } }
      )));
      const ctx = createCommandContext();
      const inspectErr = await inspectProvider(ctx, { provider: 'github', resource: 'repository', scope: 'acme/app' })
        .then(() => null, (e: unknown) => e);
      expect(inspectErr).toBeInstanceOf(HvError);
      expect((inspectErr as HvError).extras?.details).toMatchObject({
        reason: expect.stringContaining('Rate limited'),
        diagnostic: {
          category: 'rate_limit',
          provider: 'github',
          operation: 'inspect',
          httpStatus: 429,
          retryAfterSeconds: 90,
        },
      });

      // CloudflareApiError preserves numeric providerCodes & RegistrarPurchaseRejected stays untouched
      const { CloudflareAdapter, CloudflareApiError, RegistrarPurchaseRejected } = await loadCloudflarePluginModule();
      const cf = new CloudflareAdapter();
      cf.connect({ apiToken: 'cf-test-token' });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ success: false, errors: [{ code: 10014, message: 'Purchase refused' }], messages: [], result: null }),
        { status: 402, headers: { 'content-type': 'application/json' } }
      )));
      const regErr = await (cf as unknown as { request: (m: string, e: string, b?: unknown) => Promise<unknown> })
        .request('POST', '/accounts/acc123/registrar/registrations', {})
        .then(() => null, (e: unknown) => e);
      expect(regErr).toBeInstanceOf(RegistrarPurchaseRejected);

      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ success: false, errors: [{ code: 9109, message: 'Invalid access token' }], messages: [], result: null }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )));
      const cfErr = await cf.listZones().then(() => null, (e: unknown) => e);
      expect(cfErr).toBeInstanceOf(CloudflareApiError);
      expect((cfErr as InstanceType<typeof CloudflareApiError>).providerCodes).toEqual([9109]);
    } finally {
      SqliteAdapter.resetInstance();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('covers all PR 2 peer-review regressions (HTML 404 uncertainty, providerCode secret scrubbing, Railway delay, RejectedCloudCredential, scoped transient hints, 403/400 throttling, Cloud Run observe & worker pools, audit redaction, SSL-only drift, body ECONNRESET, Azure token 503)', async () => {
    // 1. Cloudflare HTML 404 must NOT become CloudflareApiError (must not confirm absence)
    const {
      CloudflareAdapter,
      CloudflareApiError,
      FailureDiagnosticError: PluginFailureDiagnosticError,
    } = await loadCloudflarePluginModule();
    const cf = new CloudflareAdapter();
    cf.connect({ apiToken: 'cf-html-404-token' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>404 Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } })));
    const htmlErr = await cf.getDynamicRedirectRuleset('a'.repeat(32)).then(() => null, (e: unknown) => e);
    expect(htmlErr).toBeInstanceOf(PluginFailureDiagnosticError);
    expect(htmlErr).not.toBeInstanceOf(CloudflareApiError);
    expect(classifyErrorToDiagnostic(htmlErr, { provider: 'cloudflare', operation: 'inspect' })).toMatchObject({
      category: 'invalid_response',
      provider: 'cloudflare',
      httpStatus: 404,
    });

    // 2. Credential echoed in Azure providerCode is dropped before leaving adapter
    const secretCode = 'azure_secret_canary_code_123';
    const subId = '11111111-1111-1111-1111-111111111111';
    const rg = 'hv-rg';
    const azEnv: Environment = {
      id: 'env-az2',
      projectId: 'proj-az2',
      name: 'staging',
      platformBindings: {
        provider: 'azure',
        services: {
          web: {
            serviceId: `/subscriptions/${subId}/resourceGroups/${rg}/providers/Microsoft.App/containerApps/demo-web`,
            workloadKind: 'web',
            resourceType: 'container-app',
            region: 'eastus',
            managedEnvironmentId: `/subscriptions/${subId}/resourceGroups/${rg}/providers/Microsoft.App/managedEnvironments/demo-env`,
            workspaceId: '22222222-2222-2222-2222-222222222222',
          },
        },
      },
      createdAt: now,
      updatedAt: now,
    };
    const azCreds = {
      tenantId: '33333333-3333-3333-3333-333333333333',
      clientId: '44444444-4444-4444-4444-444444444444',
      deployPrincipalId: '55555555-5555-5555-5555-555555555555',
      clientSecret: secretCode,
      clientSecretExpiresAt: '2027-01-01T00:00:00.000Z',
      subscriptionId: subId,
      resourceGroup: rg,
      location: 'eastus',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('oauth2/v2.0/token')) return Response.json({ access_token: 'az_tok', expires_in: 3600 });
      return Response.json({ error: { code: secretCode, message: 'denied' } }, { status: 403 });
    }));
    const azErr = await new AzureWorkloadDiagnostics(azCreds).readDeployment(azEnv, 'web').then(() => null, (e: unknown) => e);
    expect(azErr).toBeInstanceOf(FailureDiagnosticError);
    expect((azErr as FailureDiagnosticError).diagnostic.providerCode).toBeUndefined();
    expect(JSON.stringify(azErr)).not.toContain(secretCode);

    // 3. Railway structured rate_limit without retryAfterSeconds still extracts 92s from warning prose
    const railwayObserved: ObservedState = {
      provider: 'railway',
      observedAt: '2026-12-28T00:00:00.000Z',
      projectExists: true,
      services: [],
      databases: [],
      caches: [],
      storage: [],
      partial: true,
      warnings: ['Observation failed (railway): Rate limit exceeded, please try again in 91.94 seconds.'],
      diagnostics: [failureDiagnostic({ category: 'rate_limit', provider: 'railway', operation: 'observe_hosting', httpStatus: 429 })],
    };
    expect(rateLimitObservationBlocker(railwayObserved, 'railway')?.reason).toContain('Wait about 92 seconds');

    // 4. RejectedCloudCredential sets .name and propagates out of CloudRunAdapter.readReleaseCommandLogs
    expect(classifyErrorToDiagnostic(new RejectedCloudCredential('Google Cloud'), { provider: 'cloudrun', operation: 'read_logs' })).toMatchObject({
      category: 'authorization',
    });
    const cr = new CloudRunAdapter();
    await cr.connect({
      projectId: 'demo-gcp-proj',
      region: 'us-central1',
      credentials: JSON.stringify({
        type: 'service_account',
        client_email: 'hv@demo-gcp-proj.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n',
      }),
    });
    vi.spyOn(cr as unknown as { getAccessToken(): Promise<string> }, 'getAccessToken').mockRejectedValueOnce(new RejectedCloudCredential('Google Cloud'));
    const crEnv: Environment = {
      id: 'env-cr',
      projectId: 'proj-cr',
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'demo-gcp-proj',
        environmentId: 'us-central1',
        engine: { kind: 'opentofu', releaseJob: 'demo-release' },
        services: { worker: { workerPoolName: 'demo-worker', resourceType: 'workerPool' } },
      },
      createdAt: now,
      updatedAt: now,
    };
    await expect(cr.readReleaseCommandLogs({ environment: crEnv, limit: 10 })).rejects.toBeInstanceOf(RejectedCloudCredential);

    // 5 & 8. Scoped GitHub transient 503 preserves scope, suppresses browser sign-in agentInstruction,
    // and unrelated token canary in upstream error is scrubbed from SQLite audit records
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-conn-review-'));
    try {
      SqliteAdapter.getInstance(path.join(dbDir, 'state.db')).migrate();
      const scopedConn = new ConnectionRepository().create({
        provider: 'github',
        scope: 'acme/app',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'ghp_savedToken1234567890abcdefghij' }),
      });
      const ctx = createCommandContext();
      const registry = new CommandRegistry();
      registerConnectionsTools(registry, ctx);

      const unrelatedToken = 'ghp_unrelatedLeakToken99999999999999999';
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: `Temporary outage echoing ${unrelatedToken}` }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      )));
      const res503 = await registry.execute('hv_connections', { provider: 'github', scope: 'acme/app', action: 'verify' }) as {
        ok: boolean;
        hint?: string;
        agentInstruction?: { action: string; message: string };
        error?: { details?: Record<string, unknown> };
      };
      expect(res503.ok).toBe(false);
      expect(res503.hint).toContain('scope="acme/app"');
      expect(res503.agentInstruction?.action).toBe('stop_and_report');
      expect(res503.error?.details?.setup).toBeUndefined();
      const audits = new AuditRepository().findByResource('connection', scopedConn.id);
      expect(JSON.stringify(audits)).not.toContain(unrelatedToken);

      // 6a. GitHub rate-limit HTTP 403 (x-ratelimit-remaining: 0) classifies as rate_limit (transient, NOT credential replacement)
      const resetEpoch = Math.floor(Date.now() / 1000) + 120;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ message: 'API rate limit exceeded for user ID 1' }),
        { status: 403, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) } }
      )));
      const res403Rate = await registry.execute('hv_connections', { provider: 'github', scope: 'acme/app', action: 'verify' }) as {
        ok: boolean;
        hint?: string;
        error?: { details?: { diagnostic?: { category?: string; retryAfterSeconds?: number } } };
      };
      expect(res403Rate.error?.details?.diagnostic?.category).toBe('rate_limit');
      expect(res403Rate.error?.details?.diagnostic?.retryAfterSeconds).toBeGreaterThan(0);
      expect(res403Rate.hint).toMatch(/not proven invalid/i);
    } finally {
      SqliteAdapter.resetInstance();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }

    // 6b. AWS CloudWatch HTTP 400 ThrottlingException with $response.headers Retry-After -> rate_limit
    const cwThrottle = Object.assign(new Error('Rate exceeded'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 400 },
      $response: { headers: { 'retry-after': '25' } },
    });
    expect(classifyErrorToDiagnostic(cwThrottle, { provider: 'aws', operation: 'read_logs' })).toMatchObject({
      category: 'rate_limit',
      provider: 'aws',
      httpStatus: 400,
      providerCode: 'ThrottlingException',
      retryAfterSeconds: 25,
    });

    // 7. Cloud Run observe() with HTTP 429 body "busy" + Retry-After surfaces structured rate_limit diagnostic
    vi.spyOn(cr as unknown as { getAccessToken(): Promise<string> }, 'getAccessToken').mockResolvedValue('ya29.fake-token-obs');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/services?')) {
        return new Response('busy', { status: 429, headers: { 'retry-after': '35' } });
      }
      return Response.json({ items: [], jobs: [] });
    }));
    const observedCr = await cr.observe(crEnv);
    expect(observedCr.partial).toBe(true);
    expect(observedCr.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'rate_limit', provider: 'cloudrun', httpStatus: 429, retryAfterSeconds: 35 }),
    ]));
    expect(rateLimitObservationBlocker(observedCr, 'cloudrun')?.reason).toContain('Wait about 35 seconds');

    // 9. Cloudflare SSL-only 503 produces honest warning + diagnostic even when DNS records succeed
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/dns_records')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: 'r1', name: 'app.example.com', type: 'CNAME', content: 'target.example.net', ttl: 1, proxied: true }],
        });
      }
      if (url.includes('/settings/ssl')) {
        return Response.json({ success: false, errors: [{ code: 5003, message: 'Service unavailable' }], messages: [], result: null }, { status: 503 });
      }
      return Response.json({ success: true, errors: [], messages: [], result: [] });
    }));
    const cfSsl = new CloudflareAdapter();
    cfSsl.connect({ apiToken: 'cf-ssl-token' });
    registerBuiltinCloudflareIntegration({
      owner: 'test:cloudflare',
      observeWebDomainPosture: async ({ hostname, zoneScope }) => cfSsl.inspectWebDomainProxyAndSsl(hostname, zoneScope),
    });
    const sslDrift = await observeCloudflareWebDomainDrift({
      environmentSpec: environmentSpecSchema.parse({
        hosting: { provider: 'aws', region: 'us-east-1' },
        domain: 'app.example.com',
        dns: { provider: 'cloudflare', zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) }, policy: { proxy: 'on' } },
      }),
    });
    expect(sslDrift.checks).toHaveLength(1);
    expect(sslDrift.checks[0]?.sslMode).toBe('unknown');
    expect(sslDrift.warnings).toHaveLength(1);
    expect(sslDrift.warnings[0]).toContain('SSL/TLS drift check unavailable');
    expect(sslDrift.diagnostics?.[0]).toMatchObject({ category: 'execution', provider: 'cloudflare', httpStatus: 503, providerCode: '5003' });

    // 10. Interrupted HTTP 200 body (ECONNRESET) preserves network category + causeCode
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); },
    } as unknown as Response)));
    const bodyResetErr = await cr.readProviderLogs({
      environment: {
        ...crEnv,
        platformBindings: { ...crEnv.platformBindings, services: { web: { serviceId: 'demo-web' } } },
      },
      serviceName: 'web',
      limit: 10,
    }).then(() => null, (e: unknown) => e);
    expect(bodyResetErr).toBeInstanceOf(FailureDiagnosticError);
    expect((bodyResetErr as FailureDiagnosticError).diagnostic).toMatchObject({
      category: 'network',
      provider: 'cloudrun',
      causeCode: 'ECONNRESET',
    });

    // 11a. Cloud Run error body > 500 chars still parses providerCode from full JSON
    const longMsg = 'x'.repeat(600);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: longMsg, status: 'RESOURCE_EXHAUSTED' } }),
      { status: 429, headers: { 'content-type': 'application/json' } }
    )));
    const longStatus = await cr.getDeployStatus({
      ...crEnv,
      platformBindings: { ...crEnv.platformBindings, services: { web: { serviceId: 'demo-web' } } },
    }, 'demo-web');
    expect(longStatus.diagnostic).toMatchObject({ category: 'rate_limit', httpStatus: 429, providerCode: 'RESOURCE_EXHAUSTED' });

    // 11b. Cloud Run worker-pool HTTP 503 preserves diagnostic
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'Backend down' } }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    )));
    const wpStatus = await cr.getDeployStatus(crEnv, 'demo-worker');
    expect(wpStatus.status).toBe('unknown');
    expect(wpStatus.diagnostic).toMatchObject({ category: 'execution', provider: 'cloudrun', httpStatus: 503, providerCode: 'UNAVAILABLE' });

    // 12. Azure token endpoint HTTP 503 preserves HTTP status and Retry-After
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'temporarily_unavailable' }),
      { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '15' } }
    )));
    const azTokErr = await new AzureWorkloadDiagnostics(azCreds).readDeployment(azEnv, 'web').then(() => null, (e: unknown) => e);
    expect(azTokErr).toBeInstanceOf(FailureDiagnosticError);
    expect((azTokErr as FailureDiagnosticError).diagnostic).toMatchObject({
      category: 'execution',
      provider: 'azure',
      httpStatus: 503,
      providerCode: 'temporarily_unavailable',
      retryAfterSeconds: 15,
    });
  });
});
