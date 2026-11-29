import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });
const successfulRun = z.object({
  id: z.string().regex(/^[0-9]+$/), instance: z.string(), selfLink: z.string().min(1).optional(),
  status: z.literal('SUCCESSFUL'), type: z.literal('AUTOMATED'), startTime: timestamp, endTime: timestamp,
});
const inventory = z.object({ items: z.array(z.unknown()).max(100).optional(), nextPageToken: z.string().optional() });

/** The caller supplies an authenticated reader bound to a verified dedicated instance. */
export async function readCloudSqlBackupRun(read: (suffix: string, query: URLSearchParams) => Promise<Response>,
  projectId: string, instanceName: string, createdAt: unknown): Promise<string | undefined> {
  const instanceCreated = timestamp.safeParse(createdAt);
  if (!instanceCreated.success) return;
  const created = Date.parse(instanceCreated.data);
  const now = Date.now();
  const fields = 'nextPageToken,items(id,instance,selfLink,status,type,startTime,endTime)';
  const seen = new Set<string>();
  let latest: number | undefined;
  let token: string | undefined;
  for (let page = 0; page < 5; page++) {
    const response = await read('/backupRuns', new URLSearchParams({ maxResults: '100', fields, ...(token && { pageToken: token }) }));
    if (response.status !== 200) return;
    const parsed = inventory.safeParse(await response.json());
    if (!parsed.success) return;
    for (const item of parsed.data.items ?? []) {
      const row = successfulRun.safeParse(item);
      if (!row.success || row.data.instance !== instanceName) continue;
      const { id, selfLink, startTime, endTime } = row.data;
      if (selfLink) {
        const link = URL.parse(selfLink);
        const suffix = '/projects/' + projectId + '/instances/' + instanceName + '/backupRuns/' + id;
        if (!link || !['https://sqladmin.googleapis.com', 'https://www.googleapis.com'].includes(link.origin)
          || !['/v1', '/sql/v1', '/sql/v1beta4', '/v1beta4'].some(version => link.pathname === version + suffix)) continue;
      }
      const start = Date.parse(startTime), end = Date.parse(endTime);
      if (start >= created && end >= start && end <= now) latest = Math.max(latest ?? start, start);
    }
    token = parsed.data.nextPageToken;
    if (!token) return latest === undefined ? undefined : new Date(latest).toISOString();
    if (seen.has(token)) return;
    seen.add(token);
  }
}
