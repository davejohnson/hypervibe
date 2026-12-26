import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { GcpBootstrapClient } from './gcp-bootstrap.client.js';
import { allTrafficOnReadyRevision, cloudRunGet } from './gcp-cloud-run.client.js';
import { retainedGoogleWorkloadOwner } from './gcp-workload-owner.js';

const resource = z.string().regex(/^[a-z][a-z0-9-]*$/);
const identity = z.object({
  resourceUid: z.string().min(1), environmentLabel: z.string().optional(), releaseIdentityUnknown: z.boolean().optional(),
});
const workload = identity.extend({
  serviceId: resource.optional(), jobName: resource.optional(), workerPoolName: resource.optional(),
});
const deployment = z.object({
  provider: z.literal('cloudrun'), projectId: resource, environmentId: resource,
  engine: z.object({ kind: z.literal('opentofu'), releaseJob: resource.optional(), releaseJobIdentity: identity.optional() }),
  services: z.record(z.string(), workload),
});

/** An account name can be reused after deletion. Bind the Google subject of the account actually attached to the workload. */
export async function verifiedGoogleAiAccount(input: {
  projectId: string; region?: string; email: string; service: string; bindings: unknown; token: string;
  exclusive: boolean;
}) {
  const { projectId, service, token, email } = input;
  const bound = deployment.safeParse(input.bindings);
  if (!bound.success || !service || bound.data.projectId !== projectId || (input.region && input.region !== bound.data.environmentId)
    || !Object.hasOwn(bound.data.services, service)) throw new Error('Could not verify the selected Cloud Run deployment.');
  const region = bound.data.environmentId;
  if (!input.exclusive && (Object.keys(bound.data.services).length !== 1 || bound.data.engine.releaseJob)) {
    throw new Error('Other workloads are deployed. Choose one service with a dedicated account.');
  }
  const selected = bound.data.services[service];
  if (!selected || await attachedAccount(token, projectId, region, service, selected) !== email) {
    throw new Error('The deployed workload is using a different Google account. Check its service identity before granting AI access.');
  }
  if (input.exclusive) {
    const others = Object.entries(bound.data.services).filter(([key]) => key !== service);
    const { releaseJob, releaseJobIdentity } = bound.data.engine;
    if (releaseJob) {
      if (!releaseJobIdentity) throw new Error('The release job has no verified identity.');
      others.push(['release', { ...releaseJobIdentity, jobName: releaseJob }]);
    }
    for (const [key, other] of others) {
      if (await attachedAccount(token, projectId, region, key, other) === email) {
        throw new Error(`The Google account for ${service} is also attached to ${key}. Give each workload its own account first.`);
      }
    }
  }
  const client = new GcpBootstrapClient({ accessToken: token, sleep, fetch });
  const account = await client.getServiceAccount(projectId, email.split('@')[0] ?? '');
  if (!account || account.disabled || account.email !== email) throw new Error('Google could not confirm an active service account for this workload.');
  return { gcpServiceAccountEmail: account.email, subject: account.uniqueId };
}

async function attachedAccount(token: string, projectId: string, region: string, service: string, binding: z.infer<typeof workload>) {
  if ([binding.serviceId, binding.workerPoolName, binding.jobName].filter(Boolean).length !== 1) {
    throw new Error('Choose a single deployed Cloud Run workload.');
  }
  const kind = binding.serviceId ? 'services' : binding.workerPoolName ? 'workerPools' : 'jobs';
  const name = binding.serviceId ?? binding.workerPoolName ?? binding.jobName;
  if (!name) throw new Error('The Cloud Run workload has no name.');
  const live = await cloudRunGet(token, projectId, region, name, kind);
  const fullName = `projects/${projectId}/locations/${region}/${kind}/${name}`;
  if (live.state !== 'present' || !retainedGoogleWorkloadOwner(binding, live.value, fullName, service)
    || live.value.reconciling || live.value.deleteTime || live.value.terminalCondition?.state !== 'CONDITION_SUCCEEDED'
    || !live.value.generation || live.value.observedGeneration !== live.value.generation) {
    throw new Error('Google could not confirm ownership of the running workload. Check its deployment before granting AI access.');
  }
  if (kind !== 'jobs') {
    const routes = kind === 'workerPools' ? live.value.instanceSplitStatuses : live.value.trafficStatuses;
    const ready = live.value.latestReadyRevision;
    if (typeof ready !== 'string' || ready !== live.value.latestCreatedRevision
      || !allTrafficOnReadyRevision({ latestReadyRevision: ready, trafficStatuses: routes })
      || !Array.isArray(routes) || routes.some(r => r.tag && r.revision?.split('/').at(-1) !== ready.split('/').at(-1))) {
      throw new Error('The workload has older or unverified active revisions. Check the rollout before granting AI access.');
    }
  }
  const template = kind === 'jobs' ? live.value.template?.template : live.value.template;
  if (typeof template?.serviceAccount !== 'string' || !template.serviceAccount) throw new Error('The workload has no verified Google account.');
  return template.serviceAccount;
}
