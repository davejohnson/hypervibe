import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { buildEngineInput } from '../../application/infrastructure-engine.js';
import { ciReleaseTargets, estimateMonthlyCost } from '../../application/launch.js';
import { renderReleaseWorkflow } from '../../application/infrastructure-engine-ci.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { RELEASE_SCRIPT } from '../../adapters/providers/gcp/gcp-ci-release-script.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { firstProviderSpecValidationFailure } from '../../domain/services/provider-spec-validation.js';
import { projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import {
  definePlugin,
  getPluginServiceExtension,
  getPluginServiceExtensions,
  installPlugin,
  registerPlugin,
  removePlugin,
  resetPlugins,
  unregisterPlugin,
  type HypervibePlugin,
} from '../index.js';

const GPU_PLUGIN_DIR = path.resolve(process.cwd(), 'plugins/gcp-gpu');
const TEST_SEGMENT = {
  id: 'seg-1',
  engine: 'opentofu' as const,
  planDigest: 'plan-digest',
  configurationDigest: 'digest',
  engineVersion: '1.13.9',
  providerVersions: { google: '8.9.0' },
};

let tempDir: string;

async function installGpuPlugin() {
  return installPlugin(GPU_PLUGIN_DIR, { dataDir: tempDir });
}

beforeEach(() => {
  resetPlugins();
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-gpu-plugin-test-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
});

afterEach(() => {
  resetPlugins();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

function gpuSpec(overrides: {
  region?: string;
  workloadKind?: 'web' | 'worker' | 'cron';
  public?: boolean;
  cpu?: string;
  memory?: string;
  minInstances?: number;
  maxInstances?: number;
  concurrency?: number;
  healthCheckPath?: string;
  gpuConfig?: Record<string, unknown>;
} = {}): ProjectSpec {
  return projectSpecSchema.parse({
    version: 1,
    project: 'papercut-gpu',
    environments: {
      staging: {
        hosting: { provider: 'cloudrun', region: overrides.region ?? 'us-central1' },
        services: {
          worker: {
            workloadKind: overrides.workloadKind ?? 'web',
            public: overrides.public ?? false,
            cpu: overrides.cpu ?? '8',
            memory: overrides.memory ?? '32Gi',
            minInstances: overrides.minInstances ?? 0,
            maxInstances: overrides.maxInstances ?? 4,
            ...(overrides.workloadKind === undefined || overrides.workloadKind === 'web'
              ? { concurrency: overrides.concurrency ?? 1 } : {}),
            ...(overrides.workloadKind === 'cron' ? { cronSchedule: '0 * * * *', startCommand: 'echo hi' } : {}),
            healthCheckPath: overrides.healthCheckPath ?? '/health',
            extensions: {
              'gcp-gpu': overrides.gpuConfig ?? {
                accelerator: 'nvidia-l4',
                count: 1,
                zonalRedundancyDisabled: true,
                timeoutSeconds: 900,
                invokers: ['serviceAccount:marqr-runtime@demo-project.iam.gserviceaccount.com'],
              },
            },
          },
        },
        envVars: {},
      },
    },
  });
}

describe('Plugin API v2 serviceExtensions and @hypervibe/plugin-gcp-gpu', () => {
  it('preserves existing plugins declaring both cloudrun and retired railway hosting providers while filtering railway out', () => {
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: 'mixed-legacy-extension',
      version: '1.0.0',
      description: 'Backwards-compatible service extension with retired provider listed',
      serviceExtensions: [{
        name: 'mixed-ext',
        description: 'Mixed hosting extension',
        hostingProviders: ['cloudrun', 'railway' as never],
        configSchema: z.object({ enabled: z.boolean() }),
      }],
    }));
    expect(getPluginServiceExtension('mixed-ext')?.extension.hostingProviders).toEqual(['cloudrun']);
    unregisterPlugin('mixed-legacy-extension');

    expect(() => registerPlugin(definePlugin({
      apiVersion: 4,
      name: 'retired-only-extension',
      version: '1.0.0',
      description: 'Extension targeting only a retired provider',
      serviceExtensions: [{
        name: 'retired-ext',
        description: 'Retired-only hosting extension',
        hostingProviders: ['railway' as never],
        configSchema: z.object({ enabled: z.boolean() }),
      }],
    }))).toThrow(/only declared retired hosting providers/);
  });

  it('supports apiVersion 2 serviceExtensions, preserves apiVersion 1, and blocks serviceExtensions on v1', async () => {
    const v1Plugin: HypervibePlugin = definePlugin({
      apiVersion: 1,
      name: 'legacy-v1-plugin',
      version: '1.0.0',
      description: 'Backwards-compatible v1 plugin',
    });
    registerPlugin(v1Plugin);

    expect(() => registerPlugin(definePlugin({
      apiVersion: 1,
      name: 'bad-v1-ext-plugin',
      version: '1.0.0',
      description: 'Invalid v1 extension plugin',
      serviceExtensions: [{
        name: 'bad-ext',
        description: 'Should be rejected on v1',
        hostingProviders: ['cloudrun'],
        configSchema: z.object({}).strict(),
      }],
    }))).toThrow('requires apiVersion 2');

    await installGpuPlugin();
    expect(getPluginServiceExtension('gcp-gpu')?.pluginName).toBe('@hypervibe/plugin-gcp-gpu');
    expect(getPluginServiceExtensions().map((e) => e.extension.name)).toEqual(['gcp-gpu']);

    // Duplicate extension key from another plugin must be rejected.
    expect(() => registerPlugin(definePlugin({
      apiVersion: 2,
      name: 'duplicate-gpu-plugin',
      version: '1.0.0',
      description: 'Conflicting plugin',
      serviceExtensions: [{
        name: 'gcp-gpu',
        description: 'Conflict',
        hostingProviders: ['cloudrun'],
        configSchema: z.object({}).strict(),
      }],
    }))).toThrow('conflicts with an already registered extension');

    expect(await removePlugin('@hypervibe/plugin-gcp-gpu', { dataDir: tempDir })).toMatchObject({ removed: true });
    expect(getPluginServiceExtension('gcp-gpu')).toBeUndefined();
  });

  it('fails closed across hv_spec, validation, OpenTofu config, and cost estimates when the plugin is not installed', async () => {
    const spec = gpuSpec();

    // 1. Central provider-spec validation blocks hv_plan / hv_apply / hv_deploy with install hint.
    const failure = firstProviderSpecValidationFailure(spec, 'staging');
    expect(failure).toBeDefined();
    expect(failure?.message).toContain('gcp-gpu');
    expect(failure?.hint).toContain('hypervibe plugin add @hypervibe/plugin-gcp-gpu');

    // 2. Direct OpenTofu config generation refuses to silently strip the GPU.
    const engineInput = buildEngineInput(spec, 'staging', {
      gcpProjectId: 'demo-project',
      region: 'us-central1',
      runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      resourceNameFor: (s) => `staging-${s}`,
    });
    expect(() => buildCloudRunConfiguration(engineInput)).toThrow('hypervibe plugin add @hypervibe/plugin-gcp-gpu');

    // 3. Cost estimation never claims $0 compute when an extension plugin is missing.
    const costs = estimateMonthlyCost(spec.environments.staging!, 'staging');
    expect(costs.some((line) => line.estimate.includes('@hypervibe/plugin-gcp-gpu'))).toBe(true);
    expect(costs.some((line) => line.item.includes('scale to zero'))).toBe(false);

    // 4. hv_spec write rejects introducing an uninstalled extension, and hv_spec read refuses stored specs with a missing plugin.
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);
    const writeRes = await registry.execute('hv_spec', {
      project: 'papercut-gpu',
      spec: {
        project: 'papercut-gpu',
        environments: spec.environments,
      },
    });
    expect(writeRes.ok).toBe(false);
    expect(writeRes.error?.code).toBe('VALIDATION');
    expect(writeRes.hint).toContain('hypervibe plugin add @hypervibe/plugin-gcp-gpu');

    // Simulate a repo/DB spec written on another machine that had @hypervibe/plugin-gcp-gpu installed.
    await installGpuPlugin();
    const savedRes = await registry.execute('hv_spec', {
      project: 'papercut-gpu',
      spec: {
        project: 'papercut-gpu',
        environments: spec.environments,
      },
    });
    expect(savedRes.ok, JSON.stringify(savedRes)).toBe(true);

    // On a machine without the plugin, hv_spec read fails closed with UNSUPPORTED and install hint.
    unregisterPlugin('@hypervibe/plugin-gcp-gpu');
    const readBlocked = await registry.execute('hv_spec', { project: 'papercut-gpu' });
    expect(readBlocked.ok).toBe(false);
    expect(readBlocked.error?.code).toBe('UNSUPPORTED');
    expect(readBlocked.hint).toContain('hypervibe plugin add @hypervibe/plugin-gcp-gpu');
  });

  it('enforces Cloud Run L4 region, workloadKind, joint CPU/memory limits, and private invoker hygiene', async () => {
    await installGpuPlugin();

    // Valid shapes: 4 vCPU + 16Gi, 6 vCPU + 24Gi, 8 vCPU + 32Gi.
    expect(firstProviderSpecValidationFailure(gpuSpec({ cpu: '4', memory: '16Gi' }), 'staging')).toBeUndefined();
    expect(firstProviderSpecValidationFailure(gpuSpec({ cpu: '6', memory: '24Gi' }), 'staging')).toBeUndefined();
    expect(firstProviderSpecValidationFailure(gpuSpec({ cpu: '8', memory: '32Gi' }), 'staging')).toBeUndefined();

    // Astra finding #6: 4 vCPU + 32Gi violates Cloud Run's joint CPU/memory ceiling.
    const badJoint = firstProviderSpecValidationFailure(gpuSpec({ cpu: '4', memory: '32Gi' }), 'staging');
    expect(badJoint?.message).toContain('4 vCPU supports at most 16Gi');

    // Too few vCPUs or too little memory.
    expect(firstProviderSpecValidationFailure(gpuSpec({ cpu: '2', memory: '16Gi' }), 'staging')?.message).toContain('4, 6, or 8 vCPU');
    expect(firstProviderSpecValidationFailure(gpuSpec({ cpu: '4', memory: '8Gi' }), 'staging')?.message).toContain('between 16Gi and 16Gi');

    // Unsupported region (us-west1 has no Cloud Run L4 GPUs).
    expect(firstProviderSpecValidationFailure(gpuSpec({ region: 'us-west1' }), 'staging')?.message).toContain('does not support Cloud Run NVIDIA L4');

    // Non-web workloads rejected.
    expect(firstProviderSpecValidationFailure(gpuSpec({ workloadKind: 'worker', minInstances: 1 }), 'staging')?.message).toContain('applies only to web services');

    // Broad IAM principals rejected.
    expect(firstProviderSpecValidationFailure(gpuSpec({
      gpuConfig: { accelerator: 'nvidia-l4', invokers: ['allUsers'] },
    }), 'staging')?.message).toContain('specific IAM principal');
    expect(firstProviderSpecValidationFailure(gpuSpec({
      gpuConfig: { accelerator: 'nvidia-l4', invokers: ['allAuthenticatedUsers'] },
    }), 'staging')?.message).toContain('specific IAM principal');

    // Private invokers require public: false.
    expect(firstProviderSpecValidationFailure(gpuSpec({ public: true }), 'staging')?.message).toContain('require public: false');
  });

  it('generates typed Cloud Run L4 OpenTofu config, tracks GPU cost attributes, and maps retired invoker deletions cleanly', async () => {
    await installGpuPlugin();
    const spec = gpuSpec({
      cpu: '8',
      memory: '32Gi',
      minInstances: 0,
      maxInstances: 4,
      concurrency: 1,
      gpuConfig: {
        accelerator: 'nvidia-l4',
        count: 1,
        zonalRedundancyDisabled: true,
        timeoutSeconds: 900,
        invokers: ['serviceAccount:marqr-runtime@demo-project.iam.gserviceaccount.com'],
      },
    });
    const input = buildEngineInput(spec, 'staging', {
      gcpProjectId: 'demo-project',
      region: 'us-central1',
      runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      resourceNameFor: (s) => `staging-${s}`,
    });
    const config = buildCloudRunConfiguration(input);
    const cloudrun = config.files['cloudrun.tf.json'] as {
      resource: {
        google_cloud_run_v2_service: Record<string, Record<string, unknown>>;
        google_cloud_run_v2_service_iam_member: Record<string, Record<string, unknown>>;
      };
    };

    const svc = cloudrun.resource.google_cloud_run_v2_service.worker!;
    const template = (svc.template as Array<Record<string, unknown>>)[0]!;
    expect(template.node_selector).toEqual([{ accelerator: 'nvidia-l4' }]);
    expect(template.gpu_zonal_redundancy_disabled).toBe(true);
    expect(template.timeout).toBe('900s');
    expect(template.max_instance_request_concurrency).toBe(1);

    const container = (template.containers as Array<Record<string, unknown>>)[0]!;
    expect(container.resources).toEqual([{
      limits: { cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '1' },
      cpu_idle: false,
    }]);
    expect(container.startup_probe).toEqual([{
      http_get: [{ path: '/health' }],
      initial_delay_seconds: 10,
      period_seconds: 5,
      timeout_seconds: 5,
      failure_threshold: 24,
    }]);

    // Private invoker IAM member created (no allUsers) and mapped with requiresConfirm.
    const iamEntries = Object.entries(cloudrun.resource.google_cloud_run_v2_service_iam_member);
    expect(iamEntries).toHaveLength(1);
    const [iamKey, iamBody] = iamEntries[0]!;
    expect(iamKey).toMatch(/^worker_ext_gcp_gpu_[a-f0-9]{12}$/);
    expect(iamBody).toEqual({
      project: 'demo-project',
      location: 'us-central1',
      name: '${google_cloud_run_v2_service.worker.name}',
      role: 'roles/run.invoker',
      member: 'serviceAccount:marqr-runtime@demo-project.iam.gserviceaccount.com',
    });
    expect(config.resources[`google_cloud_run_v2_service_iam_member.${iamKey}`]).toMatchObject({
      kind: 'service',
      requiresConfirm: true,
    });
    expect(config.resources['google_cloud_run_v2_service.worker']?.costAttributes).toEqual(
      expect.arrayContaining([
        'template.*.node_selector.*.accelerator',
        'template.*.containers.*.resources.*.limits.nvidia.com/gpu',
        'template.*.gpu_zonal_redundancy_disabled',
      ])
    );

    // Removing the invoker from the spec later must produce a reviewable delete with requiresConfirm: true (zero unmanagedDeletes).
    const withoutInvokerSpec = gpuSpec({
      gpuConfig: { accelerator: 'nvidia-l4', count: 1, zonalRedundancyDisabled: true, timeoutSeconds: 900 },
    });
    const nextConfig = buildCloudRunConfiguration(buildEngineInput(withoutInvokerSpec, 'staging', {
      gcpProjectId: 'demo-project',
      region: 'us-central1',
      runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      resourceNameFor: (s) => `staging-${s}`,
    }));
    const deletePlan = parseEnginePlan(JSON.stringify({
      resource_changes: [{
        address: `google_cloud_run_v2_service_iam_member.${iamKey}`,
        type: 'google_cloud_run_v2_service_iam_member',
        mode: 'managed',
        change: { actions: ['delete'], before: iamBody, after: null },
      }],
    }));
    const translated = translateEnginePlan({
      provider: 'gcp',
      parsed: deletePlan,
      environmentState: true,
      configuration: nextConfig,
      segment: TEST_SEGMENT,
    });
    expect(translated.blockers).toEqual([]);
    expect(translated.unmanagedDeletes).toEqual([]);
    expect(translated.actions).toHaveLength(1);
    expect(translated.actions[0]).toMatchObject({ type: 'destroy', requiresConfirm: true });
  });

  it('models scale-to-zero and warm L4 GPU monthly costs accurately', async () => {
    await installGpuPlugin();

    const zeroCosts = estimateMonthlyCost(gpuSpec({ minInstances: 0, cpu: '4', memory: '16Gi' }).environments.staging!, 'staging');
    const zeroGpuLine = zeroCosts.find((line) => line.item.includes('nvidia-l4'));
    expect(zeroGpuLine).toBeDefined();
    expect(zeroGpuLine?.fixedMonthlyUsd).toBe(0);
    expect(zeroGpuLine?.estimate).toContain('$0.84/hr');

    const warmCosts = estimateMonthlyCost(gpuSpec({ minInstances: 1, cpu: '8', memory: '32Gi' }).environments.staging!, 'staging');
    const warmGpuLine = warmCosts.find((line) => line.item.includes('nvidia-l4'));
    expect(warmGpuLine).toBeDefined();
    expect(warmGpuLine?.fixedMonthlyUsd).toBeGreaterThanOrEqual(1000);
  });

  it('enforces strict OIDC-authenticated health checks on private Cloud Run services in CI release script and workflow', async () => {
    await installGpuPlugin();
    const releaseIdentity = 'hypervibe-release@demo-project.iam.gserviceaccount.com';
    const spec = gpuSpec({
      public: false,
      healthCheckPath: '/health',
      gpuConfig: {
        accelerator: 'nvidia-l4',
        invokers: [
          'serviceAccount:marqr-runtime@demo-project.iam.gserviceaccount.com',
          `serviceAccount:${releaseIdentity}`,
        ],
      },
    });
    const targets = ciReleaseTargets(
      spec.environments.staging!,
      { worker: { serviceId: 'staging-worker' } },
      { region: 'us-central1', gcpProjectId: 'demo-project', environmentName: 'staging', releaseIdentity }
    );
    expect(targets[0]).toMatchObject({
      name: 'worker',
      healthPath: '/health',
      strictHealth: true,
      authHealthIdentity: releaseIdentity,
    });
    const workflow = renderReleaseWorkflow({
      environmentName: 'staging',
      production: false,
      branch: 'main',
      gcpProjectId: 'demo-project',
      region: 'us-central1',
      provider: 'projects/123/locations/global/workloadIdentityPools/hypervibe-github/providers/github',
      releaseIdentity,
      services: targets,
    });
    expect(workflow).toContain(`HYPERVIBE_HEALTH_AUTH_SA: ${releaseIdentity}`);
    expect(workflow).toContain("HYPERVIBE_HEALTH_STRICT: '1'");

    // Execute RELEASE_SCRIPT with HYPERVIBE_HEALTH_AUTH_SA: verify OIDC token mint + strict < 400 checks.
    const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>;
    const runPrivateRelease = async (healthStatus: number, idTokenStatus = 200) => {
      const seenAuthHeaders: string[] = [];
      const seenAudiences: string[] = [];
      const service = {
        etag: 'e',
        uri: 'https://private-gpu.a.run.app',
        latestReadyRevision: 'r2',
        latestCreatedRevision: 'r2',
        template: { containers: [{ image: 'old' }] },
      };
      const fetchStub = async (url: string | URL, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
        const str = String(url);
        if (str.includes(':generateIdToken')) {
          seenAudiences.push(JSON.parse(init.body!).audience);
          return idTokenStatus === 200
            ? Response.json({ token: 'synthetic-oidc-jwt' })
            : new Response('denied', { status: idTokenStatus });
        }
        if (str === 'https://private-gpu.a.run.app/health') {
          seenAuthHeaders.push(init.headers?.Authorization ?? '');
          return new Response('ok', { status: healthStatus });
        }
        if (init.method === 'PATCH') {
          service.template.containers[0]!.image = JSON.parse(init.body!).template.containers[0].image;
          return Response.json({ done: true });
        }
        return Response.json(service);
      };
      const processStub = {
        argv: ['node', 'release.mjs', 'staging-worker', 'img@sha256:1', '/health', 'services', '-'],
        env: {
          GCP_TOKEN: 'access-tok',
          GCP_PROJECT: 'demo-project',
          GCP_REGION: 'us-central1',
          HYPERVIBE_HEALTH_AUTH_SA: releaseIdentity,
          HYPERVIBE_HEALTH_FEDERATED_TOKEN: 'federated',
        },
        exit: () => undefined,
      };
      await new AsyncFunction('process', 'fetch', 'console', RELEASE_SCRIPT)(processStub, fetchStub, { log: () => undefined });
      return { seenAuthHeaders, seenAudiences };
    };

    const ok = await runPrivateRelease(200);
    expect(ok.seenAudiences).toEqual(['https://private-gpu.a.run.app']);
    expect(ok.seenAuthHeaders).toEqual(['Bearer synthetic-oidc-jwt']);

    // Astra finding #7: 401/403/404 and token-mint failure MUST fail loudly (never treated as healthy).
    await expect(runPrivateRelease(401)).rejects.toThrow('/health returned HTTP 401');
    await expect(runPrivateRelease(403)).rejects.toThrow('/health returned HTTP 403');
    await expect(runPrivateRelease(404)).rejects.toThrow('/health returned HTTP 404');
    await expect(runPrivateRelease(200, 403)).rejects.toThrow('Could not mint OIDC identity token');

    // IAP-protected private services reject Cloud Run service-audience OIDC tokens (HTTP 401)
    // but a declared health path must still fail on an HTTP error.
    const iapSpec = projectSpecSchema.parse({
      version: 1,
      project: 'iap-ci-test',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'demo-project', region: 'us-central1' },
          services: {
            web: {
              workloadKind: 'web',
              public: false,
              gcpIap: true,
              healthCheckPath: '/api/health',
              extensions: spec.environments.staging!.services.worker!.extensions,
            },
          },
        },
      },
    });
    const iapTargets = ciReleaseTargets(
      iapSpec.environments.staging!,
      { web: { serviceId: 'staging-web' } },
      { region: 'us-central1', gcpProjectId: 'demo-project', environmentName: 'staging', releaseIdentity }
    );
    expect(iapTargets[0]).toMatchObject({ name: 'web', healthPath: '/api/health' });
    expect(iapTargets[0]?.authHealthIdentity).toBeUndefined();
    expect(iapTargets[0]?.strictHealth).toBe(true);
  });

  it('mints Google OIDC identity tokens for private Cloud Run health checks on CloudRunAdapter and fails loudly on denial', async () => {
    const adapter = new CloudRunAdapter();
    await adapter.connectProjectOperator(
      'demo-project',
      'us-central1',
      'deploy@demo-project.iam.gserviceaccount.com',
      'runtime@demo-project.iam.gserviceaccount.com',
      async () => ({ token: 'operator-access-token', expiresAt: Date.now() + 60_000 }),
    );

    const requests: Array<{ url: string; auth: string | null; body: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? '');
      requests.push({ url, auth: headers.get('Authorization'), body });
      if (url.includes(':generateIdToken')) {
        if (body.includes('fail.a.run.app')) return new Response('forbidden', { status: 403 });
        return Response.json({ token: 'minted-operator-oidc-jwt' });
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ id_token: 'minted-sa-oidc-jwt' });
      }
      return new Response('not found', { status: 404 });
    });

    try {
      const opToken = await adapter.engineIdToken('https://private-gpu.a.run.app');
      expect(opToken).toBe('minted-operator-oidc-jwt');
      expect(requests[0]?.url).toContain('/serviceAccounts/deploy%40demo-project.iam.gserviceaccount.com:generateIdToken');
      expect(requests[0]?.auth).toBe('Bearer operator-access-token');
      expect(JSON.parse(requests[0]!.body)).toEqual({
        audience: 'https://private-gpu.a.run.app',
        includeEmail: true,
      });

      await expect(adapter.engineIdToken('https://fail.a.run.app')).rejects.toThrow('could not mint OIDC identity token');

      // Service-account private-key path: RS256 JWT exchange with target_audience.
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const saAdapter = new CloudRunAdapter();
      await saAdapter.connect({
        projectId: 'demo-project',
        region: 'us-central1',
        credentials: JSON.stringify({
          type: 'service_account',
          client_email: 'deploy@demo-project.iam.gserviceaccount.com',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        }),
      });
      const saToken = await saAdapter.engineIdToken('https://private-gpu.a.run.app');
      expect(saToken).toBe('minted-sa-oidc-jwt');
      const tokenReq = requests.find((r) => r.url === 'https://oauth2.googleapis.com/token');
      expect(tokenReq?.body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');
      const assertion = new URLSearchParams(tokenReq!.body).get('assertion')!;
      const payload = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString('utf8')) as { target_audience?: string };
      expect(payload.target_audience).toBe('https://private-gpu.a.run.app');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
