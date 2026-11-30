import type { EngineReleaseResult } from '../../../domain/ports/infrastructure-engine.port.js';
import { cloudRunExecutionId } from './cloudrun-release-command.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';

/**
 * Cloud Run calls the engine makes beside OpenTofu: reading a workload,
 * switching its image, and running a job. Each write changes only the image and
 * is guarded by the resource's etag, so a concurrent change is never overwritten.
 */
const API = 'https://run.googleapis.com/v2';

export interface CloudRunTarget { gcpProjectId: string; region: string }
export type WorkloadKind = 'services' | 'jobs' | 'workerPools';

/** Present, absent or unknown: only a confirmed 404 is absence. */
export type CloudRunObservation<T> = { state: 'present'; value: T } | { state: 'absent' } | { state: 'unknown'; reason: string };

/** The single container of a service, or of a job's task template. */
export function workloadContainers(kind: WorkloadKind, value: Record<string, any>): Array<Record<string, any>> {
  const containers = kind === 'jobs' ? value.template?.template?.containers : value.template?.containers;
  return Array.isArray(containers) ? containers : [];
}

function cutoverImageReady(kind: WorkloadKind, workload: Record<string, any>): boolean {
  return workload.reconciling !== true && workload.terminalCondition?.state === 'CONDITION_SUCCEEDED'
    && !!workload.generation && workload.observedGeneration === workload.generation
    && (kind === 'jobs' || (!!workload.latestReadyRevision && workload.latestReadyRevision === workload.latestCreatedRevision));
}

export async function cloudRunGet(token: string, gcpProjectId: string, region: string, name: string, kind: WorkloadKind = 'services'): Promise<CloudRunObservation<Record<string, any>>> {
  const response = await fetchWithRetry(`${API}/projects/${gcpProjectId}/locations/${region}/${kind}/${name}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) return { state: 'absent' };
  if (!response.ok) return { state: 'unknown', reason: `Cloud Run returned HTTP ${response.status} for ${name}.` };
  return { state: 'present', value: await response.json() as Record<string, any> };
}

/** Google's error message (never request content), bounded for display. */
export async function googleErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: { message?: string } };
    return (body.error?.message ?? 'no details').slice(0, 300);
  } catch {
    return 'no details';
  }
}

/** Image-only, etag-guarded update of a scheduled job's task template; the next scheduled run uses it. */
export async function releaseJobImage(token: string, target: CloudRunTarget, resource: string, imageUri: string, reuseCurrent = false,
  expectedCommand?: string): Promise<Pick<EngineReleaseResult, 'status' | 'message' | 'url'> & { etag?: string }> {
  const url = `${API}/projects/${target.gcpProjectId}/locations/${target.region}/jobs/${resource}`;
  const observed = await cloudRunGet(token, target.gcpProjectId, target.region, resource, 'jobs');
  if (observed.state !== 'present') return { status: 'failed', message: observed.state === 'absent' ? `Job ${resource} does not exist.` : observed.reason };
  const containers = workloadContainers('jobs', observed.value).map((container) => ({ ...container }));
  if (containers.length !== 1) return { status: 'failed', message: `Job ${resource} must have exactly one container for an image release.` };
  if (expectedCommand && !commandMatches(containers[0]!, expectedCommand)) {
    return { status: 'unknown', message: `Cloud Run has not verified the reviewed command on job ${resource}.` };
  }
  if (reuseCurrent && containers[0]!.image === imageUri) return cutoverImageReady('jobs', observed.value)
    ? { status: 'released', message: `Job ${resource} already has the cutover image.`,
      ...(expectedCommand && { etag: observed.value.etag }) }
    : { status: 'unknown', message: `Cloud Run has not confirmed the cutover image for job ${resource} yet.` };
  containers[0]!.image = imageUri;
  // Jobs have no update mask: send the observed job back unchanged except for the image.
  // The etag still makes a concurrent change fail this release instead of being overwritten.
  const job = observed.value;
  const body = { ...job, template: { ...job.template, template: { ...job.template?.template, containers } } };
  const patch = await fetchWithRetry(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (patch.status === 409 || patch.status === 412) return { status: 'failed', message: `Job ${resource} changed while releasing. Nothing was overwritten; retry hv_deploy.` };
  if (!patch.ok) return { status: 'failed', message: `Cloud Run rejected the job image release (HTTP ${patch.status}): ${await googleErrorMessage(patch)}` };
  let operation = await patch.json() as { name?: string; done?: boolean; error?: { message?: string } };
  for (let attempt = 0; attempt < 100 && !operation.done && operation.name; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const polled = await readCloudRunOperation(token, operation.name);
    if (polled.ok) operation = await polled.json() as typeof operation;
  }
  if (!operation.done) return { status: 'unknown', message: `The job release for ${resource} did not finish in time.` };
  if (operation.error) return { status: 'failed', message: `Cloud Run could not update job ${resource}: ${operation.error.message ?? 'unknown error'}` };
  const after = await cloudRunGet(token, target.gcpProjectId, target.region, resource, 'jobs');
  if (after.state !== 'present' || workloadContainers('jobs', after.value)[0]?.image !== imageUri
    || (reuseCurrent && !cutoverImageReady('jobs', after.value))
    || (expectedCommand && !commandMatches(workloadContainers('jobs', after.value)[0]!, expectedCommand))) {
    return { status: 'unknown', message: `Job ${resource} did not report the new image.` };
  }
  return { status: 'released', message: `Released ${imageUri.split('@')[0]} to scheduled job ${resource}; its next run uses it.`,
    ...(expectedCommand && { etag: after.value.etag }) };
}

/** The container command for a declared start command; undefined means the image's own. */
export function startCommandFields(startCommand: string | undefined): { command?: string[]; args?: string[] } {
  return startCommand?.trim() ? { command: ['/bin/sh'], args: ['-lc', startCommand.trim()] } : {};
}

function commandMatches(container: Record<string, unknown>, startCommand: string | undefined): boolean {
  const desired = startCommandFields(startCommand);
  return JSON.stringify(container.command ?? []) === JSON.stringify(desired.command ?? [])
    && JSON.stringify(container.args ?? []) === JSON.stringify(desired.args ?? []);
}

export async function releaseImage(
  token: string, target: CloudRunTarget, resource: string, imageUri: string, kind: WorkloadKind = 'services',
  /** Services and workers: the declared start command travels with the image (absent: the image's own). */
  start?: { startCommand: string | undefined },
  reuseCurrent = false,
): Promise<Pick<EngineReleaseResult, 'status' | 'message' | 'url'>> {
  if (kind === 'jobs') return releaseJobImage(token, target, resource, imageUri, reuseCurrent);
  // Services and worker pools share the template shape and the masked image PATCH.
  const url = `${API}/projects/${target.gcpProjectId}/locations/${target.region}/${kind}/${resource}`;
  const observed = await cloudRunGet(token, target.gcpProjectId, target.region, resource, kind);
  if (observed.state !== 'present') {
    return { status: 'failed', message: observed.state === 'absent' ? `Service ${resource} does not exist. Re-run hv_plan scope="infrastructure".` : observed.reason };
  }
  const current = observed.value;
  const containers = Array.isArray(current.template?.containers) ? current.template.containers.map((c: Record<string, unknown>) => ({ ...c })) : [];
  if (containers.length !== 1) return { status: 'failed', message: `Service ${resource} must have exactly one container for an image release.` };
  if (reuseCurrent && containers[0].image === imageUri) {
    if (!start || commandMatches(containers[0], start.startCommand)) {
      if (!cutoverImageReady(kind, current)) {
        return { status: 'unknown', message: `The cutover image for ${resource} has not become ready yet.` };
      }
      return { status: 'released', message: `Cloud Run verified the cutover image for ${resource}.`,
        ...(typeof current.uri === 'string' ? { url: current.uri } : {}) };
    }
  }
  containers[0].image = imageUri;
  if (start) {
    delete containers[0].command;
    delete containers[0].args;
    Object.assign(containers[0], startCommandFields(start.startCommand));
  }
  // Only the image and its start command change; every other field is sent back exactly as observed.
  const patch = await fetchWithRetry(`${url}?updateMask=template.containers`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ etag: current.etag, template: { containers } }),
  });
  if (patch.status === 409 || patch.status === 412) {
    return { status: 'failed', message: `Service ${resource} changed while releasing (concurrent update). Nothing was overwritten; retry hv_deploy.` };
  }
  if (!patch.ok) return { status: 'failed', message: `Cloud Run rejected the image release (HTTP ${patch.status}): ${await googleErrorMessage(patch)}` };
  const operation = await patch.json() as { name?: string; done?: boolean; error?: { message?: string } };
  const deadline = Date.now() + 10 * 60 * 1000;
  let done = operation.done === true;
  let error = operation.error;
  while (!done && operation.name && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const polled = await readCloudRunOperation(token, operation.name);
    if (!polled.ok) continue;
    const body = await polled.json() as { done?: boolean; error?: { message?: string } };
    done = body.done === true;
    error = body.error;
  }
  if (!done) return { status: 'unknown', message: `The release of ${resource} did not finish in time. Check hv_status before retrying.` };
  if (error) return { status: 'failed', message: `Cloud Run could not roll out the new image: ${error.message ?? 'unknown error'}` };
  const after = await cloudRunGet(token, target.gcpProjectId, target.region, resource, kind);
  if (after.state !== 'present') return { status: 'unknown', message: 'The release finished but the service could not be observed.' };
  const running = after.value.template?.containers?.[0]?.image;
  const ready = after.value.terminalCondition?.state === 'CONDITION_SUCCEEDED' && after.value.latestReadyRevision === after.value.latestCreatedRevision;
  if (running !== imageUri || !ready || (reuseCurrent && !cutoverImageReady(kind, after.value))) return { status: 'unknown', message: 'The service did not report the new image as ready.' };
  return { status: 'released', message: `Released ${imageUri.split('@')[0]} to ${resource}.`, ...(typeof after.value.uri === 'string' ? { url: after.value.uri } : {}) };
}

/** Starts one execution of a job. Attempted once: a thrown error means the outcome is unknown. */
export function startCloudRunJob(token: string, target: CloudRunTarget, job: string, etag?: string): Promise<Response> {
  return fetch(`${API}/projects/${target.gcpProjectId}/locations/${target.region}/jobs/${job}:run`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ etag }),
  });
}

/** A job run Hypervibe started and has not yet seen finish. Saved before the start so a retry never starts a second one blindly. */
export interface PendingJobRun {
  image: string; startedAt: string; accepted?: true; execution?: string; cutoverReleaseId?: string;
  cutoverJob?: CloudRunTarget & { name: string };
}

interface JobExecution { name?: string; createTime?: string; completionTime?: string; succeededCount?: number; failedCount?: number; cancelledCount?: number; template?: { containers?: Array<{ image?: string }> } }
export type JobRunResult = { execution?: string; status: 'released' | 'failed' | 'unknown'; message: string };

function executionStatus(execution: JobExecution): JobRunResult['status'] {
  const counts = [execution.succeededCount, execution.failedCount, execution.cancelledCount];
  if (counts.some((count) => count !== undefined && (!Number.isSafeInteger(count) || count < 0))) return 'unknown';
  if ((execution.failedCount ?? 0) > 0 || (execution.cancelledCount ?? 0) > 0) return 'failed';
  return (execution.succeededCount ?? 0) > 0 ? 'released' : 'unknown';
}

/** A start is not always listed at once; within this window "not listed" does not mean "never started". */
const START_VISIBILITY_MS = 2 * 60_000;

/**
 * Runs a one-off job (the release command) at most once per start Hypervibe makes.
 * The pending record is saved before the start request and cleared only after the
 * run was seen to finish. A retry first reconciles that record: it waits on a run
 * that is still going, accepts one that already succeeded, and starts again only
 * after a confirmed failure or a confirmed absence. An unreadable run starts nothing.
 */
export async function runCloudRunJobOnce(
  token: () => Promise<string>, target: CloudRunTarget, job: string, imageUri: string,
  pending: PendingJobRun | undefined, save: (next: PendingJobRun | undefined) => void,
  options: { pollMs?: number; deadlineMs?: number; now?: () => number; saveSuccess?: (result: JobRunResult) => void; observeOnly?: boolean;
    /** A cutover starts the exact verified Job version. Null permits only observation of an existing execution. */
    verifiedJobEtag?: string | null } = {},
): Promise<JobRunResult> {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 5000;
  const deadline = Date.now() + (options.deadlineMs ?? 30 * 60_000);
  const jobResource = `projects/${target.gcpProjectId}/locations/${target.region}/jobs/${job}`;
  const jobUrl = `${API}/${jobResource}`;
  const stillRunning: JobRunResult = { status: 'unknown', message: 'The release command is still running. Run hv_deploy again to keep waiting; it will not start a second run. No service was switched.' };
  const unreadable: JobRunResult = { status: 'unknown', message: 'An earlier release command run could not be read, so nothing was started. Run hv_deploy again; it checks that run before starting another. No service was switched.' };
  const read = async (url: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const response = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${await token()}` } });
      return response.ok ? await response.json() as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const finish = (execution: JobExecution, adopted: boolean): JobRunResult => {
    const status = executionStatus(execution);
    if (status === 'unknown') {
      return { status, execution: execution.name, message: 'Cloud Run has not confirmed whether the release command succeeded or failed. Its run is retained for the next hv_deploy. No service was switched.' };
    }
    if (status === 'failed') {
      save(undefined);
      return { status, execution: execution.name, message: 'Cloud Run reported an unsuccessful release command task. No service was switched.' };
    }
    const result = { status, execution: execution.name, message: adopted ? 'The release command already finished successfully for this image; it was not run again.' : 'The release command finished successfully.' };
    if (options.saveSuccess) options.saveSuccess(result);
    else save(undefined);
    return result;
  };
  const waitFor = async (name: string, adopted: boolean): Promise<JobRunResult> => {
    for (;;) {
      const execution = await read(`${API}/${name}`) as JobExecution | undefined;
      if (execution && execution.name !== name) return unreadable;
      if (execution?.completionTime) return finish(execution, adopted);
      if (Date.now() >= deadline) return { ...(execution ? stillRunning : unreadable), execution: name };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  };

  if (pending && pending.image === imageUri) {
    let name = pending.execution;
    if (!name) {
      // The start response was lost: find the run that request created, if any.
      const since = Date.parse(pending.startedAt) - 60_000;
      const found: JobExecution[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const listed = await read(`${jobUrl}/executions?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`) as { executions?: JobExecution[]; nextPageToken?: string } | undefined;
        if (!listed) return unreadable;
        found.push(...(listed.executions ?? []));
        pageToken = listed.nextPageToken;
        if (!pageToken) break;
      }
      if (pageToken) return unreadable;
      const matches = found.filter((execution) => execution.template?.containers?.[0]?.image === imageUri && Date.parse(execution.createTime ?? '') >= since);
      if (matches.length > 1 || (matches.length === 1 && !cloudRunExecutionId(jobResource, matches[0]?.name))) return unreadable;
      name = matches[0]?.name;
      if (!name && pending.accepted) {
        return { status: 'unknown', message: 'Cloud Run accepted the earlier release command, but its execution could not be identified. No new run was started.' };
      }
      if (!name && now() - Date.parse(pending.startedAt) < START_VISIBILITY_MS) {
        return { status: 'unknown', message: 'A release command was started moments ago and is not visible in Cloud Run yet, so nothing was started. Run hv_deploy again in a couple of minutes. No service was switched.' };
      }
    }
    if (name) {
      if (!cloudRunExecutionId(jobResource, name)) return unreadable;
      const execution = await read(`${API}/${name}`) as JobExecution | undefined;
      if (!execution) return { ...unreadable, execution: name };
      if (execution.name !== name) return unreadable;
      if (pending.execution !== name) save({ ...pending, execution: name });
      if (!execution.completionTime) return waitFor(name, true);
      if (options.observeOnly || executionStatus(execution) !== 'failed') return finish(execution, true);
      // The recorded run failed: a new run is the user's retry.
    }
  }

  if (options.observeOnly) return { status: 'unknown', message: 'The preceding cutover command has no verified terminal execution yet.' };
  if (options.verifiedJobEtag === null) return { status: 'unknown', message: 'Cloud Run did not report a version for the verified cutover job. Resume the cutover to check the job again.' };
  const record: PendingJobRun = { image: imageUri, startedAt: new Date(now()).toISOString() };
  save(record);
  let started: Response;
  try {
    started = await startCloudRunJob(await token(), target, job, options.verifiedJobEtag);
  } catch {
    return { status: 'unknown', message: 'Starting the release command had an unknown outcome. Run hv_deploy again: it looks for that run before starting another. No service was switched.' };
  }
  if (!started.ok) {
    save(undefined);
    if (options.verifiedJobEtag && (started.status === 409 || started.status === 412)) {
      return { status: 'failed', message: `Cloud Run rejected the cutover job version (HTTP ${started.status}). Review the changed job before continuing.` };
    }
    return { status: 'failed', message: `The release command could not start (HTTP ${started.status}): ${await googleErrorMessage(started)}` };
  }
  // Acceptance survives an unreadable operation or an empty execution listing.
  const accepted = { ...record, accepted: true as const };
  save(accepted);
  let operation = await started.json() as { name?: string; done?: boolean; error?: { message?: string }; metadata?: { name?: string }; response?: JobExecution };
  let execution: string | undefined;
  for (;;) {
    for (const name of [operation.metadata?.name, operation.response?.name]) {
      if (name === undefined) continue;
      if (!cloudRunExecutionId(jobResource, name) || (execution && name !== execution)) {
        save(accepted);
        return { status: 'unknown', message: 'Cloud Run reported a conflicting release execution. No service was switched.' };
      }
      if (!execution) {
        execution = name;
        save({ ...accepted, execution });
      }
    }
    if (operation.done || !operation.name || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const polled = await readCloudRunOperation(await token(), operation.name).catch(() => undefined);
    if (polled?.ok) operation = await polled.json() as typeof operation;
  }
  if (!operation.done) return { ...stillRunning, execution };
  if (operation.error) {
    save(undefined);
    return { execution, status: 'failed', message: `The release command failed: ${operation.error.message ?? 'Cloud Run reported an execution error'}. No service was switched.` };
  }
  return finish({ ...operation.response, name: execution }, false);
}

/** Reads a long-running operation by its full name. */
export function readCloudRunOperation(token: string, operationName: string, signal?: AbortSignal): Promise<Response> {
  return fetchWithRetry(`${API}/${operationName}`, { signal, headers: { Authorization: `Bearer ${token}` } });
}

/** The most recent run of an on-demand worker's waker workflow. */
export function latestWakerExecution(token: string, target: CloudRunTarget, workerPool: string): Promise<Response> {
  return fetchWithRetry(`https://workflowexecutions.googleapis.com/v1/projects/${target.gcpProjectId}/locations/${target.region}/workflows/${workerPool}-waker/executions?pageSize=1&view=FULL`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

/** One request against a project's jobs collection: create (`?jobId=`), run (`/<id>:run`) or delete (`/<id>`). */
export function cloudRunJobRequest(token: string, target: CloudRunTarget, suffix: string, init: RequestInit = {}): Promise<Response> {
  return fetchWithRetry(`${API}/projects/${target.gcpProjectId}/locations/${target.region}/jobs${suffix}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}
