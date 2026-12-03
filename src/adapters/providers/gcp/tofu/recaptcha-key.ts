import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { RecaptchaSpec } from '../../../../domain/spec/recaptcha.js';
import { siteKeyPattern } from '../../../../domain/spec/recaptcha.js';
import { ownerLabel, type GoogleRecaptchaKey } from '../recaptcha.client.js';

export const keyType = 'google_recaptcha_enterprise_key';
export const keyAddress = keyType + '.website';
export type KeyStage = 'create' | 'adopt' | 'manage';
export interface GoogleKeyIntent {
  project: string; owner: string; display: string; domains: string[]; stage: KeyStage; before?: GoogleRecaptchaKey;
}

export function recaptchaConfiguration(input: GoogleKeyIntent): EngineConfiguration {
  const importing = input.stage === 'adopt';
  const id = importing ? `projects/${input.project}/keys/${input.before!.siteKey}` : undefined;
  return {
    files: { 'key.tf.json': {
      provider: { google: [{ project: input.project, add_terraform_attribution_label: false }] },
      resource: { [keyType]: { website: {
        project: input.project, display_name: input.display, deletion_policy: 'PREVENT',
        labels: { [ownerLabel]: input.owner },
        web_settings: [{ integration_type: 'SCORE', allow_all_domains: false, allowed_domains: input.domains }],
        lifecycle: { prevent_destroy: true, ignore_changes: importing ? 'all' :
          ['display_name', 'web_settings[0].allow_amp_traffic', 'web_settings[0].challenge_security_preference', 'web_settings[0].challenge_settings'] },
      } } },
      ...(id && { import: [{ to: keyAddress, id }] }),
    } },
    resources: { [keyAddress]: { actionId: 'recaptcha:website', kind: 'environment', name: 'Website reCAPTCHA key', requiresConfirm: true } },
    ...(id && { imports: { [keyAddress]: id } }),
  };
}

const row = z.object({ address: z.literal(keyAddress), mode: z.literal('managed'), type: z.literal(keyType),
  provider_name: z.literal('registry.opentofu.org/hashicorp/google') });
const attrs = z.record(z.string(), z.unknown());
const stateValues = z.object({ id: z.string(), name: z.string().regex(siteKeyPattern), project: z.string() });
export function recaptchaState(state: unknown, project: string): string | undefined {
  const root = z.object({ values: z.object({ root_module: z.object({ resources: z.array(z.unknown()).optional(),
    child_modules: z.array(z.never()).optional() }) }).optional() }).parse(state);
  if (!root.values?.root_module.resources?.length) return;
  const [entry] = z.tuple([row.extend({ values: stateValues, tainted: z.literal(false).optional() })]).parse(root.values.root_module.resources);
  if (entry.values.project !== project || entry.values.id !== `projects/${project}/keys/${entry.values.name}`) throw new Error('Wrong key scope.');
  return entry.values.name;
}

function expectedDomains(value: unknown, declared: string[]) {
  return Array.isArray(value) && isDeepStrictEqual([...value].sort(), [...declared].sort());
}

/** Verify exact resource, operation, native ID and allowable field changes against the private provider plan. */
export function reviewRecaptchaPlan(shown: unknown, intent: GoogleKeyIntent): boolean {
  const parsed = z.object({ errored: z.literal(false).optional(), resource_changes: z.tuple([row.extend({
    change: z.object({ before: attrs.nullable(), after: attrs, actions: z.tuple([z.enum(['create', 'update', 'no-op'])]),
      importing: z.object({ id: z.string() }).optional(), after_unknown: attrs.optional() }),
  })]) }).safeParse(shown);
  if (!parsed.success) return false;
  const { before, after, actions: [op], importing, after_unknown } = parsed.data.resource_changes[0].change;
  const id = intent.before && `projects/${intent.project}/keys/${intent.before.siteKey}`;
  if (after.project !== intent.project) return false;
  if (intent.stage === 'adopt') {
    return importing?.id === id && op === 'no-op' && !!id && before?.id === id && after.id === id;
  }
  if (importing || after.deletion_policy !== 'PREVENT') return false;
  const web = z.tuple([attrs]).safeParse(after.web_settings);
  const labels = z.record(z.string(), z.string()).safeParse(after.labels);
  if (!web.success || web.data[0].integration_type !== 'SCORE' || web.data[0].allow_all_domains !== false
    || !expectedDomains(web.data[0].allowed_domains, intent.domains) || !labels.success || labels.data[ownerLabel] !== intent.owner) return false;
  if (intent.stage === 'create') return before === null && op === 'create' && after.display_name === intent.display;
  if (!id || after.id !== id || after.name !== intent.before?.siteKey || before?.id !== id
    || !['no-op','update'].includes(op)) return false;
  const permitted = new Set(['deletion_policy','web_settings','labels','terraform_labels','effective_labels']);
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!permitted.has(field) && !isDeepStrictEqual(before[field], after[field])) return false;
  }
  if (Object.entries(after_unknown ?? {}).some(([field,v]) => v === true && !['effective_labels','terraform_labels'].includes(field))) return false;
  for (const field of ['labels','terraform_labels','effective_labels']) {
    if (after_unknown?.[field] === true && field !== 'labels') continue;
    const map = (value: unknown) => Object.fromEntries(Object.entries(attrs.parse(value ?? {})).filter(([k]) => k !== ownerLabel));
    if (!isDeepStrictEqual(map(before[field]), map(after[field]))) return false;
  }
  const beforeWeb = z.tuple([attrs]).safeParse(before.web_settings);
  if (!beforeWeb.success || beforeWeb.data[0].integration_type !== 'SCORE') return false;
  return Object.keys({ ...beforeWeb.data[0], ...web.data[0] }).every(field =>
    ['allowed_domains','allow_all_domains'].includes(field) || isDeepStrictEqual(beforeWeb.data[0][field], web.data[0][field]));
}

export function keyConverged(key: GoogleRecaptchaKey, spec: RecaptchaSpec, owner: string): boolean {
  return key.websiteScore && !key.allowAll && key.owner === owner && expectedDomains(key.domains, spec.allowedDomains);
}
