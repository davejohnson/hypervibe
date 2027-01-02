import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { isDeepStrictEqual } from 'node:util';
import { awsImageBuildspec } from './aws-buildspec.js';
import { ecsWorkerRolloutStatus, taskDefinitionIdentity } from './aws-task-identity.js';
import { healthCheckFailed } from '../../../domain/services/release-health.js';
import { BatchGetBuildsCommand, BatchGetProjectsCommand, CodeBuildClient, StartBuildCommand, type CodeBuildClientConfig, type Project } from '@aws-sdk/client-codebuild';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import {
  DescribeExpressGatewayServiceCommand, DescribeServiceDeploymentsCommand, DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand,
  UpdateExpressGatewayServiceCommand, UpdateServiceCommand, type ECSExpressGatewayService, type RegisterTaskDefinitionCommandInput,
} from '@aws-sdk/client-ecs';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { EngineReleaseResult } from '../../../domain/ports/infrastructure-engine.port.js';
import { generatedContainerDockerfile } from '../../../domain/services/generated-container.js';
import type { ProjectRuntime } from '../../../domain/spec/project-runtime.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import { redactEngineOutput } from '../../engine/opentofu/runner.js';

/**
 * AWS calls a release makes: build an image in CodeBuild, then move a web
 * service, worker or scheduled job to it. Orchestration, receipts and bindings stay in
 * the application layer; this module only talks to AWS.
 */
export interface AwsReleaseTarget {
  region: string;
  accountId: string;
  /** Resource-name prefix of the environment; also its ECS cluster, ECR repository and build project stem. */
  prefix: string;
  /** Parameter Store reference, never the token value. */
  packageTokenParameter?: string;
  /** Applied native build identities supplied by the CI release contract. */
  buildProjectArn?: string; sourceBucket?: string; repositoryUrl?: string;
  deadlineMs?: number; requestTimeoutMs?: number;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
}

/** Amazon RDS's certificate authorities, so database clients that verify TLS (node-postgres does) trust Aurora. */
export const RDS_CA_BUNDLE_URL = 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem';
const RDS_CA_PATH = '/opt/hypervibe/rds-ca.pem';
/** What Hypervibe adds to the image is part of its identity, even when the repository commit is unchanged. */
export const awsImageTag = (commitSha: string, webCommand = false): string => `${commitSha}-${webCommand ? 'hv-web1' : 'hv3'}`;
export const usesAwsWebCommand = (service: { workloadKind?: string; startCommand?: string }) =>
  (service.workloadKind ?? 'web') === 'web' && Boolean(service.startCommand);
export function awsRequiredDockerfile(services: Array<{ workloadKind?: string; startCommand?: string }>): string | undefined {
  return services.some(service => (service.workloadKind ?? 'web') === 'web' && !service.startCommand)
    ? 'A web service without startCommand needs a repository Dockerfile with its own startup command. Declare its startCommand or add the Dockerfile before releasing.'
    : undefined;
}
export const AWS_DOCKERFILE = '.hypervibe-aws.Dockerfile';

/**
 * The base image uses the repository's Dockerfile (or the generated one) plus the RDS certificate authorities. Generated images pull their base from ECR Public, avoiding Docker Hub
 * pull limits on shared CodeBuild hosts.
 */
export function awsReleaseDockerfile(params: { repositoryDockerfile?: string; runtime?: ProjectRuntime; startCommand?: string }): string {
  const base = params.repositoryDockerfile
    ?? generatedContainerDockerfile(params.runtime ?? (() => { throw new Error('No repository Dockerfile and no project runtime: run hv_spec to review the runtime.'); })(), params.startCommand)
      .replace(/^FROM (node|python):/m, 'FROM public.ecr.aws/docker/library/$1:');
  return [
    base.trimEnd(),
    '',
    '# Added by Hypervibe for AWS: the RDS certificate authorities.',
    `ADD --chmod=644 ${RDS_CA_BUNDLE_URL} ${RDS_CA_PATH}`,
    `ENV NODE_EXTRA_CA_CERTS=${RDS_CA_PATH} PGSSLROOTCERT=${RDS_CA_PATH}`,
    '',
  ].join('\n');
}

/** One packaged commit: its SHA and the source archive to build. */
export interface AwsBuildSource { commitSha: string; archive: Buffer }

export interface AwsBuildTarget extends AwsReleaseTarget {
  environmentId: string;
  webCommands?: boolean;
}

const registryUrl = (target: AwsReleaseTarget) => target.repositoryUrl ?? `${target.accountId}.dkr.ecr.${target.region}.amazonaws.com/${target.prefix}`;
const buildProjectArn = (target: Pick<AwsReleaseTarget, 'region' | 'accountId' | 'prefix' | 'buildProjectArn'>) =>
  target.buildProjectArn ?? `arn:aws:codebuild:${target.region}:${target.accountId}:project/${target.prefix}-images`;
const buildBucket = (target: AwsReleaseTarget) => target.sourceBucket ?? `${target.prefix}-build-${target.accountId}`;
const buildProjectError = 'AWS could not confirm the managed build project configuration for this release. Review hv_plan scope="infrastructure" and apply the build project update before retrying.';

function ownsBuildProject(project: Project | undefined, target: Pick<AwsBuildTarget, 'accountId' | 'region' | 'prefix' | 'environmentId' | 'buildProjectArn'>) {
  const tags = Object.fromEntries((project?.tags ?? []).map(tag => [tag.key, tag.value]));
  return project?.arn === buildProjectArn(target) && tags['managed-by'] === 'hypervibe' && tags['hv-environment'] === target.environmentId.toLowerCase();
}

export async function inspectAwsBuildProject(target: AwsBuildTarget, codebuild = new CodeBuildClient({ region: target.region, credentials: target.credentials })): Promise<{ webCommands: boolean } | { error: string }> {
  try {
    const arn = buildProjectArn(target);
    const response = await codebuild.send(new BatchGetProjectsCommand({ names: [arn] }));
    const project = response.projects?.[0];
    const registries = project?.environment?.environmentVariables?.filter(variable => variable.name === 'REGISTRY');
    if (response.projectsNotFound?.length || response.projects?.length !== 1 || !project || !ownsBuildProject(project, target)
      || project.serviceRole !== `arn:aws:iam::${target.accountId}:role/hypervibe/app/${target.prefix}-build`
      || project.environment?.type !== 'LINUX_CONTAINER' || project.environment.privilegedMode !== true
      || project.source?.type !== 'S3' || project.source.location !== `${buildBucket(target)}/source.zip`
      || registries?.length !== 1 || (registries[0]?.type ?? 'PLAINTEXT') !== 'PLAINTEXT' || registries[0]?.value !== registryUrl(target)) return { error: buildProjectError };
    const recipe: unknown = JSON.parse(project.source.buildspec ?? '');
    if (isDeepStrictEqual(recipe, awsImageBuildspec(true))) return { webCommands: true };
    if (isDeepStrictEqual(recipe, awsImageBuildspec(false))) return { webCommands: false };
  } catch { /* An unreadable or unfamiliar project cannot authorize a build. */ }
  return { error: buildProjectError };
}

export interface AwsBuiltImages { imageUri: string; webImageUri?: string; logsUrl?: string }
export function awsWorkloadImages(built: AwsBuiltImages, webOverrides: string[]) {
  const { webImageUri } = built;
  return { image: built.imageUri, ...(webImageUri ? { imagesByService: Object.fromEntries(webOverrides.map(name => [name, webImageUri])) } : {}),
    ...(built.logsUrl ? { logsUrl: built.logsUrl } : {}) };
}
export type AwsBuildResult = AwsBuiltImages | { error: string; logsUrl?: string; buildId?: string; unknown?: boolean };

export async function readAwsImageBuildLogs(
  target: Pick<AwsBuildTarget, 'accountId' | 'region' | 'prefix' | 'environmentId' | 'credentials'>,
  buildId: string,
  limit: number,
  redact: string[],
): Promise<{ status: string; failedPhases: Array<{ phase?: string; messages: string[] }>;
  buildLogs: string; logsTruncated?: boolean; logWarning?: string }> {
  const projectName = target.prefix + '-images';
  const idPrefix = projectName + ':';
  if (!buildId.startsWith(idPrefix) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(buildId.slice(idPrefix.length))) {
    throw new Error('The CodeBuild ID does not match this environment’s image build project.');
  }
  const options = { region: target.region, credentials: target.credentials, maxAttempts: 1 };
  const clean = (text: string) => redactEngineOutput(text, redact).replace(/\bnpm_[A-Za-z0-9]{36,}\b/g, '[redacted]').slice(0, 4096);
  const codebuild = new CodeBuildClient(options);
  const { projects } = await codebuild.send(new BatchGetProjectsCommand({ names: [buildProjectArn(target)] }));
  if (projects?.length !== 1 || !ownsBuildProject(projects[0], target)) {
    throw new Error('AWS could not confirm that this environment owns the image build project.');
  }
  const { builds } = await codebuild.send(new BatchGetBuildsCommand({ ids: [buildId] }));
  const build = builds?.[0];
  if (builds?.length !== 1 || build?.id !== buildId || build.projectName !== projectName ||
    build.arn !== `arn:aws:codebuild:${target.region}:${target.accountId}:build/${buildId}` || !build.buildStatus) {
    throw new Error('AWS could not verify the build in this environment.');
  }
  const failedPhases = (build.phases ?? [])
    .filter(phase => phase.phaseStatus && phase.phaseStatus !== 'SUCCEEDED' && phase.phaseStatus !== 'IN_PROGRESS')
    .map(phase => ({ phase: phase.phaseType, messages: (phase.contexts ?? []).flatMap(context => context.message ? [clean(context.message)] : []) }));
  const base = { status: build.buildStatus, failedPhases };
  const group = `/hypervibe/${target.prefix}/builds`;
  const stream = build.logs?.streamName;
  const startTime = build.startTime?.getTime();
  if (build.logs?.groupName !== group || !stream || !startTime) return { ...base, buildLogs: '' };
  try {
    const client = new CloudWatchLogsClient(options);
    const lines: string[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < 5 && lines.length < limit; page++) {
      const result = await client.send(new FilterLogEventsCommand({ logGroupName: group, logStreamNames: [stream],
        startTime, startFromHead: false, limit: limit - lines.length, ...(nextToken ? { nextToken } : {}) }));
      lines.push(...(result.events ?? []).flatMap(event => typeof event.message === 'string' ? [clean(event.message)] : []));
      nextToken = result.nextToken;
      if (!nextToken) break;
    }
    return { ...base, buildLogs: lines.reverse().join('\n'), logsTruncated: Boolean(nextToken) };
  } catch (error) {
    return { ...base, buildLogs: '', logWarning: `CloudWatch build logs could not be read (${clean(error instanceof Error ? error.name : 'AWS error')}).` };
  }
}

/** Reuse immutable images and request only missing outputs from one managed build. */
export async function buildImage(target: AwsBuildTarget, source: AwsBuildSource, transport: Pick<CodeBuildClientConfig, 'requestHandler'> = {},
  inspectedProject?: { webCommands: boolean }): Promise<AwsBuildResult> {
  const { region, credentials } = target;
  if (target.deadlineMs && Date.now() >= target.deadlineMs) return { error: 'The release deadline elapsed before the build started.' };
  const bucket = buildBucket(target);
  const key = `sources/${source.commitSha}.zip`;
  const options = { ...(target.requestTimeoutMs ? { requestHandler: { requestTimeout: target.requestTimeoutMs, connectionTimeout: 5000 } } : {}), ...transport, region, credentials };
  const ecr = new ECRClient(options);
  const tag = awsImageTag(source.commitSha);
  const webTag = awsImageTag(source.commitSha, true);
  let imageUri = await imageFor(ecr, target, tag);
  let webImageUri = target.webCommands ? await imageFor(ecr, target, webTag) : undefined;
  const buildWeb = target.webCommands && !webImageUri;
  if (imageUri && !buildWeb) return { imageUri, ...(webImageUri ? { webImageUri } : {}) };
  const codebuild = new CodeBuildClient(options);
  const project = inspectedProject ?? await inspectAwsBuildProject(target, codebuild);
  if ('error' in project || (buildWeb && !project.webCommands)) return { error: buildProjectError };
  await new S3Client(options).send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: source.archive, ContentType: 'application/zip' }));
  if (target.deadlineMs && Date.now() >= target.deadlineMs) return { error: 'The release deadline elapsed after uploading source; no build was started.' };
  let started;
  try { started = await codebuild.send(new StartBuildCommand({
    projectName: buildProjectArn(target), sourceTypeOverride: 'S3', sourceLocationOverride: `${bucket}/${key}`,
    environmentVariablesOverride: [
      { name: 'IMAGE_TAG', value: tag, type: 'PLAINTEXT' },
      ...(project.webCommands ? [
        { name: 'SKIP_DEFAULT_IMAGE', value: imageUri ? '1' : '0', type: 'PLAINTEXT' as const },
        { name: 'WEB_IMAGE_TAG', value: buildWeb ? webTag : '', type: 'PLAINTEXT' as const },
      ] : []),
      { name: 'DOCKERFILE', value: AWS_DOCKERFILE, type: 'PLAINTEXT' },
      { name: 'DOCKER_BUILDKIT', value: '1', type: 'PLAINTEXT' },
      ...(target.packageTokenParameter ? [{ name: 'NPM_TOKEN', value: target.packageTokenParameter, type: 'PARAMETER_STORE' as const }] : []),
    ],
  })); } catch (error) {
    // AWS starts some new accounts with a build limit of zero and raises it only on request.
    const refused = error as { name?: string; message?: string };
    if (refused.name !== 'AccountLimitExceededException' || !/more than 0 /.test(refused.message ?? '')) throw error;
    // The quota page for small Linux builds, the size Hypervibe uses. The general support form leads to a chat assistant instead.
    const quotaUrl = `https://${region}.console.aws.amazon.com/servicequotas/home/services/codebuild/quotas/L-9D07B6EF`;
    return { error: `AWS does not let this account run builds yet: its limit in ${region} is zero, which is common for a new account. Ask the account owner to visit ${quotaUrl}, choose "Request increase at account level" and request 5 (free). Run this again once AWS approves it.` };
  }
  const id = started.build?.id;
  if (!id) return { error: 'CodeBuild did not start the build.' };
  const logsUrl = `https://${region}.console.aws.amazon.com/codesuite/codebuild/projects/${target.prefix}-images/build/${encodeURIComponent(id)}/log?region=${region}`;
  const deadline = target.deadlineMs ?? Date.now() + 35 * 60 * 1000;
  let status = started.build?.buildStatus;
  while (status === 'IN_PROGRESS' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    try { status = (await codebuild.send(new BatchGetBuildsCommand({ ids: [id] }))).builds?.[0]?.buildStatus; } catch { /* transient; keep polling */ }
  }
  if (status === 'IN_PROGRESS') return { error: 'The image build is still running.', logsUrl, buildId: id, unknown: true };
  if (status !== 'SUCCEEDED') return { error: `The image build ${String(status ?? 'failed').toLowerCase()}; see its log.`, logsUrl, buildId: id };
  imageUri ??= await imageFor(ecr, target, tag);
  if (buildWeb) webImageUri = await imageFor(ecr, target, webTag);
  if (!imageUri || (target.webCommands && !webImageUri)) return { error: 'The build did not publish each expected immutable image.', logsUrl, buildId: id };
  return { imageUri, ...(webImageUri ? { webImageUri } : {}), logsUrl };
}

async function imageFor(ecr: ECRClient, target: AwsReleaseTarget, tag: string): Promise<string | undefined> {
  try {
    const result = await ecr.send(new DescribeImagesCommand({ repositoryName: target.prefix, imageIds: [{ imageTag: tag }] }));
    const detail = result.imageDetails?.[0];
    if (result.imageDetails?.length !== 1 || !detail?.imageTags?.includes(tag) || !/^sha256:[0-9a-f]{64}$/.test(detail.imageDigest ?? '')) {
      throw new Error('AWS did not confirm the requested immutable image or its absence.');
    }
    return `${registryUrl(target)}@${detail.imageDigest}`;
  } catch (error) {
    if (error instanceof Error && error.name === 'ImageNotFoundException') return undefined;
    throw error;
  }
}

/** Provider revision IDs and images change on release. Compare the runtime settings separately, without exporting values. */
function webRuntimeConfiguration(service: ECSExpressGatewayService): string | undefined {
  if (service.activeConfigurations?.length !== 1) return;
  const config = service.activeConfigurations[0]!;
  if (!config.primaryContainer) return;
  const { image: _image, ...container } = config.primaryContainer;
  return canonicalJsonSha256({ container, executionRoleArn: config.executionRoleArn, taskRoleArn: config.taskRoleArn,
    network: config.networkConfiguration, healthPath: config.healthCheckPath, cpu: config.cpu, memory: config.memory,
    scaling: config.scalingTarget, ingress: config.ingressPaths });
}

/** Confirm each historical digest is still in this environment's own ECR repository. */
export async function awsRollbackImagesAvailable(target: AwsReleaseTarget, images: string[]): Promise<boolean> {
  const repository = registryUrl(target);
  const digests = [...new Set(images)].map(image => {
    const [scope, digest] = image.split('@');
    return scope === repository && /^sha256:[a-f0-9]{64}$/.test(digest ?? '') ? digest : undefined;
  });
  if (!digests.every((digest): digest is string => Boolean(digest))) return false;
  const client = new ECRClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  const result = await client.send(new DescribeImagesCommand({ registryId: target.accountId, repositoryName: target.prefix,
    imageIds: digests.map(imageDigest => ({ imageDigest })) }), { abortSignal: AbortSignal.timeout(30_000) });
  return !result.nextToken && result.imageDetails?.length === digests.length && digests.every(digest => result.imageDetails!.some(detail =>
    detail.registryId === target.accountId && detail.repositoryName === target.prefix && detail.imageDigest === digest));
}

/** The ARN of an environment's web service: its cluster is named after the environment prefix. */
export const awsWebServiceArn = (target: Pick<AwsReleaseTarget, 'region' | 'accountId' | 'prefix'>, resource: string): string =>
  resource.startsWith('arn:') ? resource : `arn:aws:ecs:${target.region}:${target.accountId}:service/${target.prefix}/${resource}`;

const ecsClient = (target: AwsReleaseTarget) => new ECSClient({ region: target.region, credentials: target.credentials, ...(target.requestTimeoutMs ? { requestHandler: { requestTimeout: target.requestTimeoutMs, connectionTimeout: 5000 } } : {}) });

/** The HTTPS address AWS gave a web service. */
export function webServiceUrl(service: ECSExpressGatewayService | undefined): string | undefined {
  const endpoint = (service?.activeConfigurations ?? []).flatMap((configuration) => configuration.ingressPaths ?? []).find((path) => path.endpoint && path.accessType !== 'PRIVATE')?.endpoint;
  return endpoint ? (/^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`) : undefined;
}

const INTERRUPTING_RELEASE = new Set(['ROLLBACK_REQUESTED', 'ROLLBACK_IN_PROGRESS', 'STOP_REQUESTED']);
const INTERRUPTED_RELEASE = new Set(['ROLLBACK_SUCCESSFUL', 'ROLLBACK_FAILED', 'STOPPED']);

/**
 * Moves a public web service (ECS Express Mode) to a new image. AWS starts the
 * new containers beside the old ones, shifts traffic once they pass health
 * checks, and rolls the release back by itself if they fail. The release is
 * reported only when AWS confirms the rollout finished on the new image.
 */
export async function releaseWebService(target: AwsReleaseTarget, name: string, resource: string, imageUri: string, healthCheckPath: string, strictHealth = false, pollMs = 10_000, startCommand?: string | null,
  recovery?: { record: true } | { serviceId: string; createdAt: string; expectedImage: string; pendingImage?: string; url: string; configuration: string }, expectedCreatedAt?: string,
  readVerified?: () => Promise<ECSExpressGatewayService | undefined>): Promise<EngineReleaseResult> {
  const ecs = ecsClient(target);
  const serviceArn = awsWebServiceArn(target, resource);
  let createdAt = expectedCreatedAt ?? (recovery && !('record' in recovery) ? recovery.createdAt : undefined);
  const observe = readVerified ?? (async () => (await ecs.send(new DescribeExpressGatewayServiceCommand({ serviceArn }))).service);
  const read = async () => {
    const service = await observe();
    if (service?.serviceArn !== serviceArn || createdAt && service.createdAt?.toISOString() !== createdAt) return undefined;
    createdAt ??= service.createdAt?.toISOString();
    return service;
  };
  let command = startCommand ? ['sh', '-c', startCommand] : [];
  const running = (service: ECSExpressGatewayService | undefined) => {
    const configurations = service?.activeConfigurations ?? [];
    const container = configurations[0]?.primaryContainer;
    return configurations.length === 1 && container?.image === imageUri && JSON.stringify(container.command ?? []) === JSON.stringify(command);
  };
  let current = await read();
  if (current?.serviceArn !== serviceArn || current.status?.statusCode !== 'ACTIVE') return { service: name, status: 'unknown', message: 'AWS did not confirm the exact active web service before release.' };
  const deadline = target.deadlineMs ?? Date.now() + 20 * 60_000;
  // An earlier change may have just finished: AWS lists its old configuration for up to a minute afterwards. Give it three.
  for (const settleBy = Math.min(deadline, Date.now() + 3 * 60_000); (current.activeConfigurations ?? []).length > 1 && Date.now() + pollMs < settleBy;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    current = await read();
    if (current?.serviceArn !== serviceArn) return { service: name, status: 'unknown', message: 'AWS did not confirm the exact active web service before release.' };
  }
  // An image-only restore preserves the command read from the serving configuration.
  if (startCommand === null) command = current.activeConfigurations?.[0]?.primaryContainer?.command ?? [];
  if (recovery && !('record' in recovery)) {
    const deployment = current.currentDeployment;
    let completed = false;
    if (deployment) {
      const history = await ecs.send(new DescribeServiceDeploymentsCommand({ serviceDeploymentArns: [deployment] }));
      const prior = history.serviceDeployments?.[0];
      completed = !history.failures?.length && history.serviceDeployments?.length === 1 && prior?.serviceArn === serviceArn
        && prior.serviceDeploymentArn === deployment && ['SUCCESSFUL', 'ROLLBACK_SUCCESSFUL'].includes(prior.status ?? '');
    } else {
      // Express omits currentDeployment after retiring the previous configuration. Confirm the sole native ECS deployment instead.
      const cluster = `arn:aws:ecs:${target.region}:${target.accountId}:cluster/${target.prefix}`;
      const native = await ecs.send(new DescribeServicesCommand({ cluster, services: [serviceArn] }));
      const service = native.services?.[0];
      const primary = service?.deployments?.[0];
      const definition = current.activeConfigurations?.[0]?.taskDefinitionArn;
      completed = !native.failures?.length && native.services?.length === 1 && service?.serviceArn === serviceArn && service.clusterArn === cluster
        && service.status === 'ACTIVE' && Boolean(definition) && service.taskDefinition === definition && service.deployments?.length === 1
        && primary?.status === 'PRIMARY' && primary.taskDefinition === definition && primary.rolloutState === 'COMPLETED';
    }
    if (!completed) return { service: name, status: 'unknown', message: 'AWS could not confirm a completed rollout for this workload.' };
    const active = current.activeConfigurations;
    const container = active?.[0]?.primaryContainer;
    if (current.serviceArn !== recovery.serviceId || current.createdAt?.toISOString() !== recovery.createdAt
      || webRuntimeConfiguration(current) !== recovery.configuration || current.status?.statusCode !== 'ACTIVE' || webServiceUrl(current) !== recovery.url || active?.length !== 1
      || !container || (container.image !== recovery.expectedImage && container.image !== imageUri && (!recovery.pendingImage || container.image !== recovery.pendingImage))
      || JSON.stringify(container.command ?? []) !== JSON.stringify(command)) {
      return { service: name, status: 'unknown', message: 'The active workload, image, hostname or startup command changed before rollback.' };
    }
  }
  const alreadyRunning = running(current);
  if (!alreadyRunning) {
    const configurations = current.activeConfigurations ?? [];
    if (configurations.length !== 1 || !configurations[0]!.primaryContainer) return { service: name, status: 'unknown', message: `${name} is still rolling out an earlier release; try again when it finishes.` };
    if (Date.now() + 30_000 >= deadline) return { service: name, status: 'unknown', message: 'The release deadline elapsed before updating the web service.' };
    const before = current.currentDeployment;
    await ecs.send(new UpdateExpressGatewayServiceCommand({ serviceArn, primaryContainer: { ...configurations[0]!.primaryContainer, image: imageUri, command } }));
    let deployment: string | undefined;
    let finished = false;
    let succeeded = false;
    let observedInterruption: string | undefined;
    for (let attempt = 0; !finished && Date.now() < deadline; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, pollMs));
      current = await read();
      if (current?.serviceArn !== serviceArn) return { service: name, imageUri, status: 'unknown', message: 'AWS did not confirm the exact web service after release.' };
      if (!deployment && current.currentDeployment && current.currentDeployment !== before) deployment = current.currentDeployment;
      if (!deployment) continue;
      // After a deployment succeeds AWS still lists the old configuration for up to a minute (observed live); wait for it to go.
      if (succeeded) { finished = running(current); continue; }
      const observed = (await ecs.send(new DescribeServiceDeploymentsCommand({ serviceDeploymentArns: [deployment] }))).serviceDeployments?.[0];
      if (observed?.serviceDeploymentArn !== deployment) continue;
      const state = String(observed.status);
      if (INTERRUPTING_RELEASE.has(state)) {
        observedInterruption = state;
        continue;
      }
      if (INTERRUPTED_RELEASE.has(state)) {
        const health = /unhealthy|health checks? fail|fail.{0,30}health/i.test(observed.statusReason ?? '') ? ' The new release did not become healthy.' : '';
        return { service: name, imageUri, status: 'failed',
          message: `AWS reported ${state} for the new release of ${name}.${health} Check the public hostname to verify which release is serving.` };
      }
      succeeded = observed.status === 'SUCCESSFUL';
      finished = succeeded && running(current);
    }
    if (!finished && observedInterruption) return { service: name, imageUri, status: 'unknown',
      message: `AWS last reported ${observedInterruption} for ${name}. The serving release remains unverified. Check hv_status and the public hostname.` };
    if (!finished) return { service: name, imageUri, status: 'unknown', message: succeeded
      ? `AWS finished deploying ${name} but had not retired the previous version before the deadline; check hv_status in a few minutes.`
      : `${name} did not report the new image as fully rolled out before the deadline; it may still be starting.` };
  }
  const url = webServiceUrl(current);
  const result: EngineReleaseResult = { service: name, imageUri, ...(createdAt ? { resourceCreatedAt: createdAt } : {}), status: 'released', message: `Released to ${name}.`, ...(url ? { url } : {}) };
  if (recovery && !('record' in recovery)) result.alreadyServing = alreadyRunning;
  const configuration = recovery ? webRuntimeConfiguration(current) : undefined;
  if (configuration && current.createdAt && current.serviceArn === serviceArn && running(current)) {
    result.releaseIdentity = { serviceId: serviceArn, createdAt: current.createdAt.toISOString(), configuration };
  }
  if (!url) return result;
  try {
    const response = await fetchWithRetry(new URL(healthCheckPath, url), { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
    result.health = { status: response.status, path: healthCheckPath };
    if (healthCheckFailed(response.status, strictHealth)) Object.assign(result, { status: 'failed', message: `The new release is serving, but ${healthCheckPath} returned HTTP ${response.status}. Check hv_logs.` });
  } catch {
    Object.assign(result, { health: { status: 0, path: healthCheckPath }, status: 'unknown', message: `The new release is ready, but ${healthCheckPath} could not be reached to verify health.` });
  }
  if (result.status === 'released' && (readVerified || expectedCreatedAt || recovery) && !running(await read().catch(() => undefined))) {
    return { ...result, status: 'unknown', message: 'AWS could not confirm the same workload and image after its health check.' };
  }
  return result;
}

/** For scheduled jobs and queue-triggered workers, the live schedule anchors the workload identity. */
export async function awsReleaseCreationTime(target: AwsReleaseTarget, type: 'ecs-express' | 'ecs-service' | 'ecs-task', resource: string, queueWorker = false) {
  const cluster = `arn:aws:ecs:${target.region}:${target.accountId}:cluster/${target.prefix}`;
  const serviceArn = awsWebServiceArn(target, resource);
  if (type === 'ecs-express') {
    const value = (await ecsClient(target).send(new DescribeExpressGatewayServiceCommand({ serviceArn }))).service;
    return value?.serviceArn === serviceArn && value.status?.statusCode === 'ACTIVE' ? value.createdAt?.toISOString() : undefined;
  }
  if (type === 'ecs-service') {
    const read = await ecsClient(target).send(new DescribeServicesCommand({ cluster, services: [serviceArn] }));
    const value = read.services?.[0];
    return !read.failures?.length && read.services?.length === 1 && value?.serviceArn === serviceArn && value.status === 'ACTIVE' && value.clusterArn === cluster
      ? value.createdAt?.toISOString() : undefined;
  }
  const scheduler = new SchedulerClient({ region: target.region, credentials: target.credentials, maxAttempts: 1 });
  try {
    const scheduleName = queueWorker ? `${resource}-fallback` : resource;
    const schedule = await scheduler.send(new GetScheduleCommand({ GroupName: 'default', Name: scheduleName }));
    const arn = `arn:aws:scheduler:${target.region}:${target.accountId}:schedule/default/${scheduleName}`;
    if (queueWorker) {
      const wakeArn = `arn:aws:states:${target.region}:${target.accountId}:stateMachine:${resource}-wake`;
      return schedule.Arn === arn && schedule.Target?.Arn === wakeArn ? schedule.CreationDate?.toISOString() : undefined;
    }
    const family = `arn:aws:ecs:${target.region}:${target.accountId}:task-definition/${resource}`;
    // Identity only. Whether the schedule is switched on does not change which schedule it is.
    return schedule.Arn === arn && schedule.Target?.Arn === cluster && schedule.Target.EcsParameters?.TaskDefinitionArn === family
      ? schedule.CreationDate?.toISOString() : undefined;
  } finally { scheduler.destroy(); }
}

/**
 * The image in the latest revision of each task family, which is what OpenTofu compares a plan against.
 * A family that does not exist yet is left out. Any other failure is reported, never read as "does not exist".
 */
export async function awsLatestTaskImages(target: Pick<AwsReleaseTarget, 'region' | 'credentials'>, families: string[]): Promise<{ images: Record<string, string> } | { unknown: string }> {
  const ecs = new ECSClient({ region: target.region, credentials: target.credentials });
  try {
    const images: Record<string, string> = {};
    for (const family of families) {
      try {
        const task = (await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: family }))).taskDefinition;
        const image = task?.family === family ? task.containerDefinitions?.find(container => container.name === 'app')?.image : undefined;
        if (!image) return { unknown: `AWS returned no application image for the task ${family}.` };
        images[family] = image;
      } catch (error) {
        const refused = error as { name?: string; message?: string };
        if (refused.name === 'ClientException' && /Unable to describe task definition/i.test(refused.message ?? '')) continue;
        return { unknown: `AWS could not read the current image of the task ${family}. Check the AWS connection and plan again.` };
      }
    }
    return { images };
  } finally { ecs.destroy(); }
}

export async function currentAwsReleaseTask(target: AwsReleaseTarget, cluster: string, family: string, serviceArn?: string): Promise<string | undefined> {
  const ecs = ecsClient(target);
  if (!serviceArn) return (await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: family }))).taskDefinition?.taskDefinitionArn;
  return activeServiceTask(ecs, cluster, serviceArn);
}

export async function activeServiceTask(ecs: ECSClient, cluster: string, serviceArn: string): Promise<string | undefined> {
  const found = await ecs.send(new DescribeServicesCommand({ cluster, services: [serviceArn] }));
  const service = found.services?.[0];
  if (!found.failures?.length && found.services?.length === 1 && service?.serviceArn === serviceArn && service.clusterArn === cluster && service.status === 'ACTIVE') {
    return service.taskDefinition;
  }
}

/**
 * Registers a revision of the task family with the new image (keeping the
 * engine-managed settings of the latest revision) and moves the worker to it.
 * Scheduled jobs reference the family, so their next run uses the new revision.
 */
export async function releaseTask(target: AwsReleaseTarget, name: string, resource: string, imageUri: string, worker: boolean, exact?: { clusterArn: string; taskDefinitionArn: string; serviceArn?: string; expectedCreatedAt?: string; queueWorker?: boolean }, web?: { startCommand?: string }, options?: { cronPaused?: boolean }): Promise<EngineReleaseResult> {
  const ecs = ecsClient(target);
  const described = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: exact?.taskDefinitionArn ?? resource, include: ['TAGS'] }));
  const latest = described.taskDefinition;
  if (exact && latest?.taskDefinitionArn !== exact.taskDefinitionArn) return { service: name, status: 'unknown', message: 'AWS did not confirm the exact bound task definition before release.' };
  if (!latest?.containerDefinitions?.length) return { service: name, status: 'failed', message: `Task family ${resource} was not found. Run hv_plan scope="infrastructure" and hv_apply.` };
  const prior = taskDefinitionIdentity(latest.taskDefinitionArn);
  const family = exact ? latest.family : resource;
  if (!prior || prior.family !== latest.family || prior.familyArn !== `arn:aws:ecs:${target.region}:${target.accountId}:task-definition/${family}`) {
    return { service: name, status: 'unknown', message: 'AWS did not confirm the current task definition in this environment.' };
  }
  const app = latest.containerDefinitions.find(container => container.name === 'app');
  if (!app) return { service: name, status: 'unknown', message: 'AWS did not confirm the application container in the task definition.' };
  const { entryPoint: _entryPoint, command: _command, ...imageDefaults } = app;
  const releasedApp = web ? { ...imageDefaults, image: imageUri, ...(web.startCommand ? { command: ['sh', '-c', web.startCommand] } : {}) }
    : { ...app, image: imageUri };
  // DescribeTaskDefinition adds provider-owned fields that RegisterTaskDefinition does not accept.
  const { taskDefinitionArn, revision, status, requiresAttributes, compatibilities, registeredAt, registeredBy,
    deregisteredAt, deleteRequestedAt, ...configuration } = latest;
  const input: RegisterTaskDefinitionCommandInput = {
    ...configuration, family: latest.family!,
    containerDefinitions: latest.containerDefinitions.map(container => container.name === 'app' ? releasedApp : container),
    ...(described.tags?.length ? { tags: described.tags } : {}),
  };
  const type = worker ? 'ecs-service' : 'ecs-task';
  const queueWorker = Boolean(exact?.queueWorker);
  const readTime = () => awsReleaseCreationTime(target, type, prior.family, queueWorker).catch(() => undefined);
  const createdAt = exact?.expectedCreatedAt ?? (!exact && !worker ? await readTime() : undefined);
  if (exact?.expectedCreatedAt && await readTime() !== createdAt) {
    return { service: name, status: 'unknown', message: 'AWS could not verify the original workload before registering the task revision.' };
  }
  const registered = (await ecs.send(new RegisterTaskDefinitionCommand(input))).taskDefinition?.taskDefinitionArn;
  if (!registered) return { service: name, status: 'unknown', message: `Registering the new ${resource} revision had an unknown outcome.` };
  const next = taskDefinitionIdentity(registered);
  if (next?.familyArn !== prior.familyArn || next.revision <= prior.revision) return { service: name, status: 'unknown', message: 'AWS did not return a new revision in the bound task family.' };
  if (!worker) {
    if (createdAt && (await readTime() !== createdAt || await currentAwsReleaseTask(target, exact?.clusterArn ?? target.prefix, prior.family) !== registered)) {
      return { service: name, imageUri, taskDefinitionArn: registered, status: 'unknown', message: 'AWS could not verify the schedule still targets the restored task revision.' };
    }
    return { service: name, imageUri, taskDefinitionArn: registered, ...(createdAt ? { resourceCreatedAt: createdAt } : {}), status: 'released',
      message: queueWorker
        ? `Released to on-demand worker ${resource}; its next wake uses it.`
        : options?.cronPaused
          ? `Released to scheduled job ${resource}. Its schedule remains paused (cronPaused: true).`
          : `Released to scheduled job ${resource}; its next run uses it.` };
  }
  const serviceArn = exact?.serviceArn ?? awsWebServiceArn(target, resource);
  const cluster = exact?.clusterArn ?? `arn:aws:ecs:${target.region}:${target.accountId}:cluster/${target.prefix}`;
  const deadline = target.deadlineMs ?? Date.now() + 5 * 60_000;
  const result = { service: name, imageUri, taskDefinitionArn: registered };
  if (Date.now() >= deadline) return { ...result, status: 'unknown', message: 'The release deadline elapsed before updating the ECS service.' };
  if (createdAt && await readTime() !== createdAt) return { ...result, status: 'unknown', message: 'The original ECS service could not be verified before selecting its new task revision.' };
  await ecs.send(new UpdateServiceCommand({ cluster, service: serviceArn, taskDefinition: registered }));
  for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
    const observed = await ecs.send(new DescribeServicesCommand({ cluster, services: [serviceArn] }));
    const service = observed.services?.[0];
    if (observed.failures?.length || observed.services?.length !== 1 || service?.serviceArn !== serviceArn || service.clusterArn !== cluster || (createdAt && service.createdAt?.toISOString() !== createdAt)) return { ...result, status: 'unknown', message: 'AWS did not confirm the exact service after release.' };
    const primary = service.deployments?.filter(d => d.status === 'PRIMARY');
    if (primary?.length === 1 && primary[0]?.taskDefinition === registered) {
      const status = ecsWorkerRolloutStatus(service, primary[0]);
      if (status === 'failed') return { ...result, status, message: 'The current ECS rollout failed.' };
      if (status === 'ready' && service.taskDefinition === registered) return { ...result, resourceCreatedAt: service.createdAt?.toISOString(), status: 'released', message: service.desiredCount === 0
        ? `Released to ${resource} at zero desired tasks. The next task will use the new image.` : `AWS completed the rollout for ${resource}.` };
    }
    if (attempt < 59) await new Promise(done => setTimeout(done, Math.min(5000, Math.max(0, deadline - Date.now()))));
  }
  return { ...result, status: 'unknown', message: 'AWS did not confirm the exact current ECS rollout before the observation deadline.' };
}

/** Whether a web service exists: a public one through Express Mode, a private one as an ordinary service. */
export async function webServiceExists(target: AwsReleaseTarget, resource: string, isPublic: boolean): Promise<boolean | 'unknown'> {
  const serviceArn = awsWebServiceArn(target, resource);
  try {
    if (isPublic) return (await ecsClient(target).send(new DescribeExpressGatewayServiceCommand({ serviceArn }))).service?.serviceArn === serviceArn ? true : 'unknown';
    const found = await ecsClient(target).send(new DescribeServicesCommand({ cluster: target.prefix, services: [serviceArn] }));
    if (found.services?.length === 1 && found.services[0]!.serviceArn === serviceArn) return found.services[0]!.status === 'ACTIVE';
    return found.failures?.length === 1 && found.failures[0]!.reason === 'MISSING' ? false : 'unknown';
  } catch (error) {
    return error instanceof Error && ['ResourceNotFoundException', 'ServiceNotFoundException', 'ClusterNotFoundException'].includes(error.name) ? false : 'unknown';
  }
}
