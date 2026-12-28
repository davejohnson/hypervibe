import { createHash } from 'node:crypto';
import type {
  HypervibePlugin,
  HypervibePluginSdk,
  HypervibePluginServiceExtension,
  PluginGcpCloudRunServicePatch,
  PluginServiceExtensionValidationIssue,
} from '@hypervibe/hypervibe/plugin';

export const GCP_L4_GPU_REGIONS = [
  'us-central1',
  'europe-west1',
  'europe-west4',
  'asia-southeast1',
  'asia-south1',
] as const;

export const GCP_L4_ALLOWED_VCPUS = [4, 6, 8] as const;

const SPECIFIC_INVOKER_PRINCIPAL = /^(?:serviceAccount|user|group):[^\s]+@[^\s]+\.[^\s]+$/;

// Approximate us-central1 NVIDIA L4 on-demand hourly rate ($0.84/hr -> ~$613/mo continuous).
const L4_HOURLY_USD = 0.84;
const L4_MONTHLY_CONTINUOUS_USD = Math.round(L4_HOURLY_USD * 730);

export interface GcpGpuStartupProbeConfig {
  initialDelaySeconds: number;
  periodSeconds: number;
  timeoutSeconds: number;
  failureThreshold: number;
}

export interface GcpGpuExtensionConfig {
  accelerator: 'nvidia-l4';
  count: 1;
  zonalRedundancyDisabled: boolean;
  timeoutSeconds: number;
  startupProbe?: GcpGpuStartupProbeConfig;
  invokers?: string[];
}

export function createGcpGpuConfigSchema(z: HypervibePluginSdk['z']) {
  return z.object({
    accelerator: z.literal('nvidia-l4'),
    count: z.literal(1).default(1),
    zonalRedundancyDisabled: z.boolean().default(true),
    timeoutSeconds: z.number().int().min(1).max(3600).default(900),
    startupProbe: z.object({
      initialDelaySeconds: z.number().int().min(0).max(240).default(10),
      periodSeconds: z.number().int().min(1).max(240).default(5),
      timeoutSeconds: z.number().int().min(1).max(240).default(5),
      failureThreshold: z.number().int().min(1).max(60).default(24),
    }).strict().optional(),
    invokers: z.array(
      z.string().regex(
        SPECIFIC_INVOKER_PRINCIPAL,
        'Each invoker must be a specific IAM principal such as "serviceAccount:app@project.iam.gserviceaccount.com" (never allUsers or allAuthenticatedUsers).'
      )
    ).refine(
      (members) => new Set(members).size === members.length,
      'Each invoker principal may be listed only once.'
    ).optional(),
  }).strict();
}

function parseMemoryGi(memory: string | undefined): number | null {
  if (!memory) return null;
  const gi = /^([1-9]\d*)Gi$/.exec(memory);
  if (gi) return Number(gi[1]);
  const mi = /^([1-9]\d*)Mi$/.exec(memory);
  if (mi) return Number(mi[1]) / 1024;
  return null;
}

function invokerKeyForMember(member: string): string {
  return createHash('sha256').update(member).digest('hex').slice(0, 12);
}

export function createGcpGpuPlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin } = sdk;
  const configSchema = createGcpGpuConfigSchema(z);

  const gcpGpuExtension: HypervibePluginServiceExtension = {
    name: 'gcp-gpu',
    description: 'Attach an NVIDIA L4 GPU to a Google Cloud Run v2 web service through Hypervibe OpenTofu.',
    packageName: '@hypervibe/plugin-gcp-gpu',
    hostingProviders: ['cloudrun'],
    configSchema,
    validateService: ({ environmentName, environmentSpec, serviceName, serviceSpec, config }) => {
      const cfg = config as GcpGpuExtensionConfig;
      const issues: PluginServiceExtensionValidationIssue[] = [];
      const kind = serviceSpec.workloadKind ?? 'web';
      if (kind !== 'web') {
        issues.push({
          message: `Cloud Run GPU extension "gcp-gpu" on service "${serviceName}" in environment "${environmentName}" applies only to web services (got workloadKind "${kind}").`,
          hint: 'Set workloadKind to "web" (with public: false for private internal GPU endpoints).',
        });
      }

      const region = environmentSpec.hosting.region ?? 'us-central1';
      if (!(GCP_L4_GPU_REGIONS as readonly string[]).includes(region)) {
        issues.push({
          message: `Region "${region}" in environment "${environmentName}" does not support Cloud Run NVIDIA L4 GPUs for service "${serviceName}".`,
          hint: `Choose one of the supported Cloud Run L4 regions: ${GCP_L4_GPU_REGIONS.join(', ')}.`,
        });
      }

      const cpuNum = serviceSpec.cpu ? Number(serviceSpec.cpu) : NaN;
      if (!Number.isInteger(cpuNum) || !(GCP_L4_ALLOWED_VCPUS as readonly number[]).includes(cpuNum)) {
        issues.push({
          message: `Cloud Run NVIDIA L4 GPU on service "${serviceName}" requires explicit cpu of 4, 6, or 8 vCPU (got ${serviceSpec.cpu ?? 'default 1'}).`,
          hint: 'Set cpu to "4" (up to 16Gi memory), "6" (up to 24Gi), or "8" (up to 32Gi).',
        });
      }

      const memoryGi = parseMemoryGi(serviceSpec.memory);
      const maxMemoryGi = (GCP_L4_ALLOWED_VCPUS as readonly number[]).includes(cpuNum) ? cpuNum * 4 : 32;
      if (memoryGi === null || memoryGi < 16 || memoryGi > maxMemoryGi) {
        issues.push({
          message: memoryGi !== null && memoryGi > maxMemoryGi && (GCP_L4_ALLOWED_VCPUS as readonly number[]).includes(cpuNum)
            ? `Cloud Run NVIDIA L4 GPU with ${cpuNum} vCPU supports at most ${maxMemoryGi}Gi memory on service "${serviceName}" (got ${serviceSpec.memory}).`
            : `Cloud Run NVIDIA L4 GPU on service "${serviceName}" requires memory between 16Gi and ${maxMemoryGi}Gi (got ${serviceSpec.memory ?? 'default 512Mi'}).`,
          hint: memoryGi !== null && memoryGi > 16
            ? 'Use cpu "8" with memory "32Gi" (or cpu "6" with "24Gi"), or reduce memory to "16Gi" with 4 vCPU.'
            : 'Set memory to "16Gi" (with 4+ vCPU) or "32Gi" (with 8 vCPU).',
        });
      }

      if (cfg.invokers?.length && serviceSpec.public !== false) {
        issues.push({
          path: 'invokers',
          message: `Private GPU invokers on service "${serviceName}" require public: false so the GPU endpoint is not exposed to allUsers.`,
          hint: `Set environments.${environmentName}.services.${serviceName}.public to false.`,
        });
      }

      return issues;
    },

    gcpCloudRun: (ctx): PluginGcpCloudRunServicePatch => {
      const cfg = ctx.config as GcpGpuExtensionConfig;
      const probe = cfg.startupProbe ?? {
        initialDelaySeconds: 10,
        periodSeconds: 5,
        timeoutSeconds: 5,
        failureThreshold: 24,
      };
      const invokerMembers = [...(cfg.invokers ?? [])].sort().map((member) => ({
        key: invokerKeyForMember(member),
        member,
        displayName: `Private GPU invoker for ${ctx.logicalName} (${member})`,
      }));
      return {
        template: {
          node_selector: [{ accelerator: cfg.accelerator }],
          gpu_zonal_redundancy_disabled: cfg.zonalRedundancyDisabled,
          timeout: `${cfg.timeoutSeconds}s`,
        },
        container: {
          resourceLimits: { 'nvidia.com/gpu': String(cfg.count) },
          // Cloud Run requires CPU to remain allocated (cpu_idle = false) when a GPU is attached.
          cpuIdle: false,
          startupProbe: probe,
        },
        ...(invokerMembers.length ? { invokerMembers } : {}),
        costAttributes: [
          'template.*.node_selector.*.accelerator',
          'template.*.containers.*.resources.*.limits.nvidia.com/gpu',
          'template.*.gpu_zonal_redundancy_disabled',
        ],
      };
    },

    estimateMonthlyCost: ({ serviceName, serviceSpec, config }) => {
      const cfg = config as GcpGpuExtensionConfig;
      const cpu = Number(serviceSpec.cpu ?? '4');
      const memory = serviceSpec.memory ?? '16Gi';
      const memoryGi = parseMemoryGi(memory) ?? 16;
      const warmCount = Math.max(serviceSpec.minInstances ?? 0, serviceSpec.alwaysOn ? 1 : 0);

      if (warmCount > 0) {
        const perInstanceMonthly = Math.round((L4_MONTHLY_CONTINUOUS_USD + 45 * cpu + 5 * memoryGi) / 10) * 10;
        const fixedMonthlyUsd = perInstanceMonthly * warmCount;
        return {
          replacesDefaultCompute: true,
          lines: [{
            item: `GPU service ${serviceName} (${cfg.count}x ${cfg.accelerator}, min ${warmCount} warm instance${warmCount === 1 ? '' : 's'}, ${cpu} vCPU, ${memory})`,
            estimate: `about $${fixedMonthlyUsd} per month continuously for ${warmCount} warm GPU instance${warmCount === 1 ? '' : 's'} (roughly $${L4_HOURLY_USD.toFixed(2)}/hr per L4 plus vCPU and memory)`,
            fixedMonthlyUsd,
          }],
        };
      }

      return {
        replacesDefaultCompute: true,
        lines: [{
          item: `GPU service ${serviceName} (${cfg.count}x ${cfg.accelerator}, scales to zero, ${cpu} vCPU, ${memory})`,
          estimate: `$0 fixed compute at zero instances; active GPU time is roughly $${L4_HOURLY_USD.toFixed(2)}/hr per L4 plus vCPU and memory while processing`,
          fixedMonthlyUsd: 0,
        }],
      };
    },
  };

  return definePlugin({
    apiVersion: 2,
    name: '@hypervibe/plugin-gcp-gpu',
    version: '0.1.0',
    description: 'Declarative NVIDIA L4 GPU support for Google Cloud Run services managed through Hypervibe OpenTofu.',
    serviceExtensions: [gcpGpuExtension],
    skill: [
      'Use `@hypervibe/plugin-gcp-gpu` to attach an NVIDIA L4 GPU to a Google Cloud Run web service:',
      '1. Declare `extensions: { "gcp-gpu": { accelerator: "nvidia-l4", count: 1, zonalRedundancyDisabled: true, timeoutSeconds: 900, invokers: ["serviceAccount:<caller>@<project>.iam.gserviceaccount.com"] } }` on a `cloudrun` `web` service.',
      '2. Pair GPU sizing with valid Cloud Run CPU/memory limits: `cpu: "4"` with `memory: "16Gi"`, `cpu: "6"` with up to `"24Gi"`, or `cpu: "8"` with `"32Gi"` in an L4-capable region (`us-central1`, `europe-west1`, `europe-west4`, `asia-southeast1`, `asia-south1`).',
      '3. Keep GPU services private (`public: false`) and list explicit `serviceAccount:` principals under `invokers` rather than exposing `allUsers`.',
    ].join('\n'),
  });
}

export default createGcpGpuPlugin;
