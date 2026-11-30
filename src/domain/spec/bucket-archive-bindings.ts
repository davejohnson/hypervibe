import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ownerId = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const fields = { scope: digest, environmentId: ownerId };
const marker = { ...fields, originProjectId: ownerId, id: z.guid(), sourceRevisionSha256: digest, archiveRevisionSha256: digest };
const bucket = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
const container = z.string().regex(/^\/subscriptions\/[a-fA-F0-9-]{36}\/resourceGroups\/hv-[a-z0-9-]{1,60}\/providers\/Microsoft\.Storage\/storageAccounts\/[a-z0-9]{3,24}\/blobServices\/default\/containers\/[a-z0-9-]{3,63}$/);
const archive = z.discriminatedUnion('provider', [
  z.object({ ...fields, provider: z.literal('gcp'), projectNumber: z.string().regex(/^[1-9]\d*$/),
    runtimeEmail: z.string().regex(/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/),
    sourceCreated: z.iso.datetime(), archiveCreated: z.iso.datetime() }).strict(),
  z.object({ ...marker, provider: z.literal('aws'), source: bucket, archive: bucket }).strict(),
  z.object({ ...marker, provider: z.literal('azure'), source: container, archive: container, accountCreated: z.iso.datetime() }).strict(),
]);
export type BucketArchiveBinding = z.infer<typeof archive>;
export const bucketArchiveBindings = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,60}$/), archive);

// Local database IDs change on another computer. Keep the original owner label separately
// and bind the receipt to the logical project, environment and storage selected by the user.
export const bucketArchiveScope = (project: string, environment: string, storage: string) =>
  canonicalJsonSha256([project, environment, storage]);

export function bucketArchiveBinding(bindings: Record<string, unknown>, storageName: string) {
  const archives = bucketArchiveBindings.parse(bindings.bucketArchives ?? {});
  return Object.hasOwn(archives, storageName) ? archives[storageName] : undefined;
}

export function mergeBucketArchiveBindings(previous: unknown, incoming: unknown) {
  const retained = bucketArchiveBindings.parse(previous ?? {});
  const next = bucketArchiveBindings.parse(incoming ?? {});
  for (const [name, receipt] of Object.entries(next)) {
    if (Object.hasOwn(retained, name) && !isDeepStrictEqual(retained[name], receipt)) {
      throw new Error('The file backup archive differs from its previously verified enrollment.');
    }
  }
  return { ...retained, ...next };
}
