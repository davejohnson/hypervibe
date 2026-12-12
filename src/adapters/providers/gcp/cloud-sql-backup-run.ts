import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });
const successfulRun = z.object({
  id: z.string().regex(/^[0-9]+$/), instance: z.string(), selfLink: z.string().min(1).optional(),
  location: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/i).toLowerCase().optional().catch(undefined),
  status: z.literal('SUCCESSFUL'), type: z.literal('AUTOMATED'), startTime: timestamp, endTime: timestamp,
});
const inventory = z.object({ items: z.array(z.unknown()).max(100).optional(), nextPageToken: z.string().optional() });

function completedRun(item: unknown, projectId: string, instanceName: string, created: number, now: number) {
  const row = successfulRun.safeParse(item);
  if (!row.success || row.data.instance !== instanceName) return;
  const { id, selfLink, startTime, endTime } = row.data;
  if (selfLink) {
    const link = URL.parse(selfLink);
    const suffix = '/projects/' + projectId + '/instances/' + instanceName + '/backupRuns/' + id;
    if (!link || !['https://sqladmin.googleapis.com', 'https://www.googleapis.com'].includes(link.origin)
      || !['/v1', '/sql/v1', '/sql/v1beta4', '/v1beta4'].some(version => link.pathname === version + suffix)) return;
  }
  const start = Date.parse(startTime), end = Date.parse(endTime);
  if (start >= created && end >= start && end <= now) return { id, start, location: row.data.location };
}

/** Verify the selected run before paying for the destination Cloud SQL must create ahead of a backup restore. */
export async function retainedCloudSqlBackup(read: (suffix: string) => Promise<Response>, projectId: string, instance: string, id: string) {
  const server = await read('?fields=createTime');
  if (server.status !== 200) return false;
  const created = z.object({ createTime: timestamp }).safeParse(await server.json());
  if (!created.success) return false;
  const run = await read('/backupRuns/' + id);
  return run.status === 200 && completedRun(await run.json(), projectId, instance, Date.parse(created.data.createTime), Date.now())?.id === id;
}

/** The caller supplies an authenticated reader bound to a verified dedicated instance. */
export async function readCloudSqlBackupRun(read: (suffix: string, query: URLSearchParams) => Promise<Response>,
  projectId: string, instanceName: string, createdAt: unknown, includeLocation = false) {
  const instanceCreated = timestamp.safeParse(createdAt);
  if (!instanceCreated.success) return;
  const created = Date.parse(instanceCreated.data);
  const now = Date.now();
  const fields = `nextPageToken,items(id,instance,selfLink,status,type,startTime,endTime${includeLocation ? ',location' : ''})`;
  const seen = new Set<string>();
  let latest: ReturnType<typeof completedRun>;
  let token: string | undefined;
  for (let page = 0; page < 5; page++) {
    const response = await read('/backupRuns', new URLSearchParams({ maxResults: '100', fields, ...(token && { pageToken: token }) }));
    if (response.status !== 200) return;
    const parsed = inventory.safeParse(await response.json());
    if (!parsed.success) return;
    for (const item of parsed.data.items ?? []) {
      const point = completedRun(item, projectId, instanceName, created, now);
      if (point && (!latest || point.start > latest.start)) latest = point;
    }
    token = parsed.data.nextPageToken;
    if (!token) return latest && { id: latest.id, at: new Date(latest.start).toISOString(), location: latest.location };
    if (seen.has(token)) return;
    seen.add(token);
  }
}
