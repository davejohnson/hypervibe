import { z } from 'zod';

export const domainRedirectsProvider = 'cloudflare-domain-redirects';
export const domainRedirectDecision = z.enum(['apply', 'verified']);
export type DomainRedirectDecision = z.infer<typeof domainRedirectDecision>;

export const domainRedirectAction = z.object({
  id: z.string(),
  type: z.enum(['create', 'update', 'destroy', 'noop']),
  verified: z.literal(true),
  requiresConfirm: z.boolean(),
  resource: z.object({
    kind: z.literal('domain'),
    name: z.string().min(1),
    provider: z.literal(domainRedirectsProvider),
  }).strict(),
  reason: z.string().min(1),
  metadata: z.object({
    operation: z.literal('cloudflareDomainRedirects'),
    decision: domainRedirectDecision,
    environmentId: z.string().min(1),
    zoneName: z.string().min(1),
    reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict().refine(action =>
  action.id === `domain-redirects:${action.metadata.decision}:${action.metadata.reviewDigest}`
  && action.requiresConfirm === (action.type !== 'noop')
  && (action.metadata.decision === 'verified' ? action.type === 'noop' : action.type !== 'noop')
);
