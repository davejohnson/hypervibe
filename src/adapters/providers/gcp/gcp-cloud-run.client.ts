import type { EngineReleaseResult } from '../../../domain/ports/infrastructure-engine.port.js';
import {
  classifyHttpFailure,
  failureDiagnostic,
  parseRetryAfterSeconds,
  sanitizeProviderCode,
  type FailureDiagnostic,
} from '../../../domain/errors/failure-diagnostic.js';
import { cloudRunExecutionId } from './cloudrun-release-command.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import {
  GCP_HOLDING_IMAGE_PATTERN,
  gcpCronReleaseScheduleAction,
  type ObservedCronScheduleState,
} from '../../../domain/spec/cron-schedule-state.js';
import { z } from 'zod';

/**
 * Cloud Run calls the engine makes beside OpenTofu: reading a workload,
 * switching its image, and running a job. Each write changes only the image and
 * is guarded by the resource's etag, so a concurrent change is never overwritten.
 */
const API = 'https://run.googleapis.com/v2';

export interface CloudRunTarget { gcpProjectId: string; region: string }
export type WorkloadKind = 'services' | 'jobs' | 'workerPools';

/** Present, absent or unknown: only a confirmed 404 is absence. */
export type CloudRunObservation<T> = { state: 'present'; value: T } | { state: 'absent' } | { state: 'unknown'; reason: string; diagnostic?: FailureDiagnostic };

/** The single container of a service, or of a job's task template. */
export function workloadContainers(kind: WorkloadKind, value: Record<string, any>): Array<Record<string, any>> {
  const containers = kind === 'jobs' ? value.template?.template?.containers : value.template?.containers;
  return Array.isArray(containers) ? containers : [];
}

function imageReady(kind: WorkloadKind, workload: Record<string, any>, cutover: boolean): boolean {
  if (cutover) {
    if (workload.reconciling === true || !workload.generation || workload.observedGeneration !== workload.generation) return false;
    if (kind !== 'jobs' && !workload.latestReadyRevision) return false;
  } else if (kind === 'jobs') return true;
  return workload.terminalCondition?.state === 'CONDITION_SUCCEEDED'
    && (kind === 'jobs' || workload.latestReadyRevision === workload.latestCreatedRevision);
}

export async function cloudRunGet(token: string, gcpProjectId: string, region: string, name: string, kind: WorkloadKind = 'services'): Promise<CloudRunObservation<Record<string, any>>> {
  const response = await fetchWithRetry(`${API}/projects/${gcpProjectId}/locations/${region}/${kind}/${name}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) return { state: 'absent' };
  if (!response.ok) {
    let providerCode: string | undefined;
    try {
      const body = await response.json() as { error?: { status?: unknown; code?: unknown } };
      const raw = typeof body?.error?.status === 'string'
        ? body.error.status
        : typeof body?.error?.code === 'string'
          ? body.error.code
          : undefined;
      providerCode = sanitizeProviderCode(raw);
    } catch {
      // Unparseable error body; HTTP status still classifies the failure.
    }
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
    return {
      state: 'unknown',
      reason: `Cloud Run returned HTTP ${response.status} for ${name}.`,
      diagnostic: failureDiagnostic({
        category: classifyHttpFailure(response.status),
        provider: 'cloudrun',
        operation: 'read_deployment',
        httpStatus: response.status,
        ...(providerCode ? { providerCode } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      }),
    };
  }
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

/** The container command for a declared start command; undefined means the image's own. */
export function startCommandFields(startCommand: string | undefined): { command?: string[]; args?: string[] } {
  return startCommand?.trim() ? { command: ['/bin/sh'], args: ['-lc', startCommand.trim()] } : {};
}

export function commandMatches(container: Record<string, unknown>, startCommand: string | undefined): boolean {
  const desired = startCommandFields(startCommand);
  return JSON.stringify(container.command ?? []) === JSON.stringify(desired.command ?? [])
    && JSON.stringify(container.args ?? []) === JSON.stringify(desired.args ?? []);
}

const traffic = z.array(z.object({
  revision: z.string().optional(), percent: z.number().int().min(0).max(100).default(0),
}));

export function allTrafficOnReadyRevision(service: Record<string, unknown>): boolean {
  const ready = typeof service.latestReadyRevision === 'string' && service.latestReadyRevision.split('/').at(-1);
  const routes = traffic.safeParse(service.trafficStatuses);
  return !!ready && routes.success && routes.data.reduce((total, r) => total + r.percent, 0) === 100
    && routes.data.every(r => r.percent === 0 || r.revision?.split('/').at(-1) === ready);
}

type ImageRelease = Pick<EngineReleaseResult, 'status' | 'message' | 'url' | 'resourceUid'> & { etag?: string };

/**
 * Switches on the schedule of a job that has just been released. A new job's schedule is created paused so it
 * cannot run before the job has an image of its own. Returns `none` for a job with no schedule or one already on.
 * A schedule that could not be read is reported only on a first release, the one case where it is known to be paused.
 */
export async function startJobSchedule(token: string, target: CloudRunTarget, job: string, firstRelease: boolean,
  fetchImpl: typeof fetch = fetch, suffix: 'schedule' | 'fallback' = 'schedule'): Promise<'started' | 'none' | { paused: string }> {
  const url = `https://cloudscheduler.googleapis.com/v1/projects/${target.gcpProjectId}/locations/${target.region}/jobs/${`${job}-${suffix}`.slice(0, 500)}`;
  const kindLabel = suffix === 'fallback' ? 'Its 5-minute fallback schedule' : 'Its schedule';
  const stillPaused = (why: string) => ({ paused: `${kindLabel} is still paused, so it will not run yet: ${why} Run hv_deploy for it from a computer with this project's Google connection to switch it on.` });
  try {
    const read = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    if (read.status === 404) return 'none';
    if (!read.ok) return firstRelease ? stillPaused(`the schedule could not be read (HTTP ${read.status}).`) : 'none';
    if ((await read.json() as { state?: string }).state !== 'PAUSED') return 'none';
    const resumed = await fetchImpl(`${url}:resume`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    return resumed.ok ? 'started' : stillPaused(`Google refused to switch it on (HTTP ${resumed.status}).`);
  } catch { return firstRelease ? stillPaused('Google did not answer.') : 'none'; }
}

/** Reads the current state of a Cloud Scheduler job (`-schedule` for cron jobs, `-fallback` for queue workers). */
export async function readJobScheduleState(token: string, target: CloudRunTarget, resource: string,
  fetchImpl: typeof fetch = fetchWithRetry, suffix: 'schedule' | 'fallback' = 'schedule'): Promise<ObservedCronScheduleState> {
  const url = `https://cloudscheduler.googleapis.com/v1/projects/${target.gcpProjectId}/locations/${target.region}/jobs/${`${resource}-${suffix}`.slice(0, 500)}`;
  try {
    const read = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    if (read.status === 404) return 'ABSENT';
    if (!read.ok) return 'UNKNOWN';
    const state = (await read.json() as { state?: string }).state;
    return state === 'ENABLED' || state === 'PAUSED' ? state : 'UNKNOWN';
  } catch { return 'UNKNOWN'; }
}

/** Reads the current state of a worker's 5-minute Cloud Scheduler fallback job. */
export function readFallbackScheduleState(token: string, target: CloudRunTarget, resource: string,
  fetchImpl: typeof fetch = fetchWithRetry): Promise<ObservedCronScheduleState> {
  return readJobScheduleState(token, target, resource, fetchImpl, 'fallback');
}

export function releaseJobImage(token: string, target: CloudRunTarget, resource: string, imageUri: string, reuseCurrent = false,
  expectedCommand?: string, reviewed?: Record<string, any>): Promise<ImageRelease> {
  return updateWorkloadImage(token, target, resource, imageUri, 'jobs', reuseCurrent, expectedCommand ? { startCommand: expectedCommand } : undefined, reviewed);
}

export function releaseImage(
  token: string, target: CloudRunTarget, resource: string, imageUri: string, kind: WorkloadKind = 'services',
  start?: { startCommand: string | undefined }, reuseCurrent = false, reviewed?: Record<string, any>,
  options?: { resumeFallbackSchedule?: boolean; keepSchedulePaused?: boolean },
): Promise<ImageRelease> {
  return updateWorkloadImage(token, target, resource, imageUri, kind, reuseCurrent, kind === 'jobs' ? undefined : start, reviewed, options);
}

async function updateWorkloadImage(
  token: string, target: CloudRunTarget, resource: string, imageUri: string, kind: WorkloadKind, reuseCurrent: boolean,
  start?: { startCommand: string | undefined }, reviewed?: Record<string, any>,
  options?: { resumeFallbackSchedule?: boolean; keepSchedulePaused?: boolean },
): Promise<ImageRelease> {
  const job = kind === 'jobs';
  const expectedJobCommand = job ? start?.startCommand : undefined;
  const label = job ? 'Job' : 'Service';
  const get = () => cloudRunGet(token, target.gcpProjectId, target.region, resource, kind);
  let observed = reviewed ? { state: 'present' as const, value: structuredClone(reviewed) } : await get();
  if (observed.state !== 'present') return { status: 'failed', message: observed.state === 'absent'
    ? `${label} ${resource} does not exist. Re-run hv_plan scope="infrastructure".` : observed.reason };
  const current = observed.value;
  const containers = workloadContainers(kind, current);
  const container = containers[0];
  if (!container || containers.length !== 1) return { status: 'failed', message: `${label} ${resource} must have exactly one container for an image release.` };
  if (expectedJobCommand && !commandMatches(container, expectedJobCommand)) {
    return { status: 'unknown', message: `Cloud Run has not verified the reviewed command on job ${resource}.` };
  }

  const previousImage = container.image;
  const reuse = reuseCurrent && container.image === imageUri && (job || !start || commandMatches(container, start.startCommand));
  if (!reuse) {
    // Jobs require the whole observed resource. Services and worker pools accept a container-only patch.
    container.image = imageUri;
    if (!job && start) {
      delete container.command;
      delete container.args;
      Object.assign(container, startCommandFields(start.startCommand));
    }
    const url = `${API}/projects/${target.gcpProjectId}/locations/${target.region}/${kind}/${resource}`;
    const patch = await fetchWithRetry(job ? url : `${url}?updateMask=template.containers`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(job ? current : { etag: current.etag, template: { containers } }),
    });
    if (patch.status === 409 || patch.status === 412) return { status: 'failed', message: `${label} ${resource} changed while releasing. Nothing was overwritten; retry hv_deploy.` };
    if (!patch.ok) return { status: 'failed', message: `Cloud Run rejected the image release (HTTP ${patch.status}): ${await googleErrorMessage(patch)}` };

    let operation = await patch.json() as { name?: string; done?: boolean; error?: { message?: string } };
    const operationName = operation.name;
    const deadline = Date.now() + 10 * 60_000;
    for (let attempt = 0; operationName && operation.done !== true && (job ? attempt < 100 : Date.now() < deadline); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const polled = await readCloudRunOperation(token, operationName);
      if (polled.ok) operation = await polled.json() as typeof operation;
    }
    if (operation.done !== true) return { status: 'unknown', message: `The release of ${resource} did not finish in time. Check hv_status before retrying.` };
    if (operation.error) return { status: 'failed', message: `Cloud Run could not update ${resource}: ${operation.error.message ?? 'unknown error'}` };
  }
  // A reused image skipped the etag-guarded patch. Verify that the reviewed workload still exists at the same version.
  if (!reuse || reviewed) observed = await get();

  if (observed.state !== 'present') return { status: 'unknown', message: `The release finished but ${resource} could not be observed.` };
  const identityChanged = (reviewed || current.uid) && (observed.value.uid !== current.uid || observed.value.name !== current.name);
  const versionUnverified = reviewed && ((job && !observed.value.etag) || (reuse && observed.value.etag !== reviewed.etag));
  if (identityChanged || versionUnverified) {
    return { status: 'unknown', message: `The released workload identity or version could not be verified for ${resource}.` };
  }
  const running = workloadContainers(kind, observed.value)[0];
  if (running?.image !== imageUri || !imageReady(kind, observed.value, reuseCurrent)
    || (expectedJobCommand && !commandMatches(running, expectedJobCommand))) {
    return { status: 'unknown', message: `Cloud Run has not confirmed the new image for ${resource} yet.` };
  }
  const destination = job ? `scheduled job ${resource}${options?.keepSchedulePaused ? '' : '; its next run uses it'}` : resource;
  const previousImageText = typeof previousImage === 'string' ? previousImage : '';
  const jobScheduleAction = job
    ? gcpCronReleaseScheduleAction({ cronPaused: options?.keepSchedulePaused, previousImage: previousImageText })
    : undefined;
  const firstRelease = GCP_HOLDING_IMAGE_PATTERN.test(previousImageText);
  const schedule = job
    ? jobScheduleAction?.action === 'resume-if-paused'
      ? await startJobSchedule(token, target, resource, jobScheduleAction.firstRelease)
      : 'kept-paused'
    : options?.resumeFallbackSchedule
      ? await startJobSchedule(token, target, resource, firstRelease, fetch, 'fallback')
      : undefined;
  return {
    status: 'released',
    message: (reuse ? `Cloud Run verified the running image for ${resource}.` : `Released ${imageUri.split('@')[0]} to ${destination}.`)
      + (schedule === 'kept-paused'
        ? ' Its schedule remains paused (cronPaused: true).'
        : schedule === 'started'
          ? (options?.resumeFallbackSchedule ? ' Its 5-minute fallback schedule is now switched on.' : ' Its schedule is now switched on.')
          : schedule && typeof schedule === 'object' ? ` ${schedule.paused}` : ''),
    ...(job && (reviewed || expectedJobCommand) && { etag: observed.value.etag }),
    ...(typeof current.uid === 'string' && { resourceUid: current.uid }),
    ...(!job && typeof observed.value.uri === 'string' && { url: observed.value.uri }),
  };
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

// GetJob can refer to its latest execution by short ID. Only the saved full
// execution name is a valid read target, and it must belong to this job.
export function matchesJobExecution(resource: string, reference: unknown, execution: string): boolean {
  const id = cloudRunExecutionId(resource, execution);
  return id !== undefined && (reference === id || reference === execution);
}

const completedRelease = z.object({
  name: z.string(), createTime: z.string(), completionTime: z.string(),
  taskCount: z.literal(1), succeededCount: z.literal(1), failedCount: z.literal(0).optional(),
  cancelledCount: z.literal(0).optional(), runningCount: z.literal(0).optional(), reconciling: z.literal(false).optional(),
  conditions: z.array(z.object({ type: z.string(), state: z.string() })),
  template: z.object({ containers: z.tuple([z.object({
    image: z.string(), command: z.array(z.string()), args: z.array(z.string()),
  })]) }),
});

// A resume is observation only. It may neither submit a job nor consume the
// pending run until the service is verified on the selected digest.
export async function verifiedReleaseExecution(token: string, target: CloudRunTarget, job: string, command: string,
  pending: PendingJobRun, reviewed: Record<string, unknown>): Promise<boolean> {
  const resource = 'projects/' + target.gcpProjectId + '/locations/' + target.region + '/jobs/' + job;
  const name = pending.execution;
  if (!name || !cloudRunExecutionId(resource, name)) return false;
  const response = await fetchWithRetry(API + '/' + name, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return false;
  const parsed = completedRelease.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return false;
  const execution = parsed.data;
  const created = Date.parse(execution.createTime);
  const container = execution.template.containers[0];
  if (execution.name !== name || !(Math.abs(created - Date.parse(pending.startedAt)) <= START_VISIBILITY_MS)
    || !(Date.parse(execution.completionTime) >= created) || container.image !== pending.image || !commandMatches(container, command)
    || !execution.conditions.some(c => c.type === 'Completed' && c.state === 'CONDITION_SUCCEEDED')
    || execution.conditions.some(c => c.state === 'CONDITION_FAILED' || (c.type === 'Completed' && c.state !== 'CONDITION_SUCCEEDED'))) return false;
  const latest = await cloudRunGet(token, target.gcpProjectId, target.region, job, 'jobs');
  if (latest.state !== 'present') return false;
  const current = latest.value;
  const containers = workloadContainers('jobs', current);
  return current.name === resource && current.uid === reviewed.uid && current.etag === reviewed.etag
    && matchesJobExecution(resource, current.latestCreatedExecution?.name, name)
    && current.latestCreatedExecution?.completionStatus === 'EXECUTION_SUCCEEDED'
    && containers.length === 1 && containers[0]?.image === pending.image && commandMatches(containers[0], command);
}

/**
 * Runs a one-off job (the release command) at most once per start Hypervibe makes.
 * The pending record is saved before the start request and cleared only after the
 * run was seen to finish. A retry first reconciles that record: it waits on a run
 * that is still going, accepts one that already succeeded, and starts again only
 * after a confirmed failure or a confirmed absence. An unreadable run starts nothing.
 */
export async function runCloudRunJobOnce(
  token: () => Promise<string>, target: CloudRunTarget, job: string, imageUri: string,
  pending: PendingJobRun | undefined, save: (next: PendingJobRun | undefined, success?: JobRunResult) => void,
  options: { pollMs?: number; deadlineMs?: number; now?: () => number; observeOnly?: boolean;
    /** A release starts the exact verified Job version. Null permits only observation of an existing execution. */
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
    save(undefined, result);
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
  if (options.verifiedJobEtag === null) return { status: 'unknown', message: 'Cloud Run did not report a version for the verified release job. Resume the release to check the job again.' };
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
      return { status: 'failed', message: `Cloud Run rejected the release job version (HTTP ${started.status}). Review the changed job before continuing.` };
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
