import { describe, expect, it, vi } from 'vitest';
import { runDailyBucketBackup } from '../../../../domain/services/daily-bucket-backup.service.js';
import { runCloudBucketBackupWorker } from '../../../../ci/cloud-bucket-backup.js';
import { openGcsDailyBucketBackup, readGcsDailyBucketBackups } from '../gcp-daily-bucket-backup.js';

import { config, google, original, userKey } from '../../../../test/gcs-daily-bucket-fixture.js';

describe('GCP daily bucket backup worker and on-demand observer', () => {
  it('copies the exact bucket through the configured workload identity and exposes only validated, data-free points to the observer', async () => {
    const cloud = google();
    const result = await runCloudBucketBackupWorker(raw => openGcsDailyBucketBackup(raw, { fetch: cloud.request }),
      { HYPERVIBE_BUCKET_BACKUP_CONFIG: JSON.stringify(config), GOOGLE_APPLICATION_CREDENTIALS: '/unused/customer-admin-key' });
    expect(result.point.objectCount).toBe(1);
    expect(JSON.stringify(result)).not.toContain('customer');
    const manifest = JSON.parse(cloud.objects.get(config.archiveBucket + '/' + result.point.manifestKey)!.bytes.toString());
    expect(manifest.sourceIdentity).toMatchObject({ provider: 'gcs', externalId: config.sourceBucket,
      instanceScope: { projectId: config.projectId, projectNumber: config.projectNumber, timeCreated: '2026-01-01T00:00:00Z' } });
    expect(manifest.entries[0]).toMatchObject({ key: userKey, http: { contentType: 'application/pdf' }, metadata: { label: 'original' } });
    expect(cloud.objects.get(config.archiveBucket + '/' + manifest.entries[0].backupKey)?.bytes).toEqual(original);
    cloud.request.mockClear();
    const history = await readGcsDailyBucketBackups(config, async () => 'synthetic-observer-token', { fetch: cloud.request });
    expect(history.points).toEqual([result.point]);
    expect(cloud.request.mock.calls.every(([url, init]) => !String(url).includes('metadata.google.internal') && (init?.method ?? 'GET') === 'GET')).toBe(true);
  });
  it('rechecks both native bucket incarnations before retention when a bucket is replaced during a long copy', async () => {
    const cloud = google();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      const response = await cloud.request(url, init);
      if (init?.method === 'POST' && new URL(String(url)).searchParams.get('name')?.endsWith('/points/2026-11-08.json')) {
        cloud.bucketMetadata.get(config.archiveBucket)!.timeCreated = '2026-11-08T02:00:00Z';
      }
      return response;
    });
    const clients = await openGcsDailyBucketBackup(config, { fetch: request });
    for (let n = 1; n <= 7; n++) await runDailyBucketBackup({ ...clients, now: new Date(Date.UTC(2026, 10, n, 3)) });
    await expect(runDailyBucketBackup({ ...clients, now: new Date(Date.UTC(2026, 10, 8, 3)) })).rejects.toThrow(/different bucket/);
    expect(request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it.each(['service account', 'project number', 'source birth time', 'archive owner', 'aliased destination'])('rejects mismatched %s before any data operation', async reason => {
    const cloud = google();
    let input = config;
    if (reason === 'service account') cloud.instance.set('instance/service-accounts/default/email', 'admin@example-project.iam.gserviceaccount.com');
    if (reason === 'project number') cloud.instance.set('project/numeric-project-id', '732');
    if (reason === 'source birth time') cloud.bucketMetadata.get(config.sourceBucket)!.timeCreated = '2026-01-01T00:00:00.000000001Z';
    if (reason === 'archive owner') cloud.bucketMetadata.get(config.archiveBucket)!.projectNumber = '732';
    if (reason === 'aliased destination') input = { ...config, archiveBucket: config.sourceBucket };
    await expect(openGcsDailyBucketBackup(input, { fetch: cloud.request })).rejects.toThrow();
    expect(cloud.request.mock.calls.every(([url]) => !String(url).includes('/o?') && !String(url).includes('/o/'))).toBe(true);
  });
});
