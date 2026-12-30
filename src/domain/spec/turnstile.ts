import { z } from 'zod';
import { recaptchaHostname, type RecaptchaSlots } from './recaptcha.js';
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

/** A provider of a website key and, when required, a server-side secret. */
export type IssuedPairSource = 'recaptcha' | 'turnstile';
export const issuedPairLabel: Record<IssuedPairSource, string> = { recaptcha: 'Google reCAPTCHA', turnstile: 'Cloudflare Turnstile' };
export function issuedPairSlots(env: EnvironmentSpec | undefined, source: IssuedPairSource): RecaptchaSlots | undefined {
  if (source === 'recaptcha') {
    if (!env?.recaptcha) return;
    const { siteKeySlot, legacySecretSlot } = env.recaptcha;
    return legacySecretSlot ? { siteKeySlot, legacySecretSlot } : { siteKeySlot };
  }
  return env?.turnstile && { siteKeySlot: env.turnstile.siteKeySlot, legacySecretSlot: env.turnstile.secretKeySlot };
}

export function turnstileInputGuidance(selected: TurnstileSpec | undefined, missing: readonly string[], environment: string): string | undefined {
  if (!selected || !missing.some(key => key === selected.siteKeySlot || key === selected.secretKeySlot)) return;
  return `Cloudflare issues the declared Turnstile values for ${environment}. Use hv_plan scope="turnstile" to verify its widget, then hv_plan scope="turnstile-install" to review private delivery. Resume the original plan after installation.`;
}

export interface CloudflareTurnstileWidget {
  siteKey: string;
  name: string;
  domains: string[];
  mode: typeof turnstileModes[number];
  /** Widgets carry no labels, so the locally built name is the ownership record. */
  owner?: string;
  /** Settings this environment does not choose. An update sends them back unchanged so Cloudflare cannot reset them. */
  kept: {
    bot_fight_mode?: boolean;
    clearance_level?: string;
    ephemeral_id?: boolean;
    offlabel?: boolean;
    region?: 'world' | 'china';
  };
  /** Every setting other than the name, hostnames and mode. */
  preservedFingerprint: string;
  /** Has a hostname or setting outside what Hypervibe manages. Listed so it still blocks a colliding create; never managed. */
  unsupported?: true;
}

/** `Hypervibe <environment> <owner>`: built locally, so a cloud-returned name never enters a review as free text. */
export function turnstileWidgetName(environmentName: string, owner: string): string {
  return `Hypervibe ${environmentName.slice(0, 28)} ${owner.slice(0, 24)}`.replace(/[^a-zA-Z0-9 -]/g, '-');
}

const OWNED_TURNSTILE_NAME = /^Hypervibe [A-Za-z0-9 -]{1,28} ([a-f0-9]{24})$/;

/** Derive Hypervibe ownership solely from the widget's name so plugins cannot omit or spoof owner tags. */
export function ownedTurnstileWidgetOwner(name: string): string | undefined {
  return typeof name === 'string' ? OWNED_TURNSTILE_NAME.exec(name)?.[1] : undefined;
}
