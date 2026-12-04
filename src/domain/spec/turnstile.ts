import { z } from 'zod';
import { recaptchaHostname, type RecaptchaSpec } from './recaptcha.js';
import type { EnvironmentSpec } from './spec.schema.js';

const slot = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'Select a declared runtime secret name.');
export const turnstileSiteKeyPattern = /^[A-Za-z0-9_-]{1,64}$/;
export const cloudflareAccountIdPattern = /^[a-f0-9]{32}$/;
export const turnstileModes = ['managed', 'non-interactive', 'invisible'] as const;
export const turnstileProvider = 'cloudflare-turnstile';

export const turnstileSpecSchema = z.object({
  cloudflareAccountId: z.string().regex(cloudflareAccountIdPattern, 'Use the 32-character Cloudflare account ID.'),
  existingWidget: z.string().regex(turnstileSiteKeyPattern, 'Use the widget’s site key.').optional(),
  // Cloudflare's free plan allows ten hostnames on a widget.
  allowedDomains: z.array(recaptchaHostname).min(1).max(10)
    .refine(domains => new Set(domains).size === domains.length, 'Declare each allowed domain once.'),
  mode: z.enum(turnstileModes).default('managed'),
  siteKeySlot: slot,
  secretKeySlot: slot,
}).strict().superRefine((value, ctx) => {
  if (value.siteKeySlot === value.secretKeySlot) {
    ctx.addIssue({ code: 'custom', path: ['secretKeySlot'], message: 'Declare separate site-key and secret-key slots.' });
  }
});
export type TurnstileSpec = z.infer<typeof turnstileSpecSchema>;

/** A provider that issues a public site key together with a server-side secret. */
export type IssuedPairSource = 'recaptcha' | 'turnstile';
export const issuedPairSources: readonly IssuedPairSource[] = ['recaptcha', 'turnstile'];
export const issuedPairLabel: Record<IssuedPairSource, string> = { recaptcha: 'Google reCAPTCHA', turnstile: 'Cloudflare Turnstile' };
export type IssuedPairSlots = Pick<RecaptchaSpec, 'siteKeySlot' | 'legacySecretSlot'>;

/** The two runtime slots an environment declares for one issuer. The second always holds the server-side secret. */
export function issuedPairSlots(env: EnvironmentSpec | undefined, source: IssuedPairSource): IssuedPairSlots | undefined {
  if (source === 'recaptcha') return env?.recaptcha && { siteKeySlot: env.recaptcha.siteKeySlot, legacySecretSlot: env.recaptcha.legacySecretSlot };
  return env?.turnstile && { siteKeySlot: env.turnstile.siteKeySlot, legacySecretSlot: env.turnstile.secretKeySlot };
}

export function turnstileInputGuidance(selected: TurnstileSpec | undefined, missing: readonly string[], environment: string): string | undefined {
  if (!selected || !missing.some(key => key === selected.siteKeySlot || key === selected.secretKeySlot)) return;
  return `Cloudflare issues the declared Turnstile values for ${environment}. Use hv_plan scope="turnstile" to verify its widget, then hv_plan scope="turnstile-install" to review private delivery. Resume the original plan after installation.`;
}
