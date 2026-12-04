import { RejectedCloudCredential } from '../../domain/errors/rejected-cloud-credential.js';
import { S3Client } from '@aws-sdk/client-s3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import * as aws from '../../adapters/providers/aws/aws-daily-bucket-backup.js';
import * as azure from '../../adapters/providers/azure/azure-daily-bucket-backup.js';
import { enrolledBucketClients, enrollmentKey } from '../../domain/services/bucket-backup-enrollment.js';
import { runDailyBucketBackup } from '../../domain/services/daily-bucket-backup.service.js';
import { mergeRepoPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { store } from '../../test/daily-bucket-store.js';
import * as cloudBackupEngine from '../cloud-bucket-backup-engine.js';
import * as awsObservation from '../../adapters/providers/aws/aws-bucket-backup-observation.js';
import * as azureSetup from '../../adapters/providers/azure/azure-setup.client.js';
import { applyAwsBucketBackups, applyAzureBucketBackups, cloudBucketBackupNames, openAwsBucketArchive, openAzureBucketArchive } from '../aws-azure-bucket-backups.js';
import { recoverBackupFile } from '../backup-file.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import * as azureEngine from '../infrastructure-engine-azure.js';
import * as shared from '../engine-shared.js';

afterEach(() => vi.restoreAllMocks());

it.each(['aws', 'azure'] as const)('opens the enrolled %s archive after source loss, downloads a dated file and rejects a copied enrollment', async cloud => {
  const project = { id: 'project-identity', name: 'files-project' }, env = { projectId: project.id, id: 'env-identity', name: 'production', platformBindings: {} };
  const state = { projectId: project.id, environmentId: env.id, provider: cloud, partition: 'environment' as const };
  const target = cloudBucketBackupNames(state, 'files', 'hv-project-production');
  const common = { environment: env, state, prefix: 'hv-project-production', auth: {} };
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
  const tags = { 'managed-by': 'hypervibe', 'hv-environment': env.id };
  const backupTags = { 'managed-by': 'hypervibe', 'hv-backup-environment': env.id };
  const accountPath = (id: string) => id.split('/blobServices/')[0]!;
  const sourceRows = cloud === 'aws'
    ? [{ address: 'aws_s3_bucket.files', values: { id: sourceId, bucket: sourceId, arn: 'arn:aws:s3:::' + sourceId, tags_all: tags } }]
    : [{ address: 'azurerm_storage_account.files', values: { id: accountPath(sourceId), name: sourceAccount, location: region, tags } },
      { address: 'azurerm_storage_container.files', values: { id: sourceId, name: 'files' } }];
  const archiveRows = cloud === 'aws'
    ? [{ address: 'aws_s3_bucket.archive', values: { id: archiveId, arn: 'arn:aws:s3:::' + archiveId, tags_all: tags } }]
    : [{ address: 'azurerm_storage_account.archive', values: { id: accountPath(archiveId), tags: backupTags } },
      { address: 'azurerm_storage_container.archive', values: { id: archiveId } }];
  let sourceAvailable = true;
  let originalArchive = true;
  const inspectState = vi.fn(async (args: { state: typeof state; project: (document: unknown) => unknown }) => {
    if (args.state.environmentId !== target.state.environmentId) expect(sourceAvailable && args.state).toEqual(state);
    const resources = args.state.environmentId === state.environmentId ? sourceRows : [...rows, ...archiveRows];
    return { ok: true, present: true, value: args.project({ values: { root_module: { resources } } }) };
  });
  const plan = vi.fn(async () => ({ ok: true, blockers: [], unmanagedDeletes: [], actions: [{ type: 'noop' }] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ inspectState, plan } as never);
  const native = cloud === 'aws'
    ? aws.awsDailyBucketClients({ version: 1, provider: 's3', accountId, region, sourceBucket: sourceId, archiveBucket: archiveId }, { accessKeyId: 'fixture', secretAccessKey: 'fixture' })
    : azure.azureDailyBucketClients({ version: 1, provider: 'azure-blob', subscriptionId, resourceGroup, sourceAccount, sourceContainer: 'files', archiveAccount, archiveContainer: 'archive' },
        { getToken: async () => null });
  native.source.destroy(); native.archive.destroy();
  const clients = { ...native, source: Object.assign(native.source, source.client), archive: Object.assign(native.archive, archive.client) };
  if (cloud === 'aws') {
    vi.spyOn(awsObservation, 'observeAwsBackupBuckets').mockResolvedValue({ sourceEpoch: '2026-08-01T00:00:00Z', archivePresent: true });
    vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockResolvedValue({ ...common, connection: { accountId, region } } as never);
    vi.spyOn(aws, 'awsDailyBucketClients').mockReturnValue(clients as ReturnType<typeof aws.awsDailyBucketClients>);
  } else {
    vi.spyOn(azureSetup, 'azureBucketBackupAccessReady').mockResolvedValue(true);
    const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
      if (sourceAvailable && String(url).includes(accountPath(sourceId) + '?api-version=')) {
        return Response.json({ id: accountPath(sourceId), tags, location: region, properties: { creationTime: '2026-08-01T00:00:00Z' } });
      }
      if (sourceAvailable && String(url).includes(sourceId + '?api-version=')) {
        return Response.json({ id: sourceId, properties: { lastModifiedTime: '2026-08-02T00:00:00Z' } });
      }
      const account = accountPath(archiveId);
      if (String(url).includes(account + '?api-version=')) return Response.json({ id: account, tags: backupTags, location: region,
        properties: { creationTime: originalArchive ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' } });
      expect(String(url)).toContain(archiveId + '?api-version=');
      expect(options?.method).toBe('GET');
      return Response.json({ id: archiveId });
    });
    vi.spyOn(azureEngine, 'resolveAzureEngineContext').mockResolvedValue({ ...common, connection: { subscriptionId, resourceGroup, tenantId: '22222222-2222-4333-8444-555555555555' },
      tokens: { get: async () => 'fixture', fetchImpl } } as never);
    vi.spyOn(azure, 'azureDailyBucketClients').mockReturnValue(clients as ReturnType<typeof azure.azureDailyBucketClients>);
  }
  const spec = { hosting: { provider: cloud }, storage: { files: { provider: cloud === 'aws' ? 's3' : 'azureblob', region, automatedBackups: true } } };
  // Exercise the provider's post-apply verification against the original engine and native markers.
  const persist = vi.fn((_original: unknown, _bindings: { bucketArchives: { files: Record<string, unknown> } }) => true);
  const setupContext = { repos: { environments: { findById: () => env, replacePlatformBindingsIfUnchanged: persist, syncRepoBindingsForId: vi.fn() } } };
  vi.spyOn(cloudBackupEngine, 'applyCloudBucketBackups').mockImplementation(async (ctx, params, _provider, prepare) => {
    const current = await prepare(ctx, { ...params, environmentName: env.name, storageName: 'files' });
    if ('blocked' in current) throw new Error(current.blocked);
    expect(await current.verifyApplied!()).toBe(true);
    return { kind: 'executed', envName: env.name, result: { success: true, receipts: [] } };
  });
  const apply = cloud === 'aws' ? applyAwsBucketBackups : applyAzureBucketBackups;
  const params = { project, spec: { environments: { production: spec } } } as never;
  if (cloud === 'azure') {
    vi.mocked(azureSetup.azureBucketBackupAccessReady).mockRejectedValueOnce(new RejectedCloudCredential('Azure'));
    await expect(apply(setupContext as never, params)).rejects.toThrow('Reconnect Azure');
    expect(persist).not.toHaveBeenCalled();
  }
  await apply(setupContext as never, params);
  const verified = persist.mock.calls[0]![1];
  const receipt = verified.bucketArchives.files;
  expect(mergeRepoPlatformBindings(verified, { bucketArchives: {} })).toMatchObject(verified);
  expect(() => mergeRepoPlatformBindings(verified, { bucketArchives: { files: { ...receipt, sourceRevisionSha256: '0'.repeat(64) } } })).toThrow(/differs/);
  expect(() => mergeRepoPlatformBindings({}, { bucketArchives: { files: { ...receipt, password: 'unrelated' } } })).toThrow();
  expect(verified.bucketArchives.files).toMatchObject({ provider: cloud, environmentId: env.id, originProjectId: project.id, archive: archiveId, source: sourceId, id });
  await runDailyBucketBackup({ ...await enrolledBucketClients(clients, id, witness), now: new Date('2026-11-01T05:00:00Z') });
  sourceAvailable = false;
  source.records.clear(); source.get.mockClear(); archive.put.mockClear();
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
    // A fresh installation allocates new local IDs. Its only enrollment evidence is the reviewed checkout.
    const clone = { ...project, id: 'fresh-project' };
    const fresh = { ...env, id: 'fresh-environment', projectId: clone.id, platformBindings: verified };
    const newContext = { ...common, environment: fresh, state: { ...state, environmentId: fresh.id, projectId: clone.id } };
    if (cloud === 'aws') {
      vi.mocked(awsEngine.resolveAwsEngineContext).mockResolvedValue({ ...newContext, connection: { accountId, region } } as never);
      vi.spyOn(S3Client.prototype, 'send').mockImplementation(async cmd => {
        expect(cmd.input).toMatchObject({ Bucket: archiveId, ExpectedBucketOwner: accountId });
        if (cmd.constructor.name === 'GetBucketLocationCommand') return { LocationConstraint: region };
        expect(cmd.constructor.name).toBe('GetBucketTaggingCommand');
        return { TagSet: [{ Key: 'managed-by', Value: 'hypervibe' }, { Key: 'hv-environment', Value: originalArchive ? env.id : 'other-environment' }] };
      });
    } else {
      const previous = await azureEngine.resolveAzureEngineContext({} as never, project as never, env.name);
      vi.mocked(azureEngine.resolveAzureEngineContext).mockResolvedValue({ ...previous, ...newContext } as never);
    }
    vi.mocked(shared.openTofuEngine).mockRejectedValue(new Error('No original engine installation'));
    const portable = await open({} as never, clone as never, fresh as never, spec as never, 'files');
    expect(portable).toBeDefined();
    expect(await recoverBackupFile(portable!, { action: 'list', date: '2026-11-01', storageName: 'files' })).toMatchObject({ files: [{ objectKey }] });
    expect(source.get).not.toHaveBeenCalled();
    originalArchive = false;
    await expect(recoverBackupFile(portable!, { action: 'list', storageName: 'files' })).rejects.toThrow();
    originalArchive = true;
    archive.records.get(marker)!.revision = { ...witness.archive, lastModified: '2026-11-02T00:00:00.000Z' };
    await expect(recoverBackupFile(portable!, { action: 'list', storageName: 'files' })).rejects.toThrow(/marker/);
    portable!.archive.destroy();
    await expect(recoverBackupFile(reader!, { action: 'list', storageName: 'files' })).rejects.toThrow(/marker/);
  } finally { rmSync(folder, { recursive: true, force: true }); reader!.archive.destroy(); }
});
