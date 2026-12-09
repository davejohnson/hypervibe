import { z } from 'zod';

export const emailRoutingProvider = 'cloudflare-email-routing';
export const emailRoutingDecision = z.enum(['apply', 'adopt', 'verified']);
export type EmailRoutingDecision = z.infer<typeof emailRoutingDecision>;

export const emailRoutingAction = z.object({
  id: z.string(),
  type: z.enum(['create', 'update', 'destroy', 'noop']),
  verified: z.literal(true),
  requiresConfirm: z.boolean(),
  resource: z.object({
    kind: z.literal('email'),
    name: z.string().min(1),
    provider: z.literal(emailRoutingProvider),
  }).strict(),
  reason: z.string().min(1),
  metadata: z.object({
    operation: z.literal('cloudflareEmailRouting'),
    decision: emailRoutingDecision,
    environmentId: z.string().min(1),
    domain: z.string().min(1),
    reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict().refine(action =>
  action.id === `email-routing:${action.metadata.decision}:${action.metadata.reviewDigest}`
  && action.requiresConfirm === (action.type !== 'noop')
  && (action.metadata.decision === 'verified' ? action.type === 'noop' : action.type !== 'noop')
);
