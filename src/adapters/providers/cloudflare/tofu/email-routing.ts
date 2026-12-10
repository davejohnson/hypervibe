import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { emailRoutingProvider } from '../../../../domain/plan/email-routing.contract.js';
import type { EngineConfiguration, EngineResourceMapping, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../../dns/tofu/provider-pins.js';

export const dnsResourceType = 'cloudflare_email_routing_dns';
export const addressResourceType = 'cloudflare_email_routing_address';
export const ruleResourceType = 'cloudflare_email_routing_rule';
export const catchAllResourceType = 'cloudflare_email_routing_catch_all';

export const emailRoutingDnsAddress = `${dnsResourceType}.zone`;
export const emailRoutingCatchAllAddress = `${catchAllResourceType}.zone`;

const literal = (value: string): string => value.replace(/\$\{/g, () => '$${').replace(/%\{/g, '%%{');
const hashKey = (value: string): string => createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 20);
const cloudflareIdPattern = /^[a-f0-9]{32}$/;
const providerAddressPrefix = 'registry.opentofu.org/cloudflare/cloudflare';

export function emailRoutingDestinationKey(email: string): string {
  return `dest_${hashKey(email.trim().toLowerCase())}`;
}
export function emailRoutingDestinationAddress(email: string): string {
  return `${addressResourceType}.${emailRoutingDestinationKey(email)}`;
}
export function emailRoutingRuleKey(alias: string): string {
  return `rule_${hashKey(alias.trim().toLowerCase())}`;
}
export function emailRoutingRuleAddress(alias: string): string {
  return `${ruleResourceType}.${emailRoutingRuleKey(alias)}`;
}

export interface EmailRoutingDnsIntent {
  stage: 'create' | 'adopt' | 'manage';
}

export interface EmailRoutingDestinationIntent {
  email: string;
  stage: 'create' | 'adopt' | 'manage';
  addressId?: string;
  retained?: true;
}

export interface EmailRoutingRuleIntent {
  alias: string;
  destination: string;
  stage: 'create' | 'adopt' | 'manage';
  ruleId?: string;
  name: string;
  priority: number;
  needsUpdate?: boolean;
}

export interface EmailRoutingRetiredRuleIntent {
  address: string;
  alias: string;
  ruleId: string;
}

export interface EmailRoutingCatchAllIntent {
  action: 'drop' | 'forward';
  destination?: string;
  stage: 'adopt' | 'manage';
  name: string;
  needsUpdate?: boolean;
}

export interface EmailRoutingIntent {
  accountId: string;
  zoneId: string;
  domain: string;
  dns: EmailRoutingDnsIntent;
  destinations: EmailRoutingDestinationIntent[];
  rules: EmailRoutingRuleIntent[];
  retiredRules: EmailRoutingRetiredRuleIntent[];
  catchAll?: EmailRoutingCatchAllIntent;
}

export interface EmailRoutingManagedState {
  dnsZoneId?: string;
  destinations: Array<{ address: string; id: string; email: string }>;
  rules: Array<{ address: string; id: string; alias?: string; destination?: string }>;
  catchAllZoneId?: string;
}

/** Reuses the reviewed Cloudflare 5.19.1 provider pin in its own encrypted environment state partition. */
export const emailRoutingEngineBackend: InfrastructureEngineBackend<EmailRoutingIntent> = {
  provider: emailRoutingProvider,
  engine: 'opentofu',
  capabilities: [],
  providerRequirements: { cloudflare: DNS_PROVIDER_REQUIREMENTS.cloudflare! },
  buildConfiguration: emailRoutingConfiguration,
  buildAuthenticationProbe: () => {
    throw new Error('Cloudflare Email Routing access is verified by read-only zone and routing lookups.');
  },
};

function validateScope(intent: EmailRoutingIntent): void {
  if (!cloudflareIdPattern.test(intent.accountId) || !cloudflareIdPattern.test(intent.zoneId)) {
    throw new Error('Cloudflare Email Routing requires exact 32-character zone and account identities.');
  }
  if (!intent.domain.trim()) {
    throw new Error('Cloudflare Email Routing requires a domain name.');
  }
}

export function emailRoutingConfiguration(intent: EmailRoutingIntent): EngineConfiguration {
  validateScope(intent);
  const resource: Record<string, Record<string, unknown>> = {};
  const resources: Record<string, EngineResourceMapping> = {};
  const imports: Record<string, string> = {};

  // Omit optional `name` (marked no_refresh in provider v5.19.1) so import/refresh never drifts.
  (resource[dnsResourceType] ??= {}).zone = {
    zone_id: intent.zoneId,
    lifecycle: { prevent_destroy: true },
  };
  resources[emailRoutingDnsAddress] = {
    actionId: 'email-routing:dns',
    kind: 'domain',
    name: `${intent.domain} Email Routing DNS`,
    requiresConfirm: true,
  };
  if (intent.dns.stage === 'adopt') {
    imports[emailRoutingDnsAddress] = intent.zoneId;
  }

  const seenDestinations = new Set<string>();
  for (const dest of [...intent.destinations].sort((a, b) => a.email.toLowerCase().localeCompare(b.email.toLowerCase()))) {
    // Preserve exact live casing when adopting/managing so RequiresReplace on `email` never triggers.
    const email = dest.stage === 'create' ? dest.email.trim().toLowerCase() : dest.email.trim();
    const key = emailRoutingDestinationKey(email);
    const address = `${addressResourceType}.${key}`;
    if (seenDestinations.has(address)) throw new Error(`Duplicate Email Routing destination ${email}.`);
    seenDestinations.add(address);

    (resource[addressResourceType] ??= {})[key] = {
      account_id: intent.accountId,
      email: literal(email),
      // Account-wide destinations can be shared across domains; never implicitly delete them.
      lifecycle: { prevent_destroy: true },
    };
    resources[address] = {
      actionId: `email-routing:destination:${key}`,
      kind: 'email',
      name: `Email Routing destination ${email}`,
      requiresConfirm: true,
    };
    if (dest.stage === 'adopt') {
      if (!dest.addressId) throw new Error(`Adopting Email Routing destination ${email} requires its native ID.`);
      imports[address] = `${intent.accountId}/${dest.addressId}`;
    }
  }

  const seenRules = new Set<string>();
  for (const rule of [...intent.rules].sort((a, b) => a.alias.localeCompare(b.alias))) {
    const alias = rule.alias.trim().toLowerCase();
    const destination = rule.destination.trim().toLowerCase();
    const key = emailRoutingRuleKey(alias);
    const address = `${ruleResourceType}.${key}`;
    if (seenRules.has(address)) throw new Error(`Duplicate Email Routing rule ${alias}.`);
    seenRules.add(address);

    (resource[ruleResourceType] ??= {})[key] = {
      zone_id: intent.zoneId,
      name: literal(rule.name),
      enabled: true,
      priority: rule.priority,
      matchers: [{ type: 'literal', field: 'to', value: literal(alias) }],
      actions: [{ type: 'forward', value: [literal(destination)] }],
    };
    resources[address] = {
      actionId: `email-routing:rule:${key}`,
      kind: 'email',
      name: `Email Routing rule ${alias}`,
      requiresConfirm: true,
    };
    if (rule.stage === 'adopt') {
      if (!rule.ruleId) throw new Error(`Adopting Email Routing rule ${alias} requires its native ID.`);
      imports[address] = `${intent.zoneId}/${rule.ruleId}`;
    }
  }

  for (const retired of intent.retiredRules) {
    if (seenRules.has(retired.address)) continue;
    resources[retired.address] = {
      actionId: `email-routing:retire:${retired.address.split('.')[1] ?? retired.alias}`,
      kind: 'email',
      name: `Remove Email Routing rule ${retired.alias}`,
      requiresConfirm: true,
    };
  }

  if (intent.catchAll) {
    const catchAllAction = intent.catchAll.action === 'drop'
      ? [{ type: 'drop' }]
      : [{ type: 'forward', value: [literal(intent.catchAll.destination!.trim().toLowerCase())] }];
    (resource[catchAllResourceType] ??= {}).zone = {
      zone_id: intent.zoneId,
      name: literal(intent.catchAll.name),
      enabled: true,
      matchers: [{ type: 'all' }],
      actions: catchAllAction,
    };
    resources[emailRoutingCatchAllAddress] = {
      actionId: 'email-routing:catch-all',
      kind: 'email',
      name: `${intent.domain} Email Routing catch-all`,
      requiresConfirm: true,
    };
    if (intent.catchAll.stage === 'adopt') {
      imports[emailRoutingCatchAllAddress] = intent.zoneId;
    }
  }

  return {
    files: {
      'email-routing.tf.json': {
        provider: { cloudflare: [{}] },
        resource,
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

export function emailRoutingState(state: unknown, zoneId: string, accountId: string): EmailRoutingManagedState {
  const root = z.object({
    values: z.object({
      root_module: z.object({
        resources: z.array(z.unknown()).optional(),
        child_modules: z.array(z.never()).optional(),
      }),
    }).optional(),
  }).parse(state);

  const result: EmailRoutingManagedState = { destinations: [], rules: [] };
  for (const raw of root.values?.root_module.resources ?? []) {
    const entry = stateEntrySchema.parse(raw);
    if (entry.type === dnsResourceType) {
      if (entry.address !== emailRoutingDnsAddress || entry.values.zone_id !== zoneId) {
        throw new Error('Email Routing DNS state belongs to a different zone.');
      }
      result.dnsZoneId = zoneId;
    } else if (entry.type === addressResourceType) {
      const id = z.string().min(1).parse(entry.values.id);
      const email = z.string().min(1).parse(entry.values.email).toLowerCase();
      if (entry.values.account_id !== accountId) {
        throw new Error('Email Routing destination state belongs to a different account.');
      }
      result.destinations.push({ address: entry.address, id, email });
    } else if (entry.type === ruleResourceType) {
      const id = z.string().min(1).parse(entry.values.id);
      if (entry.values.zone_id !== zoneId) {
        throw new Error('Email Routing rule state belongs to a different zone.');
      }
      const matchers = Array.isArray(entry.values.matchers) ? entry.values.matchers as Array<Record<string, unknown>> : [];
      const actions = Array.isArray(entry.values.actions) ? entry.values.actions as Array<Record<string, unknown>> : [];
      const literalTo = matchers.find(m => m.type === 'literal' && m.field === 'to' && typeof m.value === 'string');
      const forward = actions.find(a => a.type === 'forward' && Array.isArray(a.value) && typeof a.value[0] === 'string');
      result.rules.push({
        address: entry.address,
        id,
        ...(literalTo ? { alias: String(literalTo.value).toLowerCase() } : {}),
        ...(forward ? { destination: String((forward.value as string[])[0]).toLowerCase() } : {}),
      });
    } else if (entry.type === catchAllResourceType) {
      if (entry.address !== emailRoutingCatchAllAddress || entry.values.zone_id !== zoneId) {
        throw new Error('Email Routing catch-all state belongs to a different zone.');
      }
      result.catchAllZoneId = zoneId;
    } else {
      throw new Error(`Unexpected resource type in Email Routing state: ${entry.type}`);
    }
  }
  return result;
}

const attrs = z.record(z.string(), z.unknown());
const planSchema = z.object({
  errored: z.literal(false).optional(),
  resource_changes: z.array(z.object({
    address: z.string(),
    mode: z.literal('managed'),
    type: z.string(),
    provider_name: z.literal(providerAddressPrefix),
    deposed: z.string().optional(),
    previous_address: z.string().optional(),
    change: z.object({
      actions: z.array(z.enum(['no-op', 'create', 'update', 'delete'])).min(1),
      before: attrs.nullable(),
      after: attrs.nullable(),
      importing: z.object({ id: z.string() }).optional(),
    }),
  })),
});

function singleAction(actions: string[]): string | undefined {
  return actions.length === 1 ? actions[0] : undefined;
}

function matchesRuleAfter(after: Record<string, unknown> | null, zoneId: string, alias: string, destination: string): boolean {
  if (!after || after.zone_id !== zoneId || after.enabled !== true) return false;
  const expectedMatchers = [{ type: 'literal', field: 'to', value: alias.toLowerCase() }];
  const expectedActions = [{ type: 'forward', value: [destination.toLowerCase()] }];
  return isDeepStrictEqual(after.matchers, expectedMatchers) && isDeepStrictEqual(after.actions, expectedActions);
}

function matchesCatchAllAfter(after: Record<string, unknown> | null, zoneId: string, catchAll: EmailRoutingCatchAllIntent): boolean {
  if (!after || after.zone_id !== zoneId || after.enabled !== true) return false;
  const expectedMatchers = [{ type: 'all' }];
  const expectedActions = catchAll.action === 'drop'
    ? [{ type: 'drop', value: null }]
    : [{ type: 'forward', value: [catchAll.destination!.toLowerCase()] }];
  const expectedActionsNoNull = catchAll.action === 'drop'
    ? [{ type: 'drop' }]
    : expectedActions;
  return isDeepStrictEqual(after.matchers, expectedMatchers)
    && (isDeepStrictEqual(after.actions, expectedActions) || isDeepStrictEqual(after.actions, expectedActionsNoNull));
}

/** Verify every planned Email Routing resource change, import ID, and scope before saving or applying. */
export function reviewEmailRoutingPlan(shown: unknown, intent: EmailRoutingIntent): boolean {
  const parsed = planSchema.safeParse(shown);
  if (!parsed.success) return false;
  const config = emailRoutingConfiguration(intent);
  const expected = new Set(Object.keys(config.resources));

  const destinationsByAddress = new Map(intent.destinations.map(dest => [emailRoutingDestinationAddress(dest.email), dest]));
  const rulesByAddress = new Map(intent.rules.map(rule => [emailRoutingRuleAddress(rule.alias), rule]));
  const retiredByAddress = new Map(intent.retiredRules.map(rule => [rule.address, rule]));

  for (const row of parsed.data.resource_changes) {
    if (row.deposed || row.previous_address || !expected.delete(row.address)) return false;
    const op = singleAction(row.change.actions);
    if (!op) return false; // Never allow replace (['delete', 'create'] or ['create', 'delete'])
    const { before, after, importing } = row.change;

    if (row.address === emailRoutingDnsAddress) {
      if (row.type !== dnsResourceType || after?.zone_id !== intent.zoneId) return false;
      if (intent.dns.stage === 'create') {
        if (importing || op !== 'create' || before !== null) return false;
      } else if (intent.dns.stage === 'adopt') {
        if (importing?.id !== intent.zoneId || op !== 'no-op') return false;
      } else {
        if (importing || op !== 'no-op') return false;
      }
      continue;
    }

    const dest = destinationsByAddress.get(row.address);
    if (dest) {
      const email = dest.stage === 'create' ? dest.email.trim().toLowerCase() : dest.email.trim();
      if (row.type !== addressResourceType || after?.account_id !== intent.accountId || after?.email !== email) return false;
      if (dest.stage === 'create') {
        if (importing || op !== 'create' || before !== null) return false;
      } else if (dest.stage === 'adopt') {
        if (importing?.id !== `${intent.accountId}/${dest.addressId}` || op !== 'no-op') return false;
      } else {
        if (importing || op !== 'no-op') return false;
      }
      continue;
    }

    const rule = rulesByAddress.get(row.address);
    if (rule) {
      if (row.type !== ruleResourceType || !matchesRuleAfter(after, intent.zoneId, rule.alias, rule.destination)) return false;
      if (rule.stage === 'create') {
        if (importing || op !== 'create' || before !== null) return false;
      } else if (rule.stage === 'adopt') {
        if (importing?.id !== `${intent.zoneId}/${rule.ruleId}`) return false;
        const allowed = rule.needsUpdate ? ['update', 'no-op'] : ['no-op'];
        if (!allowed.includes(op)) return false;
      } else {
        const allowed = rule.needsUpdate ? ['update', 'no-op'] : ['no-op'];
        if (importing || before?.id !== rule.ruleId || !allowed.includes(op)) return false;
      }
      continue;
    }

    const retired = retiredByAddress.get(row.address);
    if (retired) {
      if (row.type !== ruleResourceType || importing || op !== 'delete' || after !== null) return false;
      if (before?.id !== retired.ruleId || before?.zone_id !== intent.zoneId) return false;
      continue;
    }

    if (row.address === emailRoutingCatchAllAddress && intent.catchAll) {
      if (row.type !== catchAllResourceType || !matchesCatchAllAfter(after, intent.zoneId, intent.catchAll)) return false;
      const allowed = intent.catchAll.needsUpdate ? ['update', 'no-op'] : ['no-op'];
      if (intent.catchAll.stage === 'adopt') {
        if (importing?.id !== intent.zoneId || !allowed.includes(op)) return false;
      } else {
        if (importing || !allowed.includes(op)) return false;
      }
      continue;
    }

    return false;
  }

  return expected.size === 0;
}
