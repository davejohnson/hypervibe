import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { GcpBootstrapClient } from '../../adapters/providers/gcp/gcp-bootstrap.client.js';
import { artifactRegistryEngineAddress, artifactRegistryRepositoryName } from '../../adapters/providers/gcp/tofu/gcp-project.backend.js';
import type { EngineConfiguration } from '../ports/infrastructure-engine.port.js';
import type { Project } from '../entities/project.entity.js';
import { getCloudPreparation } from './cloud-prepare.js';
import { getGcpProjectSetupContributions } from './gcp-project-setup.service.js';

interface Target { gcpProjectId: string; deployServiceAccountEmail: string; runtimeServiceAccountEmail?: string; region?: string; buildSourceBucket?: { name: string } }
function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
async function read(token: string, url: string, method = 'GET'): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) } : {}) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Existing build-resource evidence is unavailable (HTTP ${response.status}); no setup changes are authorized.`);
  const body = record(await response.json());
  if (!body) throw new Error('Existing build-resource evidence is malformed; no setup changes are authorized.');
  return body;
}
function privateBindings(policy: Record<string, unknown> | undefined) {
  if (!policy || (policy.version !== undefined && ![0, 1, 3].some(version => policy.version === version))
    || (policy.bindings !== undefined && !Array.isArray(policy.bindings))) throw new Error('Build-resource access could not be verified.');
  for (const binding of (policy.bindings ?? []) as unknown[]) {
    const item = record(binding);
    if (!item || typeof item.role !== 'string' || !item.role || !Array.isArray(item.members) || item.members.some((member) => typeof member !== 'string' || !member)) throw new Error('Build-resource access policy is malformed.');
    if (item.condition !== undefined && (policy.version !== 3 || !record(item.condition))) throw new Error('Build-resource IAM conditions could not be verified.');
    if (item.members.includes('allUsers') || item.members.includes('allAuthenticatedUsers')) throw new Error('The existing build resources have public access; Hypervibe will not adopt them.');
  }
  return (policy.bindings ?? []) as { role: string; members: string[]; condition?: unknown }[];
}
function resource(configuration: EngineConfiguration, address: string): Record<string, unknown> | undefined {
  const [type, name] = address.split('.');
  for (const document of Object.values(configuration.files)) {
    const entry = record(record(record(document)?.resource)?.[type!]);
    if (entry?.[name!]) return record(entry[name!]);
  }
  return undefined;
}
function omitResource(configuration: EngineConfiguration, address: string): void {
  const [type, name] = address.split('.');
  for (const document of Object.values(configuration.files)) {
    const body = record(document); const resources = record(body?.resource); const entries = record(resources?.[type!]);
    if (!entries?.[name!]) continue;
    delete entries[name!];
    if (!Object.keys(entries).length) delete resources![type!];
    if (!Object.keys(resources!).length) delete body!.resource;
  }
  delete configuration.resources[address];
}

/** Admit legacy resources only from durable app evidence plus fresh exact provider observations. */
export async function reviewGcpPreparationAdoption(params: {
  project: Project; environmentProjectId?: string; target: Target; token: string; contributionId: string; configuration: EngineConfiguration;
}): Promise<{ configuration: EngineConfiguration; allowImportAddresses: string[]; existingResourceAddresses: string[] }> {
  const { project, target, token, contributionId } = params;
  let previous = getCloudPreparation(project, 'cloudrun', params.environmentProjectId);
  if (!previous?.runtimeServiceAccountUniqueId && params.environmentProjectId) {
    const byProject = record(project.policies.gcpProjectPreparations);
    if (!previous && Object.hasOwn(project.policies, 'gcpProjectPreparations') && (!byProject || Object.hasOwn(byProject, params.environmentProjectId))) {
      throw new Error('The saved preparation for this Google project could not be verified.');
    }
    const legacy = getCloudPreparation(project, 'cloudrun');
    if (legacy?.gcpProjectId === params.environmentProjectId) {
      const scoped = record(byProject?.[params.environmentProjectId]);
      if (!previous) previous = legacy;
      // A permission-only setup can record both accounts without observing the runtime's permanent ID.
      else if (scoped && !Object.hasOwn(scoped, 'runtimeServiceAccountUniqueId') && Number.isFinite(Date.parse(legacy.preparedAt))
        && previous.deployServiceAccountEmail === legacy.deployServiceAccountEmail && previous.runtimeServiceAccountEmail === legacy.runtimeServiceAccountEmail) {
        previous = { ...previous, runtimeServiceAccountUniqueId: legacy.runtimeServiceAccountUniqueId };
      }
    }
  }
  const result = { configuration: params.configuration, allowImportAddresses: [] as string[], existingResourceAddresses: [] as string[] };
  // New-project bootstrap owns its own presence/absence admission. This repairs prior preparation.
  if (!previous || !target.buildSourceBucket) return result;
  if (!Number.isFinite(Date.parse(previous.preparedAt)) || previous.gcpProjectId !== target.gcpProjectId || previous.deployServiceAccountEmail !== target.deployServiceAccountEmail
    || !target.runtimeServiceAccountEmail || previous.runtimeServiceAccountEmail !== target.runtimeServiceAccountEmail) {
    throw new Error('The prior Google Cloud preparation does not identify these exact project, deployment and runtime identities. No existing build resources can be adopted.');
  }
  const contributions = getGcpProjectSetupContributions(project.id, target.gcpProjectId);
  const projectObservation = await read(token, `https://cloudresourcemanager.googleapis.com/v3/projects/${target.gcpProjectId}`);
  const projectNumber = typeof projectObservation?.name === 'string' ? /^projects\/(\d+)$/.exec(projectObservation.name)?.[1] : undefined;
  if (!projectNumber || projectObservation?.projectId !== target.gcpProjectId || projectObservation.state !== 'ACTIVE') throw new Error('The prior Google project identity could not be verified.');
  const client = new GcpBootstrapClient({ accessToken: token, fetch, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  const [deploy, runtime] = await Promise.all([
    client.getServiceAccount(target.gcpProjectId, target.deployServiceAccountEmail.split('@')[0]!),
    client.getServiceAccount(target.gcpProjectId, target.runtimeServiceAccountEmail.split('@')[0]!),
  ]);
  if (!deploy || deploy.disabled || deploy.email !== target.deployServiceAccountEmail || !runtime || runtime.disabled
    || runtime.email !== target.runtimeServiceAccountEmail || !previous.runtimeServiceAccountUniqueId || runtime.uniqueId !== previous.runtimeServiceAccountUniqueId) {
    throw new Error('The previously prepared deployment or runtime service-account identity changed or is incomplete.');
  }
  const region = target.region ?? 'us-central1';
  const repositoryName = artifactRegistryRepositoryName(target.gcpProjectId, region);
  const bucketName = target.buildSourceBucket.name;
  const [bucket, repository] = await Promise.all([
    read(token, `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}`),
    read(token, `https://artifactregistry.googleapis.com/v1/${repositoryName}`),
  ]);
  const environments = new EnvironmentRepository().findByProjectId(project.id).filter((environment) => {
    const bindings = environment.platformBindings;
    return bindings.provider === 'cloudrun' && bindings.projectId === target.gcpProjectId && record(bindings.engine)?.kind === 'opentofu'
      && Object.values(record(bindings.services) ?? {}).some((service) => ['serviceId', 'jobName', 'workerPoolName'].some((key) => typeof record(service)?.[key] === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(String(record(service)?.[key]))));
  });
  const releases = new RunRepository().findSuccessfulReleases(project.id, environments.map((environment) => environment.id));
  const hasRelease = (selectedRegion?: string) => environments.some((environment) => (!selectedRegion || environment.platformBindings.environmentId === selectedRegion)
    && releases.some((run) => run.environmentId === environment.id && run.receipts.some((receipt) => receipt.status === 'success' && receipt.step.startsWith('release:')
      && typeof receipt.result?.imageUri === 'string' && new RegExp(`^${selectedRegion ?? '[a-z]+-[a-z]+[0-9]'}-docker\\.pkg\\.dev/${target.gcpProjectId}/hypervibe/[^@]+@sha256:[0-9a-f]{64}$`).test(receipt.result.imageUri))));
  const admit = (address: string, nativeId: string, expected: Record<string, unknown>, provenance: boolean) => {
    result.existingResourceAddresses.push(address);
    const owner = Object.entries(contributions).find(([, contribution]) => contribution.resources[address]);
    if (owner) {
      const owned = resource(owner[1], address);
      if (!owned || Object.entries(expected).some(([key, value]) => owned[key] !== value)) throw new Error('A retained setup resource has a different native identity. Restore its original setup state before continuing.');
      if (owner[0] !== contributionId) { omitResource(result.configuration, address); return; }
      // The approved manifest is durable before apply. Retain its import if a prior attempt was interrupted.
      const priorImport = owner[1].imports?.[address];
      if (priorImport === undefined) return;
      if (priorImport !== nativeId) throw new Error('The saved import points to a different Google resource. Review its original identity before continuing.');
    } else if (!provenance) throw new Error('An existing build resource holds content but has no exact prior Hypervibe release evidence. A matching name alone cannot authorize adoption.');
    (result.configuration.imports ??= {})[address] = nativeId;
    result.allowImportAddresses.push(address);
  };
  // A preparation that never reached a release leaves these resources empty. Adopting an
  // empty resource with verified Hypervibe identity puts nothing of anyone's at risk; one
  // holding content still needs release evidence. Only a confirmed empty listing counts.
  const empty = async (url: string, key: string): Promise<boolean> => {
    const listing = await read(token, url);
    if (!listing) throw new Error('Existing build-resource contents could not be listed; no setup changes are authorized.');
    const items = listing[key];
    if (items !== undefined && !Array.isArray(items)) throw new Error('Existing build-resource evidence is malformed; no setup changes are authorized.');
    return !items?.length && listing.nextPageToken === undefined;
  };
  // Earlier preparations made no build bucket, and its contents expire anyway. With no
  // recorded release there is nothing to recover, so setup may create it.
  if (!bucket && hasRelease()) throw new Error('The build source bucket used by the recorded release is missing. Review its recovery before changing shared setup.');
  if (!repository && hasRelease(region)) throw new Error('The image repository used by the recorded release is missing. Restore its images before changing shared setup.');
  if (bucket) {
    const iam = record(bucket.iamConfiguration);
    if (bucket.name !== bucketName || String(bucket.projectNumber) !== projectNumber || bucket.location !== 'US'
      || record(bucket.labels)?.['managed-by'] !== 'hypervibe' || record(iam?.uniformBucketLevelAccess)?.enabled !== true || iam?.publicAccessPrevention !== 'enforced') {
      throw new Error('The existing source bucket has a different identity, ownership label or private access configuration.');
    }
    admit('google_storage_bucket.build_source', bucketName, { project: target.gcpProjectId, name: bucketName },
      hasRelease() || await empty(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}/o?maxResults=1&versions=true`, 'items'));
  }
  let projectPolicy: Record<string, unknown> | undefined;
  if (repository) {
    if (repository.name !== repositoryName || repository.format !== 'DOCKER' || repository.mode !== 'STANDARD_REPOSITORY'
      || repository.description !== 'Container images built by Hypervibe'
      || (record(repository.labels)?.['managed-by'] !== undefined && record(repository.labels)?.['managed-by'] !== 'hypervibe')) {
      throw new Error('The existing image repository has a different native identity or Hypervibe creation metadata.');
    }
    privateBindings(await read(token, `https://artifactregistry.googleapis.com/v1/${repositoryName}:getIamPolicy`));
    projectPolicy = await read(token, `https://cloudresourcemanager.googleapis.com/v1/projects/${target.gcpProjectId}:getIamPolicy`, 'POST');
    privateBindings(projectPolicy);
    admit(artifactRegistryEngineAddress(region), repositoryName, { project: target.gcpProjectId, location: region, repository_id: 'hypervibe' },
      hasRelease(region) || await empty(`https://artifactregistry.googleapis.com/v1/${repositoryName}/packages?pageSize=1`, 'packages'));
  }
  // Only earlier setup with both build resources independently identified is eligible.
  // An import means the saved plan can review taking ownership without granting access.
  if (bucket && repository && Object.keys(params.configuration.resources).length) {
    const projectBindings = privateBindings(projectPolicy);
    if (typeof projectPolicy?.etag !== 'string' || !projectPolicy.etag) throw new Error('The existing Google project IAM policy could not be verified.');
    const bucketPolicy = await read(token, `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}/iam?optionsRequestedPolicyVersion=3`);
    if (typeof bucketPolicy?.etag !== 'string' || !bucketPolicy.etag || bucketPolicy.resourceId !== 'projects/_/buckets/' + bucketName) {
      throw new Error('The existing build bucket IAM policy could not be verified.');
    }
    const bucketBindings = privateBindings(bucketPolicy);
    const accounts = [deploy, runtime];
    const accountPolicies = new Map(await Promise.all(accounts.map(async account =>
      [account.name, await client.getServiceAccountIamPolicy(target.gcpProjectId, account.uniqueId)] as const)));
    for (const address of Object.keys(params.configuration.resources)) {
      const [type] = address.split('.');
      const item = resource(params.configuration, address);
      if (!item) continue;
      if (type === 'google_project_service' && item.project === target.gcpProjectId && typeof item.service === 'string') {
        const state = await client.getServiceState(target.gcpProjectId, item.service);
        if (state === 'ENABLED') admit(address, target.gcpProjectId + '/' + item.service, { project: item.project, service: item.service }, true);
        else if (state !== 'DISABLED') throw new Error('The current Google API state could not be verified for ' + item.service + '.');
        continue;
      }
      if (typeof item.role !== 'string' || typeof item.member !== 'string' || item.condition !== undefined
        || !accounts.some(account => item.member === 'serviceAccount:' + account.email)) continue;
      let identifier: string;
      let expected: Record<string, unknown>;
      let bindings;
      if (type === 'google_project_iam_member' && item.project === target.gcpProjectId) {
        identifier = target.gcpProjectId;
        expected = { project: identifier };
        bindings = projectBindings;
      } else if (type === 'google_service_account_iam_member' && typeof item.service_account_id === 'string' && accountPolicies.has(item.service_account_id)) {
        identifier = item.service_account_id;
        expected = { service_account_id: identifier };
        bindings = accountPolicies.get(identifier)!.bindings;
      } else if (address === 'google_storage_bucket_iam_member.build_source' && item.bucket === '${google_storage_bucket.build_source.name}') {
        identifier = 'b/' + bucketName;
        expected = { bucket: item.bucket };
        bindings = bucketBindings;
      } else continue;
      if (bindings.some(binding => binding.condition === undefined && binding.role === item.role && binding.members.includes(item.member as string))) {
        admit(address, [identifier, item.role, item.member].join(' '), { ...expected, role: item.role, member: item.member }, true);
      }
    }
  }
  return result;
}
