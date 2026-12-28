import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { EngineConfiguration } from '../../../domain/ports/infrastructure-engine.port.js';
import { cloudRunGet } from './gcp-cloud-run.client.js';
import { retainedGoogleWorkloadOwner } from './gcp-workload-owner.js';
import { buildGcpPreparationConfiguration } from './tofu/gcp-setup.backend.js';

const api = 'iap.googleapis.com';
const role = 'roles/iap.httpsResourceAccessor';
const resource = 'google_iap_web_cloud_run_service_iam_member';
const binding = z.object({
  serviceId: z.string().regex(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/), resourceUid: z.string().min(1),
  environmentLabel: z.string().min(1), releaseIdentityUnknown: z.literal(false).optional(),
});
const googleBrowserTarget = z.object({
  provider: z.literal('cloudrun'), projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  environmentId: z.string().regex(/^[a-z]+-[a-z0-9]+[0-9]$/), services: z.record(z.string(), z.unknown()),
});
export type Target = { projectId: string; region: string; service: string; binding: z.infer<typeof binding> };

export function browserTarget(value: unknown, projectId: string, region: string, service: string): Target {
  const target = googleBrowserTarget.parse(value);
  if (target.projectId !== projectId || target.environmentId !== region || !Object.hasOwn(target.services, service)) {
    throw new Error('The selected Google project, region or web service differs from the saved deployment.');
  }
  return { projectId, region, service, binding: binding.parse(target.services[service]) };
}

export function iapPreparation(projectId: string, deploy: string) {
  return buildGcpPreparationConfiguration({ gcpProjectId: projectId, deployServiceAccountEmail: deploy,
    enableApis: [api], grantRoles: [], runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
}

export function iapAccessKey(region: string, id: string) {
  return 'iap_' + createHash('sha256').update(region + '/' + id).digest('hex').slice(0, 24);
}

export function iapMembership(target: Target, email: string, remove: boolean) {
  const { projectId, region, binding: { serviceId } } = target;
  const key = iapAccessKey(region, serviceId);
  const address = resource + '.' + key;
  const configuration: EngineConfiguration = {
    files: {
      'provider.tf.json': { provider: { google: [{ project: projectId }], 'google-beta': [{ project: projectId }] } },
      ...(!remove && { 'project-setup.tf.json': { resource: { [resource]: { [key]: {
        project: projectId, location: region, cloud_run_service_name: serviceId, role, member: 'user:' + email,
      } } } } }),
    },
    resources: remove ? {} : { [address]: { actionId: 'project-setup:' + address, kind: 'project',
      name: 'Browser access for ' + email + ' to ' + serviceId + ' through Google sign-in' } },
  };
  return { id: key, configuration, address };
}

const policy = z.object({ etag: z.string().min(1), bindings: z.array(z.object({
  role: z.string(), members: z.array(z.string()), condition: z.unknown().optional(),
})).optional() });
async function readPolicy(token: string, url: string, iap: boolean) {
  const response = await fetch(url + ':getIamPolicy' + (iap ? '' : '?options.requestedPolicyVersion=3'), {
    ...(iap && { method: 'POST', body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) }),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Google could not verify browser permissions for the selected service.');
  return policy.parse(await response.json()).bindings ?? [];
}

export function iapServiceName(target: Target, number: string) {
  return 'projects/' + number + '/iap_web/cloud_run-' + target.region + '/services/' + target.binding.serviceId;
}

export async function observeBrowserPolicy(token: string, target: Target, number: string, mode: 'prepare' | 'grant' | 'revoke') {
  const { projectId, region, service, binding } = target;
  const name = 'projects/' + projectId + '/locations/' + region + '/services/' + binding.serviceId;
  const observed = await cloudRunGet(token, projectId, region, binding.serviceId);
  if (observed.state !== 'present' || !retainedGoogleWorkloadOwner(binding, observed.value, name, service)
    || observed.value.reconciling || observed.value.terminalCondition?.state !== 'CONDITION_SUCCEEDED') {
    throw new Error('Google did not confirm the original Cloud Run service and a ready revision.');
  }
  const publicMember = (member: string) => member === 'allUsers' || member === 'allAuthenticatedUsers';
  if (mode !== 'revoke') {
    const grants = await readPolicy(token, 'https://run.googleapis.com/v2/' + name, false);
    if (observed.value.invokerIamDisabled || grants.some(g => g.members.some(publicMember))) {
      throw new Error('Make the web service private before enabling Google browser access.');
    }
    if (mode === 'prepare') return [];
    if (observed.value.iapEnabled !== true || !grants.some(g => !g.condition && g.role === 'roles/run.invoker'
      && g.members.includes('serviceAccount:service-' + number + '@gcp-sa-iap.iam.gserviceaccount.com'))) {
      throw new Error('Apply the private web service plan and verify Google sign-in is enabled before granting access.');
    }
  }
  const url = 'https://iap.googleapis.com/v1/' + iapServiceName(target, number);
  const grants = await readPolicy(token, url, true);
  if (mode === 'grant' && grants.some(g => g.members.some(publicMember))) throw new Error('Google reports broad browser access. Review that policy first.');
  return grants;
}

export async function observeBrowserAccess(token: string, target: Target, number: string, email: string, mode: 'prepare' | 'grant' | 'revoke') {
  const grants = await observeBrowserPolicy(token, target, number, mode);
  return grants.some(g => g.role === role && !g.condition && g.members.includes('user:' + email));
}
