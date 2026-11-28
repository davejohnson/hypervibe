import { createHash } from 'node:crypto';
import { z } from 'zod';
import { billingExportSchema } from '../spec/billing-export.js';

export const billingReadMetadata = billingExportSchema.extend({
  operation: z.literal('gcpBillingExportRead'), projectId: z.string().min(1), environmentId: z.string().min(1),
  location: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,39}$/), tableCreated: z.string().regex(/^\d+$/),
  endExclusive: z.iso.date(), queryDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type BillingRead = z.infer<typeof billingReadMetadata>;

export const awsBillingReadMetadata = z.object({
  operation: z.literal('awsCostExplorerRead'), accountId: z.string().regex(/^\d{12}$/), environmentId: z.string().min(1),
  endExclusive: z.iso.date(), maximumRequests: z.literal(4), queryDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type AwsBillingRead = z.infer<typeof awsBillingReadMetadata>;
export type SpendReview = BillingRead | AwsBillingRead;
export function billingReadId(value: SpendReview) {
  const canonical = value.operation === 'gcpBillingExportRead' ? billingReadMetadata.parse(value) : awsBillingReadMetadata.parse(value);
  return 'billing:report:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
export const billingReadAction = z.object({
  id: z.string(), type: z.literal('update'), verified: z.literal(true), requiresConfirm: z.literal(true), billable: z.literal(true),
  resource: z.object({ kind: z.literal('environment'), provider: z.enum(['gcp', 'aws']), name: z.string().min(1) }).strict(),
  reason: z.string(), metadata: z.discriminatedUnion('operation', [billingReadMetadata, awsBillingReadMetadata]),
}).strict().refine(action => action.id === billingReadId(action.metadata)
  && action.resource.provider === (action.metadata.operation === 'gcpBillingExportRead' ? 'gcp' : 'aws'));
