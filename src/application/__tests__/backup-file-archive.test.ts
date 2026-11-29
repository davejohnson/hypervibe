import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import * as aws from '../../adapters/providers/aws/aws-daily-bucket-backup.js';
import * as azure from '../../adapters/providers/azure/azure-daily-bucket-backup.js';
import { enrolledBucketClients, enrollmentKey } from '../../domain/services/bucket-backup-enrollment.js';
import { runDailyBucketBackup } from '../../domain/services/daily-bucket-backup.service.js';
import { store } from '../../test/daily-bucket-store.js';
import { cloudBucketBackupNames, openAwsBucketArchive, openAzureBucketArchive } from '../aws-azure-bucket-backups.js';
import { recoverBackupFile } from '../backup-file.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import * as azureEngine from '../infrastructure-engine-azure.js';
import * as shared from '../engine-shared.js';

afterEach(() => vi.restoreAllMocks());

it.each(['aws', 'azure'] as const)('opens the enrolled %s archive after source loss, downloads a dated file and rejects a copied enrollment', async cloud => {
  const project = { id: 'project-identity' }, env = { projectId: project.id, id: 'env-identity', name: 'production' };
  const state = { projectId: project.id, environmentId: env.id, provider: cloud, partition: 'environment' as const };
  const target = cloudBucketBackupNames(state, 'files', 'project-production');
  const common = { environment: env, state, prefix: 'project-production', auth: {} };
  const accountId = '123456789012', region = 'us-east-1', resourceGroup = 'hv-files';
  const subscriptionId = '11111111-2222-4333-8444-555555555555';
  const toId = (account: string, container: string) => azure.azureBucketId(subscriptionId, resourceGroup, account, container);
  const archiveAccount = 'hvb' + target.suffix, sourceAccount = 'hvsource';
  const sourceId = cloud === 'aws' ? 'hv-source-files' : toId(sourceAccount, 'files');
  const archiveId = cloud === 'aws' ? 'hv-backup-' + target.suffix + '-' + accountId : toId(archiveAccount, 'archive');
  const id = '45678901-2345-4678-9901-234567890123', marker = enrollmentKey(id), objectKey = '../original/été.data';
  const source = store({ [marker]: id, [objectKey]: 'private original file' }), archive = store({ [marker]: id });
  const revision = (etag: string) => ({ etag, lastModified: '2026-09-01T00:00:00.000Z' });
  const witness = { source: revision('source-marker'), archive: revision('archive-marker') };
  source.records.get(marker)!.revision = witness.source;
  archive.records.get(marker)!.revision = witness.archive;
  const encoded = Buffer.from(JSON.stringify(witness)).toString('base64url');
  const markerType = cloud === 'aws' ? 'aws_s3_object' : 'azurerm_storage_blob';
  const attribute = cloud === 'aws' ? 'key' : 'name';
  const rows = [
    { address: 'terraform_data.enrollment', values: { id, input: { source: sourceId, archive: archiveId } } },
    { address: 'terraform_data.enrollment_witness', values: { input: encoded, output: encoded } },
    ...['source', 'archive'].map(side => ({ address: markerType + '.' + side + '_enrollment', values: { [attribute]: marker } })),
  ];
  const inspectState = vi.fn(async (args: { state: typeof state; project: (document: unknown) => unknown }) => {
    expect(args.state).toEqual(target.state);
    return { ok: true, present: true, value: args.project({ values: { root_module: { resources: rows } } }) };
  });
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ inspectState } as never);
  const native = cloud === 'aws'
    ? aws.awsDailyBucketClients({ version: 1, provider: 's3', accountId, region, sourceBucket: sourceId, archiveBucket: archiveId }, { accessKeyId: 'fixture', secretAccessKey: 'fixture' })
    : azure.azureDailyBucketClients({ version: 1, provider: 'azure-blob', subscriptionId, resourceGroup, sourceAccount, sourceContainer: 'files', archiveAccount, archiveContainer: 'archive' },
        { getToken: async () => null });
  native.source.destroy(); native.archive.destroy();
  const clients = { ...native, source: Object.assign(native.source, source.client), archive: Object.assign(native.archive, archive.client) };
  if (cloud === 'aws') {
    vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockResolvedValue({ ...common, connection: { accountId, region } } as never);
    vi.spyOn(aws, 'awsDailyBucketClients').mockReturnValue(clients as ReturnType<typeof aws.awsDailyBucketClients>);
  } else {
    const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
      expect(String(url)).toContain(archiveId + '?api-version=');
      expect(options?.method).toBe('GET');
      return Response.json({ id: archiveId });
    });
    vi.spyOn(azureEngine, 'resolveAzureEngineContext').mockResolvedValue({ ...common, connection: { subscriptionId, resourceGroup },
      tokens: { get: async () => 'fixture', fetchImpl } } as never);
    vi.spyOn(azure, 'azureDailyBucketClients').mockReturnValue(clients as ReturnType<typeof azure.azureDailyBucketClients>);
  }
  await runDailyBucketBackup({ ...await enrolledBucketClients(clients, id, witness), now: new Date('2026-11-01T05:00:00Z') });
  source.records.clear(); source.get.mockClear(); archive.put.mockClear();
  const spec = { hosting: { provider: cloud }, storage: { files: { provider: cloud === 'aws' ? 's3' : 'azureblob', region } } };
  const open = cloud === 'aws' ? openAwsBucketArchive : openAzureBucketArchive;
  const reader = await open({} as never, project as never, env as never, spec as never, 'files');
  expect(reader).toBeDefined();
  const folder = mkdtempSync(join(tmpdir(), 'hv-cloud-download-'));
  try {
    const outputFile = join(folder, 'chosen-name');
    await recoverBackupFile(reader!, { action: 'download', date: '2026-11-01', storageName: 'files', objectKey, outputFile });
    expect(readFileSync(outputFile, 'utf8')).toBe('private original file');
    expect(source.get).not.toHaveBeenCalled();
    expect(archive.put).not.toHaveBeenCalled();
    archive.records.get(marker)!.revision = { ...witness.archive, lastModified: '2026-11-02T00:00:00.000Z' };
    await expect(recoverBackupFile(reader!, { action: 'list', storageName: 'files' })).rejects.toThrow(/marker/);
  } finally { rmSync(folder, { recursive: true, force: true }); reader!.archive.destroy(); }
});
