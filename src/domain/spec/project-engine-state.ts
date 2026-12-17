import { z } from 'zod';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';

const region = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
const bucket = z.string().regex(/^hv-state-[a-f0-9]{24}$/);
const common = { region, bucket };
export const projectStoreSchema = z.discriminatedUnion('provider', [
  // A Google project outside an organization cannot hold the deny policy that keeps
  // application identities out of the store. Absent means the policy was verified.
  z.object({ provider: z.literal('gcp'), ...common, project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    denyPolicy: z.literal('no-organization').optional() }).strict(),
  z.object({ provider: z.literal('aws'), ...common, account: z.string().regex(/^\d{12}$/),
    key: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/) }).strict(),
  z.object({ provider: z.literal('azure'), tenant: z.uuid(), subscription: z.uuid(), resourceGroup: z.string().regex(/^hv-[a-z0-9-]{1,60}$/),
    account: z.string().regex(/^hvst[a-f0-9]{20}$/), vault: z.string().regex(/^hv-st-[a-f0-9]{18}$/) }).strict(),
]);
export type ProjectStore = z.infer<typeof projectStoreSchema>;
const googleIdentity = z.object({ email: z.email(), id: z.string().regex(/^[1-9][0-9]{5,29}$/) }).strict();
export const googleOperatorSchema = z.object({ deployment: googleIdentity, runtime: googleIdentity }).strict();
export type GoogleProjectOperator = z.infer<typeof googleOperatorSchema>;

// OpenTofu formats 16 random bytes into five hexadecimal groups. It does
// not set the version/variant bits required for an RFC UUID.
export const projectStateLineageSchema = z.guid();
export const projectStateBindingSchema = z.object({
  version: z.literal(1), repository: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
  project: z.uuid(), environment: z.uuid(), store: projectStoreSchema,
  stage: z.enum(['transfer', 'active']), googleOperator: googleOperatorSchema.optional(),
  partitions: z.array(z.object({ environmentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    partition: z.enum(['environment', 'project-shared']), transfer: z.literal(true).optional(), lineage: projectStateLineageSchema.optional() }).strict()).min(1),
}).strict().refine(binding => binding.partitions.some(p => p.environmentId === binding.environment && p.partition === 'environment') &&
  new Set(binding.partitions.map(p => p.partition + '/' + p.environmentId)).size === binding.partitions.length,
  { message: 'The project state must contain one entry per partition, including its own environment.' })
  .refine(binding => {
    const operator = binding.googleOperator;
    if (!operator) return true;
    if (binding.store.provider !== 'gcp' || operator.deployment.id === operator.runtime.id || operator.deployment.email === operator.runtime.email) return false;
    const domain = '@' + binding.store.project + '.iam.gserviceaccount.com';
    return [operator.deployment, operator.runtime].every(account => account.email.endsWith(domain) && account.email !== 'hypervibe-release' + domain);
  }, {message: 'The Google operator and runtime references must identify separate project service accounts.'});
export type ProjectStateBinding = z.infer<typeof projectStateBindingSchema>;

// The original slug remains part of the physical store name. Only a locally
// verified transfer can change which checkout owns that exact store.
export function storeIdentity(binding: ProjectStateBinding) {
  const { repository, project, environment, store } = binding;
  return canonicalJsonSha256({ repository, project, environment, store });
}

const transferSchema = z.object({ repositoryId: z.number().int().positive(), repository: z.string().min(1), store: z.string() }).strict();
export function verifiedStateTransfer(binding: ProjectStateBinding, local?: Record<string, unknown>) {
  if (local?.githubTransfer === undefined) return;
  const receipt = transferSchema.parse(local.githubTransfer);
  if (receipt.store !== storeIdentity(binding)) throw new Error('The transferred repository belongs to a different state store.');
  return receipt;
}

export function stateRepository(binding: ProjectStateBinding, local?: Record<string, unknown>) {
  return verifiedStateTransfer(binding, local)?.repository.toLowerCase() ?? binding.repository;
}

export const projectStateReviewSchema = z.object({ step: z.enum(['setup', 'transfer', 'reuse']), existingStore: z.string().regex(/^[a-f0-9]{64}$/).optional(), configuration: z.string(), setupPlanId: z.uuid().optional(),
  repository: z.string(), sources: z.array(z.object({ environmentId: z.string(), partition: z.enum(['environment', 'project-shared']), digest: z.string(), ownershipDigest: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict()),
  bindingDigest: z.string(), sharedDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(), googleOperatorDigest: z.string().optional(), label: z.string() }).strict();
export type ProjectStateReview = z.infer<typeof projectStateReviewSchema>;
