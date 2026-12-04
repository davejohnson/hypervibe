import { healthCheckFailed } from '../../../domain/services/release-health.js';
import { azureBuildTaskContent } from './azure-build-task.js';
import type { EngineReleaseResult } from '../../../domain/ports/infrastructure-engine.port.js';
import { generatedContainerDockerfile } from '../../../domain/services/generated-container.js';
import type { ProjectRuntime } from '../../../domain/spec/project-runtime.js';
import { ARM, AZURE_SCOPES, azureError, azureRest, type AzureTokenProvider, type RestResult } from './azure-ops.client.js';

/**
 * Azure calls a release makes: build an image with ACR Tasks, then point a
 * Container App or job at it. Orchestration, receipts and bindings stay in the
 * application layer; this module only talks to Azure.
 */
/** One packaged commit: its SHA and the tar.gz source archive to build. */
export interface AzureBuildSource { commitSha: string; archive: Buffer }

/** The one image repository of a project's registry; every environment's workloads run from it. */
export const AZURE_IMAGE_REPOSITORY = 'app';
export const AZURE_DOCKERFILE = '.hypervibe-azure.Dockerfile';
const TASKS_API = 'api-version=2019-06-01-preview';
export const APPS_API = 'api-version=2024-03-01';

/** The repository's Dockerfile, or the generated one; Container Apps need nothing added. */
export function azureReleaseDockerfile(params: { repositoryDockerfile?: string; runtime?: ProjectRuntime; startCommand?: string }): string {
  if (params.repositoryDockerfile) return params.repositoryDockerfile;
  return generatedContainerDockerfile(params.runtime ?? (() => { throw new Error('No repository Dockerfile and no project runtime: run hv_spec to review the runtime.'); })(), params.startCommand);
}

/**
 * Builds a commit with ACR Tasks (no local Docker): upload the archive to the
 * registry's build-source blob, schedule a Docker build, wait, and return the
 * digest-pinned image from the run's output.
 */
export async function buildWithAcrTasks(tokens: AzureTokenProvider, params: { registryId: string; loginServer: string; source: AzureBuildSource; taskId?: string; pollMs?: number; timeoutMs?: number; deadlineMs?: number }): Promise<{ image: string; logsUrl?: string } | { error: string; unknown?: boolean; logsUrl?: string }> {
  if (params.deadlineMs && Date.now() >= params.deadlineMs) return { error: 'The release deadline elapsed before the build started.' };
  const registry = `${ARM}${params.registryId}`;
  const upload = await azureRest(tokens, AZURE_SCOPES.arm, 'POST', `${registry}/listBuildSourceUploadUrl?${TASKS_API}`);
  if (upload.status !== 200 || typeof upload.body.uploadUrl !== 'string') return { error: `ACR did not give an upload address (${azureError(upload)}).` };
  const put = await tokens.fetchImpl(upload.body.uploadUrl, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/gzip' }, body: new Uint8Array(params.source.archive), signal: AbortSignal.timeout(Math.max(1, Math.min(10 * 60_000, (params.deadlineMs ?? Date.now() + 10 * 60_000) - Date.now()))) });
  await put.body?.cancel();
  if (put.status !== 201) return { error: `Uploading the source to ACR failed (HTTP ${put.status}).` };
  const values = [{ name: 'IMAGE_TAG', value: params.source.commitSha, isSecret: false }];
  const request = params.taskId ? {
    type: 'TaskRunRequest', taskId: params.taskId,
    overrideTaskStepProperties: { contextPath: upload.body.relativePath, values },
  } : {
    type: 'EncodedTaskRunRequest', encodedTaskContent: Buffer.from(azureBuildTaskContent()).toString('base64'), values,
    sourceLocation: upload.body.relativePath, platform: { os: 'Linux', architecture: 'amd64' }, agentConfiguration: { cpu: 2 }, timeout: 3600,
  };
  if (params.deadlineMs && Date.now() >= params.deadlineMs) return { error: 'The release deadline elapsed after uploading source; no build was started.' };
  const scheduled = await azureRest(tokens, AZURE_SCOPES.arm, 'POST', `${registry}/scheduleRun?${TASKS_API}`, request);
  const runId = (scheduled.body.properties as { runId?: string } | undefined)?.runId ?? (scheduled.body.name as string | undefined);
  if (![200, 201, 202].includes(scheduled.status) || !runId) {
    const code = (scheduled.body.error as { code?: string } | undefined)?.code;
    return { error: code === 'TasksOperationsNotAllowed'
      ? 'Microsoft pauses ACR Tasks on free-credit (trial or student) subscriptions. Upgrade the subscription to pay-as-you-go in the Azure portal, then deploy again.'
      : `ACR did not start the build (${azureError(scheduled)}).` };
  }
  // A portal link, never the signed log URL (anyone holding that can read the log).
  const logsUrl = `https://portal.azure.com/#resource${params.registryId}/runs`;
  const deadline = params.deadlineMs ?? Date.now() + (params.timeoutMs ?? 35 * 60_000);
  for (;;) {
    const run = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${registry}/runs/${runId}?${TASKS_API}`).catch(() => undefined);
    const properties = (run?.body.properties ?? {}) as { status?: string; outputImages?: Array<{ repository?: string; tag?: string; digest?: string }> };
    if (properties.status === 'Succeeded') {
      const digest = properties.outputImages?.find((image) => image.repository === AZURE_IMAGE_REPOSITORY)?.digest;
      if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) return { error: 'The build finished without an image digest; refusing to release a mutable tag.', ...(logsUrl ? { logsUrl } : {}) };
      return { image: `${params.loginServer}/${AZURE_IMAGE_REPOSITORY}@${digest}`, ...(logsUrl ? { logsUrl } : {}) };
    }
    if (properties.status && ['Failed', 'Canceled', 'Error', 'Timeout'].includes(properties.status)) {
      return { error: `The image build (ACR run ${runId}) ${properties.status.toLowerCase()}; see its log.`, logsUrl };
    }
    if (Date.now() > deadline) return { error: 'The image build is still running.', unknown: true, ...(logsUrl ? { logsUrl } : {}) };
    await new Promise((done) => setTimeout(done, params.pollMs ?? 10_000));
  }
}

/**
 * Whether a response is Azure's own page rather than the app's: the gateway's
 * 502/503/504 while no replica answers, or the "stopped or does not exist" page.
 */
export function azurePlatformError(status: number, body: string): string | undefined {
  if (status === 502 || status === 503 || status === 504) return `HTTP ${status} from the Container Apps gateway`;
  if (status === 404 && /Container App/i.test(body) && /(does not exist|stopped)/i.test(body)) return 'the Container Apps "stopped or does not exist" page';
  return undefined;
}

interface AppProperties {
  template?: Record<string, unknown>;
  provisioningState?: string;
  latestRevisionName?: string;
  latestReadyRevisionName?: string;
  configuration?: { activeRevisionsMode?: string; ingress?: { fqdn?: string } };
}

function exactId(body: Record<string, unknown>, id: string): boolean {
  return typeof body.id === 'string' && body.id.toLowerCase() === id.toLowerCase();
}

export interface AzureServingRevision { revisionId: string; image: string; hostname: string }

async function activeRevision(tokens: AzureTokenProvider, id: string, ready?: string) {
  if (!ready || !/^[a-z0-9-]+$/i.test(ready)) return;
  const revisionId = `${id}/revisions/${ready}`;
  const revision = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${revisionId}?${APPS_API}`);
  const properties = revision.body.properties as { active?: boolean; trafficWeight?: number; provisioningState?: string; healthState?: string;
    template?: { containers?: Array<{ name?: string; image?: string }> } } | undefined;
  const image = properties?.template?.containers?.find(container => container.name === 'app')?.image;
  if (revision.status !== 200 || !exactId(revision.body, revisionId) || !image || properties?.active !== true) return;
  return { revisionId, image, trafficWeight: properties.trafficWeight, health: properties.healthState, provisioned: properties.provisioningState === 'Provisioned' };
}

async function routedRevision(tokens: AzureTokenProvider, id: string, app: AppProperties, hostname: string) {
  if (app.configuration?.activeRevisionsMode !== 'Single' || app.configuration.ingress?.fqdn !== hostname) return;
  const revision = await activeRevision(tokens, id, app.latestReadyRevisionName);
  if (revision && (revision.trafficWeight === undefined || revision.trafficWeight === 100)) return { ...revision, hostname };
}

async function workerReleaseStatus(tokens: AzureTokenProvider, id: string, app: AppProperties, image: string): Promise<EngineReleaseResult['status']> {
  if (app.provisioningState === 'Failed') return 'failed';
  if (app.provisioningState !== 'Succeeded' || !runsImage(app.template, image) || app.latestRevisionName !== app.latestReadyRevisionName) return 'unknown';
  const revision = await activeRevision(tokens, id, app.latestReadyRevisionName);
  if (!revision || revision.image !== image) return 'unknown';
  if (revision.health === 'Unhealthy') return 'failed';
  return revision.provisioned && revision.health === 'Healthy' ? 'released' : 'unknown';
}

export function runsImage(template: Record<string, unknown> | undefined, image: string): boolean {
  return ((template?.containers ?? []) as Array<{ name?: string; image?: string }>).some((container) => container.name === 'app' && container.image === image);
}

/** Swaps the image in a Container App or job template; only the running image changes, so the engine sees no drift. */
export function templateWithImage(template: Record<string, unknown>, image: string): Record<string, unknown> {
  const { revisionSuffix: _suffix, ...rest } = template as { revisionSuffix?: string; containers?: Array<Record<string, unknown>> };
  return { ...rest, containers: ((template.containers ?? []) as Array<Record<string, unknown>>).map((container) => container.name === 'app' ? { ...container, image } : container) };
}

interface AzureWorkloadRelease {
  id: string; name: string; image: string; waitMs?: number; retryMs?: number;
  /** CI also checks the bound region and managed environment on each workload read. */
  readCurrent?: () => Promise<RestResult>;
  expectedCreatedAt?: string;
}
export function azureWorkloadCreatedAt(body: Record<string, unknown>) {
  const value = (body.systemData as { createdAt?: unknown } | undefined)?.createdAt;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}
async function readCurrent(tokens: AzureTokenProvider, params: AzureWorkloadRelease): Promise<RestResult> {
  const result = await (params.readCurrent?.() ?? azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${params.id}?${APPS_API}`));
  if (params.expectedCreatedAt && (result.status !== 200 || !exactId(result.body, params.id) || azureWorkloadCreatedAt(result.body) !== params.expectedCreatedAt)) {
    throw new Error('Azure did not confirm the original workload creation time.');
  }
  return result;
}
interface AzureAppRelease extends AzureWorkloadRelease {
  healthCheckPath?: string; strictHealth?: boolean; web: boolean; fetchTimeoutMs?: number; originalHostname?: string;
}
type AzureAppResult = EngineReleaseResult & { observedServing?: AzureServingRevision };

export async function releaseAzureApp(tokens: AzureTokenProvider, params: AzureAppRelease): Promise<AzureAppResult> {
  const { id, name, image } = params;
  const endpoint = `${ARM}${id}?${APPS_API}`;
  const unknown = (message: string): EngineReleaseResult => ({ service: name, imageUri: image, status: 'unknown', message });
  const current = await readCurrent(tokens, params);
  if (current.status === 404) return { service: name, status: 'failed', message: `${name} does not exist yet. Run hv_plan scope="infrastructure" and hv_apply.` };
  if (current.status !== 200 || !exactId(current.body, id)) return unknown('Azure could not confirm the exact current workload.');
  const resourceCreatedAt = azureWorkloadCreatedAt(current.body);
  params = { ...params, expectedCreatedAt: resourceCreatedAt };
  const before = current.body.properties as AppProperties | undefined;
  if (!before?.template || !Array.isArray(before.template.containers) || !before.template.containers.some(c => c?.name === 'app')) return unknown('Azure did not return the existing app container.');
  const hostname = params.originalHostname ?? before.configuration?.ingress?.fqdn;
  const path = params.healthCheckPath ?? '/';
  if (params.web && (!hostname || !/^[a-z0-9.-]+$/i.test(hostname) || before.configuration?.ingress?.fqdn !== hostname || before.configuration.activeRevisionsMode !== 'Single'
    || !path.startsWith('/') || new URL(path, `https://${hostname}`).origin !== `https://${hostname}`)) return unknown('Azure could not confirm single-revision routing on the original app hostname.');

  let app = before;
  let updateProblem: EngineReleaseResult | undefined;
  if (!runsImage(before.template, image)) {
    if (typeof current.body.location !== 'string' || !current.body.location) return unknown('Azure did not return the existing app location required for an update.');
    const patched = await azureRest(tokens, AZURE_SCOPES.arm, 'PATCH', endpoint, { location: current.body.location, properties: { template: templateWithImage(before.template, image) } }).catch(() => undefined);
    if (!patched || patched.status >= 500) updateProblem = unknown('Azure could not confirm whether it accepted the update.');
    else if (![200, 201, 202].includes(patched.status)) updateProblem = { service: name, imageUri: image, status: 'failed', message: `Azure rejected the release (${azureError(patched)}).` };
  }
  const deadline = Date.now() + (params.waitMs ?? 10 * 60_000);
  let refresh = !runsImage(before.template, image);
  for (;;) {
    if (refresh) {
      const observed = await readCurrent(tokens, params).catch(() => undefined);
      const properties = observed?.body.properties as AppProperties | undefined;
      if (observed?.status !== 200 || !exactId(observed.body, id) || !properties) return unknown('Azure could not confirm the workload after the release attempt.');
      app = properties;
    }
    if (!params.web) {
      if (updateProblem) return updateProblem;
      const status = await workerReleaseStatus(tokens, id, app, image).catch(() => 'unknown');
      if (status === 'released') return { service: name, imageUri: image, resourceCreatedAt, status, message: `Azure verified the active worker revision for ${name}.` };
      if (status === 'failed') return { service: name, imageUri: image, status, message: `Azure reported a failed or unhealthy worker revision for ${name}.` };
      if (Date.now() >= deadline) return unknown('Azure did not confirm a healthy active worker revision on the requested image.');
    } else if (updateProblem || app.provisioningState === 'Failed' || Date.now() >= deadline
      || (app.provisioningState === 'Succeeded' && runsImage(app.template, image) && app.latestRevisionName && app.latestRevisionName === app.latestReadyRevisionName)) break;
    refresh = true;
    await new Promise(done => setTimeout(done, params.retryMs ?? 5000));
  }
  const result = await checkWebRoute(tokens, params, app, hostname!, updateProblem);
  return { ...result, ...(result.status === 'released' && resourceCreatedAt ? { resourceCreatedAt } : {}) };
}

/** Planning reads an existing web release without issuing an update. */
export async function inspectAzureWorkloadImage(tokens: AzureTokenProvider, params: AzureAppRelease): Promise<'verified' | 'absent' | 'unknown'> {
  const current = await readCurrent(tokens, params);
  if (current.status === 404) return 'absent';
  const app = current.body.properties as AppProperties | undefined;
  if (current.status !== 200 || !exactId(current.body, params.id) || app?.provisioningState !== 'Succeeded' || !runsImage(app.template, params.image)) return 'unknown';
  if (!params.web) {
    if (params.id.includes('/jobs/')) return 'verified';
    return await workerReleaseStatus(tokens, params.id, app, params.image) === 'released' ? 'verified' : 'unknown';
  }
  const hostname = app.configuration?.ingress?.fqdn;
  if (!hostname || !/^[a-z0-9.-]+$/i.test(hostname)
    || (params.originalHostname && params.originalHostname !== hostname)) return 'unknown';
  const checked = await checkWebRoute(tokens, { ...params, fetchTimeoutMs: 0 }, app, hostname);
  return checked.status === 'released' ? 'verified' : 'unknown';
}

async function checkWebRoute(tokens: AzureTokenProvider, params: AzureAppRelease, app: AppProperties, hostname: string, updateProblem?: EngineReleaseResult): Promise<AzureAppResult> {
  const { id, name, image } = params;
  const path = params.healthCheckPath ?? '/';
  const ready = app.provisioningState === 'Succeeded' && runsImage(app.template, image);
  const route = await routedRevision(tokens, id, app, hostname).catch(() => undefined);
  if (!route) return { service: name, imageUri: image, status: 'unknown', message: 'Azure could not confirm which revision receives traffic on the original app hostname.' };
  const routed = `Azure routes ${hostname} to ${route.revisionId} (${route.image}).`;
  // Wake a scaled-to-zero revision before asking Azure for its final health.
  const url = `https://${hostname}`;
  if (!path.startsWith('/') || new URL(path, url).origin !== url) return { service: name, status: 'unknown', message: 'The health path does not target the original hostname.' };
  const until = Date.now() + (params.fetchTimeoutMs ?? 3 * 60_000);
  let status: number; let platform: string | undefined;
  for (;;) {
    try {
      const response = await tokens.fetchImpl(new URL(path, url), { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      status = response.status; platform = azurePlatformError(status, (await response.text()).slice(0, 4096));
    } catch { status = 0; platform = 'no answer'; }
    if (!platform || Date.now() >= until) break;
    await new Promise(done => setTimeout(done, params.retryMs ?? 10_000));
  }
  const checked = { service: name, imageUri: image, url, health: { status, path } };
  const after = await readCurrent(tokens, params).catch(() => undefined);
  const final = after?.body.properties as AppProperties | undefined;
  const observed = after?.status === 200 && exactId(after.body, id) && final ? await routedRevision(tokens, id, final, hostname).catch(() => undefined) : undefined;
  if (!observed || observed.revisionId !== route.revisionId || observed.image !== route.image) {
    return { ...checked, status: 'unknown', message: 'Azure could not confirm the same serving revision after the HTTP check.' };
  }
  const observedResult = { ...checked, observedServing: { hostname: route.hostname, revisionId: route.revisionId, image: route.image } };
  const observation = `${routed} ${path} returned ${status ? `HTTP ${status}` : 'no answer'}.`;
  if (updateProblem) return { ...observedResult, status: updateProblem.status, message: `${updateProblem.message} ${observation}` };
  if (!ready || route.image !== image || final?.provisioningState !== 'Succeeded' || !runsImage(final.template, image)
    || app.latestRevisionName !== app.latestReadyRevisionName || final.latestRevisionName !== final.latestReadyRevisionName) {
    return { ...observedResult, status: app.provisioningState === 'Failed' ? 'failed' : 'unknown', message: `The candidate did not complete rollout. ${observation}${app.provisioningState === 'Failed' ? ' Check hv_logs and deploy a corrected commit.' : ''}` };
  }
  if (!status) return { ...observedResult, status: 'unknown', message: `Hypervibe could not reach ${url}${path} to verify the release. ${routed}` };
  if (platform) return { ...observedResult, status: 'failed', message: `The new release did not start (${platform}). ${routed} Check hv_logs.` };
  if (observed.health === 'Unhealthy') return { ...observedResult, status: 'failed', message: `Azure reports the routed revision unhealthy. ${routed} Check hv_logs.` };
  if (status < 200 || healthCheckFailed(status, params.strictHealth === true)) {
    return { ...observedResult, status: 'failed', message: `${path} returned HTTP ${status}. ${routed} Check hv_logs.` };
  }
  if (!observed.provisioned || observed.health !== 'Healthy') return { ...observedResult, status: 'unknown', message: `Azure has not confirmed revision health. ${routed}` };
  return { ...observedResult, status: 'released', message: `Released to ${name}. ${routed}` };
}

export async function releaseAzureJob(tokens: AzureTokenProvider, params: AzureWorkloadRelease): Promise<EngineReleaseResult> {
  const current = await readCurrent(tokens, params);
  if (current.status === 404) return { service: params.name, status: 'failed', message: `${params.name} does not exist yet. Run hv_plan scope="infrastructure" and hv_apply.` };
  if (current.status !== 200) return { service: params.name, status: 'unknown', message: `${params.name} could not be read (${azureError(current)}).` };
  if (!exactId(current.body, params.id)) return { service: params.name, status: 'unknown', message: 'Azure did not confirm the exact current job identity.' };
  const resourceCreatedAt = azureWorkloadCreatedAt(current.body);
  params = { ...params, expectedCreatedAt: resourceCreatedAt };
  const before = current.body.properties as AppProperties | undefined;
  if (!before?.template) return { service: params.name, status: 'unknown', message: 'Azure did not return the existing job template.' };
  let observed = current;
  const changed = !runsImage(before.template, params.image);
  if (changed) {
    const patched = await azureRest(tokens, AZURE_SCOPES.arm, 'PATCH', `${ARM}${params.id}?${APPS_API}`, { properties: { template: templateWithImage(before.template, params.image) } });
    if (![200, 201, 202].includes(patched.status)) return { service: params.name, imageUri: params.image, status: patched.status >= 500 ? 'unknown' : 'failed', message: `Azure did not confirm the job update (${azureError(patched)}).` };
    observed = await readCurrent(tokens, params);
  }
  const result = { service: params.name, imageUri: params.image, resourceCreatedAt };
  const deadline = Date.now() + (params.waitMs ?? 5 * 60_000);
  for (;;) {
    const job = observed.body.properties as AppProperties | undefined;
    if (observed.status !== 200 || !exactId(observed.body, params.id)) return { ...result, status: 'unknown', message: 'Azure could not confirm the exact scheduled job after release.' };
    if (job?.provisioningState === 'Failed') return { ...result, status: 'failed', message: 'Azure reports that the scheduled job failed to provision.' };
    if (job?.provisioningState === 'Succeeded' && runsImage(job.template, params.image)) return { ...result, status: 'released', message: `Released to scheduled job ${params.name}; its next run uses it.` };
    if (Date.now() >= deadline) return { ...result, status: 'unknown', message: 'Azure has not confirmed the new scheduled job image. Check hv_status before retrying.' };
    await new Promise(done => setTimeout(done, params.retryMs ?? 5000));
    observed = await readCurrent(tokens, params);
  }
}
