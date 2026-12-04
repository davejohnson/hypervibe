import { z } from 'zod';
import { dnsHostnameSchema } from '../spec/dns.schema.js';
import type { PlanAction } from './plan.types.js';

const id = z.string().min(1);
export const testInboundReview = z.object({
  projectId: id, targetId: id, sourceId: id, environment: id, source: id, parent: dnsHostnameSchema,
  hostname: dnsHostnameSchema, service: id, callback: z.string().url(), targetFingerprint: id,
  sendgridId: id, authorizationId: id, dnsId: id, zoneFingerprint: id,
  zone: z.object({ provider: z.literal('cloudflare'), zoneId: id, zoneName: dnsHostnameSchema, scope: z.object({ accountId: id }).strict() }).strict(),
}).strict();
export type TestInboundReview = z.infer<typeof testInboundReview>;
export const testInboundReceipt = z.object({ review: testInboundReview, state: z.enum(['submitted', 'created']), attemptPlanId: id.optional() }).strict();
export const TEST_INBOUND_OWNER = 'test-inbound-email';
export const TEST_INBOUND_MX = '10 mx.sendgrid.net.';
// An omitted provenance marker is the original, creation-acknowledged DNS plan format.
export const testInboundDnsSource = z.object({
  kind: z.literal(TEST_INBOUND_OWNER), review: testInboundReview,
  routeProvenance: z.literal('externally_observed').optional(), recoverId: id.optional(),
}).strict();

export function externalRouteMxReason(review: TestInboundReview, recover: boolean): string {
  const action = recover
    ? `Save Hypervibe’s ownership receipt for the existing Cloudflare MX at ${review.hostname}. This updates the local receipt only.`
    : `Publish one MX 10 mx.sendgrid.net in the Cloudflare zone ${review.zone.zoneName} for ${review.hostname}.`;
  return `${action} SendGrid currently lists a matching, externally managed route. It is set to forward mail for every address at this hostname to ${review.callback} on Google Cloud (${review.environment}/${review.service}). SendGrid reports spam checking on and parsed mail delivery. Hypervibe could not confirm who created this route.`;
}

export function inboundCreateAction(review: TestInboundReview, retryOf?: string): PlanAction {
  return { id: `test-inbound:create:${review.hostname}`, type: 'create', verified: true, requiresConfirm: true,
    resource: { kind: 'email', provider: 'sendgrid', name: review.hostname },
    reason: (retryOf ? 'SendGrid confirms the test inbox route is absent. ' : '') + `Create a disposable Inbound Parse route for all mail addressed to @${review.hostname}. SendGrid will forward parsed mail to ${review.callback} on ${review.environment}/${review.service}. The public receiver treats mail as untrusted. Publishing the MX needs a separate plan.`,
    metadata: { operation: 'testInboundCreate', review, ...(retryOf ? { retryOf } : {}) } };
}
