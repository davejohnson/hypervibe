import type { FailureDiagnostic } from '../errors/failure-diagnostic.js';
import type { DnsObservation, DnsObservedRecord, DnsRecordType, DnsZoneIdentity, DnsZoneObservation } from '../ports/dns.port.js';
import type { EngineProviderRequirement } from '../ports/infrastructure-engine.port.js';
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

/**
 * Narrow read-only DNS observation & zone discovery transport for Cloudflare.
 * Core retains OpenTofu execution, authoritative 5.19.1 lock hashes, and DNS
 * resource rendering.
 */
export interface CloudflareDnsObservationTransport {
  observeZone(zone: DnsZoneIdentity, token: string): Promise<DnsObservation<DnsZoneObservation>>;
  observeRecordSets(zone: DnsZoneIdentity, token: string, name: string, type: DnsRecordType): Promise<DnsObservation<DnsObservedRecord[]>>;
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
export interface CloudflareTurnstileWidgetSummary {
  siteKey: string;
  name: string;
  domains: string[];
  mode: 'managed' | 'non-interactive' | 'invisible';
  kept: {
    bot_fight_mode?: boolean;
    clearance_level?: string;
    region?: string;
    ephemeral_id?: boolean;
    offlabel?: boolean;
  };
  preservedFingerprint: string;
}

export interface CloudflareTurnstileTransport {
  listWidgets(accountId: string, token: string): Promise<CloudflareTurnstileWidgetSummary[]>;
  getWidgetSecret(accountId: string, siteKey: string, token: string): Promise<string>;
}

/**
 * Narrow Email Routing read-only observation client. Core retains
 * `email-routing.ts` planning and OpenTofu rendering/execution.
 */
export interface CloudflareEmailRoutingTransport {
  observeZoneRouting(params: {
    accountId: string;
    zoneId: string;
    token: string;
  }): Promise<{
    settings: { id: string; enabled: boolean; name?: string; status?: string };
    addresses: Array<{ id: string; email: string; verified?: string | null }>;
    rules: Array<{
      id: string;
      name?: string;
      enabled: boolean;
      actions: Array<{ type: 'drop' | 'forward' | 'worker'; value?: string[] }>;
      matchers: Array<{ type: 'all' | 'literal'; field?: 'to'; value?: string }>;
      priority?: number;
      tag?: string;
    }>;
    catchAll: {
      id: string;
      name?: string;
      enabled: boolean;
      actions: Array<{ type: 'drop' | 'forward' | 'worker'; value?: string[] }>;
      matchers: Array<{ type: 'all' | 'literal'; field?: 'to'; value?: string }>;
      priority?: number;
      tag?: string;
    };
  }>;
}

/**
 * Narrow Domain Redirects read-only observation client. Core retains
 * `domain-redirects.ts` planning and OpenTofu rendering/execution.
 */
export interface CloudflareDomainRedirectsTransport {
  observeZoneRedirects(params: {
    zoneId: string;
    token: string;
  }): Promise<{
    dnsRecords: Array<{
      id: string;
      zone_id: string;
      name: string;
      type: string;
      content: string;
      proxied: boolean;
      ttl: number;
    }>;
    ruleset: {
      id: string;
      name?: string;
      description?: string;
      rules: Array<Record<string, unknown>>;
    } | null;
  }>;
}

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

export interface CloudflareIntegrationHandler {
  /** Plugin or temporary built-in source name for ownership/diagnostics. */
  owner: string;
  /** Cross-process disk-liveness check (revokes execution immediately on removal). */
  isActive?: () => boolean;
  /** Authoritative Cloudflare OpenTofu pin validated against host-owned hashes. */
  providerPin?: EngineProviderRequirement;
  registrar?: (scopeHint?: string) => CloudflareRegistrarResolution | Promise<CloudflareRegistrarResolution>;
  dnsObservation?: CloudflareDnsObservationTransport;
  turnstile?: CloudflareTurnstileTransport;
  emailRouting?: CloudflareEmailRoutingTransport;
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
