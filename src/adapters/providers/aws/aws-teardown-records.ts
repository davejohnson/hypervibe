import { DeleteObjectsCommand, paginateListObjectsV2, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ProjectEngineState } from '../../../domain/ports/infrastructure-engine.port.js';
import type { AwsAccess } from './aws-engine.client.js';

/** Immutable keys in the existing environment state bucket remember exactly what an interrupted teardown attempted. */
export function awsTeardownRecords(access: AwsAccess, accountId: string, store?: ProjectEngineState) {
  if (!store) return;
  const backend = store.backend.s3;
  if (typeof backend?.bucket !== 'string' || typeof backend.key !== 'string' || !backend.key.endsWith('.tfstate')
    || backend.region !== access.region || !Array.isArray(backend.allowed_account_ids) || !backend.allowed_account_ids.includes(accountId)) {
    throw new Error('The AWS teardown records must use the reviewed environment state bucket.');
  }
  const s3 = new S3Client(access);
  const bucket = { Bucket: backend.bucket, ExpectedBucketOwner: accountId };
  const prefix = backend.key + '.teardown/';
  return {
    async remember(planId: string, arns: Set<string>) {
      for (const arn of arns) {
        const Key = prefix + planId + '/' + encodeURIComponent(arn);
        try { await s3.send(new PutObjectCommand({ ...bucket, Key, Body: '', IfNoneMatch: '*' })); }
        catch (error) {
          if (!(error instanceof Error && error.name === 'PreconditionFailed')) throw new Error('AWS could not save the approved resource IDs in the project state bucket. Retry the teardown.');
        }
      }
    },
    async read() {
      const entries: Array<{ key: string; arn: string }> = [];
      let previousToken: string | undefined;
      for await (const page of paginateListObjectsV2({ client: s3 }, { ...bucket, Prefix: prefix })) {
        if (typeof page.IsTruncated !== 'boolean' || (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === previousToken))
          || (page.KeyCount !== undefined && page.KeyCount !== (page.Contents?.length ?? 0))) {
          throw new Error('AWS returned an incomplete list of teardown records. Retry the teardown.');
        }
        previousToken = page.NextContinuationToken;
        for (const item of page.Contents ?? []) {
          const key = item.Key;
          if (!key?.startsWith(prefix)) throw new Error('AWS returned an unexpected teardown record.');
          const parts = key.slice(prefix.length).split('/');
          if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('The AWS teardown record is incomplete.');
          entries.push({ key, arn: decodeURIComponent(parts[1]) });
        }
      }
      return entries;
    },
    async clear(entries: readonly { key: string }[]) {
      for (let i = 0; i < entries.length; i += 1000) {
        const result = await s3.send(new DeleteObjectsCommand({ ...bucket, Delete: { Objects: entries.slice(i, i + 1000).map(({ key }) => ({ Key: key })) } }));
        if (result.Errors?.length) throw new Error('AWS could not clear the completed teardown records.');
      }
    },
  };
}
