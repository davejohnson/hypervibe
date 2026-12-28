import { z } from 'zod';
import type { EngineConfiguration } from '../../../domain/ports/infrastructure-engine.port.js';
import { serviceSpecSchema, type ServiceSpec } from '../../../domain/spec/spec.schema.js';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { cloudRunGet } from './gcp-cloud-run.client.js';
import { workerPoolEvidence } from './gcp-workload-owner.js';
import { iapAccessKey, iapServiceName, observeBrowserPolicy, type Target } from './google-private-browser.js';

const role = 'roles/iap.httpsResourceAccessor';
const permission = 'google_iap_web_cloud_run_service_iam_member';
const workerBinding = z.object({
  workerPoolName: z.string().regex(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/), resourceUid: z.string().min(1),
  environmentLabel: z.string().min(1), releaseIdentityUnknown: z.literal(false).optional(),
});
// Deleting google_iap_settings clears the service settings. Never adopt or reset unrelated fields.
const settings = z.object({
  name: z.string().optional(),
  accessSettings: z.object({
    oauthSettings: z.object({ programmaticClients: z.array(z.string()).optional() }).strict().optional(),
  }).strict().optional(),
}).strict();

export function clientGrantId(region: string, serviceId: string) {
  return 'clients_' + iapAccessKey(region, serviceId);
}

const scope = z.object({
  webUid: z.string().min(1), pool: workerBinding, runtime: z.string(),
  gcpIapClients: serviceSpecSchema.shape.gcpIapClients.unwrap(), healthCheckPath: z.string().regex(/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/),
}).strict();
const retained = z.object({ clientScope: scope });

export function retainsClientTarget(config: EngineConfiguration, web: ServiceSpec | undefined, binding: unknown, webUid: unknown) {
  const worker = workerBinding.safeParse(binding);
  const saved = retained.safeParse(config);
  if (!worker.success || !saved.success || !web?.gcpIap || !web.gcpIapClients) return false;
  const original = saved.data.clientScope;
  return original.webUid === webUid && original.healthCheckPath === web.healthCheckPath
    && canonicalJsonSha256(original.pool) === canonicalJsonSha256(worker.data)
    && canonicalJsonSha256(original.gcpIapClients) === canonicalJsonSha256(web.gcpIapClients);
}

export function savedPrivateClients(target: Target, number: string, config?: EngineConfiguration) {
  const saved = retained.safeParse(config);
  if (!saved.success || saved.data.clientScope.webUid !== target.binding.resourceUid) {
    throw new Error('No client access was saved for this exact web service.');
  }
  const original = saved.data.clientScope;
  return privateClients(target, number, original, original.pool, original.runtime);
}

export function privateClients(target: Target, number: string, web: Pick<ServiceSpec, 'healthCheckPath' | 'gcpIapClients'>, binding: unknown, runtime?: string) {
  const { projectId, region, binding: { serviceId } } = target;
  const pool = workerBinding.parse(binding);
  const clients = web.gcpIapClients;
  if (!clients || !clients.clientId.startsWith(number + '-') || !web.healthCheckPath
      || pool.environmentLabel !== target.binding.environmentLabel
      || !runtime || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@/.test(runtime) || runtime.slice(runtime.indexOf('@')) !== '@' + projectId + '.iam.gserviceaccount.com') {
    throw new Error('Select a desktop client from this Google project and a deployed worker using its runtime account.');
  }
  const { clientId, worker: workerName } = clients;
  const id = clientGrantId(region, serviceId);
  const clientScope = scope.parse({ webUid: target.binding.resourceUid, gcpIapClients: clients,
    healthCheckPath: web.healthCheckPath, pool, runtime });
  const key = 'iap_clients_' + canonicalJsonSha256({ clientScope, region, serviceId }).slice(0, 24);
  const name = iapServiceName(target, number);
  const member = 'serviceAccount:' + runtime;
  const condition = { title: 'HypervibeHealthCheck', expression: 'request.path == "' + web.healthCheckPath + '"' };
  const labels = {
    ['google_iap_settings.' + key]: 'Google client ' + clientId + ' on ' + serviceId + ' in ' + region,
    [permission + '.' + key]: 'Health check at ' + web.healthCheckPath + ' on ' + serviceId + ' in ' + region + ' for ' + runtime,
  };
  const configuration: EngineConfiguration & { clientScope: z.infer<typeof scope> } = {
    clientScope,
    files: {
      'provider.tf.json': { provider: { google: [{ project: projectId }], 'google-beta': [{ project: projectId }] } },
      'project-setup.tf.json': { resource: {
        google_iap_settings: { [key]: { name, access_settings: [{ oauth_settings: [{ programmatic_clients: [clients.clientId] }] }] } },
        [permission]: { [key]: { project: projectId, location: region, cloud_run_service_name: serviceId, role, member, condition: [condition] } },
      } },
    },
    resources: Object.fromEntries(Object.entries(labels).map(([address, label]) =>
      [address, { actionId: 'project-setup:' + address, kind: 'project', name: label, requiresConfirm: true }])),
  };
  async function observe(token: string, adding: boolean) {
    const grants = await observeBrowserPolicy(token, target, number, adding ? 'grant' : 'revoke');
    if (adding) {
      const worker = await cloudRunGet(token, projectId, region, pool.workerPoolName, 'workerPools');
      const fullName = 'projects/' + projectId + '/locations/' + region + '/workerPools/' + pool.workerPoolName;
      if (worker.state !== 'present' || workerPoolEvidence(pool, worker.value, fullName, workerName).status !== 'deployed'
          || worker.value.template?.serviceAccount !== runtime) {
        throw new Error('Google could not confirm the deployed worker and its runtime account.');
      }
    }
    const response = await fetch('https://iap.googleapis.com/v1/' + name + ':iapSettings', {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error('Google could not verify the service’s sign-in settings.');
    const parsed = settings.safeParse(await response.json());
    if (!parsed.success || (parsed.data.name && parsed.data.name !== name && parsed.data.name !== name + '/iapSettings')) {
      throw new Error('Review the existing Google sign-in settings. Hypervibe cannot safely replace them.');
    }
    const ids = parsed.data.accessSettings?.oauthSettings?.programmaticClients ?? [];
    const current = grants.filter(g => g.role === role && g.members.includes(member));
    if (ids.length > 1 || (ids.length && ids[0] !== clientId) || current.length > 1
        || current.some(g => !g.condition || canonicalJsonSha256(g.condition) !== canonicalJsonSha256(condition))) {
      throw new Error('Google reports a different client or worker permission. Keep the existing settings in place.');
    }
    return { client: ids.length === 1, worker: current.length === 1 };
  }
  return { id, configuration, observe, runtime, path: web.healthCheckPath, clientId: clients.clientId };
}
