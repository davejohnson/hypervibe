import { ClientError, gql, type GraphQLClient } from 'graphql-request';
import { z } from 'zod';
import { classifyErrorToDiagnostic, isRetryableTransportDiagnostic, type FailureDiagnostic } from '../../../domain/errors/failure-diagnostic.js';
import type {
  NativeCommitReleaseRequest, NativeCommitReleaseResult, NativeRepositoryTarget, ServiceAutoDeployUpdate,
} from '../../../domain/ports/hosting.port.js';
import type { Receipt } from '../../../domain/ports/provider.port.js';
import { normalizeRailwayGitRepo, railwayDeploySource } from './railway-deploy-source.js';

type Scope = Pick<NativeRepositoryTarget, 'projectId' | 'environmentId' | 'serviceId'>;
type AcknowledgedRelease = NativeCommitReleaseRequest & { deploymentId: string };

const id = z.string().min(1).refine(value => value.trim() === value);
const scopeSchema = z.object({ projectId: id, environmentId: id, serviceId: id });
const activeResource = z.object({ id, projectId: id, deletedAt: z.null() });
const configuredService = z.object({
  source: z.object({ repo: id.nullish(), branch: id.nullish(), image: id.nullish() }).nullish(),
}).optional();
const sourceResponse = z.object({
  service: activeResource,
  environment: activeResource.extend({ config: z.object({ services: z.record(z.string(), z.unknown()).optional() }) }),
  serviceInstance: z.object({
    id, serviceId: id, environmentId: id, deletedAt: z.null(),
    source: z.object({ repo: id.nullable(), image: id.nullable() }).nullable(),
  }),
  deploymentTriggers: z.object({
    edges: z.array(z.object({ node: z.looseObject({ environmentId: id }) })).max(1),
    pageInfo: z.object({ hasNextPage: z.literal(false) }),
  }),
  serviceInstanceAutoDeployStatus: z.object({ enabled: z.boolean(), canEnable: z.boolean() }),
});

export async function readRailwayAutoDeploy(
  client: GraphQLClient | null,
  target: Scope,
  options?: { maxAttempts?: number; onDiagnostic?: (diagnostic: FailureDiagnostic) => void }
) {
  const scope = scopeSchema.safeParse(target);
  if (!client || !scope.success) return undefined;
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const data = sourceResponse.parse(await client.request<unknown>({
        document: gql`
          query NativeRepositoryAutoDeploy($projectId: String!, $environmentId: String!, $serviceId: String!) {
            service(id: $serviceId) { id projectId deletedAt }
            environment(id: $environmentId, projectId: $projectId) { id projectId deletedAt config(decryptVariables: false) }
            serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
              id serviceId environmentId deletedAt source { repo image }
            }
            deploymentTriggers(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, first: 2) {
              edges { node { id projectId environmentId serviceId repository branch } }
              pageInfo { hasNextPage }
            }
            serviceInstanceAutoDeployStatus(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) {
              enabled canEnable
            }
          }
        `, variables: scope.data, signal: AbortSignal.timeout(30_000),
      }));
      const { service, environment, serviceInstance: instance, deploymentTriggers } = data;
      if (service.id !== target.serviceId || service.projectId !== target.projectId
        || environment.id !== target.environmentId || environment.projectId !== target.projectId
        || instance.serviceId !== target.serviceId || instance.environmentId !== target.environmentId
        || deploymentTriggers.edges.some(edge => edge.node.environmentId !== target.environmentId)) return undefined;

      const configured = configuredService.parse(environment.config.services?.[target.serviceId])?.source;
      if (instance.source?.image || !(instance.source?.repo || configured?.repo)) return undefined;
      const { source } = railwayDeploySource({
        ...scope.data, triggers: deploymentTriggers, instanceSourceObserved: true,
        instanceRepo: instance.source?.repo, configuredSource: configured,
      });
      if (!source || !/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(normalizeRailwayGitRepo(source.repo) ?? '')) return undefined;
      // Pausing can remove the only trigger that names the branch. The instance switch is still observable.
      if (!source.branch && data.serviceInstanceAutoDeployStatus.enabled) return undefined;
      return {
        instanceId: instance.id, source,
        ...data.serviceInstanceAutoDeployStatus,
      };
    } catch (error) {
      // The configuration can contain private values. Only bounded diagnostics and verified source fields leave this reader.
      if (error instanceof z.ZodError) return undefined;
      const diagnostic = classifyErrorToDiagnostic(error, { provider: 'railway', operation: 'observe_auto_deploy' });
      if (isRetryableTransportDiagnostic(diagnostic) && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
        continue;
      }
      options?.onDiagnostic?.(diagnostic);
      return undefined;
    }
  }
  return undefined;
}

type AutoDeploy = NonNullable<Awaited<ReturnType<typeof readRailwayAutoDeploy>>>;
function matchesSource(current: AutoDeploy | undefined, expected: NativeRepositoryTarget): current is AutoDeploy {
  return !!current?.source.branch && current.source.branch === expected.branch && typeof expected.repo === 'string'
    && normalizeRailwayGitRepo(current.source.repo) === normalizeRailwayGitRepo(expected.repo);
}

/** True only when this exact instance is verifiably linked to the wanted repository and branch. */
export async function railwaySourceIsLinked(client: GraphQLClient | null, target: NativeRepositoryTarget): Promise<boolean> {
  return matchesSource(await readRailwayAutoDeploy(client, target), target);
}

export async function setRailwayAutoDeploy(client: GraphQLClient | null, request: ServiceAutoDeployUpdate): Promise<Receipt> {
  const current = await readRailwayAutoDeploy(client, request);
  if (!client || !matchesSource(current, request) || typeof request.enabled !== 'boolean') {
    return { success: false, message: 'Railway could not verify the selected environment, linked branch and push-deploy setting.' };
  }
  const verified = { success: true, message: `Railway verified that push deployments are ${request.enabled ? 'enabled' : 'disabled'} for this service in the selected environment.` };
  if (current.enabled === request.enabled) return verified;
  if (request.enabled && !current.canEnable) return { success: false, message: 'Railway reports that push deployments cannot be enabled for this source.' };
  const { projectId, environmentId, serviceId, enabled } = request;
  try {
    await client.request({
      document: gql`
        mutation SetServiceAutoDeploy($input: ServiceInstanceAutoDeployUpdateInput!) {
          serviceInstanceAutoDeployUpdate(input: $input) { enabled }
        }
      `, variables: { input: { projectId, environmentId, serviceId, enabled } }, signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // A lost acknowledgement can follow a committed write. Re-read exactly once; never repeat the mutation here.
  }
  const after = await readRailwayAutoDeploy(client, request);
  const pausedWithoutBranch = !enabled && after?.source.branch === undefined
    && normalizeRailwayGitRepo(after?.source.repo) === normalizeRailwayGitRepo(current.source.repo);
  return after?.instanceId === current.instanceId && after.enabled === enabled && (pausedWithoutBranch || matchesSource(after, request))
    ? verified
    : { success: false, message: 'Railway could not verify the requested push-deploy setting on the same linked service instance after the update.' };
}

const fullSha = /^[0-9a-f]{40}$/i;
// The documented missing-commit rejection creates no deployment. This mutation
// has one non-null root field, so its resolver failure must yield null data.
const commitNotFoundResponse = z.object({
  status: z.literal([200, 400, 404]),
  data: z.null(),
  errors: z.tuple([z.object({
    message: z.literal('Commit not found'),
    path: z.tuple([z.literal('serviceInstanceDeployV2')]),
    extensions: z.object({
      code: z.enum(['NOT_FOUND', 'RESOURCE_NOT_FOUND', 'BAD_USER_INPUT', 'BAD_REQUEST']).optional(),
      statusCode: z.literal([400, 404, '400', '404']).optional(),
    }).optional(),
  })]),
});
const deploymentResponse = z.object({ deployment: z.object({
  id, projectId: id, environmentId: id, serviceId: id, status: id, deploymentStopped: z.boolean(),
  meta: z.object({ commitHash: z.string().nullish() }).nullable(),
}) });
const failedStatuses = new Set(['CRASHED', 'FAILED', 'REMOVED', 'SKIPPED']);
const pendingStatuses = new Set(['INITIALIZING', 'QUEUED', 'WAITING', 'BUILDING', 'DEPLOYING', 'REMOVING']);

export async function observeRailwayNativeRelease(client: GraphQLClient | null, receipt: AcknowledgedRelease): Promise<NativeCommitReleaseResult> {
  const { deploymentId } = receipt;
  const unknown = (message: string): NativeCommitReleaseResult => ({ status: 'unknown', deploymentId, message });
  if (!client || !scopeSchema.safeParse(receipt).success || !id.safeParse(deploymentId).success || !fullSha.test(receipt.commitSha)) {
    return unknown('Railway deployment verification requires the exact deployment, service, environment, project and full commit.');
  }
  const deadline = Date.now() + 450_000;
  let consecutiveErrors = 0;
  while (Date.now() < deadline) {
    try {
      const raw = await client.request<unknown>({
        document: gql`
          query NativeCommitReleaseStatus($id: String!) {
            deployment(id: $id) { id projectId environmentId serviceId status deploymentStopped meta }
          }
        `, variables: { id: deploymentId }, signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
      });
      const result = deploymentResponse.safeParse(raw);
      if (!result.success) return unknown('Railway returned an incomplete deployment receipt.');
      const deployment = result.data.deployment;
      if (deployment.id !== deploymentId || deployment.projectId !== receipt.projectId
        || deployment.environmentId !== receipt.environmentId || deployment.serviceId !== receipt.serviceId) {
        return unknown('The Railway deployment identity differs from the acknowledged target.');
      }
      const commit = deployment.meta?.commitHash?.toLowerCase();
      if (commit !== undefined && commit !== receipt.commitSha.toLowerCase()) return unknown('Railway reported a different commit for the acknowledged deployment.');
      if (deployment.status === 'SUCCESS' || failedStatuses.has(deployment.status)) {
        if (commit === undefined) return unknown('Railway has not identified the commit for this deployment.');
        if (failedStatuses.has(deployment.status)) return { status: 'failed', deploymentId, message: `Railway reported ${deployment.status} for the requested commit.` };
        if (deployment.deploymentStopped) return unknown('Railway reports that the deployment is stopped.');
        return { status: 'released', deploymentId, message: 'Railway verified a successful deployment of the requested commit.' };
      }
      if (!pendingStatuses.has(deployment.status)) return unknown('Railway has not confirmed completion of this deployment.');
      consecutiveErrors = 0;
    } catch {
      if (++consecutiveErrors >= 3) return unknown('Railway could not read the acknowledged deployment. Its outcome is still unknown.');
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(5_000, Math.max(0, deadline - Date.now()))));
  }
  return unknown('Railway has not confirmed completion of the acknowledged deployment within the verification window.');
}

export async function verifyRailwayNativeCommitTarget(client: GraphQLClient | null, request: NativeCommitReleaseRequest): Promise<string | undefined> {
  if (!client || typeof request.commitSha !== 'string' || !fullSha.test(request.commitSha)) {
    return 'A verified Railway connection and a full Git commit are required for this release.';
  }
  const current = await readRailwayAutoDeploy(client, request);
  if (!matchesSource(current, request) || current.enabled) {
    return 'Railway must verify the selected linked branch and disabled push deployments before releasing this commit.';
  }
  return undefined;
}

export async function releaseRailwayNativeCommit(
  client: GraphQLClient | null, request: NativeCommitReleaseRequest,
  onAccepted?: (deploymentId: string) => void | Promise<void>,
): Promise<NativeCommitReleaseResult> {
  const blocked = await verifyRailwayNativeCommitTarget(client, request);
  if (blocked || !client) return { status: 'blocked', message: blocked ?? 'A Railway connection is required for this release.' };
  let deploymentId: string | undefined;
  try {
    const result = await client.request<{ serviceInstanceDeployV2?: unknown }>({
      document: gql`
        mutation ReleaseNativeCommit($serviceId: String!, $environmentId: String!, $commitSha: String!) {
          serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha)
        }
      `, variables: { serviceId: request.serviceId, environmentId: request.environmentId, commitSha: request.commitSha.toLowerCase() },
      signal: AbortSignal.timeout(30_000),
    });
    deploymentId = id.parse(result.serviceInstanceDeployV2);
    await onAccepted?.(deploymentId);
  } catch (error) {
    if (!deploymentId && error instanceof ClientError && commitNotFoundResponse.safeParse(error.response).success) {
      return { status: 'blocked', message: 'Railway could not find the requested commit in the linked repository and created no deployment.' };
    }
    return deploymentId
      ? { status: 'unknown', deploymentId, message: 'Railway accepted the deployment, but its receipt could not be saved.' }
      : { status: 'unknown', message: 'Railway did not return a verified deployment ID. The release may have started.' };
  }
  return observeRailwayNativeRelease(client, { ...request, deploymentId });
}
