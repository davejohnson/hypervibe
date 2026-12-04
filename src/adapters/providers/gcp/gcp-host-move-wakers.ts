import { isDeepStrictEqual } from 'node:util';
import { retainedGoogleWorkloadOwner } from './gcp-workload-owner.js';
import { engineKey, wakerWorkflow } from './tofu/gcp-engine.backend.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';

type InitialWorker = { pool: string; uid: string; workflowCreated: string; enabled: boolean; instances: number };
export interface HostMoveWakeState { phase: 'pausing' | 'paused' | 'resuming' | 'resumed'; resumedDatabase?: Inputs['database']; workers: InitialWorker[] }
interface Inputs {
  projectId: string; region: string; environmentId: string; runtime: string; token: string;
  workers: { name: string; pool: string; query: string; resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: boolean }[];
  database: { projectId: string; instanceName: string; databaseName: string };
}
type Operation = { operation: 'inspect' } | { operation: 'pause' | 'resume'; saved?: HostMoveWakeState; save(state: HostMoveWakeState | undefined): boolean };
interface Native {
  name?: string; uid?: string; createTime?: string; etag?: string; state?: string; serviceAccount?: string; sourceContents?: string; labels?: Record<string, string>;
  httpTarget?: { uri?: string; httpMethod?: string; oauthToken?: { serviceAccountEmail?: string } };
  scaling?: { manualInstanceCount?: number }; reconciling?: boolean; generation?: string; observedGeneration?: string;
  terminalCondition?: { state?: string };
}

class WorkerRequestError extends Error {}

/** The saved initial schedule and scale precede all writes. A retry resumes only the same pool and workflow.
 * A waker is quiet when its scheduler is paused, queued and active workflows are gone, and scaling to zero has reconciled. */
export async function reconcileHostMoveWakers(input: Inputs & Operation): Promise<{ success: boolean; message: string }> {
  const limited = (message: string) => ({ success: false, message });
  if (!input.workers.length) return { success: true, message: 'No waker changes are pending.' };
  const headers = { Authorization: 'Bearer ' + input.token, 'Content-Type': 'application/json' };
  const get = async (url: string, action = 'read ' + new URL(url).hostname) => {
    const response = await fetchWithRetry(url, { headers });
    if (!response.ok) throw new WorkerRequestError(`Google could not ${action} (HTTP ${response.status}).`);
    return await response.json() as Native;
  };
  const change = async (url: string, method: string, body?: unknown) => {
    const response = await fetch(url, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
    if (!response.ok) throw new WorkerRequestError(`Google rejected the worker ${url.endsWith(':pause') ? 'schedule pause' : url.endsWith(':resume') ? 'schedule resume' : 'scale update'} (HTTP ${response.status}).`);
  };
  const hasOutstandingExecutions = async (execUrl: string) => {
    const url = new URL(execUrl);
    url.searchParams.set('view', 'BASIC');
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('fields', 'executions(state),nextPageToken');
    const seen = new Set<string>();
    for (;;) {
      const page = await get(url.href, 'list worker workflow executions') as { executions?: { state?: string }[]; nextPageToken?: string };
      if (!page || typeof page !== 'object' || Array.isArray(page)) throw new WorkerRequestError('Google returned an invalid worker execution inventory.');
      if (page.executions !== undefined && !Array.isArray(page.executions)) throw new WorkerRequestError('Google returned an invalid worker execution list.');
      if (page.executions?.some(execution => !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution?.state ?? ''))) return true;
      const token = page.nextPageToken;
      if (token === undefined || token === '') return false;
      if (typeof token !== 'string' || seen.has(token)) throw new WorkerRequestError('Google returned an invalid worker execution list cursor.');
      seen.add(token);
      url.searchParams.set('pageToken', token);
    }
  };
  try {
    const root = `projects/${input.projectId}/locations/${input.region}`;
    const owned = (n: Native) => n.labels?.['managed-by'] === 'hypervibe' && n.labels?.['hv-environment'] === input.environmentId.toLowerCase();
    const workers: { initial: InitialWorker; pool: Native; scheduler: Native; poolUrl: string; execUrl: string; scheduleUrl: string }[] = [];
    for (const worker of [...input.workers].sort((a, b) => a.pool.localeCompare(b.pool))) {
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(worker.pool)) return limited('A bound worker pool has an invalid name.');
      const poolPath = root + '/workerPools/' + worker.pool;
      const workflowPath = root + '/workflows/' + (worker.pool + '-waker').slice(0, 64);
      const schedulePath = root + '/jobs/' + (worker.pool + '-waker').slice(0, 500);
      const poolUrl = 'https://run.googleapis.com/v2/' + poolPath;
      const execUrl = 'https://workflowexecutions.googleapis.com/v1/' + workflowPath + '/executions';
      const scheduleUrl = 'https://cloudscheduler.googleapis.com/v1/' + schedulePath;
      const pool = await get(poolUrl), workflow = await get('https://workflows.googleapis.com/v1/' + workflowPath), scheduler = await get(scheduleUrl);
      const expected = wakerWorkflow(input, { resourceName: worker.pool, pendingWorkQuery: worker.query }, engineKey(worker.name), input.database);
      const email = workflow.serviceAccount?.split('/').at(-1);
      const instances = pool.scaling?.manualInstanceCount ?? 0;
      if (!pool.uid || !pool.etag || worker.environmentLabel && worker.environmentLabel !== input.environmentId.toLowerCase()
        || !retainedGoogleWorkloadOwner(worker, pool, poolPath, worker.name)) return limited('The Google worker pool identity or ownership differs from the reviewed pool.');
      if (!Number.isInteger(instances) || ![0,1].includes(instances)) return limited('The Google worker pool scale differs from the expected on-demand range.');
      if (workflow.name !== workflowPath || !owned(workflow) || !workflow.createTime || workflow.state !== 'ACTIVE') return limited('The Google worker workflow identity, ownership or active state differs from the reviewed workflow.');
      if (email !== input.runtime) return limited('The worker workflow runs under a different identity from the reviewed runtime account.');
      if (!isDeepStrictEqual(JSON.parse(workflow.sourceContents ?? 'null'), JSON.parse(expected))) return limited('The deployed worker workflow differs from the reviewed database query, target or scaling steps.');
      if (scheduler.name !== schedulePath || !['PAUSED','ENABLED'].includes(scheduler.state ?? '')) return limited('The worker scheduler identity or state differs from the reviewed schedule.');
      if (scheduler.httpTarget?.httpMethod !== 'POST' || scheduler.httpTarget.uri !== execUrl || scheduler.httpTarget.oauthToken?.serviceAccountEmail !== input.runtime) return limited('The worker scheduler target or calling account differs from the reviewed workflow.');
      const initial = { pool: worker.pool, uid: pool.uid, workflowCreated: workflow.createTime, instances, enabled: scheduler.state === 'ENABLED' };
      workers.push({ initial, pool, scheduler, poolUrl, execUrl, scheduleUrl });
    }
    if (input.operation === 'inspect') {
      for (const worker of workers) await hasOutstandingExecutions(worker.execUrl);
      return { success: true, message: 'Verified the worker resources and execution inventory.' };
    }
    if (input.operation === 'resume' && !input.saved) {
      return limited('The original worker schedule has no saved pause or completed resume record.');
    }
    const startingPause = input.operation === 'pause' && input.saved?.phase === 'resumed';
    const original = (!startingPause && input.saved ? input.saved.workers : workers.map(w => w.initial));
    if (original.length !== workers.length || original.some((w, i) => w.pool !== workers[i]!.initial.pool || w.uid !== workers[i]!.pool.uid || w.workflowCreated !== workers[i]!.initial.workflowCreated)) {
      return limited('The worker resources changed during the move. Their schedules and scale were preserved.');
    }
    if (input.operation === 'resume' && input.saved?.phase === 'resumed') {
      if (!isDeepStrictEqual(input.saved.resumedDatabase, input.database) || workers.some((w,i) => w.initial.enabled !== original[i]!.enabled || !w.initial.enabled && w.initial.instances !== original[i]!.instances)) return limited('The verified worker schedule or database changed after the previous resume.');
      return { success: true, message: 'Verified the previously restored worker schedules and database queries.' };
    }
    if (!input.save({ phase: input.operation === 'pause' ? 'pausing' : 'resuming', workers: original })) return limited('The reviewed worker state changed. Replan the move.');
    for (const [i, worker] of workers.entries()) {
      const originalWorker = original[i]!;
      const mustDrain = input.operation === 'pause' || !originalWorker.enabled;
      if (mustDrain && worker.scheduler.state === 'ENABLED') {
        await change(worker.scheduleUrl + ':pause', 'POST', {});
        if ((await get(worker.scheduleUrl)).state !== 'PAUSED') return limited('Waiting for the worker schedule to pause.');
      }
      if (mustDrain && await hasOutstandingExecutions(worker.execUrl)) return limited('Waiting for previously dispatched worker workflows to finish.');
      const desired = input.operation === 'pause' ? 0 : originalWorker.instances;
      if (worker.initial.instances !== desired) await change(worker.poolUrl + '?updateMask=scaling', 'PATCH', { name: worker.pool.name, etag: worker.pool.etag, scaling: { manualInstanceCount: desired } });
      const current = await get(worker.poolUrl);
      if (current.uid !== originalWorker.uid || current.reconciling || !current.generation || current.observedGeneration !== current.generation
        || current.terminalCondition?.state !== 'CONDITION_SUCCEEDED' || (current.scaling?.manualInstanceCount ?? 0) !== desired) return limited('Waiting for the reviewed worker pool scale to take effect.');
      if (input.operation === 'resume') {
        const expectedState = originalWorker.enabled ? 'ENABLED' : 'PAUSED';
        if (originalWorker.enabled && worker.scheduler.state !== expectedState) await change(worker.scheduleUrl + ':resume', 'POST', {});
        if ((await get(worker.scheduleUrl)).state !== expectedState) return limited('Waiting for the original worker schedule to be restored.');
      }
    }
    if (!input.save(input.operation === 'pause' ? { phase: 'paused', workers: original } : { phase: 'resumed', workers: original, resumedDatabase: input.database })) return limited('The worker state changed during verification. Replan the move.');
    return { success: true, message: input.operation === 'pause' ? 'The workers and their schedules are paused.' : 'The previous worker scale and schedule state were restored.' };
  } catch (error) {
    if (error instanceof WorkerRequestError) return limited(error.message);
    return limited('Google could not confirm the worker workflow, schedule, executions or pool. Reapply the move to reconcile the saved state.');
  }
}
