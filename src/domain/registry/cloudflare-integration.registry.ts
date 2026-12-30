import type { FailureDiagnostic } from '../errors/failure-diagnostic.js';
import type { DnsObservation, DnsObservedRecord, DnsRecordType, DnsZoneIdentity, DnsZoneObservation } from '../ports/dns.port.js';
import type { EngineProviderRequirement } from '../ports/infrastructure-engine.port.js';
import type { IEdgeMaintenanceAdapter, IEdgeTrafficAdapter, TrafficEdgeBinding } from '../ports/maintenance.port.js';
import type { CloudflareTurnstileWidget } from '../spec/turnstile.js';
import {
  assertAuthoritativeCloudflareProviderPin,
  missingCloudflarePluginMessage,
  type CloudflareTransportRejection,
} from '../plan/cloudflare-plugin.contract.js';

/**
 * Narrow Registrar transport implemented by `@hypervibe/plugin-cloudflare`.
 * Core retains all purchase authority: confirmation gating, standard-tier quote
 * comparison, atomic `platformBindings.domainRegistrations` attempt claims,
 * and workflow polling.
 */
export interface CloudflareRegistrarDomainCandidate {
  name: string;
  registrable: boolean;
  tier?: string;
  pricing?: {
    currency: string;
    registration_cost: string;
    renewal_cost: string;
  };
}

export interface CloudflareRegistrarWorkflowStatus {
  completed: boolean;
  created_at: string;
  updated_at: string;
  links: { self: string; resource?: string };
  state: string;
  context?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface CloudflareRegistrarTransport {
  resolveAccountId(explicitAccountId?: string): Promise<string>;
  searchDomains(params: { query: string; accountId?: string }): Promise<CloudflareRegistrarDomainCandidate[]>;
  checkDomains(accountId: string, domains: string[]): Promise<CloudflareRegistrarDomainCandidate[]>;
  createRegistration(
    accountId: string,
    domainName: string,
    options: { years?: number; autoRenew?: boolean; privacyMode?: 'redaction' | 'off' }
  ): Promise<CloudflareRegistrarWorkflowStatus | CloudflareTransportRejection>;
  getRegistrationStatus(accountId: string, domainName: string): Promise<CloudflareRegistrarWorkflowStatus>;
  hasActiveRegistration(accountId: string, domainName: string): Promise<boolean>;
}

export interface CloudflareZoneSummary {
  id: string;
  name: string;
  status?: string;
  account?: {
    id: string;
    name?: string;
  };
}

export interface CloudflareDnsRecordSummary {
  id: string;
  zone_id: string;
  zone_name?: string;
  name: string;
  type: string;
  content: string;
  proxied: boolean;
  proxiable?: boolean;
  ttl: number;
  priority?: number;
  created_on?: string;
  modified_on?: string;
}

export interface CloudflareEmailRoutingSettingsSummary {
  id: string;
  enabled: boolean;
  name: string;
  status?: 'ready' | 'unconfigured' | 'misconfigured' | 'misconfigured/locked' | 'unlocked' | string;
  created?: string;
  modified?: string;
  skip_wizard?: boolean;
  tag?: string;
}

export interface CloudflareEmailRoutingAddressSummary {
  id: string;
  email: string;
  created?: string;
  modified?: string;
  tag?: string;
  verified?: string | null;
}

export interface CloudflareEmailRoutingRuleSummary {
  id: string;
  name?: string;
  enabled: boolean;
  actions: Array<{ type: 'drop' | 'forward' | 'worker'; value?: string[] }>;
  matchers: Array<{ type: 'all' | 'literal'; field?: 'to'; value?: string }>;
  priority?: number;
  tag?: string;
}

export interface CloudflareRedirectRuleSummary {
  id?: string;
  ref?: string;
  description?: string;
  enabled?: boolean;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
}

export interface CloudflareRedirectRulesetSummary {
  id: string;
  name: string;
  description?: string;
  kind: string;
  phase: string;
  rules: CloudflareRedirectRuleSummary[];
}

export type CloudflareDynamicRedirectRulesetObservation =
  | { status: 'present'; ruleset: CloudflareRedirectRulesetSummary }
  | { status: 'absent' }
  | { status: 'forbidden'; message: string };

/**
 * Narrow read-only DNS observation & zone discovery transport for Cloudflare.
 * Core retains OpenTofu execution, authoritative 5.19.1 lock hashes, and DNS
 * resource rendering.
 */
export interface CloudflareDnsObservationTransport {
  observeZone(zone: DnsZoneIdentity, token: string, fetchImpl?: typeof fetch): Promise<DnsObservation<DnsZoneObservation>>;
  observeRecordSets(zone: DnsZoneIdentity, token: string, name: string, type: DnsRecordType, fetchImpl?: typeof fetch): Promise<DnsObservation<DnsObservedRecord[]>>;
  discoverZones(params: {
    name: string;
    token: string;
    accountId?: string;
    signal: AbortSignal;
  }): Promise<Array<DnsZoneIdentity & { listedNativeId?: string }>>;
}

/**
 * Narrow Turnstile read-only client. Core retains `turnstile.ts` planning,
 * OpenTofu widget execution, creation-denial classification, and secret delivery.
 */
export type CloudflareTurnstileWidgetSummary = CloudflareTurnstileWidget;

export interface CloudflareTurnstileTransport {
  listWidgets(accountId: string, token: string): Promise<CloudflareTurnstileWidget[]>;
  getWidgetPair(accountId: string, siteKey: string, token: string): Promise<{ siteKey: string; secret: string }>;
}

/**
 * Narrow Email Routing & legacy SendGrid Cloudflare DNS read-only observation client.
 * Core retains `email-routing.ts` / `email-plan.service.ts` planning and OpenTofu rendering/execution.
 */
export interface CloudflareEmailRoutingTransport {
  findZone(params: {
    domain: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareZoneSummary | null>;
  listDnsRecords(params: {
    zoneId: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareDnsRecordSummary[]>;
  getSettings(params: {
    zoneId: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareEmailRoutingSettingsSummary>;
  listAddresses(params: {
    accountId: string;
    token: string;
  }): Promise<CloudflareEmailRoutingAddressSummary[]>;
  listRules(params: {
    zoneId: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareEmailRoutingRuleSummary[]>;
  getCatchAll(params: {
    zoneId: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareEmailRoutingRuleSummary>;
}

/**
 * Narrow Domain Redirects read-only observation client. Core retains
 * `domain-redirects.ts` planning and OpenTofu rendering/execution.
 */
export interface CloudflareDomainRedirectsTransport {
  findZone(params: {
    zoneName: string;
    token: string;
    accountId?: string;
  }): Promise<CloudflareZoneSummary | null>;
  observeZoneRedirects(params: {
    zoneId: string;
    token: string;
    accountId?: string;
  }): Promise<{
    dnsRecords: CloudflareDnsRecordSummary[];
    ruleset: CloudflareDynamicRedirectRulesetObservation;
  }>;
}

/**
 * Narrow Worker/edge maintenance & traffic handoff transport.
 * Core retains maintenance/cutover/handoff planning, approval gates, and atomic bindings.
 */
export interface CloudflareEdgeTransport extends IEdgeMaintenanceAdapter, IEdgeTrafficAdapter {
  maintenanceContentHash?(hostname: string): string;
  checkMaintenanceEdgePrerequisites?(
    hostname: string,
    connectionScope?: string
  ): Promise<{ ready: true } | { ready: false; reason: string }>;
  inspectRetiredForwarder?(binding: TrafficEdgeBinding): Promise<'owned' | 'absent'>;
  deleteRetiredForwarder?(binding: TrafficEdgeBinding): Promise<void>;
}

export type CloudflareEdgeResolution =
  | { transport: CloudflareEdgeTransport; scope: string | null }
  | { error: string; connectionMissing?: true; unreadable?: true; pluginMissing?: true };

/**
 * Narrow proxy/SSL posture inspection transport (read-only).
 */
export interface CloudflareWebDomainPostureResult {
  hostname: string;
  zoneId: string;
  zoneName: string;
  proxied: boolean | null;
  sslMode: 'off' | 'flexible' | 'full' | 'strict' | 'unknown';
  dnsUrl: string;
  sslUrl: string;
  sslDiagnostic?: FailureDiagnostic;
  diagnostic?: FailureDiagnostic;
}

export type CloudflareRegistrarResolution =
  | { transport: CloudflareRegistrarTransport }
  | { error: string; connectionMissing?: true; unreadable?: true; pluginMissing?: true };

export type CloudflareEmailSessionResolution =
  | { transport: CloudflareEmailRoutingTransport; token: string; accountId?: string }
  | { error: string; connectionMissing?: true; unreadable?: true; pluginMissing?: true };

export interface CloudflareIntegrationHandler {
  /** Plugin or temporary built-in source name for ownership/diagnostics. */
  owner: string;
  /** Cross-process disk-liveness check (revokes execution immediately on removal). */
  isActive?: () => boolean;
  /** Authoritative Cloudflare OpenTofu pin validated against host-owned hashes. */
  providerPin?: EngineProviderRequirement;
  registrar?: (scopeHint?: string) => CloudflareRegistrarResolution | Promise<CloudflareRegistrarResolution>;
  edge?: (scopeHint?: string) => CloudflareEdgeResolution | Promise<CloudflareEdgeResolution>;
  dnsObservation?: CloudflareDnsObservationTransport;
  turnstile?: CloudflareTurnstileTransport;
  emailRouting?: CloudflareEmailRoutingTransport;
  resolveEmailSession?: (scopeHints: string[]) => CloudflareEmailSessionResolution | Promise<CloudflareEmailSessionResolution>;
  domainRedirects?: CloudflareDomainRedirectsTransport;
  observeWebDomainPosture?: (params: {
    hostname: string;
    connectionScope?: string;
    zoneScope?: { zoneId: string; zoneName?: string; accountId?: string };
  }) => Promise<CloudflareWebDomainPostureResult | { error: string; diagnostic?: FailureDiagnostic } | undefined>;
}

let pluginCloudflareIntegration: CloudflareIntegrationHandler | undefined;
let builtinCloudflareIntegration: CloudflareIntegrationHandler | undefined;

export function registerPluginCloudflareIntegration(handler: CloudflareIntegrationHandler): void {
  if (pluginCloudflareIntegration) {
    throw new Error(
      `A Cloudflare integration is already registered by "${pluginCloudflareIntegration.owner}".`
    );
  }
  if (handler.providerPin !== undefined) {
    assertAuthoritativeCloudflareProviderPin(handler.providerPin, `Plugin "${handler.owner}"`);
  }
  pluginCloudflareIntegration = handler;
}

export function unregisterPluginCloudflareIntegration(owner: string): void {
  if (pluginCloudflareIntegration?.owner === owner) {
    pluginCloudflareIntegration = undefined;
  }
}

/** Temporary built-in fallback slot used during PRs 3-5 until PR 6 cutover removes it. */
export function registerBuiltinCloudflareIntegration(handler: CloudflareIntegrationHandler | undefined): void {
  if (handler?.providerPin !== undefined) {
    assertAuthoritativeCloudflareProviderPin(handler.providerPin, `Built-in "${handler.owner}"`);
  }
  builtinCloudflareIntegration = handler;
}

export function getActiveCloudflareIntegration(): CloudflareIntegrationHandler | undefined {
  if (pluginCloudflareIntegration) {
    if (pluginCloudflareIntegration.isActive && !pluginCloudflareIntegration.isActive()) {
      pluginCloudflareIntegration = undefined;
    } else {
      return pluginCloudflareIntegration;
    }
  }
  return builtinCloudflareIntegration;
}

export function hasActiveCloudflareIntegration(): boolean {
  return Boolean(getActiveCloudflareIntegration());
}

export async function resolveCloudflareRegistrarTransportThroughRegistry(
  scopeHint?: string
): Promise<CloudflareRegistrarResolution> {
  const active = getActiveCloudflareIntegration();
  if (!active?.registrar) {
    return {
      error: missingCloudflarePluginMessage('Cloudflare domain registration'),
      pluginMissing: true,
    };
  }
  return await active.registrar(scopeHint);
}

export async function resolveCloudflareEdgeTransportThroughRegistry(
  scopeHint?: string
): Promise<CloudflareEdgeResolution> {
  const active = getActiveCloudflareIntegration();
  if (!active?.edge) {
    return {
      error: missingCloudflarePluginMessage('Cloudflare Worker edge routing'),
      pluginMissing: true,
    };
  }
  return await active.edge(scopeHint);
}

export async function resolveCloudflareEmailSessionThroughRegistry(
  scopeHints: string[]
): Promise<CloudflareEmailSessionResolution> {
  const active = getActiveCloudflareIntegration();
  if (!active?.emailRouting || !active.resolveEmailSession) {
    return {
      error: missingCloudflarePluginMessage('Cloudflare Email Routing and DNS observation'),
      pluginMissing: true,
    };
  }
  return await active.resolveEmailSession(scopeHints);
}
