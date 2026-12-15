import { z } from 'zod';

export const recaptchaDecision = z.enum(['create', 'adopt', 'manage', 'verified', 'prepare', 'install', 'matched']);
export type RecaptchaDecision = z.infer<typeof recaptchaDecision>;
export function recaptchaActionType(decision: RecaptchaDecision) {
  return decision === 'create' ? 'create' : decision === 'verified' || decision === 'matched' ? 'noop' : 'update';
}
export const recaptchaAction = z.object({
  id: z.string(), type: z.enum(['create', 'update', 'noop']), verified: z.literal(true), requiresConfirm: z.boolean(),
  resource: z.object({ kind: z.literal('environment'), name: z.string().min(1), provider: z.literal('google-recaptcha') }).strict(),
  reason: z.string().min(1), metadata: z.object({ operation: z.literal('googleRecaptcha'), decision: recaptchaDecision,
    environmentId: z.string().min(1), reviewDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
}).strict().refine(a => a.id === 'recaptcha:' + a.metadata.decision + ':' + a.metadata.reviewDigest &&
  a.type === recaptchaActionType(a.metadata.decision) &&
  a.requiresConfirm === (a.type !== 'noop'));
