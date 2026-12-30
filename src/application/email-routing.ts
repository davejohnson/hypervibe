import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  emailRoutingConfiguration,
  emailRoutingEngineBackend,
  emailRoutingRuleAddress,
  emailRoutingState,
  reviewEmailRoutingPlan,
  type EmailRoutingCatchAllIntent,
  type EmailRoutingDestinationIntent,
  type EmailRoutingIntent,
  type EmailRoutingManagedState,
  type EmailRoutingRetiredRuleIntent,
  type EmailRoutingRuleIntent,
} from '../adapters/providers/cloudflare/tofu/email-routing.js';
import { missingCloudflarePluginMessage } from '../domain/plan/cloudflare-plugin.contract.js';
import {
  getActiveCloudflareIntegration,
  type CloudflareEmailRoutingAddressSummary as CloudflareEmailRoutingAddress,
  type CloudflareEmailRoutingRuleSummary as CloudflareEmailRoutingRule,
  type CloudflareEmailRoutingSettingsSummary as CloudflareEmailRoutingSettings,
} from '../domain/registry/cloudflare-integration.registry.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import {
  emailRoutingAction,
  emailRoutingProvider,
  type EmailRoutingDecision,
} from '../domain/plan/email-routing.contract.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { engineSegmentOf, type EngineActionSegment, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { formatConnectionGuidance } from '../domain/services/connection-guidance.js';
import { cloudflareScopeHintsForDomain, normalizeDomainName } from '../domain/services/domain-scope.js';
import { emailConfigHash, EMAIL_OPERATIONS } from '../domain/services/email-plan.service.js';
import { forwardedTo, routingRuleForAddress } from '../domain/services/email-routing.service.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { openTofuEngine } from './engine-shared.js';

type Segment = Omit<EngineActionSegment, 'addresses'>;
interface PrivateReview {
  projectId: string;
  environmentId: string;
  specRevision: number;
  decision: EmailRoutingDecision;
  intent: EmailRoutingIntent;
  addresses: string[];
  pendingLegacyRetireAliases: string[];
  unverifiedDestinations: string[];
  artifact?: { planId: string; segment: Segment };
}

interface LiveObservation {
  settings: CloudflareEmailRoutingSettings;
  addresses: CloudflareEmailRoutingAddress[];
  rules: CloudflareEmailRoutingRule[];
  catchAll: CloudflareEmailRoutingRule;
}

class EmailRoutingBlocked extends Error {}
const stop = (reason: string): never => { throw new EmailRoutingBlocked(reason); };

const cloudflareIdPattern = /^[a-f0-9]{32}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function str(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function desiredAliasesFor(spec: EnvironmentSpec): Record<string, string> {
  if (!spec.domain || !spec.email.forwarding) return {};
  const domain = normalizeDomainName(spec.domain);
  return Object.fromEntries(
    Object.entries(spec.email.forwarding.aliases)
      .map(([local, destination]) => [`${local.toLowerCase()}@${domain}`, destination.toLowerCase()])
      .sort(([left], [right]) => left.localeCompare(right))
  );
}

function ruleMatchesExactForward(rule: CloudflareEmailRoutingRule, alias: string, destination: string): boolean {
  if (!rule.enabled || rule.matchers.length !== 1 || rule.actions.length !== 1) return false;
  const [matcher] = rule.matchers;
  const [action] = rule.actions;
  return matcher?.type === 'literal'
    && matcher.field === 'to'
    && matcher.value === alias.toLowerCase()
    && action?.type === 'forward'
    && Array.isArray(action.value)
    && action.value.length === 1
    && action.value[0] === destination.toLowerCase();
}

function catchAllMatchesExact(
  rule: CloudflareEmailRoutingRule,
  desired: NonNullable<EnvironmentSpec['email']['forwarding']>['catchAll']
): boolean {
  if (!rule.enabled || rule.matchers.length !== 1 || rule.matchers[0]?.type !== 'all' || rule.actions.length !== 1) {
    return false;
  }
  const [action] = rule.actions;
  if (desired.action === 'drop') {
    return action?.type === 'drop' && (!action.value || action.value.length === 0);
  }
  return action?.type === 'forward'
    && Array.isArray(action.value)
    && action.value.length === 1
    && action.value[0] === desired.destination.toLowerCase();
}

function legacyForwardingBindings(environment: { platformBindings: Record<string, unknown> }) {
  const email = asRecord(environment.platformBindings.email);
  const forwarding = asRecord(email?.forwarding);
  return {
    dns: asRecord(forwarding?.dns),
    destinations: asRecord(forwarding?.destinations) ?? {},
    aliases: asRecord(forwarding?.aliases) ?? {},
    catchAll: asRecord(forwarding?.catchAll),
  };
}

async function access(ctx: CommandContext, target: EnginePlanParams) {
  const envSpec = target.spec.environments[target.environmentName];
  if (!envSpec?.email.forwarding || !envSpec.domain) {
    return stop('Declare domain and email.forwarding in this environment before planning Cloudflare Email Routing.');
  }
  const domain = normalizeDomainName(envSpec.domain);
  if (envSpec.dns?.provider === 'cloudflare' && normalizeDomainName(envSpec.dns.zone.name) !== domain) {
    return stop(`Cloudflare Email Routing via OpenTofu manages zone-wide DNS and catch-all settings and requires the zone apex domain ("${envSpec.dns.zone.name}"), not subdomain "${domain}".`);
  }
  const dnsHints = envSpec.dns?.provider === 'cloudflare' ? [envSpec.dns.zone.name] : [];
  const hints = [...new Set([...cloudflareScopeHintsForDomain(domain), ...dnsHints])];
  const connection = ctx.repos.connections.findBestVerifiedMatchFromHints('cloudflare', hints);
  if (!connection) {
    return stop(`No verified Cloudflare connection matches ${domain}. ${formatConnectionGuidance('cloudflare', { scope: domain })}`);
  }
  const emailRoutingTransport = getActiveCloudflareIntegration()?.emailRouting;
  if (!emailRoutingTransport) {
    return stop(missingCloudflarePluginMessage('Cloudflare Email Routing'));
  }

  let credentials: { apiToken?: string; accountId?: string };
  try {
    credentials = ctx.secretStore.decryptObject<{ apiToken?: string; accountId?: string }>(connection.credentialsEncrypted);
  } catch {
    return stop(`The saved Cloudflare connection for ${domain} is unreadable. Reconnect it with hv_connections.`);
  }
  if (!credentials.apiToken) {
    return stop(`The saved Cloudflare connection for ${domain} is missing an API token. Reconnect it with hv_connections.`);
  }
  const token = credentials.apiToken;

  const zone = await emailRoutingTransport.findZone({
    domain,
    token,
    ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
  }).catch(() => null);
  if (!zone) {
    return stop(`Cloudflare zone for ${domain} could not be observed. Confirm the domain is in Cloudflare and the connected token has Zone Read and Email Routing edit permissions.`);
  }
  if (normalizeDomainName(zone.name) !== domain) {
    return stop(`Cloudflare Email Routing via OpenTofu manages zone-wide DNS and catch-all settings and requires the zone apex domain ("${zone.name}"), not subdomain "${domain}".`);
  }
  const accountId = zone.account?.id ?? credentials.accountId?.trim();
  if (!accountId || !cloudflareIdPattern.test(accountId) || !cloudflareIdPattern.test(zone.id)) {
    return stop(`Cloudflare zone "${domain}" did not provide exact 32-character zone and account IDs. Connect a token with Zone Read and Email Routing permissions.`);
  }
  if (envSpec.dns?.provider === 'cloudflare') {
    if (zone.id !== envSpec.dns.zone.id || accountId !== envSpec.dns.zone.accountId) {
      return stop(`Observed Cloudflare zone/account for ${domain} does not match the environment’s declared dns zone identity.`);
    }
  }

  const engine = await openTofuEngine();
  if ('blocked' in engine) return stop('The pinned infrastructure engine is unavailable.');

  const environment = ctx.repos.environments.findByProjectAndName(target.project.id, target.environmentName)
    ?? ctx.repos.environments.create({ projectId: target.project.id, name: target.environmentName });
  const state: EngineStateIdentity = {
    provider: emailRoutingProvider,
    projectId: target.project.id,
    environmentId: environment.id,
    partition: 'environment',
  };
  const common = {
    state,
    auth: { env: { CLOUDFLARE_API_TOKEN: credentials.apiToken }, redact: [credentials.apiToken] },
    backend: emailRoutingEngineBackend,
  };

  const inspectState = async (): Promise<EmailRoutingManagedState> => {
    const observed = await engine.inspectState({
      ...common,
      configuration: { files: {}, resources: {} },
      project: value => emailRoutingState(value, zone.id, accountId),
    });
    if (!observed.ok) {
      return stop('The private Email Routing state is unreadable or belongs to another zone/account. Restore it before continuing.');
    }
    return observed.present ? observed.value : { destinations: [], rules: [] };
  };

  const observeLive = async (): Promise<LiveObservation> => {
    try {
      const [settings, addresses, rules, catchAll] = await Promise.all([
        emailRoutingTransport.getSettings({ zoneId: zone.id, token, accountId }),
        emailRoutingTransport.listAddresses({ accountId, token }),
        emailRoutingTransport.listRules({ zoneId: zone.id, token, accountId }),
        emailRoutingTransport.getCatchAll({ zoneId: zone.id, token, accountId }),
      ]);
      return { settings, addresses, rules, catchAll };
    } catch {
      return stop(`Unable to observe Cloudflare Email Routing for ${domain}. Check that the Cloudflare token includes Zone Settings Edit, Email Routing Rules Edit, and Account Email Routing Addresses Edit.`);
    }
  };

  return {
    envSpec,
    domain,
    zoneId: zone.id,
    accountId,
    environment,
    common,
    engine,
    inspectState,
    observeLive,
  };
}

type Access = Awaited<ReturnType<typeof access>>;

interface ComputedPlan {
  intent: EmailRoutingIntent;
  live: LiveObservation;
  managed: EmailRoutingManagedState;
  canConfigureRules: boolean;
  unverifiedDestinations: string[];
  pendingLegacyRetireAliases: string[];
  changesSummary: string[];
  hasMutations: boolean;
  hasAdoptOnly: boolean;
  hasDestroys: boolean;
  hasCreates: boolean;
  hasUpdates: boolean;
}

function computeIntent(source: Access, managed: EmailRoutingManagedState, live: LiveObservation): ComputedPlan {
  const { envSpec, domain, zoneId, accountId, environment } = source;
  const forwarding = envSpec.email.forwarding!;
  const legacy = legacyForwardingBindings(environment);
  const aliases = desiredAliasesFor(envSpec);
  const desiredDestinations = [...new Set([
    ...Object.values(aliases),
    ...(forwarding.catchAll.action === 'forward' ? [forwarding.catchAll.destination.toLowerCase()] : []),
  ])].sort();

  const changesSummary: string[] = [];
  let hasCreates = false;
  let hasUpdates = false;
  let hasDestroys = false;
  let hasAdopts = false;

  // 1. Email Routing DNS
  let dns: EmailRoutingIntent['dns'];
  if (managed.dnsZoneId) {
    if (!live.settings.enabled) {
      return stop(`Cloudflare Email Routing DNS for ${domain} was disabled outside Hypervibe. Re-enable or recover state before continuing.`);
    }
    dns = { stage: 'manage' };
  } else if (live.settings.enabled) {
    dns = { stage: 'adopt' };
    hasAdopts = true;
    changesSummary.push(`adopt existing Email Routing DNS for ${domain}`);
  } else {
    dns = { stage: 'create' };
    hasCreates = true;
    changesSummary.push(`enable Cloudflare Email Routing DNS for ${domain}`);
  }

  // 2. Destination addresses (account-wide; retained once owned)
  const managedDestByEmail = new Map(managed.destinations.map(dest => [dest.email.toLowerCase(), dest]));
  const destinations: EmailRoutingDestinationIntent[] = [];
  const unverifiedDestinations: string[] = [];

  for (const email of desiredDestinations) {
    const matches = live.addresses.filter(item => item.email.toLowerCase() === email);
    if (matches.length > 1) {
      return stop(`Multiple Cloudflare Email Routing destinations match ${email}. Resolve duplicate identities before continuing.`);
    }
    const existing = matches[0];
    const managedDest = managedDestByEmail.get(email);
    const legacyId = str(asRecord(legacy.destinations[email]), 'externalId');

    if (managedDest) {
      if (!existing || existing.id !== managedDest.id) {
        return stop(`Cloudflare destination ${email} no longer matches the identity recorded in private state.`);
      }
      destinations.push({ email: existing.email, stage: 'manage', addressId: existing.id });
    } else if (existing) {
      if (legacyId && legacyId !== existing.id) {
        return stop(`Cloudflare destination ${email} changed identity since its recorded binding.`);
      }
      destinations.push({ email: existing.email, stage: 'adopt', addressId: existing.id });
      hasAdopts = true;
      changesSummary.push(`adopt destination ${email}`);
    } else {
      destinations.push({ email, stage: 'create' });
      hasCreates = true;
      changesSummary.push(`create destination ${email}`);
    }

    if (!existing?.verified) {
      unverifiedDestinations.push(email);
    }
  }

  // Retain previously managed destinations no longer referenced by current rules so shared destinations are never deleted.
  const desiredDestSet = new Set(desiredDestinations);
  for (const retained of managed.destinations) {
    const email = retained.email.toLowerCase();
    if (desiredDestSet.has(email)) continue;
    const existing = live.addresses.find(item => item.id === retained.id);
    if (!existing) continue;
    destinations.push({ email: existing.email, stage: 'manage', addressId: retained.id, retained: true });
  }

  const canConfigureRules = live.settings.enabled && unverifiedDestinations.length === 0;
  const rules: EmailRoutingRuleIntent[] = [];
  const retiredRules: EmailRoutingRetiredRuleIntent[] = [];
  const pendingLegacyRetireAliases: string[] = [];
  let catchAll: EmailRoutingCatchAllIntent | undefined;

  const managedRuleByAddress = new Map(managed.rules.map(rule => [rule.address, rule]));

  if (!canConfigureRules) {
    // Keep already-managed rules and catch-all untouched while enabling DNS or creating/verifying new destinations.
    for (const managedRule of managed.rules) {
      const existing = live.rules.find(rule => rule.id === managedRule.id);
      if (!existing || !managedRule.alias || !managedRule.destination) continue;
      if (!ruleMatchesExactForward(existing, managedRule.alias, managedRule.destination)) {
        return stop(`Managed forwarding rule ${managedRule.alias} drifted in Cloudflare while Email Routing prerequisites are incomplete. Restore it or finish destination verification first.`);
      }
      rules.push({
        alias: managedRule.alias,
        destination: managedRule.destination,
        stage: 'manage',
        ruleId: existing.id,
        name: existing.name !== undefined ? existing.name : `Forward ${managedRule.alias} to ${managedRule.destination}`,
        priority: typeof existing.priority === 'number' ? existing.priority : 0,
        needsUpdate: false,
      });
    }
    if (managed.catchAllZoneId) {
      const liveForwards = forwardedTo(live.catchAll);
      const isDrop = live.catchAll.enabled && live.catchAll.matchers.length === 1 && live.catchAll.matchers[0]?.type === 'all'
        && live.catchAll.actions.length === 1 && live.catchAll.actions[0]?.type === 'drop';
      const isForward = live.catchAll.enabled && live.catchAll.matchers.length === 1 && live.catchAll.matchers[0]?.type === 'all'
        && live.catchAll.actions.length === 1 && live.catchAll.actions[0]?.type === 'forward' && liveForwards.length === 1;
      if (!isDrop && !isForward) {
        return stop(`Managed catch-all rule for ${domain} drifted in Cloudflare while Email Routing prerequisites are incomplete.`);
      }
      catchAll = {
        action: isDrop ? 'drop' : 'forward',
        ...(isDrop ? {} : { destination: liveForwards[0]!.toLowerCase() }),
        stage: 'manage',
        name: live.catchAll.name !== undefined ? live.catchAll.name : (isDrop ? 'Catch-all drop' : `Catch-all forward to ${liveForwards[0]}`),
        needsUpdate: false,
      };
    }
  } else {
    // 3. Alias forwarding rules
    const desiredRuleAddresses = new Set<string>();
    for (const [alias, destination] of Object.entries(aliases)) {
      const address = emailRoutingRuleAddress(alias);
      desiredRuleAddresses.add(address);
      const matches = live.rules.filter(rule => routingRuleForAddress(rule, alias));
      if (matches.length > 1) {
        return stop(`Multiple Cloudflare forwarding rules match ${alias}. Resolve duplicate identities before continuing.`);
      }
      const existing = matches[0];
      const managedRule = managedRuleByAddress.get(address);
      const legacyId = str(asRecord(legacy.aliases[alias]), 'externalId');

      if (managedRule) {
        if (!existing || existing.id !== managedRule.id) {
          return stop(`Forwarding rule ${alias} no longer matches the identity recorded in private state.`);
        }
        const matchesDesired = ruleMatchesExactForward(existing, alias, destination);
        rules.push({
          alias,
          destination,
          stage: 'manage',
          ruleId: existing.id,
          name: matchesDesired && existing.name !== undefined ? existing.name : `Forward ${alias} to ${destination}`,
          priority: typeof existing.priority === 'number' ? existing.priority : 0,
          needsUpdate: !matchesDesired,
        });
        if (!matchesDesired) {
          hasUpdates = true;
          changesSummary.push(`update ${alias} -> ${destination}`);
        }
      } else if (existing) {
        if (legacyId && legacyId !== existing.id) {
          return stop(`Forwarding rule ${alias} changed identity since its recorded binding.`);
        }
        const matchesDesired = ruleMatchesExactForward(existing, alias, destination);
        rules.push({
          alias,
          destination,
          stage: 'adopt',
          ruleId: existing.id,
          name: matchesDesired && existing.name !== undefined ? existing.name : `Forward ${alias} to ${destination}`,
          priority: typeof existing.priority === 'number' ? existing.priority : 0,
          needsUpdate: !matchesDesired,
        });
        if (matchesDesired) {
          hasAdopts = true;
          changesSummary.push(`adopt rule ${alias} -> ${destination}`);
        } else {
          hasUpdates = true;
          changesSummary.push(`adopt and update ${alias} -> ${destination}`);
        }
      } else {
        rules.push({
          alias,
          destination,
          stage: 'create',
          name: `Forward ${alias} to ${destination}`,
          priority: 0,
        });
        hasCreates = true;
        changesSummary.push(`create rule ${alias} -> ${destination}`);
      }
    }

    // Retire managed rules removed from spec.
    for (const managedRule of managed.rules) {
      if (desiredRuleAddresses.has(managedRule.address)) continue;
      const existing = live.rules.find(rule => rule.id === managedRule.id);
      if (!existing) continue;
      retiredRules.push({
        address: managedRule.address,
        alias: managedRule.alias ?? managedRule.id,
        ruleId: managedRule.id,
      });
      hasDestroys = true;
      changesSummary.push(`remove rule ${managedRule.alias ?? managedRule.id}`);
    }

    // Legacy upgrade: if a pre-OpenTofu binding owned an alias now removed from spec, import it first so OpenTofu can remove it on the next plan.
    for (const [legacyAlias, rawBinding] of Object.entries(legacy.aliases)) {
      const normalizedAlias = legacyAlias.toLowerCase();
      if (normalizedAlias in aliases) continue;
      const address = emailRoutingRuleAddress(normalizedAlias);
      if (managedRuleByAddress.has(address)) continue;
      const legacyId = str(asRecord(rawBinding), 'externalId');
      if (!legacyId) continue;
      const existing = live.rules.find(rule => rule.id === legacyId);
      if (!existing) continue;
      const existingTargets = forwardedTo(existing);
      if (existingTargets.length !== 1 || !existing.enabled) continue;
      const matchesExact = ruleMatchesExactForward(existing, normalizedAlias, existingTargets[0]!);
      rules.push({
        alias: normalizedAlias,
        destination: existingTargets[0]!.toLowerCase(),
        stage: 'adopt',
        ruleId: existing.id,
        name: existing.name !== undefined ? existing.name : `Forward ${normalizedAlias} to ${existingTargets[0]}`,
        priority: typeof existing.priority === 'number' ? existing.priority : 0,
        needsUpdate: !matchesExact,
      });
      pendingLegacyRetireAliases.push(normalizedAlias);
      if (matchesExact) hasAdopts = true;
      else hasUpdates = true;
      changesSummary.push(`adopt retired legacy rule ${normalizedAlias} before removal`);
    }

    // 4. Catch-all rule
    const desiredCatchAll = forwarding.catchAll;
    const liveCatchAllMatches = catchAllMatchesExact(live.catchAll, desiredCatchAll);
    const defaultName = desiredCatchAll.action === 'forward'
      ? `Catch-all forward to ${desiredCatchAll.destination.toLowerCase()}`
      : 'Catch-all drop';
    const stage: EmailRoutingCatchAllIntent['stage'] = managed.catchAllZoneId ? 'manage' : 'adopt';
    catchAll = {
      action: desiredCatchAll.action,
      ...(desiredCatchAll.action === 'forward' ? { destination: desiredCatchAll.destination.toLowerCase() } : {}),
      stage,
      name: liveCatchAllMatches && live.catchAll.name !== undefined ? live.catchAll.name : defaultName,
      needsUpdate: !liveCatchAllMatches,
    };
    if (stage === 'adopt' && liveCatchAllMatches) {
      hasAdopts = true;
      changesSummary.push(`adopt catch-all (${desiredCatchAll.action})`);
    } else if (!liveCatchAllMatches) {
      hasUpdates = true;
      changesSummary.push(
        desiredCatchAll.action === 'forward'
          ? `set catch-all to forward -> ${desiredCatchAll.destination.toLowerCase()}`
          : 'set catch-all to drop'
      );
    }
  }

  const intent: EmailRoutingIntent = {
    accountId,
    zoneId,
    domain,
    dns,
    destinations,
    rules,
    retiredRules,
    ...(catchAll ? { catchAll } : {}),
  };

  const hasMutations = hasCreates || hasUpdates || hasDestroys;
  const hasAdoptOnly = !hasMutations && hasAdopts;

  return {
    intent,
    live,
    managed,
    canConfigureRules,
    unverifiedDestinations,
    pendingLegacyRetireAliases,
    changesSummary,
    hasMutations,
    hasAdoptOnly,
    hasDestroys,
    hasCreates,
    hasUpdates,
  };
}

function buildReason(domain: string, computed: ComputedPlan, decision: EmailRoutingDecision): string {
  if (decision === 'verified') {
    return `Cloudflare Email Routing for ${domain} is verified and in sync.`;
  }
  const summary = computed.changesSummary.join('; ');
  const prefix = decision === 'adopt'
    ? `Adopt Cloudflare Email Routing for ${domain} into private OpenTofu state (no live routing changes): `
    : `Apply Cloudflare Email Routing for ${domain} via OpenTofu: `;
  const suffix = computed.unverifiedDestinations.length
    ? ` After applying, accept Cloudflare’s verification email for ${computed.unverifiedDestinations.join(', ')}, then run hv_plan scope="email-routing" again to configure forwarding rules.`
    : computed.pendingLegacyRetireAliases.length
      ? ` Run hv_plan scope="email-routing" again after import to remove ${computed.pendingLegacyRetireAliases.join(', ')}.`
      : '';
  return `${prefix}${summary}.${suffix}`;
}

function saveReview(
  ctx: CommandContext,
  target: EnginePlanParams,
  review: PrivateReview,
  type: 'create' | 'update' | 'destroy' | 'noop',
  reason: string
) {
  const encrypted = ctx.secretStore.encryptObject(review);
  const reviewDigest = canonicalJsonSha256(encrypted);
  const action = emailRoutingAction.parse({
    id: `email-routing:${review.decision}:${reviewDigest}`,
    type,
    verified: true,
    requiresConfirm: type !== 'noop',
    resource: { kind: 'email', provider: emailRoutingProvider, name: review.intent.domain },
    reason,
    metadata: {
      operation: 'cloudflareEmailRouting',
      decision: review.decision,
      environmentId: review.environmentId,
      domain: review.intent.domain,
      reviewDigest,
    },
  });
  const confirmActions = action.requiresConfirm ? [action.id] : [];
  const run = ctx.repos.runs.create({
    projectId: target.project.id,
    environmentId: review.environmentId,
    type: 'plan',
    plan: {
      kind: 'hv_plan',
      scope: 'email-routing',
      environmentName: target.environmentName,
      specRevision: target.specRevision,
      observedFingerprint: null,
      actions: [action],
      reviewConfirmActions: confirmActions,
      emailRoutingEncrypted: encrypted,
    },
  });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return {
    planId: run.id,
    confirmActions,
    actions: [{ id: action.id, type: action.type, change: action.reason }],
    verified: type === 'noop',
  };
}

function syncForwardingSummaryBindings(
  ctx: CommandContext,
  source: Access,
  live: LiveObservation
): void {
  const latest = ctx.repos.environments.findById(source.environment.id) ?? source.environment;
  const email = asRecord(latest.platformBindings.email) ?? {};
  const existingForwarding = asRecord(email.forwarding) ?? {};
  const forwarding = source.envSpec.email.forwarding!;
  const aliases = desiredAliasesFor(source.envSpec);
  const desiredDestinations = [...new Set([
    ...Object.values(aliases),
    ...(forwarding.catchAll.action === 'forward' ? [forwarding.catchAll.destination.toLowerCase()] : []),
  ])].sort();
  const now = new Date().toISOString();

  const destinationsMap: Record<string, unknown> = { ...(asRecord(existingForwarding.destinations) ?? {}) };
  for (const addr of desiredDestinations) {
    const match = live.addresses.find(item => item.email.toLowerCase() === addr);
    if (match) {
      destinationsMap[addr] = { externalId: match.id, verified: Boolean(match.verified), updatedAt: now };
    }
  }

  // Preserve unretired legacy alias bindings whose rules still exist in Cloudflare so Pass 2 can still adopt and remove them.
  const aliasesMap: Record<string, unknown> = {};
  for (const [existingAlias, rawBinding] of Object.entries(asRecord(existingForwarding.aliases) ?? {})) {
    const boundId = str(asRecord(rawBinding), 'externalId');
    if (boundId && live.rules.some(rule => rule.id === boundId)) {
      aliasesMap[existingAlias] = rawBinding;
    }
  }
  for (const [alias, destination] of Object.entries(aliases)) {
    const match = live.rules.find(rule => routingRuleForAddress(rule, alias));
    if (match && ruleMatchesExactForward(match, alias, destination)) {
      aliasesMap[alias] = {
        externalId: match.id,
        destination,
        configHash: emailConfigHash({ alias, destination }),
        updatedAt: now,
      };
    }
  }

  const nextForwarding: Record<string, unknown> = {
    ...existingForwarding,
    managedBy: 'opentofu',
    ...(live.settings.enabled ? { dns: { zoneId: source.zoneId, domain: source.domain, enabled: true, updatedAt: now } } : {}),
    destinations: destinationsMap,
    aliases: aliasesMap,
    ...(catchAllMatchesExact(live.catchAll, forwarding.catchAll)
      ? {
          catchAll: {
            externalId: live.catchAll.id,
            action: forwarding.catchAll.action,
            ...(forwarding.catchAll.action === 'forward' ? { destination: forwarding.catchAll.destination.toLowerCase() } : {}),
            configHash: emailConfigHash(forwarding.catchAll),
            updatedAt: now,
          },
        }
      : {}),
  };

  ctx.repos.environments.updatePlatformBindings(latest.id, {
    email: { ...email, forwarding: nextForwarding },
  });
}

export async function planEmailRouting(
  ctx: CommandContext,
  target: EnginePlanParams,
  options: { persistConverged?: boolean } = {}
) {
  try {
    const source = await access(ctx, target);
    const [managed, live] = await Promise.all([source.inspectState(), source.observeLive()]);
    const computed = computeIntent(source, managed, live);

    // If DNS and destinations are already in state/Cloudflare but destination verification is pending, stop clearly.
    if (!computed.canConfigureRules && !computed.hasMutations && !computed.hasAdoptOnly) {
      return {
        blocked: `Waiting for Cloudflare destination verification for ${computed.unverifiedDestinations.join(', ')}. Accept the verification email(s) sent by Cloudflare, then run hv_plan scope="email-routing" again.`,
      };
    }

    const planId = randomUUID();
    const configuration = emailRoutingConfiguration(computed.intent);
    const native = await source.engine.plan({
      ...source.common,
      planId,
      configuration,
      verifyPlannedChanges: shown => reviewEmailRoutingPlan(shown, computed.intent),
    });
    if (!native.ok || native.blockers.length || native.unmanagedDeletes.length) {
      return {
        blocked: 'The pinned Cloudflare provider could not prepare the exact Email Routing plan. Check token permissions and recover any conflicting state before retrying.',
      };
    }

    const addresses = [...new Set(
      native.actions
        .filter(action => action.type !== 'noop')
        .flatMap(action => engineSegmentOf(action)?.addresses ?? [])
    )];
    const hasEngineChanges = addresses.length > 0;
    const isConverged = !hasEngineChanges && computed.canConfigureRules
      && !computed.hasMutations && !computed.hasAdoptOnly
      && computed.pendingLegacyRetireAliases.length === 0;

    if (isConverged) {
      if (options.persistConverged === false) {
        return { planId: '', confirmActions: [] as string[], actions: [], verified: true };
      }
      return saveReview(
        ctx,
        target,
        {
          projectId: target.project.id,
          environmentId: source.environment.id,
          specRevision: target.specRevision,
          decision: 'verified',
          intent: computed.intent,
          addresses,
          pendingLegacyRetireAliases: [],
          unverifiedDestinations: [],
          artifact: { planId, segment: native.segment },
        },
        'noop',
        buildReason(source.domain, computed, 'verified')
      );
    }

    if (!computed.changesSummary.length) {
      return {
        blocked: 'Cloudflare Email Routing state differs from live Cloudflare in a way that could not be summarized cleanly. Inspect the live zone rules and retry.',
      };
    }

    const decision: EmailRoutingDecision = computed.hasAdoptOnly ? 'adopt' : 'apply';
    const actionType: 'create' | 'update' | 'destroy' = computed.hasDestroys
      ? 'destroy'
      : computed.hasCreates && !computed.hasUpdates && !computed.hasAdoptOnly
        ? 'create'
        : 'update';

    return saveReview(
      ctx,
      target,
      {
        projectId: target.project.id,
        environmentId: source.environment.id,
        specRevision: target.specRevision,
        decision,
        intent: computed.intent,
        addresses,
        pendingLegacyRetireAliases: computed.pendingLegacyRetireAliases,
        unverifiedDestinations: computed.unverifiedDestinations,
        artifact: { planId, segment: native.segment },
      },
      actionType,
      buildReason(source.domain, computed, decision)
    );
  } catch (error) {
    return {
      blocked: error instanceof EmailRoutingBlocked
        ? error.message
        : 'Unable to plan Cloudflare Email Routing. Check the Cloudflare connection and Email Routing permissions.',
    };
  }
}

async function executeEmailRouting(
  ctx: CommandContext,
  target: EnginePlanParams,
  review: PrivateReview
): Promise<ActionResult> {
  try {
    const source = await access(ctx, target);
    const [managed, live] = await Promise.all([source.inspectState(), source.observeLive()]);
    const fresh = computeIntent(source, managed, live);
    if (
      source.environment.id !== review.environmentId
      || target.project.id !== review.projectId
      || target.specRevision !== review.specRevision
      || canonicalJsonSha256(fresh.intent) !== canonicalJsonSha256(review.intent)
    ) {
      return stop('Cloudflare Email Routing settings or live state changed since this plan was prepared. Run hv_plan scope="email-routing" again.');
    }
    if (!review.artifact) {
      return stop('The saved Email Routing plan is missing its engine artifact. Run hv_plan scope="email-routing" again.');
    }

    const result = await source.engine.apply({
      ...source.common,
      planId: review.artifact.planId,
      segment: { ...review.artifact.segment, addresses: review.addresses },
      approvedAddresses: review.addresses,
      verifySavedPlan: shown => reviewEmailRoutingPlan(shown, fresh.intent),
    });
    const failed = review.addresses.filter(address => result.outcomes[address] !== 'succeeded');
    if (failed.length || result.diagnostics.length) {
      return stop('The Cloudflare Email Routing apply failed or could not be verified. Check token permissions and run hv_plan scope="email-routing" again to observe current state.');
    }

    const afterLive = await source.observeLive();
    const afterState = await source.inspectState();
    if (!afterState.dnsZoneId || !afterLive.settings.enabled) {
      return stop('Cloudflare has not confirmed Email Routing DNS is enabled. Run hv_plan scope="email-routing" again.');
    }

    syncForwardingSummaryBindings(ctx, source, afterLive);

    const forwarding = source.envSpec.email.forwarding!;
    const aliases = desiredAliasesFor(source.envSpec);
    const desiredDestinations = [...new Set([
      ...Object.values(aliases),
      ...(forwarding.catchAll.action === 'forward' ? [forwarding.catchAll.destination.toLowerCase()] : []),
    ])].sort();
    const stillUnverified = desiredDestinations.filter(
      email => !afterLive.addresses.find(addr => addr.email.toLowerCase() === email)?.verified
    );

    if (stillUnverified.length) {
      return {
        success: true,
        message: `Applied Cloudflare Email Routing setup for ${source.domain}. Accept Cloudflare’s verification email for ${stillUnverified.join(', ')}, then run hv_plan scope="email-routing" again to finish forwarding rules.`,
      };
    }
    if (review.pendingLegacyRetireAliases.length) {
      return {
        success: true,
        message: `Adopted retired legacy forwarding rule(s) (${review.pendingLegacyRetireAliases.join(', ')}) into OpenTofu state. Run hv_plan scope="email-routing" again to remove them.`,
      };
    }

    const postCheck = computeIntent(source, afterState, afterLive);
    if (postCheck.hasMutations || postCheck.hasAdoptOnly) {
      return {
        success: true,
        message: `Applied Cloudflare Email Routing step for ${source.domain}. Run hv_plan scope="email-routing" again to review remaining changes.`,
      };
    }

    return {
      success: true,
      message: `Cloudflare verified Email Routing DNS, destinations, forwarding rules, and catch-all for ${source.domain}.`,
    };
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: error instanceof EmailRoutingBlocked
        ? error.message
        : 'Cloudflare Email Routing apply could not be completed. Run hv_plan scope="email-routing" again to inspect live state.',
    };
  }
}

export async function applyEmailRouting(
  ctx: CommandContext,
  target: EnginePlanParams,
  planId: string,
  confirmActions: string[]
) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(planId);
  const invalid = {
    success: false,
    error: 'This Email Routing review does not belong to the selected project and environment.',
    receipts: [],
  };
  if (
    'error' in loaded
    || loaded.run.projectId !== target.project.id
    || loaded.document.environmentName !== target.environmentName
    || loaded.document.scope !== 'email-routing'
  ) {
    return invalid;
  }
  const parsed = emailRoutingAction.safeParse(loaded.document.actions[0]);
  const encrypted = z.string().safeParse(loaded.document.emailRoutingEncrypted);
  if (
    !parsed.success
    || !encrypted.success
    || loaded.run.environmentId !== parsed.data.metadata.environmentId
    || canonicalJsonSha256(encrypted.data) !== parsed.data.metadata.reviewDigest
  ) {
    return invalid;
  }

  return executor.execute({
    planRunId: planId,
    currentSpecRevision: target.specRevision,
    confirmActions,
    handler: async action => {
      if (action.id !== parsed.data.id || !confirmActions.includes(action.id)) {
        return { success: false, status: 'blocked', message: 'This exact Email Routing action needs confirmation.' };
      }
      try {
        const review = ctx.secretStore.decryptObject<PrivateReview>(encrypted.data);
        if (review.decision !== parsed.data.metadata.decision || review.environmentId !== loaded.run.environmentId) {
          throw new Error('Review metadata mismatch');
        }
        return await executeEmailRouting(ctx, target, review);
      } catch {
        return {
          success: false,
          status: 'blocked',
          message: 'The private Email Routing review is unreadable. Run hv_plan scope="email-routing" again.',
        };
      }
    },
  });
}

const FORWARDING_OPERATIONS = new Set<string>([
  EMAIL_OPERATIONS.forwardingDnsEnsure,
  EMAIL_OPERATIONS.forwardingDnsAdopt,
  EMAIL_OPERATIONS.forwardingDestinationEnsure,
  EMAIL_OPERATIONS.forwardingDestinationAdopt,
  EMAIL_OPERATIONS.forwardingRuleEnsure,
  EMAIL_OPERATIONS.forwardingRuleAdopt,
  EMAIL_OPERATIONS.forwardingRuleDestroy,
  EMAIL_OPERATIONS.forwardingCatchAllEnsure,
  EMAIL_OPERATIONS.forwardingCatchAllAdopt,
]);

/**
 * Intercepts legacy Railway email-forwarding actions in a full plan and routes them
 * through the OpenTofu Email Routing stage, matching planEmailDns.
 */
export async function planEmailRoutingStage(
  ctx: CommandContext,
  params: { project: EnginePlanParams['project']; spec: ProjectSpec; environmentName: string; specRevision: number; actions: PlanAction[] }
): Promise<Awaited<ReturnType<typeof planEmailRouting>> | null> {
  const forwardingActions = params.actions.filter(action =>
    typeof action.metadata?.operation === 'string' && FORWARDING_OPERATIONS.has(action.metadata.operation)
  );
  if (!forwardingActions.length) return null;
  const envSpec = params.spec.environments[params.environmentName];
  if (!envSpec?.email.forwarding || !envSpec.domain) return null;

  const planned = await planEmailRouting(ctx, {
    project: params.project,
    spec: params.spec,
    specRevision: params.specRevision,
    environmentName: params.environmentName,
  }, { persistConverged: false });
  if ('blocked' in planned) return planned;
  if (planned.verified) {
    for (const action of forwardingActions) {
      const { blockedReason: _blockedReason, ...metadata } = action.metadata ?? {};
      action.metadata = { ...metadata, dnsEngineReady: true };
      action.type = 'noop';
      action.verified = true;
      action.reason = 'Cloudflare Email Routing is verified by OpenTofu.';
      delete action.requiresConfirm;
    }
    return null;
  }
  return planned;
}
