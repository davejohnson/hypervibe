import { expect, it, vi } from 'vitest';
import { readCloudSqlBackupRun, retainedCloudSqlBackup } from '../cloud-sql-backup-run.js';

const project = 'app-project', instance = 'hv-production';
const created = '2025-01-01T00:00:00Z';
const run = { id: '12345', instance, type: 'AUTOMATED', status: 'SUCCESSFUL',
  startTime: '2025-06-01T12:00:00Z', endTime: '2025-06-01T12:05:00Z',
  selfLink: 'https://sqladmin.googleapis.com/v1/projects/app-project/instances/hv-production/backupRuns/12345' };

it('reads the retained successful automatic point across pages and dates it from the data capture', async () => {
  const read = vi.fn().mockResolvedValueOnce(Response.json({ items: [{ ...run, status: 'RUNNING' }], nextPageToken: 'older' }))
    .mockResolvedValueOnce(Response.json({ items: [run] }));
  expect(await readCloudSqlBackupRun(read, project, instance, created)).toEqual({ id: run.id, at: '2025-06-01T12:00:00.000Z' });
  expect(read.mock.calls.map(([path, query]) => [path, query.get('pageToken')])).toEqual([['/backupRuns', null], ['/backupRuns', 'older']]);
  expect(read.mock.calls[0]![1].get('fields')).not.toContain('location');
});

it.each([
  { status: 'DELETION_PENDING' }, { status: 'SKIPPED' }, { type: 'ON_DEMAND' }, { id: '' },
  { instance: 'another' }, { selfLink: run.selfLink.replace(project, 'another-project') },
  { startTime: '2024-12-25T00:00:00Z' }, { startTime: '2025-02-30T00:00:00Z' },
  { endTime: '2025-05-01T00:00:00Z' }, { endTime: '2099-02-01T00:00:00Z' },
])('refuses an unusable or misbound run %j', async change => {
  const read = async () => Response.json({ items: [{ ...run, ...change }] });
  expect(await readCloudSqlBackupRun(read, project, instance, created)).toBeUndefined();
});

it('keeps unreadable or incomplete inventory unknown', async () => {
  expect(await readCloudSqlBackupRun(async () => new Response(null, { status: 403 }), project, instance, created)).toBeUndefined();
  const read = vi.fn(async () => Response.json({ items: [run], nextPageToken: 'repeated' }));
  expect(await readCloudSqlBackupRun(read, project, instance, created)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});

it('confirms the exact completed backup of the present instance before creating a paid server', async () => {
  const read = (record: unknown, createTime = created) => vi.fn().mockResolvedValueOnce(Response.json({ createTime }))
    .mockResolvedValueOnce(Response.json(record));
  const selected = read(run);
  expect(await retainedCloudSqlBackup(selected, project, instance, run.id)).toBe(true);
  expect(selected.mock.calls.map(([url]) => url)).toEqual(['?fields=createTime', '/backupRuns/12345']);
  for (const invalid of [{ ...run, id: '67890' }, { ...run, instance: 'other' }, { ...run, status: 'RUNNING' }]) {
    expect(await retainedCloudSqlBackup(read(invalid), project, instance, run.id)).toBe(false);
  }
  expect(await retainedCloudSqlBackup(read(run, '2025-07-01T00:00:00Z'), project, instance, run.id)).toBe(false);
});
