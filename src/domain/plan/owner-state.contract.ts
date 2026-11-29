import { z } from 'zod';

const segment = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const bucket = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
export const ownerScopeSchema = z.object({ repository: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/), project: segment,
  repositoryId: z.string().regex(/^[1-9][0-9]*$/), cloud: z.enum(['gcp', 'aws', 'azure']), account: segment }).strict();

export const ownerVaultSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('gcp'), project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/), bucket,
    key: z.string().regex(/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[a-zA-Z0-9_-]+\/cryptoKeys\/[a-zA-Z0-9_-]+$/) }).strict(),
  z.object({ provider: z.literal('aws'), account: z.string().regex(/^\d{12}$/), region: z.string().regex(/^[a-z]{2}-[a-z0-9-]+-\d+$/), bucket,
    key: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]+$/) }).strict(),
  z.object({ provider: z.literal('azure'), subscription: z.uuid(), tenant: z.uuid(), resourceGroup: segment,
    storageAccount: z.string().regex(/^[a-z0-9]{3,24}$/), container: bucket, vault: z.string().regex(/^[a-z][a-z0-9-]{1,22}[a-z0-9]$/),
    key: segment }).strict(),
]);
export type OwnerVault = z.infer<typeof ownerVaultSchema>;
export type OwnerScope = z.infer<typeof ownerScopeSchema>;

export const ownerTargetSchema = z.discriminatedUnion('provider', [
  z.object({provider:z.literal('aws'), account:z.string().regex(/^\d{12}$/), region:z.string().regex(/^[a-z]{2}-[a-z0-9-]+-\d+$/)}).strict(),
  z.object({provider:z.literal('gcp'), project:z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/), region:z.string().regex(/^[a-z0-9-]{2,32}$/)}).strict(),
  z.object({provider:z.literal('azure'), subscription:z.uuid(), tenant:z.uuid()}).strict(),
]);
export type OwnerTarget = z.infer<typeof ownerTargetSchema>;
