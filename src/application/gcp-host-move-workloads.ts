import type { WorkloadKind } from '../adapters/providers/gcp/gcp-cloud-run.client.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';

export interface HostMoveConnection { secretId: string; connectionName: string }
interface WorkloadTemplate {
  containers?: { env?: { name?: string; valueSource?: { secretKeyRef?: { secret?: string; version?: string } } }[];
    volumeMounts?: { name?: string; mountPath?: string }[] }[];
  volumes?: { name?: string; cloudSqlInstance?: { instances?: string[] } }[];
}

export function hostedWorkloadConnection(kind: WorkloadKind, raw: Record<string, unknown>, project: string, expected: HostMoveConnection): boolean {
  const data = raw as { generation?: string; observedGeneration?: string; reconciling?: boolean; terminalCondition?: { state?: string };
    latestReadyRevision?: string; latestCreatedRevision?: string; instanceSplitStatuses?: { percent?: number; revision?: string }[]; trafficStatuses?: { percent?: number; revision?: string; tag?: string }[];
    template?: WorkloadTemplate & { template?: WorkloadTemplate } };
  if (!data.generation || data.observedGeneration !== data.generation || data.reconciling || data.terminalCondition?.state !== 'CONDITION_SUCCEEDED') return false;
  if (kind !== 'jobs' && (!data.latestReadyRevision || data.latestReadyRevision !== data.latestCreatedRevision)) return false;
  if (kind === 'services' || kind === 'workerPools') {
    const serving: { percent?: number; revision?: string; tag?: string }[] | undefined = kind === 'services' ? data.trafficStatuses : data.instanceSplitStatuses;
    if (!serving?.length || serving.some(row => (row.percent || row.tag) && row.revision?.split('/').at(-1) !== data.latestReadyRevision!.split('/').at(-1))
      || serving.reduce((sum, row) => sum + (row.percent ?? 0), 0) !== 100) return false;
  }
  const template = kind === 'jobs' ? data.template?.template : data.template;
  const sockets = template?.volumes?.filter(volume => volume.cloudSqlInstance);
  if (sockets?.length !== 1 || sockets[0]!.cloudSqlInstance?.instances?.length !== 1 || sockets[0]!.cloudSqlInstance!.instances![0] !== expected.connectionName) return false;
  if (template?.containers?.length !== 1) return false;
  const container = template.containers[0]!;
  if (!container.volumeMounts?.some(mount => mount.name === sockets[0]!.name && mount.mountPath === '/cloudsql')) return false;
  const entries = container.env?.filter(entry => entry.name === 'DATABASE_URL');
  const ref = entries?.[0]?.valueSource?.secretKeyRef;
  return entries?.length === 1 && !!ref && /^[1-9][0-9]*$/.test(ref.version ?? '')
    && (ref.secret === expected.secretId || ref.secret === 'projects/' + project + '/secrets/' + expected.secretId);
}

/** A Job's template can already point at the new connection while executions of the old template still run. */
export async function hostMoveJobsIdle(token: string, project: string, region: string, job: string): Promise<boolean> {
  const resource = `projects/${project}/locations/${region}/jobs/${job}`;
  const seen = new Set<string>();
  let cursor = '';
  do {
    const url = new URL('https://run.googleapis.com/v2/' + resource + '/executions');
    url.searchParams.set('pageSize', '100');
    if (cursor) url.searchParams.set('pageToken', cursor);
    const response = await fetchWithRetry(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!response.ok) return false;
    const page = await response.json() as { executions?: { name?: string; completionTime?: string }[]; nextPageToken?: string };
    if (!page || typeof page !== 'object' || page.executions !== undefined && !Array.isArray(page.executions)
      || page.executions?.some(run => !run.name?.includes('/jobs/' + job + '/executions/') || !run.completionTime || !Number.isFinite(Date.parse(run.completionTime)))) return false;
    cursor = page.nextPageToken ?? '';
    if (seen.has(cursor)) return false;
    seen.add(cursor);
  } while (cursor);
  return true;
}
