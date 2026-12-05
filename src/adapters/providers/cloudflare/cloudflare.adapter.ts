import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  providerRegistry,
  type ProviderInspectionRequest,
} from '../../../domain/registry/provider.registry.js';
import type { IDnsProvider, DnsRecord } from '../../../domain/ports/dns.port.js';
import type {
  IEdgeMaintenanceAdapter,
  IEdgeTrafficAdapter,
  MaintenanceEdgeBinding,
  MaintenanceEdgeObservation,
  TrafficEdgeTarget,
  TrafficEdgeBinding,
} from '../../../domain/ports/maintenance.port.js';
import { normalizedTrafficOrigin } from '../../../domain/services/traffic-origin.js';
import { CLOUDFLARE_TOKEN_URLS } from '../../../domain/services/connection-guidance.js';
import type { Receipt } from '../../../domain/ports/provider.port.js';

const CLOUDFLARE_API_URL = 'https://api.cloudflare.com/client/v4';
const CLOUDFLARE_USER_TOKEN_URL = CLOUDFLARE_TOKEN_URLS.user;
const CLOUDFLARE_ACCOUNT_TOKEN_URL = CLOUDFLARE_TOKEN_URLS.account;
const CLOUDFLARE_DNS_PERMISSIONS = 'Zone > Zone > Read, Zone > Zone Settings > Read or Edit, and Zone > DNS > Edit/Write';
const CLOUDFLARE_REGISTRAR_PERMISSIONS = 'Registrar write permissions on the target account';
const CLOUDFLARE_PAGE_CAP = 1000;

function normalizedEdgeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, '');
}

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
  paused: boolean;
  type: string;
  name_servers: string[];
  account?: {
    id: string;
    name?: string;
  };
}

export interface CloudflareAccount {
  id: string;
  name?: string;
}

export interface CloudflareDnsRecord {
  id: string;
  zone_id: string;
  zone_name?: string;
  name: string;
  type: string;
  content: string;
  proxied: boolean;
  proxiable: boolean;
  ttl: number;
  priority?: number;
  created_on: string;
  modified_on: string;
}

export interface CreateDnsRecordInput {
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
  data?: Record<string, unknown>;
}

export interface UpdateDnsRecordInput {
  type?: string;
  name?: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
}

export interface CloudflareEmailRoutingAddress {
  id: string;
  email: string;
  created?: string;
  modified?: string;
  tag?: string;
  verified?: string | null;
}

export interface CloudflareEmailRoutingAction {
  type: 'drop' | 'forward' | 'worker';
  value?: string[];
}

export interface CloudflareEmailRoutingMatcher {
  type: 'all' | 'literal';
  field?: 'to';
  value?: string;
}

export interface CloudflareEmailRoutingRule {
  id: string;
  name?: string;
  enabled: boolean;
  actions: CloudflareEmailRoutingAction[];
  matchers: CloudflareEmailRoutingMatcher[];
  priority?: number;
  tag?: string;
}

export interface CloudflareEmailRoutingSettings {
  id: string;
  enabled: boolean;
  name: string;
  status?: 'ready' | 'unconfigured' | 'misconfigured' | 'misconfigured/locked' | 'unlocked' | string;
  created?: string;
  modified?: string;
  skip_wizard?: boolean;
  tag?: string;
}

export interface CloudflareEmailRoutingDnsRecord {
  type?: string;
  name?: string;
  content?: string;
  priority?: number;
  ttl?: number;
}

export interface CloudflareEmailRoutingDnsSettings {
  record?: CloudflareEmailRoutingDnsRecord[];
  errors?: Array<{ code?: string; missing?: CloudflareEmailRoutingDnsRecord }>;
}

export interface RegistrarPricing {
  currency: string;
  registration_cost: string;
  renewal_cost: string;
}

export interface RegistrarDomainCandidate {
  name: string;
  registrable: boolean;
  pricing?: RegistrarPricing;
  reason?: string;
  tier?: 'standard' | 'premium' | string;
}

export interface RegistrarWorkflowStatus {
  completed: boolean;
  created_at: string;
  updated_at: string;
  links: {
    self: string;
    resource?: string;
  };
  state: 'pending' | 'in_progress' | 'action_required' | 'blocked' | 'succeeded' | 'failed' | string;
  context?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
  };
}

export interface RegistrarRegistrantContact {
  email: string;
  phone: string;
  postal_info: {
    address: {
      city: string;
      country_code: string;
      postal_code: string;
      state: string;
      street: string;
    };
    name: string;
    organization?: string;
  };
  fax?: string;
}

export interface RegistrarRegistrationInput {
  domainName: string;
  autoRenew?: boolean;
  contacts?: {
    registrant?: RegistrarRegistrantContact;
  };
  privacyMode?: 'redaction' | 'off';
  years?: number;
}

interface CloudflareResponse<T> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: string[];
  result: T;
  result_info?: {
    page: number;
    per_page: number;
    total_count: number;
    total_pages: number;
  };
}

class CloudflareApiError extends Error {
  constructor(message: string, readonly status?: number, readonly providerCodes: number[] = []) {
    super(message);
    this.name = 'CloudflareApiError';
  }
}

export class RegistrarPurchaseRejected extends Error {
  constructor(readonly status: number) {
    super('Cloudflare rejected the registration request.');
  }
}

function isCloudflareNotFound(error: unknown): boolean {
  return error instanceof CloudflareApiError && error.status === 404;
}

// Credentials schema for self-registration
export const CloudflareCredentialsSchema = z.object({
  apiToken: z.string().min(1, 'API token is required'),
  accountId: z.string().min(1).optional(),
  registrarApiToken: z.string().min(1).optional(),
  apiTokenKind: z.enum(['user', 'account', 'unknown']).optional(),
});

export type CloudflareCredentials = z.infer<typeof CloudflareCredentialsSchema>;

function normalizeApiToken(token: string): string {
  let normalized = token.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"'))
    || (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized
    .replace(/^authorization:\s*bearer\s+/i, '')
    .replace(/^bearer\s+/i, '')
    .trim();
}

function tokenSetupHelp(kind: 'user' | 'account' | 'unknown', domain?: string): string {
  const scope = domain ? ` for ${domain}` : '';
  if (kind === 'account') {
    return [
      `Cloudflare rejected this Account API Token${scope}. Account tokens usually start with cfat_.`,
      `Create or review Account API Tokens in Cloudflare at Manage Account > Account API Tokens: ${CLOUDFLARE_ACCOUNT_TOKEN_URL}`,
      `For DNS automation, grant ${CLOUDFLARE_DNS_PERMISSIONS} for the target zone.`,
      'Account API Tokens also require accountId in the Hypervibe credentials.',
      `Cloudflare Registrar domain registration is not supported by Account API Tokens; use a User API Token from My Profile > API Tokens if Hypervibe needs to buy domains: ${CLOUDFLARE_USER_TOKEN_URL}`,
    ].join(' ');
  }
  if (kind === 'user') {
    return [
      `Cloudflare rejected this User API Token${scope}. User tokens usually start with cfut_.`,
      `Create a User API Token in Cloudflare at My Profile > API Tokens: ${CLOUDFLARE_USER_TOKEN_URL}`,
      `Use Create Token, start from the Edit zone DNS template, and grant ${CLOUDFLARE_DNS_PERMISSIONS} for the target zone.`,
      'Use the token secret itself as apiToken/CLOUDFLARE_API_TOKEN, not the token name, token id, or legacy Global API Key.',
    ].join(' ');
  }
  return [
    `Cloudflare rejected this API token${scope}.`,
    `For the simplest DNS/custom-domain/email automation setup, create a User API Token under My Profile > API Tokens: ${CLOUDFLARE_USER_TOKEN_URL}`,
    `Grant ${CLOUDFLARE_DNS_PERMISSIONS} for the target zone.`,
    `For durable account-owned automation that should not be tied to a user, create an Account API Token under Manage Account > Account API Tokens: ${CLOUDFLARE_ACCOUNT_TOKEN_URL} and pass accountId.`,
    'User API Tokens usually start with cfut_; Account API Tokens usually start with cfat_.',
    'Cloudflare Registrar/domain purchase requires a User API Token; Account API Tokens are not supported for Registrar.',
    'Do not use the legacy Global API Key.',
  ].join(' ');
}

export function cloudflareTokenKind(token: string): 'user' | 'account' | 'unknown' {
  const normalized = normalizeApiToken(token);
  if (normalized.startsWith('cfut_')) return 'user';
  if (normalized.startsWith('cfat_')) return 'account';
  return 'unknown';
}

function registrarTokenSetupHelp(domain?: string): string {
  const scope = domain ? ` for ${domain}` : '';
  return [
    `Cloudflare Registrar/domain purchase${scope} requires a Cloudflare User API Token, not an Account API Token.`,
    `Create the User API Token at My Profile > API Tokens: ${CLOUDFLARE_USER_TOKEN_URL}`,
    `Grant ${CLOUDFLARE_REGISTRAR_PERMISSIONS}.`,
    'For a single-token setup, store that User API Token as apiToken/CLOUDFLARE_API_TOKEN; it can handle DNS and Registrar when it has both permission sets.',
    'For a durable account-token setup, keep the Account API Token as apiToken/CLOUDFLARE_API_TOKEN and store the User API Token as registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN.',
    'New user tokens usually start with cfut_; new account tokens usually start with cfat_.',
  ].join(' ');
}

function combineWarnings(...warnings: Array<string | undefined>): string | undefined {
  return warnings.filter(Boolean).join(' ');
}

function normalizeDnsName(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/g, '');
}

function canonicalDnsName(value: string, zoneName?: string): string {
  const normalized = normalizeDnsName(value);
  const zone = zoneName ? normalizeDnsName(zoneName) : '';
  if (!zone || normalized === zone) return normalized;
  if (normalized === '@') return zone;
  return normalized.endsWith(`.${zone}`) ? normalized : `${normalized}.${zone}`;
}

function normalizeDnsContent(type: string, value: string): string {
  const normalizedType = type.trim().toUpperCase();
  const trimmed = value.trim();
  if (normalizedType === 'CNAME') {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/g, '')
      .replace(/\.+$/g, '')
      .toLowerCase();
  }
  return trimmed;
}

function isDuplicateDnsRecordError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already exists|identical record/i.test(message);
}

function escapeMaintenanceHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** A neutral, self-contained notice in the app's name; it loads nothing and refreshes itself. */
export function maintenancePageHtml(appName: string): string {
  const app = escapeMaintenanceHtml(appName);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><meta name="robots" content="noindex"><title>${app} · Scheduled maintenance</title>
<style>
:root{--bg:#f7f7f8;--fg:#18181b;--muted:#63636b;--card:#fff;--line:#e4e4e7;--dot:#d97706}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f11;--fg:#f4f4f5;--muted:#a1a1aa;--card:#18181b;--line:#27272a;--dot:#f59e0b}}
*{box-sizing:border-box}html,body{height:100%}body{margin:0;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;padding:24px}
main{width:100%;max-width:30rem;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:2.25rem 2rem;text-align:center}
.app{font-weight:700;font-size:1.05rem;letter-spacing:-.01em;margin:0 0 1.5rem;color:var(--fg)}
.status{display:inline-flex;align-items:center;gap:.5rem;font-size:.8rem;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:.2rem .7rem;margin-bottom:1rem}
.status i{width:.5rem;height:.5rem;border-radius:50%;background:var(--dot)}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 .6rem;letter-spacing:-.015em}p{margin:0;color:var(--muted)}
</style></head><body><main>
<p class="app">${app}</p>
<div class="status"><i></i>Scheduled maintenance</div>
<h1>We'll be back shortly</h1>
<p>${app} is briefly offline for planned maintenance. Your data is safe. This page refreshes on its own.</p>
</main></body></html>`;
}

export class CloudflareAdapter implements IDnsProvider, IEdgeMaintenanceAdapter, IEdgeTrafficAdapter {
  readonly name = 'cloudflare';
  private credentials: CloudflareCredentials | null = null;

  connect(credentials: unknown): void {
    this.credentials = credentials as CloudflareCredentials;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: Record<string, unknown>,
    token?: string
  ): Promise<CloudflareResponse<T>> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${normalizeApiToken(token ?? this.credentials.apiToken)}`,
      'Content-Type': 'application/json',
    };

    const options: RequestInit = {
      method,
      headers,
    };

    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      options.body = JSON.stringify(body);
    }

    // No request waits forever on a stalled connection.
    options.signal = AbortSignal.timeout(60_000);
    const response = await fetch(`${CLOUDFLARE_API_URL}${endpoint}`, options);
    const data = (await response.json()) as CloudflareResponse<T>;

    if (!response.ok || data.success !== true) {
      // Only the purchase response can establish that Cloudflare refused this attempt.
      if (method === 'POST' && /^\/accounts\/[^/]+\/registrar\/registrations$/.test(endpoint)
        && !response.redirected && [400, 401, 402, 403, 422].includes(response.status)
        && data.success === false && data.result === null && Array.isArray(data.errors)
        && data.errors.some(error => Number.isInteger(error?.code) && typeof error.message === 'string' && error.message.trim())) {
        throw new RegistrarPurchaseRejected(response.status);
      }
      const errorMsg = Array.isArray(data.errors)
        ? data.errors.map((error) => error.message).join(', ')
        : '';
      // Connecting proves the token can read DNS but cannot prove DNS Edit without
      // writing, so a refused DNS write most likely means that permission was dropped.
      const dnsEditHint = method !== 'GET' && /\/dns_records/.test(endpoint) && (response.status === 401 || response.status === 403)
        ? ` The Cloudflare token can likely read DNS but not edit it. Create a replacement from this pre-filled form (it includes Zone > DNS > Edit): ${CLOUDFLARE_TOKEN_URLS.user}. Then reconnect with hv_connections provider="cloudflare" action="connect" and plan again.`
        : '';
      throw new CloudflareApiError(
        `Cloudflare API error: ${errorMsg || `HTTP ${response.status}`}${dnsEditHint}`,
        response.status
      );
    }

    return data;
  }

  private async rawRequest(
    method: 'GET' | 'PUT' | 'DELETE',
    endpoint: string,
    options: { body?: string; contentType?: string } = {}
  ): Promise<Response> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const response = await fetch(`${CLOUDFLARE_API_URL}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${normalizeApiToken(this.credentials.apiToken)}`,
        ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
      },
      ...(options.body === undefined ? {} : { body: options.body }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => undefined) as { success?: boolean; errors?: { code: number }[] } | undefined;
      const codes = !response.redirected && failure?.success === false && Array.isArray(failure.errors) ? failure.errors.map(e => e.code) : [];
      throw new CloudflareApiError(`Cloudflare API error: HTTP ${response.status}`, response.status, codes);
    }
    return response;
  }

  /**
   * The Worker that answers for a paused app. Visitors see the app's own
   * name on a self-contained notice page; the marker header (derived from the
   * hostname only) lets Hypervibe verify the page without depending on its text.
   */
  private maintenanceScript(hostname: string, page?: { appName?: string }): { name: string; source: string; contentHash: string } {
    const normalized = normalizedEdgeHostname(hostname);
    const contentHash = createHash('sha256').update(`hypervibe-maintenance-v1:${normalized}`).digest('hex');
    const name = `hv-maintenance-${createHash('sha256').update(normalized).digest('hex').slice(0, 20)}`;
    const html = maintenancePageHtml(page?.appName?.trim() || normalized);
    const source = `const body=${JSON.stringify(html)};addEventListener("fetch",event=>event.respondWith(new Response(body,{status:503,headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Retry-After":"60","X-Hypervibe-Maintenance":"${contentHash}"}})));`;
    return { name, source, contentHash };
  }

  async observeMaintenanceEdge(
    hostname: string,
    binding?: MaintenanceEdgeBinding
  ): Promise<MaintenanceEdgeObservation> {
    hostname = normalizedEdgeHostname(hostname);
    try {
      const expected = this.maintenanceScript(hostname);
      const scope = await this.resolveZoneScope(hostname);
      const routes = await this.listPaginated<{ id: string; pattern: string; script?: string }>(
        `/zones/${scope.zoneId}/workers/routes`
      );
      const pattern = `${hostname.trim().replace(/\.$/, '').toLowerCase()}/*`;
      const matching = routes.filter((route) => route.pattern.toLowerCase() === pattern);
      const conflicting = routes.filter((route) => {
        const candidate = route.pattern.toLowerCase();
        return candidate.startsWith(`${hostname.toLowerCase()}/`)
          && candidate !== pattern
          && route.script !== expected.name;
      });
      if (conflicting.length > 0) {
        return { state: 'unknown', hostname, markerVerified: false, binding, reason: 'maintenance_edge_conflicting_route' };
      }
      if (!binding) {
        return matching.length === 0
          ? { state: 'inactive', hostname, markerVerified: false }
          : { state: 'unknown', hostname, markerVerified: false, reason: 'maintenance_edge_unbound_route' };
      }
      if (
        normalizedEdgeHostname(binding.hostname) !== hostname
        || binding.accountId !== scope.accountId
        || binding.zoneId !== scope.zoneId
        || binding.scriptName !== expected.name
        || binding.contentHash !== expected.contentHash
      ) {
        return { state: 'unknown', hostname, markerVerified: false, reason: 'maintenance_edge_binding_mismatch' };
      }
      const exact = matching.filter((route) => route.id === binding.routeId && route.script === binding.scriptName);
      if (exact.length !== 1) {
        return matching.length === 0
          ? { state: 'inactive', hostname, markerVerified: false, binding }
          : { state: 'unknown', hostname, markerVerified: false, binding, reason: 'maintenance_edge_route_mismatch' };
      }
      const marker = await fetch(`https://${hostname}/.well-known/hypervibe-maintenance?nonce=${Date.now()}`, {
        redirect: 'manual',
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(10_000),
      });
      const markerVerified = marker.status === 503
        && marker.headers.get('x-hypervibe-maintenance') === expected.contentHash;
      return markerVerified
        ? { state: 'active', hostname, markerVerified: true, binding }
        : { state: 'unknown', hostname, markerVerified: false, binding, reason: 'maintenance_edge_marker_unverified' };
    } catch (error) {
      // A DNS-only token cannot read Workers; say exactly which permissions to add.
      const denied = /authentication error|unauthorized|forbidden/i.test(error instanceof Error ? error.message : String(error));
      return { state: 'unknown', hostname, markerVerified: false, reason: denied
        ? `The Cloudflare token cannot manage Workers. Create a replacement from this pre-filled form (it includes Zone > Workers Routes > Edit and Account > Workers Scripts > Edit; narrow it to this zone and account before creating): ${CLOUDFLARE_TOKEN_URLS.user}. Then reconnect with hv_connections provider="cloudflare" action="connect" and plan again.`
        : 'maintenance_edge_observation_failed' };
    }
  }

  async ensureMaintenanceEdge(
    hostname: string,
    expectedContentHash: string,
    binding?: MaintenanceEdgeBinding,
    page?: { appName?: string }
  ): Promise<Receipt> {
    hostname = normalizedEdgeHostname(hostname);
    try {
      const expected = this.maintenanceScript(hostname, page);
      if (expected.contentHash !== expectedContentHash) {
        throw new Error('Reviewed maintenance content changed.');
      }
      if (binding) await this.verifyRetainedTrafficRoute(hostname, binding);
      const scope = await this.resolveZoneScope(hostname);
      const pattern = `${hostname.trim().replace(/\.$/, '').toLowerCase()}/*`;
      const routes = await this.listPaginated<{ id: string; pattern: string; script?: string }>(
        `/zones/${scope.zoneId}/workers/routes`
      );
      const matching = routes.filter((route) => route.pattern.toLowerCase() === pattern);
      const conflicting = routes.filter((route) => {
        const candidate = route.pattern.toLowerCase();
        return candidate.startsWith(`${hostname.toLowerCase()}/`)
          && candidate !== pattern
          && route.script !== expected.name;
      });
      if (matching.some((route) => route.script !== expected.name) || conflicting.length > 0) {
        throw new Error('The hostname already has a different Cloudflare Worker route.');
      }
      if (!binding && matching.length > 0) {
        throw new Error('A matching maintenance route exists without a durable Hypervibe binding.');
      }
      if (!binding) {
        // Workers are account-wide and this name is predictable. With no binding on record, a script
        // of this name is someone else's unless it is byte-for-byte the maintenance script.
        let existing: string | undefined;
        try {
          existing = await (await this.rawRequest('GET', `/accounts/${scope.accountId}/workers/scripts/${encodeURIComponent(expected.name)}`)).text();
        } catch (error) {
          if (!(error instanceof CloudflareApiError) || error.status !== 404) {
            if (error instanceof CloudflareApiError && error.status === 403) {
              throw new Error(`The Cloudflare access saved for ${hostname} is not allowed to read Workers in its account. The maintenance page and traffic forwarding need a token with Workers Scripts and Workers Routes edit permission; connect a new token for this domain, then retry. Nothing was written.`);
            }
            throw new Error(`Whether a Cloudflare Worker named ${expected.name} already exists could not be read. Nothing was written.`);
          }
        }
        if (existing !== undefined && !existing.includes(expected.source)) {
          throw new Error(`A Cloudflare Worker named ${expected.name} already exists in this account and is not Hypervibe's maintenance page. Nothing was written.`);
        }
      }
      await this.rawRequest(
        'PUT',
        `/accounts/${scope.accountId}/workers/scripts/${encodeURIComponent(expected.name)}`,
        { body: expected.source, contentType: 'application/javascript' }
      );
      let route = binding
        ? matching.find((candidate) => candidate.id === binding.routeId)
        : undefined;
      if (!route) {
        const created = await this.request<{ id: string; pattern: string; script: string }>(
          'POST',
          `/zones/${scope.zoneId}/workers/routes`,
          { pattern, script: expected.name }
        );
        route = created.result;
      }
      const nextBinding: MaintenanceEdgeBinding = {
        hostname,
        accountId: scope.accountId,
        zoneId: scope.zoneId,
        routeId: route.id,
        scriptName: expected.name,
        contentHash: expected.contentHash,
      };
      return {
        success: true,
        message: `Cloudflare maintenance edge configured for ${hostname}`,
        data: { binding: nextBinding, applied: 1, skipped: 0 },
      };
    } catch (error) {
      return {
        success: false,
        message: `Cloudflare maintenance edge was not configured for ${hostname}`,
        error: error instanceof Error ? error.message : 'Cloudflare maintenance edge failed',
      };
    }
  }

  async removeMaintenanceEdge(binding: MaintenanceEdgeBinding): Promise<Receipt> {
    try {
      const hostname = normalizedEdgeHostname(binding.hostname);
      const routes = await this.listPaginated<{ id: string; pattern: string; script?: string }>(
        `/zones/${binding.zoneId}/workers/routes`
      );
      const route = routes.find((candidate) => candidate.id === binding.routeId);
      if (route && (
        route.pattern.toLowerCase() !== `${hostname}/*`
        || route.script !== binding.scriptName
      )) {
        throw new Error('The bound Cloudflare route identity changed.');
      }
      if (route) {
        await this.request('DELETE', `/zones/${binding.zoneId}/workers/routes/${binding.routeId}`);
      }
      try {
        await this.request('DELETE', `/accounts/${binding.accountId}/workers/scripts/${encodeURIComponent(binding.scriptName)}`);
      } catch (error) {
        if (!(error instanceof CloudflareApiError) || error.status !== 404) throw error;
      }
      return {
        success: true,
        message: `Cloudflare maintenance edge removed from ${binding.hostname}`,
        data: { applied: route ? 1 : 0, skipped: route ? 0 : 1 },
      };
    } catch (error) {
      return {
        success: false,
        message: `Cloudflare maintenance edge was not removed from ${binding.hostname}`,
        error: error instanceof Error ? error.message : 'Cloudflare maintenance edge removal failed',
      };
    }
  }

  maintenanceContentHash(hostname: string): string {
    return this.maintenanceScript(hostname).contentHash;
  }

  private trafficScript(hostname: string, target: TrafficEdgeTarget): { name: string; source: string; contentHash: string; origin: string } {
    hostname = normalizedEdgeHostname(hostname);
    const origin = normalizedTrafficOrigin(hostname, target.origin);
    if (!target.targetFingerprint.trim()) throw new Error('Reviewed traffic target identity is missing.');
    const name = this.maintenanceScript(hostname).name;
    const contentHash = createHash('sha256').update(JSON.stringify({
      contract: 'hypervibe-traffic-v1', hostname, origin, targetFingerprint: target.targetFingerprint,
    })).digest('hex');
    // Workers Request/fetch contracts: rewrite URL and Host together; never
    // follow redirects carrying application credentials to another origin.
    // https://developers.cloudflare.com/workers/runtime-apis/request/
    const source = `addEventListener("fetch",event=>event.respondWith((async()=>{
const incoming=event.request;const url=new URL(incoming.url);
if(url.hostname.toLowerCase().replace(/[.]+$/,"")!==${JSON.stringify(hostname)})return new Response("Unavailable",{status:503});
if(url.pathname==="/.well-known/hypervibe-traffic")return new Response(null,{status:204,headers:{"Cache-Control":"no-store","X-Hypervibe-Traffic":${JSON.stringify(contentHash)}}});
const destination=new URL(${JSON.stringify(origin)});destination.pathname=url.pathname;destination.search=url.search;
const headers=new Headers(incoming.headers);headers.set("Host",destination.host);headers.set("X-Forwarded-Host",url.host);headers.set("X-Forwarded-Proto",url.protocol.slice(0,-1));headers.delete("Forwarded");
try{return await fetch(new Request(new Request(destination.toString(),incoming),{headers,redirect:"manual"}));}
catch{return new Response("Temporarily unavailable for maintenance\\n",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store","Retry-After":"30"}});}
})()));`;
    return { name, source, contentHash, origin };
  }

  private async verifyRetainedTrafficRoute(hostname: string, binding: MaintenanceEdgeBinding): Promise<void> {
    hostname = normalizedEdgeHostname(hostname);
    const scope = await this.resolveZoneScope(hostname);
    const expectedName = this.maintenanceScript(hostname).name;
    if (normalizedEdgeHostname(binding.hostname) !== hostname || binding.accountId !== scope.accountId
      || binding.zoneId !== scope.zoneId || binding.scriptName !== expectedName || !binding.routeId) {
      throw new Error('The retained maintenance route no longer matches the reviewed account, zone, hostname and script.');
    }
    const routes = await this.listPaginated<{ id: string; pattern: string; script?: string }>(`/zones/${scope.zoneId}/workers/routes`);
    const pattern = `${hostname.toLowerCase()}/*`;
    const matching = routes.filter(route => route.pattern.toLowerCase() === pattern);
    if (matching.length !== 1 || matching[0]?.id !== binding.routeId || matching[0]?.script !== binding.scriptName
      || routes.some(route => route.pattern.toLowerCase().startsWith(`${hostname.toLowerCase()}/`) && route.pattern.toLowerCase() !== pattern)) {
      throw new Error('The exact retained maintenance route is missing, changed or shadowed; no route will be created.');
    }
  }

  async ensureTrafficEdge(hostname: string, target: TrafficEdgeTarget, binding: MaintenanceEdgeBinding): Promise<Receipt> {
    hostname = normalizedEdgeHostname(hostname);
    try {
      const expected = this.trafficScript(hostname, target);
      const nextBinding = await this.prepareTrafficEdge(hostname, target, binding);
      if (binding.origin === nextBinding.origin && binding.targetFingerprint === nextBinding.targetFingerprint
        && binding.contentHash === nextBinding.contentHash) {
        const observation = await this.observeTrafficEdge(hostname, target, binding);
        if (observation.state === 'active' && observation.markerVerified) {
          return { success: true, message: `Traffic for ${hostname} already uses the reviewed target`, data: { binding: nextBinding, applied: 0, skipped: 1 } };
        }
      }
      await this.rawRequest('PUT', `/accounts/${binding.accountId}/workers/scripts/${encodeURIComponent(binding.scriptName)}`, {
        body: expected.source, contentType: 'application/javascript',
      });
      return { success: true, message: `Traffic for ${hostname} now uses the reviewed target`, data: { binding: nextBinding, applied: 1, skipped: 0 } };
    } catch (error) {
      return { success: false, message: `Traffic for ${hostname} was not switched`, error: error instanceof Error ? error.message : 'Traffic routing failed' };
    }
  }

  async verifyTrafficScript(binding: TrafficEdgeBinding): Promise<boolean> {
    try {
      const expected = this.trafficScript(binding.hostname, binding);
      await this.verifyRetainedTrafficRoute(binding.hostname, binding);
      if (binding.scriptName !== expected.name || binding.contentHash !== expected.contentHash) return false;
      const response = await this.rawRequest('GET', `/accounts/${binding.accountId}/workers/scripts/${encodeURIComponent(binding.scriptName)}`);
      return (await response.text()) === expected.source;
    } catch { return false; }
  }

  async inspectRetiredForwarder(binding: TrafficEdgeBinding): Promise<'owned' | 'absent'> {
    const expected = this.trafficScript(binding.hostname, binding);
    const zone = (await this.request<{ id: string; account: { id: string } }>('GET', '/zones/' + binding.zoneId)).result;
    if (zone.id !== binding.zoneId || zone.account?.id !== binding.accountId || expected.name !== binding.scriptName || expected.contentHash !== binding.contentHash) {
      throw new Error('The forwarding script or Cloudflare zone differs from the saved identity.');
    }
    const workers = '/accounts/' + binding.accountId + '/workers';
    const script = workers + '/scripts/' + encodeURIComponent(expected.name);
    let source: Response;
    try { source = await this.rawRequest('GET', script); }
    catch (error) { if (error instanceof CloudflareApiError && error.status === 404 && error.providerCodes.includes(10007)) return 'absent'; throw error; }
    if (await source.text() !== expected.source) throw new Error('The Worker source differs from the forwarding script Hypervibe installed.');
    const worker = (await this.request<{ name: string; id: string; references: Record<string, unknown> }>('GET', workers + '/workers/' + encodeURIComponent(expected.name))).result;
    const refs = worker?.references;
    if (!worker?.id || worker.name !== expected.name || !refs || ['workers', 'domains', 'dispatch_namespace_outbounds', 'durable_objects', 'queues'].some(k => !Array.isArray(refs[k]))
      || Object.values(refs).some(items => !Array.isArray(items) || items.length !== 0)) throw new Error('Cloudflare reports a caller for this Worker or an incomplete dependency inventory.');
    // Cloudflare lists all routes attached to this service here, including routes on other zones.
    const routes = await this.request<unknown[]>('GET', workers + '/services/' + encodeURIComponent(expected.name) + '/environments/production/routes');
    if (!Array.isArray(routes.result) || routes.result.length || (routes.result_info && routes.result_info.total_count !== 0)) {
      throw new Error('The forwarding script still has a Cloudflare route or its route inventory is incomplete.');
    }
    const settings = (await this.request<{ bindings: unknown[] }>('GET', script + '/settings')).result;
    const schedules = (await this.request<{ schedules: unknown[] }>('GET', script + '/schedules')).result;
    const subdomain = (await this.request<{ enabled: boolean; previews_enabled?: boolean }>('GET', script + '/subdomain')).result;
    if (!Array.isArray(settings?.bindings) || settings.bindings.length || !Array.isArray(schedules?.schedules) || schedules.schedules.length ||
      subdomain?.enabled !== false || subdomain.previews_enabled !== false) throw new Error('The forwarding Worker still has a hostname, schedule or binding, or Cloudflare could not confirm its settings.');
    return 'owned';
  }

  async deleteRetiredForwarder(binding: TrafficEdgeBinding): Promise<void> {
    if (await this.inspectRetiredForwarder(binding) === 'absent') return;
    // A non-forced delete lets Cloudflare reject dependencies added by other Workers.
    const script = '/accounts/' + binding.accountId + '/workers/scripts/' + encodeURIComponent(binding.scriptName);
    try { await this.rawRequest('DELETE', script + '?force=false'); } catch { /* reconcile a lost response */ }
    if (await this.inspectRetiredForwarder(binding) !== 'absent') throw new Error('Cloudflare did not confirm deletion of the reviewed script. Its direct Google hostname is still in service.');
  }

  async withdrawTrafficRoute(binding: TrafficEdgeBinding): Promise<Receipt> {
    try {
      const hostname = normalizedEdgeHostname(binding.hostname);
      const expected = this.trafficScript(hostname, binding);
      if (binding.scriptName !== expected.name || binding.contentHash !== expected.contentHash) throw new Error('The retained forwarding identity changed.');
      // Confirm the exact saved zone belongs to the original account before using its route ID.
      const zone = await this.request<{ id: string; account: { id: string } }>('GET', `/zones/${binding.zoneId}`);
      if (zone.result.id !== binding.zoneId || zone.result.account?.id !== binding.accountId) throw new Error('The retained Cloudflare zone changed.');
      const routes = await this.listPaginated<{ id: string; pattern: string; script?: string }>(`/zones/${binding.zoneId}/workers/routes`);
      const matching = routes.find(route => route.id === binding.routeId);
      if (matching) {
        await this.verifyRetainedTrafficRoute(hostname, binding);
        await this.request('DELETE', `/zones/${binding.zoneId}/workers/routes/${binding.routeId}`);
      }
      const after = await this.listPaginated<{ id: string; pattern: string }>(`/zones/${binding.zoneId}/workers/routes`);
      if (after.some(route => route.id === binding.routeId || route.pattern.toLowerCase() === hostname + '/*')) throw new Error('The reviewed route is still present or was replaced.');
      return { success: true, message: 'The retained Cloudflare Worker route is absent.' };
    } catch {
      return { success: false, message: 'The exact Cloudflare Worker route could not be verified as withdrawn. Plan again to observe its current identity.' };
    }
  }

  async prepareTrafficEdge(hostname: string, target: TrafficEdgeTarget, binding: MaintenanceEdgeBinding): Promise<TrafficEdgeBinding> {
    hostname = normalizedEdgeHostname(hostname);
    const expected = this.trafficScript(hostname, target);
    await this.verifyRetainedTrafficRoute(hostname, binding);
    return { ...binding, hostname, origin: expected.origin, targetFingerprint: target.targetFingerprint, contentHash: expected.contentHash };
  }

  async observeTrafficEdge(hostname: string, target: TrafficEdgeTarget, binding: MaintenanceEdgeBinding): Promise<MaintenanceEdgeObservation> {
    hostname = normalizedEdgeHostname(hostname);
    try {
      const expected = this.trafficScript(hostname, target);
      await this.verifyRetainedTrafficRoute(hostname, binding);
      if (binding.origin !== expected.origin || binding.targetFingerprint !== target.targetFingerprint || binding.contentHash !== expected.contentHash) {
        return { state: 'unknown', hostname, markerVerified: false, binding, reason: 'traffic_edge_target_changed' };
      }
      const marker = await fetch(`https://${hostname}/.well-known/hypervibe-traffic?nonce=${Date.now()}`, {
        redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10_000),
      });
      const markerVerified = marker.status === 204 && marker.headers.get('x-hypervibe-traffic') === expected.contentHash;
      return { state: markerVerified ? 'active' : 'unknown', hostname, markerVerified, binding,
        ...(markerVerified ? {} : { reason: 'traffic_edge_marker_unverified' }) };
    } catch {
      return { state: 'unknown', hostname, markerVerified: false, binding, reason: 'traffic_edge_observation_failed' };
    }
  }

  private async listPaginated<T>(
    endpoint: string,
    description = 'Cloudflare resource'
  ): Promise<T[]> {
    const items: T[] = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`${description} pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const separator = endpoint.includes('?') ? '&' : '?';
      const response = await this.request<T[]>('GET', `${endpoint}${separator}page=${page}&per_page=100`);
      if (!Array.isArray(response.result)) {
        throw new Error(`${description} observation returned an invalid list.`);
      }
      items.push(...response.result);
      hasMore = this.hasNextPage(response, page, 100, description);
      page += 1;
    }
    return items;
  }

  private hasNextPage<T>(
    response: CloudflareResponse<T[]>,
    expectedPage: number,
    requestedPageSize: number,
    description: string
  ): boolean {
    const info = response.result_info;
    if (!info) {
      if (response.result.length >= requestedPageSize) {
        throw new Error(
          `${description} observation returned a full page without pagination metadata.`
        );
      }
      return false;
    }
    if (
      !Number.isInteger(info.page)
      || info.page !== expectedPage
      || !Number.isInteger(info.per_page)
      || info.per_page <= 0
      || !Number.isInteger(info.total_count)
      || info.total_count < 0
      || !Number.isInteger(info.total_pages)
      || info.total_pages < 0
      || (info.total_pages < expectedPage
        && !(expectedPage === 1 && info.total_pages === 0 && response.result.length === 0))
    ) {
      throw new Error(`${description} observation returned invalid pagination metadata.`);
    }
    return expectedPage < info.total_pages;
  }

  private registrarToken(domain?: string): string {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }
    const explicit = this.credentials.registrarApiToken?.trim();
    const fallback = this.credentials.apiToken;
    const token = explicit || fallback;
    const kind = explicit ? cloudflareTokenKind(token) : (this.credentials.apiTokenKind ?? cloudflareTokenKind(token));
    if (kind === 'account') {
      const credentialName = explicit ? 'registrarApiToken' : 'apiToken';
      throw new Error(`${registrarTokenSetupHelp(domain)} The configured ${credentialName} is an Account API Token, which Cloudflare does not support for Registrar.`);
    }
    return token;
  }

  private async verifyUserToken(token: string): Promise<void> {
    await this.request<{ id: string }>('GET', '/user/tokens/verify', undefined, token);
  }

  private async verifyToken(domain?: string): Promise<{ success: true; kind: 'user' | 'account' | 'unknown'; warning?: string } | { success: false; error: string }> {
    if (!this.credentials) {
      return { success: false, error: 'Not connected. Call connect() first.' };
    }
    const kind = cloudflareTokenKind(this.credentials.apiToken);

    if (kind === 'account') {
      const accountId = this.credentials.accountId?.trim();
      if (!accountId) {
        return {
          success: false,
          error: `${tokenSetupHelp('account', domain)} Add CLOUDFLARE_ACCOUNT_ID and connect with credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID"}.`,
        };
      }
      try {
        await this.request<{ id: string; status?: string }>('GET', `/accounts/${accountId}/tokens/verify`);
        return {
          success: true,
          kind,
          warning: this.credentials.registrarApiToken
            ? 'Cloudflare Account API Token verified for DNS/custom-domain/email automation.'
            : 'Cloudflare Account API Token verified for DNS/custom-domain/email automation. Cloudflare Registrar domain registration is not supported by Account API Tokens; add registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN if Hypervibe needs to buy domains.',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, error: `${tokenSetupHelp('account', domain)} Cloudflare response: ${msg}` };
      }
    }

    try {
      await this.verifyUserToken(this.credentials.apiToken);
      return { success: true, kind };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (this.credentials.accountId?.trim()) {
        try {
          await this.request<{ id: string; status?: string }>('GET', `/accounts/${this.credentials.accountId.trim()}/tokens/verify`);
          return {
            success: true,
            kind: 'account',
            warning: this.credentials.registrarApiToken
              ? 'Cloudflare Account API Token verified for DNS/custom-domain/email automation.'
              : 'Cloudflare Account API Token verified for DNS/custom-domain/email automation. Cloudflare Registrar domain registration is not supported by Account API Tokens; add registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN if Hypervibe needs to buy domains.',
          };
        } catch {
          // Keep the user-token verification error below; it is usually clearer.
        }
      }
      // Global API Keys return 401 on /user/tokens/verify since that endpoint only works with API Tokens
      if (msg.includes('Authentication') || msg.includes('401') || msg.includes('Invalid access token') || msg.includes('Invalid API Token')) {
        return {
          success: false,
          error: `${tokenSetupHelp(kind, domain)} Cloudflare response: ${msg}`,
        };
      }
      return { success: false, error: msg };
    }
  }

  private async verifyRegistrarToken(domain?: string): Promise<string | undefined> {
    if (!this.credentials?.registrarApiToken) return undefined;
    const token = this.credentials.registrarApiToken;
    const kind = cloudflareTokenKind(token);
    if (kind === 'account') {
      return `${registrarTokenSetupHelp(domain)} The configured registrarApiToken is an Account API Token.`;
    }
    try {
      await this.verifyUserToken(token);
      return undefined;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return `${registrarTokenSetupHelp(domain)} Cloudflare response: ${msg}`;
    }
  }

  async verify(domain?: string): Promise<{ success: boolean; error?: string; zones?: string[]; warning?: string; tokenKind?: 'user' | 'account' | 'unknown' }> {
    const verified = await this.verifyToken(domain);
    if (!verified.success) {
      return verified;
    }
    const registrarError = await this.verifyRegistrarToken(domain);
    if (registrarError) {
      return { success: false, error: registrarError };
    }

    if (domain) {
      try {
        const zone = await this.findZoneByName(domain);
        if (zone) {
          return {
            success: true,
            zones: [zone.name],
            tokenKind: verified.kind,
            ...(verified.warning ? { warning: verified.warning } : {}),
          };
        }

        const zones = await this.listZones();
        const zoneNames = zones.map(z => z.name);
        return {
          success: true,
          zones: zoneNames,
          tokenKind: verified.kind,
          warning: combineWarnings(
            verified.warning,
            `Token is valid, but Hypervibe could not find a Cloudflare zone for "${domain}". If the zone already exists, make sure the token includes ${CLOUDFLARE_DNS_PERMISSIONS} for that zone. If Hypervibe will register the domain first, this is expected until Cloudflare creates the zone.`
          ),
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          success: true,
          tokenKind: verified.kind,
          warning: combineWarnings(
            verified.warning,
            `Token is valid, but Hypervibe could not confirm Cloudflare zone access for "${domain}" (${msg}). DNS automation needs zone visibility or an existing zone-scoped token with DNS permissions; domain registration may still be possible with account/registrar permissions.`
          ),
        };
      }
    }

    return { success: true, tokenKind: verified.kind, ...(verified.warning ? { warning: verified.warning } : {}) };
  }

  async listZones(): Promise<CloudflareZone[]> {
    const zones: CloudflareZone[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`Cloudflare zone pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const response = await this.request<CloudflareZone[]>('GET', `/zones?page=${page}&per_page=50`);
      if (!Array.isArray(response.result)) {
        throw new Error('Cloudflare zone observation returned an invalid list.');
      }
      zones.push(...response.result);
      hasMore = this.hasNextPage(response, page, 50, 'Cloudflare zone');
      page += 1;
    }

    return zones;
  }

  async listAccounts(): Promise<CloudflareAccount[]> {
    const accounts: CloudflareAccount[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`Cloudflare account pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const response = await this.request<CloudflareAccount[]>('GET', `/accounts?page=${page}&per_page=50`);
      if (!Array.isArray(response.result)) {
        throw new Error('Cloudflare account observation returned an invalid list.');
      }
      accounts.push(...response.result);
      hasMore = this.hasNextPage(response, page, 50, 'Cloudflare account');
      page += 1;
    }

    return accounts;
  }

  async resolveAccountId(accountId?: string): Promise<string> {
    const explicit = accountId?.trim() || this.credentials?.accountId?.trim();
    if (explicit) {
      return explicit;
    }

    const accounts = await this.listAccounts();
    if (accounts.length === 1) {
      return accounts[0].id;
    }
    if (accounts.length === 0) {
      throw new Error('No Cloudflare accounts are visible to this API token.');
    }
    throw new Error(`Multiple Cloudflare accounts are visible (${accounts.map((account) => account.name ?? account.id).join(', ')}). Pass accountId or store it in the Cloudflare connection credentials.`);
  }

  async findZoneByName(domain: string): Promise<CloudflareZone | null> {
    const zones = await this.listPaginated<CloudflareZone>(
      `/zones?name=${encodeURIComponent(domain)}`,
      'Cloudflare zone'
    );
    if (zones.length > 1) {
      throw new Error(`Multiple Cloudflare zones match ${domain}; use a zone-scoped connection so Hypervibe can resolve one durable zone identity.`);
    }
    return zones[0] ?? null;
  }

  async resolveZoneScope(hostname: string): Promise<{ zoneId: string; accountId: string }> {
    const labels = hostname.trim().replace(/\.$/, '').toLowerCase().split('.');
    for (let index = 0; index <= labels.length - 2; index++) {
      const zone = await this.findZoneByName(labels.slice(index).join('.'));
      if (!zone) continue;
      return {
        zoneId: zone.id,
        accountId: zone.account?.id ?? await this.resolveAccountId(),
      };
    }
    throw new Error(`Cloudflare zone not found for hostname ${hostname}.`);
  }

  async searchRegistrarDomains(params: {
    accountId: string;
    query: string;
    extensions?: string[];
    limit?: number;
  }): Promise<RegistrarDomainCandidate[]> {
    const search = new URLSearchParams();
    search.set('q', params.query);
    if (params.limit !== undefined) {
      search.set('limit', String(params.limit));
    }
    for (const extension of params.extensions ?? []) {
      search.append('extensions', extension.replace(/^\./, ''));
    }

    const response = await this.request<{ domains: RegistrarDomainCandidate[] }>(
      'GET',
      `/accounts/${params.accountId}/registrar/domain-search?${search.toString()}`,
      undefined,
      this.registrarToken(params.query)
    );
    return response.result.domains;
  }

  async checkRegistrarDomains(accountId: string, domains: string[]): Promise<RegistrarDomainCandidate[]> {
    const registrarToken = this.registrarToken(domains[0]);
    const response = await this.request<{ domains: RegistrarDomainCandidate[] }>(
      'POST',
      `/accounts/${accountId}/registrar/domain-check`,
      { domains },
      registrarToken
    );
    return response.result.domains;
  }

  async createRegistrarRegistration(
    accountId: string,
    input: RegistrarRegistrationInput
  ): Promise<RegistrarWorkflowStatus> {
    const body: Record<string, unknown> = {
      domain_name: input.domainName,
    };
    if (input.autoRenew !== undefined) {
      body.auto_renew = input.autoRenew;
    }
    if (input.contacts) {
      body.contacts = input.contacts;
    }
    if (input.privacyMode) {
      body.privacy_mode = input.privacyMode;
    }
    if (input.years !== undefined) {
      body.years = input.years;
    }

    const response = await this.request<RegistrarWorkflowStatus>(
      'POST',
      `/accounts/${accountId}/registrar/registrations`,
      body,
      this.registrarToken(input.domainName)
    );
    return response.result;
  }

  async getRegistrarRegistrationStatus(accountId: string, domainName: string): Promise<RegistrarWorkflowStatus> {
    const response = await this.request<RegistrarWorkflowStatus>(
      'GET',
      `/accounts/${accountId}/registrar/registrations/${encodeURIComponent(domainName)}/registration-status`,
      undefined,
      this.registrarToken(domainName)
    );
    return response.result;
  }

  async hasActiveRegistrarRegistration(accountId: string, domainName: string): Promise<boolean> {
    const response = await this.request<unknown>('GET',
      `/accounts/${accountId}/registrar/registrations/${encodeURIComponent(domainName)}`,
      undefined, this.registrarToken(domainName));
    const active = z.object({ domain_name: z.string(), status: z.literal('active'),
      created_at: z.iso.datetime({ offset: true }), expires_at: z.iso.datetime({ offset: true }) }).safeParse(response.result);
    return active.success && active.data.domain_name.toLowerCase() === domainName
      && Date.parse(active.data.created_at) <= Date.now() && Date.parse(active.data.expires_at) > Date.now();
  }

  async getEmailRoutingSettings(zoneId: string): Promise<CloudflareEmailRoutingSettings> {
    const response = await this.request<CloudflareEmailRoutingSettings>('GET', `/zones/${zoneId}/email/routing`);
    return response.result;
  }

  async getEmailRoutingDnsSettings(zoneId: string): Promise<CloudflareEmailRoutingDnsSettings> {
    const response = await this.request<CloudflareEmailRoutingDnsSettings>('GET', `/zones/${zoneId}/email/routing/dns`);
    return response.result;
  }

  async enableEmailRoutingDns(zoneId: string): Promise<CloudflareEmailRoutingDnsSettings> {
    const response = await this.request<CloudflareEmailRoutingDnsSettings>('POST', `/zones/${zoneId}/email/routing/dns`);
    return response.result;
  }

  async listEmailRoutingAddresses(accountId: string): Promise<CloudflareEmailRoutingAddress[]> {
    const addresses: CloudflareEmailRoutingAddress[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`Cloudflare email-address pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const response = await this.request<CloudflareEmailRoutingAddress[]>(
        'GET',
        `/accounts/${accountId}/email/routing/addresses?page=${page}&per_page=100`
      );
      if (!Array.isArray(response.result)) {
        throw new Error('Cloudflare email-address observation returned an invalid list.');
      }
      addresses.push(...response.result);
      hasMore = this.hasNextPage(
        response,
        page,
        100,
        'Cloudflare email-address'
      );
      page += 1;
    }

    return addresses;
  }

  async createEmailRoutingAddress(accountId: string, email: string): Promise<CloudflareEmailRoutingAddress> {
    const response = await this.request<CloudflareEmailRoutingAddress>(
      'POST',
      `/accounts/${accountId}/email/routing/addresses`,
      { email }
    );
    return response.result;
  }

  async deleteEmailRoutingAddress(accountId: string, addressId: string): Promise<{ id: string }> {
    const response = await this.request<{ id: string }>(
      'DELETE',
      `/accounts/${accountId}/email/routing/addresses/${addressId}`
    );
    return response.result;
  }

  async listEmailRoutingRules(zoneId: string): Promise<CloudflareEmailRoutingRule[]> {
    const rules: CloudflareEmailRoutingRule[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`Cloudflare email-rule pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const response = await this.request<CloudflareEmailRoutingRule[]>(
        'GET',
        `/zones/${zoneId}/email/routing/rules?page=${page}&per_page=100`
      );
      if (!Array.isArray(response.result)) {
        throw new Error('Cloudflare email-rule observation returned an invalid list.');
      }
      rules.push(...response.result);
      hasMore = this.hasNextPage(response, page, 100, 'Cloudflare email-rule');
      page += 1;
    }

    return rules;
  }

  async createEmailRoutingRule(
    zoneId: string,
    rule: {
      name?: string;
      enabled?: boolean;
      actions: CloudflareEmailRoutingAction[];
      matchers: CloudflareEmailRoutingMatcher[];
      priority?: number;
    }
  ): Promise<CloudflareEmailRoutingRule> {
    const response = await this.request<CloudflareEmailRoutingRule>(
      'POST',
      `/zones/${zoneId}/email/routing/rules`,
      rule as Record<string, unknown>
    );
    return response.result;
  }

  async updateEmailRoutingRule(
    zoneId: string,
    ruleId: string,
    rule: {
      name?: string;
      enabled?: boolean;
      actions: CloudflareEmailRoutingAction[];
      matchers: CloudflareEmailRoutingMatcher[];
      priority?: number;
    }
  ): Promise<CloudflareEmailRoutingRule> {
    const response = await this.request<CloudflareEmailRoutingRule>(
      'PUT',
      `/zones/${zoneId}/email/routing/rules/${ruleId}`,
      rule as Record<string, unknown>
    );
    return response.result;
  }

  async deleteEmailRoutingRule(zoneId: string, ruleId: string): Promise<{ id: string }> {
    const response = await this.request<{ id: string }>(
      'DELETE',
      `/zones/${zoneId}/email/routing/rules/${ruleId}`
    );
    return response.result;
  }

  async getEmailRoutingCatchAll(zoneId: string): Promise<CloudflareEmailRoutingRule> {
    const response = await this.request<CloudflareEmailRoutingRule>(
      'GET',
      `/zones/${zoneId}/email/routing/rules/catch_all`
    );
    return response.result;
  }

  async updateEmailRoutingCatchAll(
    zoneId: string,
    rule: {
      name?: string;
      enabled: boolean;
      actions: CloudflareEmailRoutingAction[];
      matchers: Array<{ type: 'all' }>;
    }
  ): Promise<CloudflareEmailRoutingRule> {
    const response = await this.request<CloudflareEmailRoutingRule>(
      'PUT',
      `/zones/${zoneId}/email/routing/rules/catch_all`,
      rule as Record<string, unknown>
    );
    return response.result;
  }

  async listDnsRecords(zoneId: string, type?: string): Promise<CloudflareDnsRecord[]> {
    const records: CloudflareDnsRecord[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > CLOUDFLARE_PAGE_CAP) {
        throw new Error(`Cloudflare DNS-record pagination exceeded ${CLOUDFLARE_PAGE_CAP} pages.`);
      }
      const typeParam = type ? `&type=${encodeURIComponent(type)}` : '';
      const response = await this.request<CloudflareDnsRecord[]>(
        'GET',
        `/zones/${zoneId}/dns_records?page=${page}&per_page=100${typeParam}`
      );
      if (!Array.isArray(response.result)) {
        throw new Error('Cloudflare DNS-record observation returned an invalid list.');
      }
      records.push(...response.result);
      hasMore = this.hasNextPage(response, page, 100, 'Cloudflare DNS-record');
      page += 1;
    }

    return records;
  }

  async createDnsRecord(zoneId: string, record: CreateDnsRecordInput): Promise<CloudflareDnsRecord> {
    const body: Record<string, unknown> = {
      type: record.type,
      name: record.name,
      content: record.content,
      ttl: record.ttl ?? 1, // 1 = automatic
      proxied: record.proxied ?? false,
    };

    if (record.priority !== undefined) {
      body.priority = record.priority;
    }

    if (record.data) {
      body.data = record.data;
    }

    const response = await this.request<CloudflareDnsRecord>('POST', `/zones/${zoneId}/dns_records`, body);
    return response.result;
  }

  async updateDnsRecord(zoneId: string, recordId: string, updates: UpdateDnsRecordInput): Promise<CloudflareDnsRecord> {
    const response = await this.request<CloudflareDnsRecord>(
      'PATCH',
      `/zones/${zoneId}/dns_records/${recordId}`,
      updates as Record<string, unknown>
    );
    return response.result;
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<{ id: string }> {
    let deleted = { id: recordId };
    try {
      const response = await this.request<{ id: string }>('DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
      deleted = response.result;
    } catch (error) {
      if (!isCloudflareNotFound(error)) throw error;
    }
    if ((await this.listDnsRecords(zoneId)).some((record) => record.id === recordId)) {
      throw new Error(`Cloudflare DNS record ${recordId} still exists after deletion.`);
    }
    return deleted;
  }

  private dnsRecordMatchesName(
    record: CloudflareDnsRecord,
    desiredName: string,
    fallbackZoneName?: string
  ): boolean {
    const zoneName = record.zone_name || fallbackZoneName;
    return canonicalDnsName(record.name, zoneName) === canonicalDnsName(desiredName, zoneName);
  }

  private async findDnsRecordByName(
    zoneId: string,
    records: CloudflareDnsRecord[],
    desiredName: string
  ): Promise<CloudflareDnsRecord | undefined> {
    const knownZoneName = records.find((record) => record.zone_name)?.zone_name;
    const zoneName = records.some((record) => !record.zone_name)
      ? knownZoneName ?? (
          await this.request<CloudflareZone>('GET', `/zones/${encodeURIComponent(zoneId)}`)
        ).result.name
      : undefined;
    const matches = records.filter((record) => this.dnsRecordMatchesName(record, desiredName, zoneName));
    if (matches.length > 1) {
      throw new Error(`Multiple Cloudflare ${matches[0]!.type} records match ${desiredName}; resolve duplicate DNS identities before applying.`);
    }
    return matches[0];
  }

  private dnsRecordNeedsUpdate(
    record: CloudflareDnsRecord,
    type: string,
    content: string,
    options?: { ttl?: number; proxied?: boolean; priority?: number }
  ): boolean {
    if (normalizeDnsContent(type, record.content) !== normalizeDnsContent(type, content)) {
      return true;
    }
    if (options?.ttl !== undefined && record.ttl !== options.ttl) {
      return true;
    }
    if (options?.proxied !== undefined && record.proxied !== options.proxied) {
      return true;
    }
    if (options?.priority !== undefined && record.priority !== options.priority) {
      return true;
    }
    return false;
  }

  private async finishDnsRecordUpsert(
    zoneId: string,
    existing: CloudflareDnsRecord,
    type: string,
    content: string,
    options?: { ttl?: number; proxied?: boolean; priority?: number }
  ): Promise<{ record: CloudflareDnsRecord; action: 'updated' }> {
    if (!this.dnsRecordNeedsUpdate(existing, type, content, options)) {
      return { record: existing, action: 'updated' };
    }

    const updated = await this.updateDnsRecord(zoneId, existing.id, {
      content,
      ttl: options?.ttl,
      proxied: options?.proxied,
      priority: options?.priority,
    });
    return { record: updated, action: 'updated' };
  }

  async upsertDnsRecord(
    zoneId: string,
    name: string,
    type: string,
    content: string,
    options?: { ttl?: number; proxied?: boolean; priority?: number }
  ): Promise<{ record: CloudflareDnsRecord; action: 'created' | 'updated' }> {
    // Find existing record by name and type
    const records = await this.listDnsRecords(zoneId, type);
    const existing = await this.findDnsRecordByName(zoneId, records, name);

    if (existing) {
      return this.finishDnsRecordUpsert(zoneId, existing, type, content, options);
    }

    try {
      const created = await this.createDnsRecord(zoneId, {
        type,
        name,
        content,
        ttl: options?.ttl,
        proxied: options?.proxied,
        priority: options?.priority,
      });
      return { record: created, action: 'created' };
    } catch (error) {
      if (!isDuplicateDnsRecordError(error)) {
        throw error;
      }

      const refreshed = await this.listDnsRecords(zoneId, type);
      const recovered = await this.findDnsRecordByName(zoneId, refreshed, name);
      if (!recovered) {
        throw error;
      }
      return this.finishDnsRecordUpsert(zoneId, recovered, type, content, options);
    }
  }

  /**
   * Ensure a set of DNS records exist for a name+type combination.
   * Creates missing records, deletes extra records, leaves matching records unchanged.
   * Useful for multi-value records such as apex A records.
   */
  async ensureRecords(
    zoneId: string,
    name: string,
    type: string,
    contents: string[],
    options?: { ttl?: number; proxied?: boolean; pruneExtras?: boolean }
  ): Promise<{
    created: string[];
    deleted: string[];
    unchanged: string[];
    records: CloudflareDnsRecord[];
  }> {
    // Get existing records for this name+type
    const allRecords = await this.listDnsRecords(zoneId, type);
    const existingRecords = allRecords.filter(
      (r) => r.name === name || r.name === `${name}.${r.zone_name}`
    );

    const existingContents = new Set(existingRecords.map((r) => r.content));
    const desiredContents = new Set(contents);

    const created: string[] = [];
    const deleted: string[] = [];
    const unchanged: string[] = [];

    // Create missing records
    for (const content of contents) {
      if (!existingContents.has(content)) {
        try {
          await this.createDnsRecord(zoneId, {
            type,
            name,
            content,
            ttl: options?.ttl,
            proxied: options?.proxied,
          });
          created.push(content);
        } catch (error) {
          // Handle race condition where record was created between list and create
          if (error instanceof Error && error.message.includes('already exists')) {
            unchanged.push(content);
          } else {
            throw error;
          }
        }
      } else {
        unchanged.push(content);
      }
    }

    // Delete extras only when the caller explicitly owns the complete set.
    if (options?.pruneExtras !== false) {
      for (const record of existingRecords) {
        if (!desiredContents.has(record.content)) {
          await this.deleteDnsRecord(zoneId, record.id);
          deleted.push(record.content);
        }
      }
    }

    const refreshed = (await this.listDnsRecords(zoneId, type)).filter(
      (record) => record.name === name || record.name === `${name}.${record.zone_name}`
    );
    const records: CloudflareDnsRecord[] = [];
    for (const content of desiredContents) {
      const matches = refreshed.filter((record) => record.content === content);
      if (matches.length !== 1) {
        throw new Error(`Cloudflare returned ${matches.length} ${type} records for ${name} with desired value ${content}; refusing an ambiguous record-set binding.`);
      }
      const current = matches[0]!;
      const reconciled = this.dnsRecordNeedsUpdate(current, type, content, options)
        ? await this.updateDnsRecord(zoneId, current.id, {
            content,
            ttl: options?.ttl,
            proxied: options?.proxied,
          })
        : current;
      records.push(reconciled);
    }

    return { created, deleted, unchanged, records };
  }

  // IDnsProvider interface methods (wrapping Cloudflare-specific methods)

  async listRecords(zoneId: string, type?: string): Promise<DnsRecord[]> {
    const records = await this.listDnsRecords(zoneId, type);
    return records.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      content: r.content,
      ttl: r.ttl,
      proxied: r.proxied,
      priority: r.priority,
    }));
  }

  async createRecord(zoneId: string, record: Omit<DnsRecord, 'id'>): Promise<DnsRecord> {
    const created = await this.createDnsRecord(zoneId, record);
    return {
      id: created.id,
      name: created.name,
      type: created.type,
      content: created.content,
      ttl: created.ttl,
      proxied: created.proxied,
      priority: created.priority,
    };
  }

  async updateRecord(zoneId: string, recordId: string, updates: Partial<DnsRecord>): Promise<DnsRecord> {
    const updated = await this.updateDnsRecord(zoneId, recordId, updates);
    return {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      content: updated.content,
      ttl: updated.ttl,
      proxied: updated.proxied,
      priority: updated.priority,
    };
  }

  async deleteRecord(zoneId: string, recordId: string): Promise<void> {
    await this.deleteDnsRecord(zoneId, recordId);
  }

  async upsertRecord(
    zoneId: string,
    name: string,
    type: string,
    content: string,
    options?: Partial<DnsRecord>
  ): Promise<{ record: DnsRecord; action: 'created' | 'updated' }> {
    const result = await this.upsertDnsRecord(zoneId, name, type, content, options);
    return {
      record: {
        id: result.record.id,
        name: result.record.name,
        type: result.record.type,
        content: result.record.content,
        ttl: result.record.ttl,
        proxied: result.record.proxied,
        priority: result.record.priority,
      },
      action: result.action,
    };
  }
}

async function inspectCloudflareResources(
  adapter: CloudflareAdapter,
  request: ProviderInspectionRequest
): Promise<Record<string, unknown>> {
  const resource = request.resource ?? 'zone';
  if (resource === 'account') {
    const accounts = await adapter.listAccounts();
    const truncated = accounts.length > request.limit;
    return {
      observation: accounts.length > 0 ? 'present' : 'absent',
      resource,
      accounts: accounts.slice(0, request.limit),
      truncated,
      partial: truncated,
    };
  }

  const zoneName = request.scope?.trim() || (resource === 'zone' ? request.name?.trim() : undefined);
  if (resource === 'zone' && !request.id && !zoneName) {
    const zones = await adapter.listZones();
    return {
      observation: zones.length > 0 ? 'present' : 'absent',
      resource,
      zones: zones.slice(0, request.limit),
      truncated: zones.length > request.limit,
      partial: zones.length > request.limit,
    };
  }
  const zone = resource === 'zone' && request.id
    ? (await adapter.listZones()).find((candidate) => candidate.id === request.id) ?? null
    : zoneName
      ? await adapter.findZoneByName(zoneName)
      : null;
  if (!zone) {
    return {
      observation: 'absent',
      resource: 'zone',
      zones: [],
      ...(request.id ? { id: request.id } : { name: zoneName }),
      truncated: false,
      partial: false,
    };
  }
  if (resource === 'zone') {
    return { observation: 'present', resource, zone, zones: [zone], truncated: false, partial: false };
  }
  if (resource === 'dns') {
    const records = await adapter.listDnsRecords(zone.id);
    const filtered = request.id
      ? records.filter((record) => record.id === request.id)
      : request.name
        ? records.filter((record) => record.name.toLowerCase() === request.name!.toLowerCase())
        : records;
    return {
      observation: filtered.length > 0 ? 'present' : 'absent',
      resource,
      zone: { id: zone.id, name: zone.name },
      records: filtered.slice(0, request.limit),
      ...(filtered.length === 0 && (request.id || request.name)
        ? { [request.id ? 'id' : 'name']: request.id ?? request.name }
        : {}),
      truncated: filtered.length > request.limit,
      partial: filtered.length > request.limit,
    };
  }
  if (resource === 'email-routing') {
    const [settings, dns, rules] = await Promise.all([
      adapter.getEmailRoutingSettings(zone.id),
      adapter.getEmailRoutingDnsSettings(zone.id),
      adapter.listEmailRoutingRules(zone.id),
    ]);
    const truncated = rules.length > request.limit;
    return {
      observation: 'present',
      resource,
      zone: { id: zone.id, name: zone.name },
      settings,
      dns,
      rules: rules.slice(0, request.limit),
      truncated,
      partial: truncated,
    };
  }
  throw new Error(`Unsupported Cloudflare inspection resource "${resource}".`);
}

// Self-register with provider registry
providerRegistry.register({
  metadata: {
    name: 'cloudflare',
    displayName: 'Cloudflare',
    category: 'dns',
    credentialsSchema: CloudflareCredentialsSchema,
    setupHelpUrl: CLOUDFLARE_USER_TOKEN_URL,
    credentials: {
      defaultScalarKey: 'apiToken',
      hostedMonitoring: { credentialKind: 'cloudflare-api-token', credentialKey: 'apiToken', scope: 'project' },
      localEnvInputs: [
        {
          envKey: 'CLOUDFLARE_API_TOKEN',
          credentialKeys: ['apiToken'],
          comment: 'Cloudflare API token for DNS, custom-domain, and account automation',
          connectPage: true,
        },
        {
          envKey: 'CLOUDFLARE_ACCOUNT_ID',
          credentialKeys: ['accountId'],
          comment: 'Cloudflare account ID required when the API token is account-owned',
        },
        {
          envKey: 'CLOUDFLARE_REGISTRAR_API_TOKEN',
          credentialKeys: ['registrarApiToken'],
          comment: 'Cloudflare User API Token with Registrar write permission for domain purchases',
        },
      ],
    },
    maturity: {
      lifecycle: {
        dns: { status: 'ready-for-live', reason: 'Pinned OpenTofu DNS configuration and scoped read-only API contracts; live DNS lifecycle remains unverified.' },
      },
    },
    lifecycle: {
      dns: { engine: 'opentofu', records: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA', 'MX'] },
    },
  },
  factory: (credentials) => {
    const adapter = new CloudflareAdapter();
    adapter.connect(credentials);
    return adapter;
  },
  inspection: {
    resources: ['zone', 'dns', 'account', 'email-routing'],
    defaultResource: 'zone',
    selectors: {
      zone: { mode: 'provider-resource', optional: ['project', 'scope', 'id', 'name', 'limit'], mutuallyExclusive: [['id', 'name']], list: true, collectionKey: 'zones' },
      dns: { mode: 'provider-resource', required: ['scope'], optional: ['project', 'id', 'name', 'limit'], mutuallyExclusive: [['id', 'name']], list: true, collectionKey: 'records' },
      account: { mode: 'provider-resource', optional: ['project', 'scope', 'limit'], list: true, collectionKey: 'accounts' },
      'email-routing': { mode: 'provider-resource', required: ['scope'], optional: ['project', 'limit'], list: true },
    },
    inspect: (adapter, request) => inspectCloudflareResources(adapter as CloudflareAdapter, request),
  },
});
