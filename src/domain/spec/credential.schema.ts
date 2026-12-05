import { z } from 'zod';
import { parseSecretRef } from '../ports/secretmanager.port.js';

// Descriptors only. Values stay in the existing encrypted plan storage.
export const credentialSourceSchema = z.string().max(2048).refine(value =>
  /^(env:[A-Za-z_][A-Za-z0-9_]*|dotenv:[^\r\n?#]+#[A-Za-z_][A-Za-z0-9_]*|file:[^\r\n?#]+)$/.test(value)
    || !/[\s?]/.test(value) && parseSecretRef(value) !== null,
  'Use a local or secret-manager reference, never a value or URL containing credentials.');

export const credentialTrackingSchema = z.object({
  role: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  label: z.string().min(1).max(160),
  purpose: z.string().min(1).max(500),
  source: credentialSourceSchema.optional(),
  /** Removed: legacy database-password credential rotation selector. */
  database: z.unknown().optional(),
  rotationGeneration: z.number().int().positive().optional(),
  runtimeConsumers: z.array(z.object({ environment: z.string().min(1), service: z.string().min(1), variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), format: z.enum(['value', 'database-url']).optional() }).strict()).min(1).optional(),
  /** Removed: credential operation-receipt verification. */
  verification: z.unknown().optional(),
  kind: z.enum(['opaque', 'session-signing', 'github-package-read', 'github-api-management', 'anthropic', 'sendgrid', 'stripe', 'stripe-webhook', 'database-password']),
  stripeWebhook: z.object({
    environment: z.string().min(1),
    webhook: z.string().min(1),
    delivery: z.object({
      payloadFile: z.string().startsWith('/').max(2048).refine(value => !/[\r\n]/.test(value), 'Use an absolute path to the private raw delivery body.'),
      signatureRef: credentialSourceSchema,
    }).strict().optional(),
    userReportedPreviousSecretExpiresAt: z.string().datetime({ offset: true }).optional(),
  }).strict().optional(),
  containerPull: z.array(z.object({ environment: z.string().min(1), service: z.string().min(1), username: z.string().min(1) }).strict()).optional(),
  identity: z.object({ accountId: z.string().min(1), mode: z.enum(['test', 'live']).optional(), sandboxId: z.string().min(1).optional(), endpointId: z.string().min(1).optional() }).strict().optional(),
  userReportedCreatedAt: z.string().datetime({ offset: true }).optional(),
  userReportedRotatedAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((credential, ctx) => {
  if (credential.kind === 'database-password' || credential.database !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [credential.database !== undefined ? 'database' : 'kind'],
      message: 'Legacy database-password credential rotation was removed. On GCP, AWS, and Azure, increment database.passwordGeneration in hv_spec to rotate the database password through OpenTofu.',
    });
  }
  if (credential.verification !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['verification'],
      message: 'Credential operation-receipt verification (credential.verification / hv_health credential=...) was removed. Remove verification from secrets.*.credential in hv_spec and verify your app normally with hv_health and hv_logs.',
    });
  }
});
export type CredentialTracking = z.infer<typeof credentialTrackingSchema>;
