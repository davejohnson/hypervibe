import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { domainRedirectsProvider } from '../../../../domain/plan/domain-redirects.contract.js';
import { canonicalJsonSha256 } from '../../../../lib/canonical-json.js';
import type { EngineConfiguration, EngineResourceMapping, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../../dns/tofu/provider-pins.js';

export const dnsRecordResourceType = 'cloudflare_dns_record';
export const rulesetResourceType = 'cloudflare_ruleset';
export const rulesetAddress = `${rulesetResourceType}.redirects`;
export const REDIRECT_ORIGIN_AAAA = '100::';

const literal = (value: string): string => value.replace(/\$\{/g, () => '$${').replace(/%\{/g, '%%{');
const hashKey = (value: string): string => createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 20);
const cloudflareIdPattern = /^[a-f0-9]{32}$/;
const providerAddressPrefix = 'registry.opentofu.org/cloudflare/cloudflare';

export function redirectDnsKey(from: string): string {
  return `redirect_${hashKey(from.trim().toLowerCase())}`;
}

export function redirectDnsAddress(from: string): string {
  return `${dnsRecordResourceType}.${redirectDnsKey(from)}`;
}

export function redirectRuleRefPrefix(environmentId: string): string {
  return `hv_redirect_${hashKey(environmentId).slice(0, 12)}_`;
}

export function redirectRuleRef(environmentId: string, from: string): string {
  return `${redirectRuleRefPrefix(environmentId)}${hashKey(from.trim().toLowerCase()).slice(0, 12)}`;
}

export interface DesiredDomainRedirect {
  from: string;
  to: string;
  statusCode: 301 | 302 | 307 | 308;
}

export interface PreservedRedirectRule {
  ref?: string;
  description?: string;
  enabled?: boolean;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
}

export interface DomainRedirectsIntent {
  accountId: string;
  zoneId: string;
  zoneName: string;
  environmentId: string;
  redirects: DesiredDomainRedirect[];
  /** Before-values covered by the encrypted review, never sent as configuration. */
  observed?: {
    dnsRecords: Array<{ id: string; name: string; type: string; content: string; proxied: boolean }>;
    ruleset?: { id: string; rules: string[] };
  };
  /** Existing DNS record IDs to adopt if already owned by this environment. */
  adoptDnsIds?: Record<string, string>;
  /** Previously Hypervibe-managed redirect DNS records being retired from this environment. */
  retiredDns?: Array<{ address: string; name: string; id: string }>;
  /** Existing non-Hypervibe rules in the zone's http_request_dynamic_redirect entrypoint ruleset. */
  preservedRules: PreservedRedirectRule[];
  /** True when a previously Hypervibe-managed ruleset is being deleted because no rules remain. */
  retireRuleset?: boolean;
  ruleset: {
    stage: 'create' | 'adopt' | 'manage' | 'absent';
    id?: string;
    name: string;
    description?: string;
  };
}

export interface DomainRedirectsManagedState {
  dnsRecords: Array<{ address: string; id: string; name: string; type: string; content: string }>;
  ruleset?: { id: string; zoneId: string; rules?: Record<string, unknown>[] };
}

/** Reuses the reviewed Cloudflare 5.19.1 provider pin in its own encrypted environment state partition. */
export const domainRedirectsEngineBackend: InfrastructureEngineBackend<DomainRedirectsIntent> = {
  provider: domainRedirectsProvider,
  engine: 'opentofu',
  capabilities: [],
  providerRequirements: { cloudflare: DNS_PROVIDER_REQUIREMENTS.cloudflare! },
  buildConfiguration: domainRedirectsConfiguration,
  buildAuthenticationProbe: () => {
    throw new Error('Cloudflare hostname redirect access is verified by read-only zone, DNS, and ruleset lookups.');
  },
};

function validateScope(intent: DomainRedirectsIntent): void {
  if (!cloudflareIdPattern.test(intent.accountId) || !cloudflareIdPattern.test(intent.zoneId)) {
    throw new Error('Cloudflare hostname redirects require exact 32-character zone and account identities.');
  }
  if (!intent.zoneName.trim() || !intent.environmentId.trim()) {
    throw new Error('Cloudflare hostname redirects require a zone name and environment identity.');
  }
}

export function buildManagedRedirectRule(environmentId: string, entry: DesiredDomainRedirect): Record<string, unknown> {
  const from = entry.from.trim().toLowerCase();
  const to = entry.to.trim().toLowerCase();
  return {
    ref: redirectRuleRef(environmentId, from),
    description: literal(`Hypervibe redirect ${from} to https://${to}`),
    enabled: true,
    expression: literal(`(http.host eq "${from}")`),
    action: 'redirect',
    action_parameters: {
      from_value: {
        status_code: entry.statusCode,
        preserve_query_string: true,
        target_url: {
          expression: literal(`concat("https://${to}", http.request.uri.path)`),
        },
      },
    },
  };
}

function escapeRuleValues(value: unknown): unknown {
  if (typeof value === 'string') return literal(value);
  if (Array.isArray(value)) return value.map(escapeRuleValues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, escapeRuleValues(v)]));
  }
  return value;
}

export function domainRedirectsConfiguration(intent: DomainRedirectsIntent): EngineConfiguration {
  validateScope(intent);
  const resource: Record<string, Record<string, unknown>> = {};
  const resources: Record<string, EngineResourceMapping> = {};
  const imports: Record<string, string> = {};

  const sortedRedirects = [...intent.redirects].sort((a, b) => a.from.localeCompare(b.from));
  const seenHosts = new Set<string>();
  for (const entry of sortedRedirects) {
    const from = entry.from.trim().toLowerCase();
    const to = entry.to.trim().toLowerCase();
    if (seenHosts.has(from)) throw new Error(`Duplicate redirect source hostname ${from}.`);
    seenHosts.add(from);

    const key = redirectDnsKey(from);
    const address = `${dnsRecordResourceType}.${key}`;
    (resource[dnsRecordResourceType] ??= {})[key] = {
      zone_id: intent.zoneId,
      name: literal(from),
      type: 'AAAA',
      content: REDIRECT_ORIGIN_AAAA,
      ttl: 1,
      proxied: true,
      comment: literal(`Managed by Hypervibe: redirect ${from} to https://${to}`),
    };
    resources[address] = {
      actionId: `domain-redirects:dns:${key}`,
      kind: 'domain',
      name: `${from} redirect DNS`,
      requiresConfirm: true,
    };
    const adoptId = intent.adoptDnsIds?.[from];
    if (adoptId) {
      imports[address] = `${intent.zoneId}/${adoptId}`;
    }
  }

  for (const retired of intent.retiredDns ?? []) {
    if (resources[retired.address]) continue;
    resources[retired.address] = {
      actionId: `domain-redirects:retire-dns:${retired.address.split('.')[1] ?? retired.name}`,
      kind: 'domain',
      name: `Remove ${retired.name} redirect DNS`,
      requiresConfirm: true,
    };
  }

  const shouldDeclareRuleset = intent.ruleset.stage !== 'absent' && (sortedRedirects.length > 0 || intent.preservedRules.length > 0);
  if (shouldDeclareRuleset) {
    const preserved = intent.preservedRules.map(rule => escapeRuleValues({
      ...(rule.ref ? { ref: rule.ref } : {}),
      ...(rule.description !== undefined ? { description: rule.description } : {}),
      ...(rule.enabled !== undefined ? { enabled: rule.enabled } : {}),
      expression: rule.expression,
      action: rule.action,
      ...(rule.action_parameters !== undefined ? { action_parameters: rule.action_parameters } : {}),
    }));
    const managed = sortedRedirects.map(entry => buildManagedRedirectRule(intent.environmentId, entry));
    (resource[rulesetResourceType] ??= {}).redirects = {
      zone_id: intent.zoneId,
      name: literal(intent.ruleset.name),
      ...(intent.ruleset.description !== undefined ? { description: literal(intent.ruleset.description) } : {}),
      kind: 'zone',
      phase: 'http_request_dynamic_redirect',
      rules: [...preserved, ...managed],
      ...(intent.preservedRules.length > 0 ? { lifecycle: { prevent_destroy: true } } : {}),
    };
    resources[rulesetAddress] = {
      actionId: 'domain-redirects:ruleset',
      kind: 'domain',
      name: `${intent.zoneName} Cloudflare redirects`,
      requiresConfirm: true,
    };
    if (intent.ruleset.stage === 'adopt') {
      if (!intent.ruleset.id) throw new Error('Adopting an existing Cloudflare redirect ruleset requires its native ID.');
      imports[rulesetAddress] = `zones/${intent.zoneId}/${intent.ruleset.id}`;
    }
  } else if (intent.retireRuleset) {
    resources[rulesetAddress] = {
      actionId: 'domain-redirects:retire-ruleset',
      kind: 'domain',
      name: `Remove ${intent.zoneName} Cloudflare redirects`,
      requiresConfirm: true,
    };
  }

  return {
    files: {
      'domain-redirects.tf.json': {
        provider: { cloudflare: [{}] },
        ...(Object.keys(resource).length ? { resource } : {}),
        ...(Object.keys(imports).length
          ? { import: Object.entries(imports).map(([to, id]) => ({ to, id: literal(id) })) }
          : {}),
      },
    },
    resources,
    ...(Object.keys(imports).length ? { imports } : {}),
  };
}

const stateEntrySchema = z.object({
  address: z.string(),
  mode: z.literal('managed'),
  type: z.string(),
  provider_name: z.literal(providerAddressPrefix),
  tainted: z.literal(false).optional(),
  values: z.record(z.string(), z.unknown()),
});

export function domainRedirectsState(state: unknown, zoneId: string): DomainRedirectsManagedState {
  const root = z.object({
    values: z.object({
      root_module: z.object({
        resources: z.array(z.unknown()).optional(),
        child_modules: z.array(z.never()).optional(),
      }),
    }).optional(),
  }).parse(state);

  const result: DomainRedirectsManagedState = { dnsRecords: [] };
  for (const raw of root.values?.root_module.resources ?? []) {
    const entry = stateEntrySchema.parse(raw);
    if (entry.type === dnsRecordResourceType) {
      if (entry.values.zone_id !== zoneId) throw new Error('Domain redirect DNS state belongs to a different zone.');
      result.dnsRecords.push({
        address: entry.address,
        id: z.string().min(1).parse(entry.values.id),
        name: z.string().min(1).parse(entry.values.name).toLowerCase(),
        type: z.string().min(1).parse(entry.values.type),
        content: z.string().min(1).parse(entry.values.content),
      });
    } else if (entry.type === rulesetResourceType) {
      if (entry.address !== rulesetAddress || entry.values.zone_id !== zoneId) {
        throw new Error('Domain redirect ruleset state belongs to a different zone.');
      }
      result.ruleset = {
        id: z.string().min(1).parse(entry.values.id),
        zoneId,
        rules: z.array(z.record(z.string(), z.unknown())).optional().parse(entry.values.rules),
      };
    } else {
      throw new Error(`Unexpected resource type ${entry.type} in domain redirect state.`);
    }
  }
  return result;
}

const plannedChangeSchema = z.object({
  address: z.string(),
  mode: z.literal('managed'),
  type: z.string(),
  provider_name: z.literal(providerAddressPrefix),
  change: z.object({
    actions: z.array(z.enum(['no-op', 'create', 'update', 'delete'])).min(1),
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
    importing: z.object({ id: z.string() }).optional(),
  }),
});

export interface DomainRedirectsPlanReview {
  ok: boolean;
  hasChanges: boolean;
  addresses: string[];
  summary: string[];
  reason?: string;
}

function stripNullEntries(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNullEntries);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNullEntries(v);
    }
    return out;
  }
  return value;
}

/** Compare the same routing fields in Cloudflare, stored state and the refreshed plan.
 * OpenTofu reports unset optional parameters as null. Rule versions and timestamps are incidental. */
export function redirectRuleDigest(rule: {
  id?: unknown; ref?: unknown; enabled?: unknown; expression?: unknown; action?: unknown; action_parameters?: unknown;
}): string {
  const { id, ref, enabled, expression, action, action_parameters } = rule;
  return canonicalJsonSha256(stripNullEntries({ id, ref, enabled: enabled ?? true, expression, action, action_parameters }));
}

function matchesObservedRuleset(before: Record<string, unknown> | null, intent: DomainRedirectsIntent): boolean {
  const observed = intent.observed?.ruleset;
  const rules = z.array(z.record(z.string(), z.unknown())).safeParse(before?.rules);
  return !!observed && before?.id === observed.id && before.zone_id === intent.zoneId
    && before.kind === 'zone' && before.phase === 'http_request_dynamic_redirect'
    && rules.success && isDeepStrictEqual(rules.data.map(redirectRuleDigest), observed.rules);
}

function matchesObservedDns(before: Record<string, unknown> | null, intent: DomainRedirectsIntent, name: string): boolean {
  return !!before && before.zone_id === intent.zoneId && before.name === name
    && before.type === 'AAAA' && before.content === REDIRECT_ORIGIN_AAAA && before.proxied === true
    && !!intent.observed?.dnsRecords.some(record => record.id === before.id && record.name === name
      && record.type === before.type && record.content === before.content && record.proxied === before.proxied);
}

export function reviewDomainRedirectsPlan(shown: unknown, intent: DomainRedirectsIntent): DomainRedirectsPlanReview {
  const parsed = z.object({
    errored: z.literal(false).optional(),
    resource_changes: z.array(plannedChangeSchema).default([]),
  }).safeParse(shown);
  if (!parsed.success) {
    return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'The OpenTofu domain redirect plan could not be parsed safely.' };
  }

  const sortedRedirects = [...intent.redirects].sort((a, b) => a.from.localeCompare(b.from));
  const desiredDnsAddresses = new Map<string, DesiredDomainRedirect>();
  for (const entry of sortedRedirects) {
    desiredDnsAddresses.set(redirectDnsAddress(entry.from), entry);
  }
  const hasRuleset = intent.ruleset.stage !== 'absent' && (sortedRedirects.length > 0 || intent.preservedRules.length > 0);
  const addresses: string[] = [];
  const summary: string[] = [];
  let hasChanges = false;

  for (const change of parsed.data.resource_changes) {
    const ops = change.change.actions;
    const isNoop = ops.length === 1 && ops[0] === 'no-op';
    const isImporting = Boolean(change.change.importing);
    if (!isNoop || isImporting) {
      hasChanges = true;
      addresses.push(change.address);
    }

    if (change.type === dnsRecordResourceType) {
      const desired = desiredDnsAddresses.get(change.address);
      if (desired) {
        const after = change.change.after;
        if (!after || after.zone_id !== intent.zoneId || String(after.name).toLowerCase() !== desired.from.toLowerCase()
          || after.type !== 'AAAA' || after.content !== REDIRECT_ORIGIN_AAAA || after.proxied !== true) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: `Planned DNS record for ${desired.from} did not match the reviewed redirect target.` };
        }
        if (ops.includes('delete') || (ops.includes('update') && !matchesObservedDns(change.change.before, intent, desired.from))) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: `The DNS record for ${desired.from} cannot be safely updated. Check the record before running hv_plan scope="domain-redirects" again.` };
        }
        if (!isNoop) summary.push(`${ops.includes('create') ? 'Create' : 'Update'} proxied Cloudflare DNS record for ${desired.from}`);
      } else {
        // Removing a previously Hypervibe-managed redirect DNS record.
        const retired = intent.retiredDns?.find(record => record.address === change.address);
        const before = change.change.before;
        if (!retired || ops.length !== 1 || ops[0] !== 'delete' || before?.id !== retired.id
          || !matchesObservedDns(before, intent, retired.name)) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'The DNS record no longer matches the redirect being removed. Check the record before running hv_plan scope="domain-redirects" again.' };
        }
        summary.push(`Remove retired redirect DNS record for ${retired.name}`);
      }
      continue;
    }

    if (change.type === rulesetResourceType && change.address === rulesetAddress) {
      if ((ops.includes('delete') || (intent.ruleset.stage === 'manage' && ops.includes('update')))
        && !matchesObservedRuleset(change.change.before, intent)) {
        return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'The Cloudflare redirect rules changed during planning. Run hv_plan scope="domain-redirects" again.' };
      }
      if (!hasRuleset) {
        if (intent.preservedRules.length > 0) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Refusing to delete a Cloudflare redirect ruleset that contains non-Hypervibe rules.' };
        }
        if (!intent.retireRuleset || ops.length !== 1 || ops[0] !== 'delete') {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Unexpected ruleset change when removing redirects.' };
        }
        summary.push(`Remove empty Hypervibe redirect ruleset on ${intent.zoneName}`);
        continue;
      }

      if (ops.includes('delete')) {
        return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Refusing to destroy or replace the Cloudflare redirect ruleset.' };
      }
      const after = change.change.after;
      if (!after || after.zone_id !== intent.zoneId || after.kind !== 'zone' || after.phase !== 'http_request_dynamic_redirect') {
        return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Planned Cloudflare ruleset did not match the target zone and redirect phase.' };
      }
      if (intent.ruleset.stage === 'adopt' && change.change.importing?.id !== `zones/${intent.zoneId}/${intent.ruleset.id}`) {
        return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Planned ruleset import did not match the exact observed Cloudflare ruleset ID.' };
      }
      const plannedRules = Array.isArray(after.rules) ? after.rules as Array<Record<string, unknown>> : [];
      if (plannedRules.length !== intent.preservedRules.length + intent.redirects.length) {
        return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Planned Cloudflare redirect rules count did not match preserved plus managed rules.' };
      }
      for (let i = 0; i < intent.preservedRules.length; i++) {
        const expected = intent.preservedRules[i]!;
        const actual = plannedRules[i];
        if (!actual || actual.expression !== expected.expression || actual.action !== expected.action
          || (actual.enabled ?? true) !== (expected.enabled ?? true)
          || (expected.ref && actual.ref !== expected.ref)
          || (expected.action_parameters !== undefined
            && !isDeepStrictEqual(stripNullEntries(actual.action_parameters), stripNullEntries(expected.action_parameters)))) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: 'Planned Cloudflare ruleset modified an existing non-Hypervibe redirect rule.' };
        }
      }
      for (let j = 0; j < sortedRedirects.length; j++) {
        const expected = buildManagedRedirectRule(intent.environmentId, sortedRedirects[j]!);
        const actual = plannedRules[intent.preservedRules.length + j];
        const expectedFromValue = (expected.action_parameters as { from_value: Record<string, unknown> }).from_value;
        const actualFromValue = (actual?.action_parameters as { from_value?: Record<string, unknown> } | undefined)?.from_value;
        if (!actual || actual.ref !== expected.ref || actual.expression !== expected.expression || actual.action !== 'redirect'
          || actual.enabled !== true
          || !actualFromValue
          || actualFromValue.status_code !== expectedFromValue.status_code
          || actualFromValue.preserve_query_string !== true
          || !isDeepStrictEqual(stripNullEntries(actualFromValue.target_url), stripNullEntries(expectedFromValue.target_url))) {
          return { ok: false, hasChanges: false, addresses: [], summary: [], reason: `Planned Cloudflare redirect rule for ${sortedRedirects[j]!.from} did not match the reviewed target.` };
        }
      }
      if (!isNoop || isImporting) {
        const verb = intent.ruleset.stage === 'adopt' ? 'Adopt and update' : ops.includes('create') ? 'Create' : 'Update';
        summary.push(`${verb} Cloudflare Single Redirect ruleset on ${intent.zoneName}`);
      }
      continue;
    }

    return { ok: false, hasChanges: false, addresses: [], summary: [], reason: `Unexpected resource ${change.address} in domain redirect plan.` };
  }

  return { ok: true, hasChanges, addresses, summary };
}
