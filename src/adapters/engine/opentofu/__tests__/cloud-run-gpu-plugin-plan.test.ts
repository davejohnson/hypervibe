import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import {
  buildCloudRunConfiguration,
  gcpEngineBackend,
  type GcpCloudRunEngineInput,
} from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { parseEnginePlan, translateEnginePlan } from '../plan-mapping.js';
import { ensureEngineBinary } from '../install.js';
import { runTofu } from '../runner.js';
import { materializeWorkingDirectory } from '../workspace.js';
import { installPlugin, resetPlugins } from '../../../../plugin/index.js';

const projectId = 'synthetic-gpu-project';
const region = 'us-central1';
const image = `us-central1-docker.pkg.dev/${projectId}/hypervibe/staging-gpu@sha256:${'b'.repeat(64)}`;
const runtimeEmail = `runtime@${projectId}.iam.gserviceaccount.com`;
const callerEmail = `marqr-api@${projectId}.iam.gserviceaccount.com`;
const serviceName = 'staging-papercut';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cloud-run-gpu-plugin-'));
const server = http.createServer((request, response) => {
  const pathname = new URL(request.url!, 'http://localhost').pathname;
  if (request.method === 'GET' && pathname.includes('/services/')) {
    // 404 simulates initial creation planning against the pinned hashicorp/google 8.9.0 schema.
    response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      error: { code: 404, message: 'Not found', status: 'NOT_FOUND' },
    }));
    return;
  }
  response.writeHead(404).end();
});

afterAll(() => {
  resetPlugins();
  server.close();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('plans an @hypervibe/plugin-gcp-gpu Cloud Run L4 service and private invoker IAM against pinned OpenTofu and hashicorp/google', async () => {
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  resetPlugins();
  await installPlugin(path.resolve(process.cwd(), 'plugins/gcp-gpu'), { dataDir: directory });

  const installed = await ensureEngineBinary();
  if (!installed.ok) throw new Error(installed.error);

  const input: GcpCloudRunEngineInput = {
    projectId,
    region,
    runtimeServiceAccountEmail: runtimeEmail,
    services: [{
      logicalName: 'papercut',
      resourceName: serviceName,
      workload: 'web',
      public: false,
      initialImage: image,
      runtimeServiceAccountEmail: runtimeEmail,
      cpu: '8',
      memory: '32Gi',
      minInstances: 0,
      maxInstances: 4,
      concurrency: 1,
      healthCheckPath: '/health',
      extensions: {
        'gcp-gpu': {
          accelerator: 'nvidia-l4',
          count: 1,
          zonalRedundancyDisabled: true,
          timeoutSeconds: 900,
          invokers: [`serviceAccount:${callerEmail}`],
        },
      },
    }],
  };

  const configuration = buildCloudRunConfiguration(input);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const provider = configuration.files['provider.tf.json'] as { provider: { google: object[] } };
  Object.assign(provider.provider.google[0], {
    cloud_run_custom_endpoint: endpoint,
    cloud_run_v2_custom_endpoint: endpoint,
  });

  const work = materializeWorkingDirectory({
    parent: directory,
    requirements: gcpEngineBackend.providerRequirements,
    configuration,
  });

  const initEnv: Record<string, string> = {};
  for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) {
    if (process.env[key]) initEnv[key] = process.env[key];
  }
  const options = { binary: installed.binary, workingDirectory: work, redact: [], timeoutMs: 300_000 };
  const init = await runTofu({ kind: 'init' }, { ...options, env: initEnv });
  expect(init.exitCode, init.stderr || init.stdout).toBe(0);

  const env = {
    GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic',
    GCE_METADATA_HOST: '127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
  };
  const planFile = path.join(work, 'gpu.tfplan');
  const plan = await runTofu({ kind: 'plan', out: planFile }, { ...options, env });
  expect(plan.exitCode, plan.stderr || plan.stdout).toBe(2);

  const shown = await runTofu({ kind: 'show-plan', planFile }, { ...options, env });
  expect(shown.exitCode, shown.stderr).toBe(0);

  const parsed = parseEnginePlan(shown.stdout);
  expect(parsed.unsupported).toEqual([]);
  const translated = translateEnginePlan({
    provider: 'gcp',
    parsed,
    environmentState: true,
    configuration,
    segment: {
      id: 'gpu-seg-1',
      engine: 'opentofu',
      planDigest: 'gpu-plan-digest',
      configurationDigest: 'digest',
      engineVersion: '1.13.9',
      providerVersions: { google: '8.9.0' },
    },
  });
  expect(translated.blockers).toEqual([]);
  expect(translated.unmanagedDeletes).toEqual([]);

  const serviceAction = translated.actions.find((a) => a.id === 'service:papercut');
  expect(serviceAction).toMatchObject({ type: 'create', billable: true });

  const invokerAction = translated.actions.find((a) => a.id.startsWith('service-invoker:papercut:gcp-gpu:'));
  expect(invokerAction).toMatchObject({ type: 'create', requiresConfirm: true });

  // Verify the planned Cloud Run v2 resource carries the real pinned provider schema attributes.
  const rawPlan = JSON.parse(shown.stdout) as {
    resource_changes: Array<{ address: string; change: { after: Record<string, unknown> } }>;
  };
  const plannedSvc = rawPlan.resource_changes.find((r) => r.address === 'google_cloud_run_v2_service.papercut')!.change.after;
  const plannedTemplate = (plannedSvc.template as Array<Record<string, unknown>>)[0]!;
  expect(plannedTemplate.node_selector).toEqual([{ accelerator: 'nvidia-l4' }]);
  expect(plannedTemplate.gpu_zonal_redundancy_disabled).toBe(true);
  expect(plannedTemplate.timeout).toBe('900s');
  const plannedContainer = (plannedTemplate.containers as Array<Record<string, unknown>>)[0]!;
  expect(plannedContainer.resources).toMatchObject([{
    limits: { cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '1' },
    cpu_idle: false,
  }]);
}, 300_000);
