import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  domainRedirectsConfiguration,
  domainRedirectsEngineBackend,
  domainRedirectsState,
  REDIRECT_ORIGIN_AAAA,
  redirectDnsAddress,
  redirectRuleDigest,
  redirectRuleRef,
  redirectRuleRefPrefix,
  reviewDomainRedirectsPlan,
  type DesiredDomainRedirect,
  type DomainRedirectsIntent,
  type DomainRedirectsManagedState,
  type DomainRedirectsPlanReview,
  type PreservedRedirectRule,
} from '../adapters/providers/cloudflare/tofu/domain-redirects.js';
import { missingCloudflarePluginMessage } from '../domain/plan/cloudflare-plugin.contract.js';
import {
  getActiveCloudflareIntegration,
  type CloudflareDnsRecordSummary as CloudflareDnsRecord,
  type CloudflareRedirectRuleSummary as CloudflareRedirectRule,
  type CloudflareRedirectRulesetSummary as CloudflareRedirectRuleset,
} from '../domain/registry/cloudflare-integration.registry.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import {
  domainRedirectAction,
  domainRedirectsProvider,
  type DomainRedirectDecision,
} from '../domain/plan/domain-redirects.contract.js';
import { engineSegmentOf, type EngineActionSegment, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { cloudflareTokenForm, formatConnectionGuidance } from '../domain/services/connection-guidance.js';
import { cloudflareScopeHintsForDomain } from '../domain/services/domain-scope.js';
import { environmentDomainRedirects } from '../domain/services/infrastructure-engine-selection.js';
import { resolveDomainRedirectDns } from '../domain/spec/domain-redirects.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { openTofuEngine } from './engine-shared.js';
import { continueWith } from './results.js';

type Segment = Omit<EngineActionSegment, 'addresses'>;

interface PrivateReview {
  projectId: string;
  environmentId: string;
  specRevision: number;
  decision: DomainRedirectDecision;
  intent: DomainRedirectsIntent;
  addresses: string[];
  artifact?: { planId: string; segment: Segment };
}

interface LiveObservation {
  dnsRecords: CloudflareDnsRecord[];
  ruleset: CloudflareRedirectRuleset | null;
}

class DomainRedirectsBlocked extends Error {}
const stop = (reason: string): never => { throw new DomainRedirectsBlocked(reason); };

const cloudflareIdPattern = /^[a-f0-9]{32}$/;
const TRAFFIC_DNS_TYPES = new Set(['A', 'AAAA', 'CNAME']);

/** A serving origin allows a separate read-only redirect review, never an implicit apply. */
export function redirectReviewStep(
  { project, spec, environmentName: name }: Pick<EnginePlanParams, 'project' | 'spec' | 'environmentName'>,
  domains: ReadonlyArray<{ name: string; status: string }>,
) {
  const redirects = environmentDomainRedirects(spec, name);
  if (!redirects.length) return;
  const routes = redirects.map(r => `${r.from} → https://${r.to}`).join(', ');
  const hint = `Review ${routes} separately with hv_plan scope="domain-redirects".`;
  if (!redirects.every(r => domains.some(d => d.name === r.to && d.status === 'serving'))) {
    return { hint: `Check HTTPS on the destination first. ${hint}` };
  }
  return { hint, ...continueWith({
    command: 'hv_plan',
    input: { project: project.name, env: environmentName(spec.environmentNames, name), scope: 'domain-redirects' },
    doing: `checking the Cloudflare redirects for ${routes}`,
  }) };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function preservedRuleShape(rule: CloudflareRedirectRule): PreservedRedirectRule {
  return {
    ...(rule.ref ? { ref: rule.ref } : {}),
    ...(rule.description !== undefined ? { description: rule.description } : {}),
    ...(rule.enabled !== undefined ? { enabled: rule.enabled } : {}),
    expression: rule.expression,
    action: rule.action,
    ...(rule.action_parameters !== undefined ? { action_parameters: rule.action_parameters } : {}),
  };
}

function expressionTargetsHost(expression: string, hostname: string): boolean {
  const escaped = hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`http\\.host\\s*(?:eq|==)\\s*["']${escaped}["']`, 'i').test(expression);
}

function resolveZoneScope(
  target: EnginePlanParams,
  savedBinding: Record<string, unknown> | undefined
): { zoneId: string; zoneName: string; accountId: string; connectionScope?: string; redirects: DesiredDomainRedirect[] } {
  const declared = environmentDomainRedirects(target.spec, target.environmentName);
  if (declared.length === 0) {
    const zoneId = typeof savedBinding?.zoneId === 'string' ? savedBinding.zoneId : '';
    const zoneName = typeof savedBinding?.zoneName === 'string' ? savedBinding.zoneName : '';
    const accountId = typeof savedBinding?.accountId === 'string' ? savedBinding.accountId : '';
    const connectionScope = typeof savedBinding?.connectionScope === 'string' ? savedBinding.connectionScope : undefined;
    if (cloudflareIdPattern.test(zoneId) && cloudflareIdPattern.test(accountId) && zoneName) {
      return { zoneId, zoneName, accountId, ...(connectionScope ? { connectionScope } : {}), redirects: [] };
    }
    return stop('No hostname redirects to review. Select a public root domain with Cloudflare DNS or declare domainRedirects.');
  }

  let selected: { zoneId: string; zoneName: string; accountId: string; connectionScope?: string } | null = null;
  const redirects: DesiredDomainRedirect[] = [];
  for (const entry of declared) {
    const dns = resolveDomainRedirectDns(target.spec.environments[target.environmentName]!, entry);
    if (!dns || dns.provider !== 'cloudflare') {
      return stop(`Declare Cloudflare DNS for the zone containing "${entry.from}" before planning hostname redirects.`);
    }
    if (!selected) {
      selected = {
        zoneId: dns.zone.id,
        zoneName: dns.zone.name,
        accountId: dns.zone.accountId,
        ...(dns.connectionScope ? { connectionScope: dns.connectionScope } : {}),
      };
    } else if (selected.zoneId !== dns.zone.id || selected.accountId !== dns.zone.accountId) {
      return stop('Hypervibe can manage redirects in one Cloudflare zone per environment. Set domainRedirects explicitly for one zone before continuing.');
    }
    redirects.push({
      from: entry.from.toLowerCase(),
      to: entry.to.toLowerCase(),
      statusCode: entry.statusCode,
    });
  }
  return { ...selected!, redirects };
}

async function access(ctx: CommandContext, target: EnginePlanParams) {
  const envSpec = target.spec.environments[target.environmentName];
  if (!envSpec) return stop(`Environment "${target.environmentName}" is not declared in the spec.`);

  const existingEnv = ctx.repos.environments.findByProjectAndName(target.project.id, target.environmentName);
  const savedBinding = asRecord(existingEnv?.platformBindings.domainRedirects);
  const resolved = resolveZoneScope(target, savedBinding);
  if (savedBinding && (savedBinding.zoneId !== resolved.zoneId || savedBinding.accountId !== resolved.accountId)) {
    if (Array.isArray(savedBinding.routes) && !savedBinding.routes.length) {
      return stop(`The shared Cloudflare ruleset in ${savedBinding.zoneName} still belongs to this environment. Switching redirect zones is unsupported while it holds other rules. Keep domainRedirects set to [] to leave them intact.`);
    }
    return stop(`This environment still manages redirects in ${savedBinding.zoneName}. Set domainRedirects to [] and review their removal with hv_plan scope="domain-redirects" before switching zones.`);
  }

  const hints = [
    ...(resolved.connectionScope ? [resolved.connectionScope] : []),
    ...cloudflareScopeHintsForDomain(resolved.zoneName),
  ];
  const connection = ctx.repos.connections.findBestVerifiedMatchFromHints('cloudflare', [...new Set(hints)]);
  if (!connection) {
    return stop(`No verified Cloudflare connection matches ${resolved.zoneName}. ${formatConnectionGuidance('cloudflare', { scope: resolved.zoneName })}`);
  }
  const redirectsTransport = getActiveCloudflareIntegration()?.domainRedirects;
  if (!redirectsTransport) {
    return stop(missingCloudflarePluginMessage('Cloudflare domain redirects'));
  }

  let credentials: { apiToken?: string; accountId?: string };
  try {
    credentials = ctx.secretStore.decryptObject<{ apiToken?: string; accountId?: string }>(connection.credentialsEncrypted);
  } catch {
    return stop(`The saved Cloudflare connection for ${resolved.zoneName} is unreadable. Reconnect it with hv_connections.`);
  }
  if (!credentials.apiToken) {
    return stop(`The saved Cloudflare connection for ${resolved.zoneName} is missing an API token. Reconnect it with hv_connections.`);
  }
  const token = credentials.apiToken;

  const zone = await redirectsTransport.findZone({
    zoneName: resolved.zoneName,
    token,
    ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
  }).catch(() => null);
  if (!zone || zone.id !== resolved.zoneId || zone.name !== resolved.zoneName || zone.account?.id !== resolved.accountId) {
    return stop(`Cloudflare zone "${resolved.zoneName}" (${resolved.zoneId}) could not be verified with the saved connection. Check that the token has Zone Read and DNS Edit permissions.`);
  }

  const engine = await openTofuEngine();
  if ('blocked' in engine) return stop(engine.blocked);

  const environment = existingEnv
    ?? ctx.repos.environments.create({ projectId: target.project.id, name: target.environmentName });
  const state: EngineStateIdentity = {
    provider: domainRedirectsProvider,
    projectId: target.project.id,
    environmentId: environment.id,
    partition: 'environment',
  };
  const common = {
    state,
    auth: { env: { CLOUDFLARE_API_TOKEN: credentials.apiToken }, redact: [credentials.apiToken] },
    backend: domainRedirectsEngineBackend,
  };

  const inspectState = async (): Promise<DomainRedirectsManagedState> => {
    const observed = await engine.inspectState({
      ...common,
      configuration: { files: {}, resources: {} },
      project: value => domainRedirectsState(value, resolved.zoneId),
    });
    if (!observed.ok) {
      return stop('The private Cloudflare hostname redirect state is unreadable or belongs to another zone. Restore it before continuing.');
    }
    return observed.present ? observed.value : { dnsRecords: [] };
  };

  const observeLive = async (): Promise<LiveObservation> => {
    const { dnsRecords, ruleset: rulesetObs } = await redirectsTransport.observeZoneRedirects({
      zoneId: resolved.zoneId,
      token,
      ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
    });
    if (rulesetObs.status === 'forbidden') {
      return stop(
        `The Cloudflare token for ${resolved.zoneName} cannot access Single Redirect rules. `
        + cloudflareTokenForm('user', { scope: resolved.zoneName, accountId: resolved.accountId, zoneId: resolved.zoneId }, 'Zone > Single Redirect > Edit')
        + `. Then reconnect with hv_connections provider="cloudflare" action="connect" scope="${resolved.zoneName}".`
      );
    }
    return {
      dnsRecords,
      ruleset: rulesetObs.status === 'present' ? rulesetObs.ruleset : null,
    };
  };

  return {
    envSpec,
    environment,
    ...resolved,
    common,
    engine,
    inspectState,
    observeLive,
  };
}

type Access = Awaited<ReturnType<typeof access>>;

function computeIntent(
  source: Access,
  managed: DomainRedirectsManagedState,
  live: LiveObservation
): DomainRedirectsIntent {
  const managedDnsIds = new Set(managed.dnsRecords.map(record => record.id));
  // A removal has no desired hostname to check. Keep the live identity and routing
  // fields of the records already in state, independent of enumeration order.
  const dnsRecords = live.dnsRecords.filter(record => managedDnsIds.has(record.id))
    .map(({ id, name, type, content, proxied }) => ({ id, name: name.toLowerCase(), type, content, proxied }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const desiredDnsAddresses = new Set(source.redirects.map(entry => redirectDnsAddress(entry.from)));
  const retiredDns = managed.dnsRecords
    .filter(record => !desiredDnsAddresses.has(record.address))
    .map(record => ({ address: record.address, name: record.name, id: record.id }));
  for (const saved of managed.dnsRecords) {
    const record = dnsRecords.find(entry => entry.id === saved.id);
    if (saved.address !== redirectDnsAddress(saved.name) || (record && (record.name !== saved.name
      || record.type !== 'AAAA' || record.content !== REDIRECT_ORIGIN_AAAA || record.proxied !== true))) {
      return stop(`The DNS record for ${saved.name} no longer matches the saved redirect. Check the record in Cloudflare before running hv_plan scope="domain-redirects" again.`);
    }
  }
  for (const entry of source.redirects) {
    if (!source.envSpec.domainRedirects && !live.dnsRecords.some(record => record.name.toLowerCase() === entry.from)) {
      const wildcard = `*.${entry.to}`;
      if (live.dnsRecords.some(record => record.name.toLowerCase() === wildcard && TRAFFIC_DNS_TYPES.has(record.type.toUpperCase()))) {
        return stop(`${wildcard} may already serve ${entry.from}. Confirm who uses that address before explicitly declaring the redirect, or set domainRedirects to [] to keep the wildcard.`);
      }
    }
    const conflicting = live.dnsRecords.filter(record =>
      record.name.toLowerCase() === entry.from
      && TRAFFIC_DNS_TYPES.has(record.type.toUpperCase())
      && !managedDnsIds.has(record.id)
    );
    if (conflicting.length > 0) {
      const types = [...new Set(conflicting.map(record => `${record.type} (${record.content})`))].join(', ');
      return stop(
        `Cloudflare already has an unmanaged DNS record for ${entry.from}: ${types}. `
        + 'Remove or reconcile the existing record in Cloudflare before managing a redirect on that hostname.'
      );
    }
  }

  const ownPrefix = redirectRuleRefPrefix(source.environment.id);
  const desiredRefs = new Set(source.redirects.map(entry => redirectRuleRef(source.environment.id, entry.from)));
  const savedRules = new Set(managed.ruleset?.rules?.map(redirectRuleDigest));
  const preservedRules: PreservedRedirectRule[] = [];
  if (live.ruleset) {
    if (live.ruleset.kind !== 'zone' || live.ruleset.phase !== 'http_request_dynamic_redirect'
      || (managed.ruleset && live.ruleset.id !== managed.ruleset.id)) {
      return stop('The Cloudflare redirect ruleset no longer matches the saved zone ruleset. Check the zone before running hv_plan scope="domain-redirects" again.');
    }
    for (const rule of live.ruleset.rules) {
      if (rule.ref?.startsWith(ownPrefix)) {
        // A reference can survive a dashboard edit. A new review must not silently
        // authorize retiring a rule that was repurposed before planning.
        if (!desiredRefs.has(rule.ref) && (!rule.id?.trim() || !savedRules.has(redirectRuleDigest(rule)))) {
          return stop('A Cloudflare redirect no longer matches the saved rule. Check the rule before running hv_plan scope="domain-redirects" again.');
        }
        continue;
      }
      for (const entry of source.redirects) {
        if (expressionTargetsHost(rule.expression, entry.from)) {
          return stop(
            `Cloudflare already has an unmanaged Single Redirect rule matching ${entry.from}. `
            + 'Remove or reconcile that existing rule in Cloudflare before managing it with Hypervibe.'
          );
        }
      }
      preservedRules.push(preservedRuleShape(rule));
    }
  }

  let ruleset: DomainRedirectsIntent['ruleset'];
  if (source.redirects.length === 0 && preservedRules.length === 0) {
    ruleset = { stage: 'absent', name: live.ruleset?.name || 'default' };
  } else if (managed.ruleset) {
    ruleset = {
      stage: 'manage',
      id: managed.ruleset.id,
      name: live.ruleset?.name || 'default',
      ...(live.ruleset?.description !== undefined ? { description: live.ruleset.description } : {}),
    };
  } else if (live.ruleset) {
    ruleset = {
      stage: 'adopt',
      id: live.ruleset.id,
      name: live.ruleset.name,
      ...(live.ruleset.description !== undefined ? { description: live.ruleset.description } : {}),
    };
  } else {
    ruleset = {
      stage: 'create',
      name: 'default',
      description: 'Managed by Hypervibe hostname redirects',
    };
  }

  return {
    accountId: source.accountId,
    zoneId: source.zoneId,
    zoneName: source.zoneName,
    environmentId: source.environment.id,
    redirects: source.redirects,
    observed: {
      dnsRecords,
      ...(live.ruleset && { ruleset: { id: live.ruleset.id, rules: live.ruleset.rules.map(redirectRuleDigest) } }),
    },
    ...(retiredDns.length > 0 ? { retiredDns } : {}),
    preservedRules,
    ...(ruleset.stage === 'absent' && managed.ruleset ? { retireRuleset: true } : {}),
    ruleset,
  };
}

function buildReason(source: Access, decision: DomainRedirectDecision, summary: string[]): string {
  const routes = source.redirects.map(entry => `${entry.from} → https://${entry.to} (${entry.statusCode})`);
  if (decision === 'verified') {
    return routes.length
      ? `Cloudflare hostname redirects verified: ${routes.join(', ')}.`
      : `All Hypervibe Cloudflare hostname redirects have been removed from ${source.zoneName}.`;
  }
  const routeNote = routes.length
    ? `Redirect ${routes.join(', ')} via Cloudflare (free Single Redirects + proxied DNS).`
    : `Remove retired Hypervibe Cloudflare hostname redirects from ${source.zoneName}.`;
  return summary.length ? `${routeNote} ${summary.join('; ')}.` : routeNote;
}

function saveReview(
  ctx: CommandContext,
  target: EnginePlanParams,
  review: PrivateReview,
  actionType: 'create' | 'update' | 'destroy' | 'noop',
  reason: string
) {
  const domainRedirectsEncrypted = ctx.secretStore.encryptObject(review);
  const reviewDigest = canonicalJsonSha256(domainRedirectsEncrypted);
  const action = domainRedirectAction.parse({
    id: `domain-redirects:${review.decision}:${reviewDigest}`,
    type: actionType,
    verified: true,
    requiresConfirm: actionType !== 'noop',
    resource: { kind: 'domain', name: review.intent.zoneName, provider: domainRedirectsProvider },
    reason,
    metadata: {
      operation: 'cloudflareDomainRedirects',
      decision: review.decision,
      environmentId: review.environmentId,
      zoneName: review.intent.zoneName,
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
      scope: 'domain-redirects',
      environmentName: target.environmentName,
      specRevision: target.specRevision,
      observedFingerprint: null,
      actions: [action],
      reviewConfirmActions: confirmActions,
      domainRedirectsEncrypted,
    },
  });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return {
    planId: run.id,
    confirmActions,
    actions: [{
      id: action.id,
      type: action.type,
      verified: action.verified,
      requiresConfirm: action.requiresConfirm,
      resource: action.resource,
      reason: action.reason,
    }],
  };
}

export async function planDomainRedirects(ctx: CommandContext, target: EnginePlanParams) {
  try {
    const source = await access(ctx, target);
    const [managed, live] = await Promise.all([source.inspectState(), source.observeLive()]);
    const intent = computeIntent(source, managed, live);

    const planId = randomUUID();
    const configuration = domainRedirectsConfiguration(intent);
    let planReview: DomainRedirectsPlanReview = { ok: false, hasChanges: false, addresses: [], summary: [] };
    const native = await source.engine.plan({
      ...source.common,
      planId,
      configuration,
      verifyPlannedChanges: shown => {
        planReview = reviewDomainRedirectsPlan(shown, intent);
        return planReview.ok;
      },
    });
    if (!native.ok || native.blockers.length || native.unmanagedDeletes.length || !planReview.ok) {
      return {
        blocked: planReview.reason
          ?? 'The pinned Cloudflare provider could not prepare the exact hostname redirect plan. Check Cloudflare token permissions (DNS Edit and Single Redirect Edit) and retry.',
      };
    }

    const addresses = [...new Set([
      ...native.actions
        .filter(action => action.type !== 'noop')
        .flatMap(action => engineSegmentOf(action)?.addresses ?? []),
      ...planReview.addresses,
    ])];
    const hasChanges = addresses.length > 0 || planReview.hasChanges;

    if (!hasChanges) {
      return saveReview(
        ctx,
        target,
        {
          projectId: target.project.id,
          environmentId: source.environment.id,
          specRevision: target.specRevision,
          decision: 'verified',
          intent,
          addresses: [],
          artifact: { planId, segment: native.segment },
        },
        'noop',
        buildReason(source, 'verified', [])
      );
    }

    const actionType: 'create' | 'update' | 'destroy' = intent.redirects.length === 0
      ? 'destroy'
      : managed.dnsRecords.length === 0 && !managed.ruleset
        ? 'create'
        : 'update';

    return saveReview(
      ctx,
      target,
      {
        projectId: target.project.id,
        environmentId: source.environment.id,
        specRevision: target.specRevision,
        decision: 'apply',
        intent,
        addresses,
        artifact: { planId, segment: native.segment },
      },
      actionType,
      buildReason(source, 'apply', planReview.summary)
    );
  } catch (error) {
    return {
      blocked: error instanceof DomainRedirectsBlocked
        ? error.message
        : `Unable to plan Cloudflare hostname redirects: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function executeDomainRedirects(
  ctx: CommandContext,
  target: EnginePlanParams,
  review: PrivateReview
): Promise<ActionResult> {
  try {
    const source = await access(ctx, target);
    const [managed, live] = await Promise.all([source.inspectState(), source.observeLive()]);
    const currentIntent = computeIntent(source, managed, live);
    if (!isDeepStrictEqual(currentIntent, review.intent)) {
      return stop('Live Cloudflare DNS or redirect rules changed since this plan was prepared. Run hv_plan scope="domain-redirects" again.');
    }
    if (!review.artifact) {
      return stop('The saved Cloudflare redirect plan is missing its OpenTofu artifact. Run hv_plan scope="domain-redirects" again.');
    }

    const applied = await source.engine.apply({
      ...source.common,
      planId: review.artifact.planId,
      segment: { ...review.artifact.segment, addresses: review.addresses },
      approvedAddresses: review.addresses,
    });
    const allSucceeded = review.addresses.every(address => applied.outcomes[address] === 'succeeded');
    if (!allSucceeded) {
      return stop('Applying Cloudflare hostname redirects failed. Check token permissions (DNS Edit and Single Redirect Edit) and run hv_plan scope="domain-redirects" again.');
    }

    const latest = ctx.repos.environments.findById(source.environment.id);
    if (latest) {
      // A shared ruleset stays in this environment's OpenTofu state after our last route retires.
      if (review.intent.redirects.length > 0 || review.intent.preservedRules.length > 0) {
        ctx.repos.environments.updatePlatformBindings(latest.id, {
          domainRedirects: {
            zoneId: source.zoneId,
            zoneName: source.zoneName,
            accountId: source.accountId,
            ...(source.connectionScope ? { connectionScope: source.connectionScope } : {}),
            routes: review.intent.redirects.map(entry => ({
              from: entry.from,
              to: entry.to,
              statusCode: entry.statusCode,
              dnsAddress: redirectDnsAddress(entry.from),
            })),
          },
        });
      } else {
        const nextBindings = { ...latest.platformBindings };
        delete nextBindings.domainRedirects;
        ctx.repos.environments.update(latest.id, { platformBindings: nextBindings });
      }
    }

    const routes = review.intent.redirects.map(entry => `${entry.from} → https://${entry.to} (${entry.statusCode})`);
    return {
      success: true,
      message: routes.length
        ? `Cloudflare hostname redirects applied: ${routes.join(', ')}.`
        : `Removed retired Cloudflare hostname redirects from ${source.zoneName}.`,
    };
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: error instanceof DomainRedirectsBlocked
        ? error.message
        : 'Cloudflare hostname redirect apply could not be completed. Run hv_plan scope="domain-redirects" again to inspect live state.',
    };
  }
}

export async function applyDomainRedirects(
  ctx: CommandContext,
  target: EnginePlanParams,
  planId: string,
  confirmActions: string[]
) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(planId);
  const invalid = {
    success: false,
    error: 'This Cloudflare hostname redirect review does not belong to the selected project and environment.',
    receipts: [],
  };
  if (
    'error' in loaded
    || loaded.run.projectId !== target.project.id
    || loaded.document.environmentName !== target.environmentName
    || loaded.document.scope !== 'domain-redirects'
  ) {
    return invalid;
  }
  const parsed = domainRedirectAction.safeParse(loaded.document.actions[0]);
  const encrypted = z.string().safeParse(loaded.document.domainRedirectsEncrypted);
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
        return { success: false, status: 'blocked', message: 'This exact Cloudflare hostname redirect action needs confirmation.' };
      }
      try {
        const review = ctx.secretStore.decryptObject<PrivateReview>(encrypted.data);
        if (review.decision !== parsed.data.metadata.decision || review.environmentId !== loaded.run.environmentId) {
          throw new Error('Review metadata mismatch');
        }
        return await executeDomainRedirects(ctx, target, review);
      } catch {
        return {
          success: false,
          status: 'blocked',
          message: 'The private Cloudflare hostname redirect review is unreadable. Run hv_plan scope="domain-redirects" again.',
        };
      }
    },
  });
}
