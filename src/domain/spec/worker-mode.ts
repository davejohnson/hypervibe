import type { EnvironmentSpec } from './spec.schema.js';

type WorkerShape = Pick<EnvironmentSpec['services'][string], 'workloadKind' | 'mode' | 'onDemand' | 'workerPaused'>;

/** Worker woken via a cloud task/message queue and bounded HTTP drain (no SQL polling query). */
export function isQueueOnDemandWorker(service: WorkerShape | undefined): boolean {
  return service?.workloadKind === 'worker' && service.mode === 'on-demand' && !service.onDemand;
}

/** Legacy database-polled on-demand worker using onDemand.pendingWorkQuery. */
export function isSqlOnDemandWorker(service: WorkerShape | undefined): boolean {
  return service?.workloadKind === 'worker' && Boolean(service.onDemand);
}

/** Any worker that scales to zero when idle (queue-triggered or legacy SQL-polled). */
export function isOnDemandWorker(service: WorkerShape | undefined): boolean {
  return isQueueOnDemandWorker(service) || isSqlOnDemandWorker(service);
}

/** A pause is a request. Only a live observation can tell us whether work has stopped. */
export function configuredWorkerMode(service: WorkerShape) {
  return service.workerPaused ? 'pause-requested' : isOnDemandWorker(service) ? 'on-demand' : 'always-on';
}

export const WORKER_WAKE_URL_KEY = 'WORKER_WAKE_URL';

/** Non-secret wake endpoint variable for one named queue-triggered on-demand worker. */
export function workerWakeUrlEnvName(serviceName: string): string {
  return `WORKER_WAKE_URL_${serviceName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** All wake URL variable names Hypervibe injects for an environment's queue-triggered workers. */
export function workerWakeEnvNames(environment: Pick<EnvironmentSpec, 'services'>): string[] {
  const names = Object.entries(environment.services)
    .filter(([, service]) => isQueueOnDemandWorker(service))
    .map(([name]) => name)
    .sort();
  if (!names.length) return [];
  return [...(names.length === 1 ? [WORKER_WAKE_URL_KEY] : []), ...names.map(workerWakeUrlEnvName)];
}
