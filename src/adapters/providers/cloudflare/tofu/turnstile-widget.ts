import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineConfiguration, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { turnstileSiteKeyPattern, type TurnstileSpec } from '../../../../domain/spec/turnstile.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../../dns/tofu/provider-pins.js';
import type { CloudflareTurnstileWidget } from '../../../../domain/spec/turnstile.js';

export const widgetType = 'cloudflare_turnstile_widget';
export const widgetAddress = widgetType + '.website';
export type WidgetStage = 'create' | 'adopt' | 'manage';
export interface TurnstileWidgetIntent {
  account: string; owner: string; name: string; domains: string[]; mode: TurnstileSpec['mode']; stage: WidgetStage;
  before?: CloudflareTurnstileWidget;
}

/** Reuses the reviewed Cloudflare provider pin. The widget has its own private state. */
export const turnstileEngineBackend: InfrastructureEngineBackend<TurnstileWidgetIntent> = {
  provider: 'cloudflare-turnstile', engine: 'opentofu', capabilities: [],
  providerRequirements: { cloudflare: DNS_PROVIDER_REQUIREMENTS.cloudflare! },
  buildConfiguration: turnstileConfiguration,
  buildAuthenticationProbe: () => { throw new Error('Turnstile access is verified by listing the selected account’s widgets.'); },
};

const importId = (account: string, siteKey: string) => account + '/' + siteKey;

export function turnstileConfiguration(input: TurnstileWidgetIntent): EngineConfiguration {
  const importing = input.stage === 'adopt';
  const id = importing ? importId(input.account, input.before!.siteKey) : undefined;
  // The provider plans unset settings as unknown and leaves them out of its update. Sending the live
  // values keeps them. The two enterprise-only settings are sent only when the account already uses them.
  const kept = input.stage === 'manage' ? input.before!.kept : {};
  return {
    files: { 'widget.tf.json': {
      provider: { cloudflare: [{}] },
      resource: { [widgetType]: { website: {
        account_id: input.account, name: input.name, domains: input.domains, mode: input.mode,
        ...(kept.bot_fight_mode !== undefined && { bot_fight_mode: kept.bot_fight_mode }),
        ...(kept.clearance_level !== undefined && { clearance_level: kept.clearance_level }),
        ...(kept.region !== undefined && { region: kept.region }),
        ...(kept.ephemeral_id && { ephemeral_id: true }), ...(kept.offlabel && { offlabel: true }),
        lifecycle: { prevent_destroy: true, ...(importing && { ignore_changes: 'all' }) },
      } } },
      ...(id && { import: [{ to: widgetAddress, id }] }),
    } },
    resources: { [widgetAddress]: { actionId: 'turnstile:website', kind: 'environment', name: 'Website Turnstile widget', requiresConfirm: true } },
    ...(id && { imports: { [widgetAddress]: id } }),
  };
}

const row = z.object({ address: z.literal(widgetAddress), mode: z.literal('managed'), type: z.literal(widgetType),
  provider_name: z.literal('registry.opentofu.org/cloudflare/cloudflare') });
const attrs = z.record(z.string(), z.unknown());
const stateValues = z.object({ id: z.string().regex(turnstileSiteKeyPattern), sitekey: z.string(), account_id: z.string() }).passthrough();

/** The managed site key, or nothing when this environment has no widget in state. */
export function turnstileState(state: unknown, account: string): string | undefined {
  const root = z.object({ values: z.object({ root_module: z.object({ resources: z.array(z.unknown()).optional(),
    child_modules: z.array(z.never()).optional() }) }).optional() }).parse(state);
  if (!root.values?.root_module.resources?.length) return;
  const [entry] = z.tuple([row.extend({ values: stateValues, tainted: z.literal(false).optional() })]).parse(root.values.root_module.resources);
  if (entry.values.account_id !== account || entry.values.sitekey !== entry.values.id) throw new Error('Wrong widget scope.');
  return entry.values.id;
}

function sameDomains(value: unknown, declared: string[]) {
  return Array.isArray(value) && isDeepStrictEqual([...value].sort(), [...declared].sort());
}

/** Verify the exact resource, operation, native ID and allowable field changes against the private provider plan. */
export function reviewTurnstilePlan(shown: unknown, intent: TurnstileWidgetIntent): boolean {
  const parsed = z.object({ errored: z.literal(false).optional(), resource_changes: z.tuple([row.extend({
    change: z.object({ before: attrs.nullable(), after: attrs, actions: z.tuple([z.enum(['create', 'update', 'no-op'])]),
      importing: z.object({ id: z.string() }).optional(), after_unknown: attrs.optional() }),
  })]) }).safeParse(shown);
  if (!parsed.success) return false;
  const { before, after, actions: [op], importing, after_unknown } = parsed.data.resource_changes[0].change;
  const id = intent.before?.siteKey;
  if (after.account_id !== intent.account) return false;
  if (intent.stage === 'adopt') {
    return !!id && importing?.id === importId(intent.account, id) && op === 'no-op' && before?.id === id && after.id === id;
  }
  if (importing || after.name !== intent.name || after.mode !== intent.mode || !sameDomains(after.domains, intent.domains)) return false;
  if (intent.stage === 'create') return before === null && op === 'create';
  if (!id || before?.id !== id || before.account_id !== intent.account || !['no-op', 'update'].includes(op)) return false;
  if (after.id !== id || after.sitekey !== id) return false;
  // The provider recomputes these on an update. An enterprise-only setting may be unknown only while it is off.
  const recomputed = new Set(['created_on', 'modified_on', 'secret',
    ...(['ephemeral_id', 'offlabel'] as const).filter(field => !intent.before?.kept[field])]);
  for (const field of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(after_unknown ?? {})])) {
    if (after_unknown?.[field] === true) { if (op !== 'update' || !recomputed.has(field)) return false; continue; }
    if (!['name', 'domains', 'mode'].includes(field) && !isDeepStrictEqual(before[field], after[field])) return false;
  }
  return true;
}

export function widgetConverged(current: CloudflareTurnstileWidget, intent: Pick<TurnstileWidgetIntent, 'name' | 'domains' | 'mode' | 'owner'>): boolean {
  return current.name === intent.name && current.owner === intent.owner.slice(0, 24) && current.mode === intent.mode
    && sameDomains(current.domains, intent.domains);
}
