import { z } from 'zod';
import { CACHE_ENV_KEYS } from '../services/cache-env.js';
import { DATABASE_ENV_KEYS, databaseEnvAliasKeys } from '../services/database-env.js';
import { S3_COMPATIBLE_SECRET_KEYS } from '../services/gcp-runtime-env.js';
import { BUILD_TOKEN_KEYS, isReservedRuntimeEnvKey } from '../services/runtime-env-policy.js';
import type { EnvironmentSpec } from './spec.schema.js';
import { GCP_PROJECT_ID_PATTERN } from '../services/gcp-environment-target.js';

const slot = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'Select a declared runtime secret name.');
export const siteKeyPattern = /^[A-Za-z0-9_-]{1,256}$/;
export const googleKeyPathPattern = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{0,19})\/keys\/([A-Za-z0-9_-]{1,256})$/;
export const recaptchaHostname = z.string().trim().toLowerCase().max(253).regex(
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/,
  'Use a DNS hostname without a wildcard, scheme, port or path.'
);
export const recaptchaSpecSchema = z.object({
  googleProjectId: z.string().regex(GCP_PROJECT_ID_PATTERN),
  existingKey: z.string().regex(googleKeyPathPattern, 'Use the full Google key resource name.').optional(),
  allowedDomains: z.array(recaptchaHostname).min(1).max(250)
    .refine(domains => new Set(domains).size === domains.length, 'Declare each allowed domain once.'),
  siteKeySlot: slot,
  legacySecretSlot: slot.optional(),
}).strict().superRefine((value, ctx) => {
  const parent = value.existingKey?.split('/')[1];
  if (parent && !/^[0-9]+$/.test(parent) && parent !== value.googleProjectId) {
    ctx.addIssue({ code: 'custom', path: ['existingKey'], message: 'Select a key in the declared Google project.' });
  }
  if (value.siteKeySlot === value.legacySecretSlot) {
    ctx.addIssue({ code: 'custom', path: ['legacySecretSlot'], message: 'Declare separate site-key and legacy-secret slots.' });
  }
});
export type RecaptchaSpec = z.infer<typeof recaptchaSpecSchema>;
export type RecaptchaSlots = Pick<RecaptchaSpec, 'siteKeySlot' | 'legacySecretSlot'>;
export type RecaptchaValues = { siteKey: string; legacySecret?: string };

/** Limit installation to the settings declared by the app. */
export function recaptchaRuntimeValues({ siteKeySlot, legacySecretSlot }: RecaptchaSlots,
  { siteKey, legacySecret }: RecaptchaValues): Record<string, string> | undefined {
  if (!siteKey?.trim()) return;
  if (legacySecretSlot === undefined) return legacySecret === undefined ? { [siteKeySlot]: siteKey } : undefined;
  if (!legacySecret?.trim() || siteKey === legacySecret || siteKeySlot === legacySecretSlot) return;
  return { [siteKeySlot]: siteKey, [legacySecretSlot]: legacySecret };
}

/** Names issued by infrastructure that must never receive values from a website key. */
export function recaptchaReservedNames(env: EnvironmentSpec): Set<string> {
  // Removing a resource from the spec can leave its live runtime login in place.
  const reserved = new Set<string>([...BUILD_TOKEN_KEYS, ...DATABASE_ENV_KEYS, ...CACHE_ENV_KEYS, ...databaseEnvAliasKeys(env)]);
  if (env.hosting.provider === 'azure') reserved.add('HV_WAKER_URL');
  if (env.hosting.provider === 'cloudrun') {
    for (const [name, storage] of Object.entries(env.storage ?? {})) {
      if (storage.access === 's3') for (const role of S3_COMPATIBLE_SECRET_KEYS) reserved.add(name + '_' + role);
    }
  }
  return reserved;
}

export function recaptchaSlotAvailable(env: EnvironmentSpec, name: string, otherNames: Iterable<string>): boolean {
  const inStore = (key: string) => ['cloudrun', 'azure'].includes(env.hosting.provider)
    ? key.toUpperCase().replace(/[-_]+/g, '_') : key;
  const normalized = inStore(name);
  if (isReservedRuntimeEnvKey(normalized)) return false;
  return !Array.from(otherNames, inStore).includes(normalized);
}

export const recaptchaProvider = 'google-recaptcha';

export function scopedRecaptchaProject(scope?: string | null): string | undefined {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#gcp:([^#]+)$/.exec(scope ?? '');
  return match && GCP_PROJECT_ID_PATTERN.test(match[2]!) ? match[2] : undefined;
}

export function recaptchaApiSetupGuidance(project: string, target: { scope: string } | { environment: string }): string {
  const selection = 'scope' in target ? 'scope=' + JSON.stringify(target.scope) : 'environment=' + JSON.stringify(target.environment);
  return `Run hv_connections action="prepare" provider="google-recaptcha" project=${JSON.stringify(project)} ${selection}, then approve the API setup in the browser.`;
}

export function recaptchaInputGuidance(selected: RecaptchaSpec | undefined, missing: readonly string[], environment: string): string | undefined {
  if (!selected || !missing.some(key => key === selected.siteKeySlot || key === selected.legacySecretSlot)) return;
  return `Google provides the reCAPTCHA ${selected.legacySecretSlot ? 'website key and legacy secret' : 'website key'} for ${environment}. Use hv_plan scope="recaptcha" to verify its website key, then hv_plan scope="recaptcha-install" to review installation. Resume the original plan after installation.`;
}
