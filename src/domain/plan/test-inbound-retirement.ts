import { z } from 'zod';
import { dnsHostnameSchema } from '../spec/dns.schema.js';
import { testInboundReceipt, testInboundReview } from './test-inbound-email.js';
import type { PlanAction } from './plan.types.js';

export const replacementDelivery = z.object({
  environment: z.string().min(1), hostname: dnsHostnameSchema, callback: z.string().url(),
  receivedAt: z.string().datetime(), evidence: z.string().regex(/^[\w .:/#-]{1,160}$/),
}).strict();
const originalReceiver = z.object({
  original: testInboundReceipt,
  accountId: z.number().int().positive().safe(), nativeId: z.string().min(1), address: z.string().regex(/^cloudflare_dns_record\.record_[a-f0-9]+$/),
  securityPolicy: z.string().regex(/^[a-zA-Z0-9_-]+$/).nullable(),
}).strict();
export const retirementReview = z.union([
  originalReceiver.extend({ replacement: testInboundReview, delivery: replacementDelivery }),
  originalReceiver.extend({ replacement: z.never().optional(), delivery: z.literal('discard'), tornDownAt: z.string().datetime() }),
]);
export type RetirementReview = z.infer<typeof retirementReview>;
export const retirementJournal = z.object({ review: retirementReview, stage: z.enum(['mx-approved', 'delete-submitted']) }).strict();
export const retirementOperation = z.enum(['delete', 'record-absence']);
export function retirementLocks(r: RetirementReview) { return [...new Set(r.replacement ? [r.replacement.targetId, r.replacement.sourceId] : [r.original.review.sourceId])].filter(id => id !== r.original.review.targetId).sort(); }
export function retirementReason(r: RetirementReview) {
  const old = r.original.review;
  if (r.delivery === 'discard') return `Permanently retire the disposable test receiver @${old.hostname} on SendGrid account ${r.accountId}. Its saved destination is ${old.callback}. Google confirmed teardown of ${old.environment} on ${r.tornDownAt}. Mail to this test address will stop.`;
  const next = r.replacement;
  return `SendGrid account ${r.accountId} serves @${old.hostname} at ${old.callback} (${old.environment}/${old.service}). Confirm that every address on this old hostname is dedicated exclusively to disposable test mail. Its creation receipt is ${r.original.state}. The replacement @${next.hostname} forwards to ${next.callback} (${next.environment}/${next.service}); the operator recorded receipt of a synthetic message at ${r.delivery.receivedAt}, evidence ${r.delivery.evidence}.`;
}
export function retiringMxReason(review: RetirementReview, reconcile: boolean) {
  return retirementReason(review) + (reconcile ? ' Record the verified absence of the old native MX.' :
    ` Remove the old public MX 10 mx.sendgrid.net in Cloudflare zone ${review.original.review.zone.zoneName}, native ID ${review.nativeId}. A later approval permanently deletes the old SendGrid setting.`);
}
export function retirementAction(r: RetirementReview, step: z.infer<typeof retirementOperation>): PlanAction {
  const host = r.original.review.hostname;
  return { id: `test-inbound-retirement:${step}:${host}`, type: step === 'delete' ? 'destroy' : 'update', verified: true, requiresConfirm: true,
    resource: { kind: 'email', provider: 'sendgrid', name: host },
    reason: retirementReason(r) + (step === 'delete'
      ? ` Permanently delete this test-only Inbound Parse setting, including its callback and route-level security policy association (${r.securityPolicy ?? 'unknown; SendGrid did not report it'}). Direct delivery to this receiver will stop. The account-wide policy is preserved.`
      : ' Record the observed absence of the previously submitted route deletion and retire the old local receipts.'),
    metadata: { operation: 'testInboundRetire', review: r, step } };
}
