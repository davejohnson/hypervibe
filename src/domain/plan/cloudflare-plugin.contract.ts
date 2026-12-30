import type { Environment } from '../entities/environment.entity.js';
import { publicGoogleFrontend } from '../spec/google-routing.js';
import type { FailureDiagnostic } from '../errors/failure-diagnostic.js';
import type { EngineProviderRequirement } from '../ports/infrastructure-engine.port.js';
import { cloudflareScopeHintsForDomain } from '../services/domain-scope.js';
import { resolveDomainRedirectDns } from '../spec/domain-redirects.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';

export const CLOUDFLARE_PLUGIN_PACKAGE = '@hypervibe/plugin-cloudflare';
export const CLOUDFLARE_PROVIDER = 'cloudflare';

/**
 * Authoritative host-owned OpenTofu provider pin for Cloudflare (produced by
 * managed OpenTofu 1.13.9 `providers lock` for darwin_arm64, darwin_amd64,
 * linux_arm64, linux_amd64). Plugins may never supply unpinned or altered hashes.
 */
export const CLOUDFLARE_TOFU_PROVIDER_SOURCE = 'cloudflare/cloudflare';
export const CLOUDFLARE_TOFU_PROVIDER_VERSION = '5.19.1';
export const CLOUDFLARE_TOFU_LOCK_HASHES: readonly string[] = Object.freeze([
  'h1:HkKPMZ/n+QiExkRUSLjGMTGnuIaph+k932LiTp7CKZM=',
  'h1:LicdZu3hugYpWuCAprg2EslbVP0zANnV9n9/2KiOnYc=',
  'h1:VvnqJUTXlbKrB/6X2K9dc7lE3CQj3KX055gr+bMyXsg=',
  'h1:XYVRvCG+auhkY1NnSe6pK7ClqKW5GX8BgUnMQwfC7mQ=',
  'h1:Xf1PHfUfK690caJYZvoudKKBppfleJ6RcqsEQWqKVCw=',
  'h1:i6pbudcLi1X2MVeN9IV3bDeiGWnWhn+v9dMrMzAN+l8=',
  'h1:mopYISyLkUVUwMjJbuPenxIUVDrna1/7ACB1hfMfciU=',
  'h1:xfoTAyKkR12F8nuVC96DwBA2Fva38o5BnYHLXZzmDP4=',
  'zh:0651618000db705564dab5a25322b9d76ea54b7dd78931ed3565497b559babeb',
  'zh:1a7847e9479fb6d21a65ef933ffae1416b1e4b44ca940c0d6c50fc4248cc4a0d',
  'zh:5597cee5854131045eb9f201ae3a70b59c51955d31a647d9616863c746d902cb',
  'zh:580786830d93e35b957754fd4c62d4681a3b19abc28b757e41acba26455663b1',
  'zh:83c4bdfb0e74fd50e56fff3c461d76c1c1ec61af3f679e4de1aa70b5ed05a09f',
  'zh:abb4d1052cee61d80f9cb51e5421e3c118312403afb7104b98bd7e310ac736ee',
  'zh:b0aeeb3d66ea4d719989875e778c477065ba941e3a76e9a8caacc3be08208dd9',
  'zh:e43b4b2dfcec1ce2115f5a5c86042d432deb49bee8eae103eb56d97ea02e2e3b',
  'zh:f809ab383cca0a5f83072981c64208cbd7fa67e986a86ee02dd2c82333221e32',
]);

export const AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN: EngineProviderRequirement = {
  source: CLOUDFLARE_TOFU_PROVIDER_SOURCE,
  version: CLOUDFLARE_TOFU_PROVIDER_VERSION,
  lockHashes: [...CLOUDFLARE_TOFU_LOCK_HASHES],
};

const AUTHORITATIVE_HASH_SET = new Set(CLOUDFLARE_TOFU_LOCK_HASHES);

/**
 * Strictly verify that a provider pin matches the exact host-owned Cloudflare
 * OpenTofu provider source, version, and full set of 17 reviewed lock hashes.
 * Rejects additions, omissions, duplicates, and version/source drift.
 */
export function assertAuthoritativeCloudflareProviderPin(
  pin: EngineProviderRequirement | undefined,
  context = 'Cloudflare plugin'
): void {
  if (!pin || typeof pin !== 'object') {
    throw new Error(`${context} did not supply an OpenTofu provider requirement.`);
  }
  if (pin.source !== CLOUDFLARE_TOFU_PROVIDER_SOURCE) {
    throw new Error(
      `${context} provider source "${String(pin.source)}" does not match authoritative "${CLOUDFLARE_TOFU_PROVIDER_SOURCE}".`
    );
  }
  if (pin.version !== CLOUDFLARE_TOFU_PROVIDER_VERSION) {
    throw new Error(
      `${context} provider version "${String(pin.version)}" does not match authoritative "${CLOUDFLARE_TOFU_PROVIDER_VERSION}".`
    );
  }
  if (!Array.isArray(pin.lockHashes)) {
    throw new Error(`${context} must supply lockHashes matching the reviewed Cloudflare provider pin.`);
  }
  const seen = new Set<string>();
  for (const hash of pin.lockHashes) {
    if (typeof hash !== 'string' || !AUTHORITATIVE_HASH_SET.has(hash)) {
      throw new Error(`${context} supplied an unapproved OpenTofu provider lock hash.`);
    }
    if (seen.has(hash)) {
      throw new Error(`${context} supplied a duplicate OpenTofu provider lock hash.`);
    }
    seen.add(hash);
  }
  if (seen.size !== AUTHORITATIVE_HASH_SET.size) {
    throw new Error(
      `${context} lockHashes are incomplete (expected ${AUTHORITATIVE_HASH_SET.size} hashes, received ${seen.size}).`
    );
  }
}

export function missingCloudflarePluginMessage(purpose = 'Cloudflare management'): string {
  return `${purpose} requires ${CLOUDFLARE_PLUGIN_PACKAGE}. Install it with: hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`;
}

/**
 * Identify Cloudflare token type from its well-known prefix after trimming
 * accidental quotes or Bearer headers.
 */
export function cloudflareTokenKind(token: string): 'user' | 'account' | 'unknown' {
  let normalized = token.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"'))
    || (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  normalized = normalized
    .replace(/^authorization:\s*bearer\s+/i, '')
    .replace(/^bearer\s+/i, '')
    .trim();
  if (normalized.startsWith('cfut_')) return 'user';
  if (normalized.startsWith('cfat_')) return 'account';
  return 'unknown';
}

/**
 * Host-owned structured transport rejection contract so bundled plugin errors
 * never rely on cross-bundle `instanceof` checks (OWASP A06/A10).
 */
export type CloudflareRejectionKind = 'registrar_purchase_rejected' | 'credential_rejected';

export interface CloudflareTransportRejection {
  readonly __hypervibeCloudflareRejection: true;
  readonly kind: CloudflareRejectionKind;
  readonly message: string;
  readonly httpStatus?: number;
  readonly providerCodes?: readonly number[];
  readonly diagnostic?: FailureDiagnostic;
}

export function createCloudflareTransportRejection(input: {
  kind: CloudflareRejectionKind;
  message: string;
  httpStatus?: number;
  providerCodes?: readonly number[];
  diagnostic?: FailureDiagnostic;
}): CloudflareTransportRejection {
  return {
    __hypervibeCloudflareRejection: true,
    kind: input.kind,
    message: input.message,
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.providerCodes?.length ? { providerCodes: [...input.providerCodes] } : {}),
    ...(input.diagnostic ? { diagnostic: input.diagnostic } : {}),
  };
}

export function isCloudflareTransportRejection(value: unknown): value is CloudflareTransportRejection {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return candidate.__hypervibeCloudflareRejection === true
    && (candidate.kind === 'registrar_purchase_rejected' || candidate.kind === 'credential_rejected')
    && typeof candidate.message === 'string';
}

/**
 * Exact HTTP status codes for which Cloudflare Registrar's purchase POST
 * definitely declined the attempt without charging (409, 5xx, and missing status
 * remain ambiguous and MUST be polled rather than retried as a new purchase).
 */
export const DEFINITE_REGISTRAR_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 422]);

export function isDefiniteRegistrarRejection(value: unknown): value is CloudflareTransportRejection & {
  kind: 'registrar_purchase_rejected';
  httpStatus: number;
} {
  return isCloudflareTransportRejection(value)
    && value.kind === 'registrar_purchase_rejected'
    && typeof value.httpStatus === 'number'
    && DEFINITE_REGISTRAR_REJECTION_STATUSES.has(value.httpStatus);
}

/**
 * Tagged error thrown by host transport guards BEFORE invoking a plugin method
 * when the plugin was removed or replaced on disk. Because the guard fires
 * strictly pre-dispatch, callers can distinguish a refused call from an
 * ambiguous in-flight provider failure.
 */
export function createPluginInactiveError(pluginName: string): Error & { readonly __hypervibePluginInactive: true } {
  return Object.assign(new Error(`Plugin "${pluginName}" is no longer active.`), {
    __hypervibePluginInactive: true as const,
  });
}

export function isPluginInactiveError(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && (value as Record<string, unknown>).__hypervibePluginInactive === true);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export type CloudflareUsageReason =
  | 'dns'
  | 'additional_domain_dns'
  | 'https_lb_dns'
  | 'domain_redirects'
  | 'domain_registration'
  | 'turnstile'
  | 'email_forwarding'
  | 'legacy_railway_domain'
  | 'legacy_sendgrid_dns'
  | 'domain_target_worker'
  | 'edge_domain_worker'
  | 'maintenance_edge_worker'
  | 'persisted_dns_binding'
  | 'persisted_email_dns_binding'
  | 'persisted_email_forwarding_binding'
  | 'persisted_redirects_binding'
  | 'persisted_registrar_binding'
  | 'persisted_edge_binding';

/**
 * Shared capability detector for whether an environment spec or its persisted
 * platform bindings require Cloudflare. Replaces legacy assumptions that every
 * primary domain implies Cloudflare while still preserving frozen Railway apps.
 */
export function cloudflareUsageReasonsForEnvironment(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): CloudflareUsageReason[] {
  const reasons = new Set<CloudflareUsageReason>();

  if (envSpec.dns?.provider === CLOUDFLARE_PROVIDER) reasons.add('dns');
  if (envSpec.domains?.some((entry) => entry.dns?.provider === CLOUDFLARE_PROVIDER)) {
    reasons.add('additional_domain_dns');
  }
  if (publicGoogleFrontend(envSpec)?.dns.provider === CLOUDFLARE_PROVIDER) {
    reasons.add('https_lb_dns');
  }
  if (envSpec.domainRedirects && envSpec.domainRedirects.length > 0) {
    reasons.add('domain_redirects');
  }
  if (
    envSpec.domainRegistration?.register
    && (envSpec.domainRegistration.provider ?? CLOUDFLARE_PROVIDER) === CLOUDFLARE_PROVIDER
  ) {
    reasons.add('domain_registration');
  }
  if (envSpec.turnstile) reasons.add('turnstile');
  if (envSpec.email?.enabled && envSpec.email.forwarding) reasons.add('email_forwarding');
  if (envSpec.domain && envSpec.hosting.provider === 'railway' && (!envSpec.dns || envSpec.dns.provider === CLOUDFLARE_PROVIDER)) {
    reasons.add('legacy_railway_domain');
  }
  if (envSpec.email?.enabled && envSpec.domain && envSpec.hosting.provider === 'railway') {
    reasons.add('legacy_sendgrid_dns');
  }
  if (envSpec.domainTarget) reasons.add('domain_target_worker');
  if (envSpec.edgeDomain) reasons.add('edge_domain_worker');
  if (envSpec.maintenance?.enabled === true && envSpec.domain) reasons.add('maintenance_edge_worker');

  const bindings = asRecord(environment?.platformBindings);
  if (bindings) {
    const domainDns = asRecord(bindings.domainDns);
    if (domainDns && (typeof domainDns.zoneId === 'string' || typeof domainDns.proxied === 'boolean')) {
      reasons.add('persisted_dns_binding');
    }
    for (const [key, value] of Object.entries(bindings)) {
      if (!key.startsWith('dnsEngine')) continue;
      const zone = asRecord(asRecord(value)?.zone);
      if (zone?.provider === CLOUDFLARE_PROVIDER) {
        reasons.add('persisted_dns_binding');
        break;
      }
    }
    const emailBinding = asRecord(bindings.email);
    const emailDns = asRecord(emailBinding?.dns);
    if (emailDns?.provider === CLOUDFLARE_PROVIDER) {
      reasons.add('persisted_email_dns_binding');
    }
    const emailForwarding = asRecord(emailBinding?.forwarding);
    if (emailForwarding && Object.keys(emailForwarding).length > 0) {
      reasons.add('persisted_email_forwarding_binding');
    }
    const domainRedirects = asRecord(bindings.domainRedirects);
    if (domainRedirects && Object.keys(domainRedirects).length > 0) {
      reasons.add('persisted_redirects_binding');
    }
    const registrations = asRecord(bindings.domainRegistrations);
    if (registrations) {
      for (const entry of Object.values(registrations)) {
        const reg = asRecord(entry);
        if (reg && (reg.provider === CLOUDFLARE_PROVIDER || reg.provider === undefined)) {
          reasons.add('persisted_registrar_binding');
          break;
        }
      }
    }
    const maintenance = asRecord(bindings.maintenance);
    if (
      asRecord(maintenance?.edge)
      || asRecord(maintenance?.pendingEdge)
      || asRecord(bindings.edgeDomain)
      || asRecord(bindings.domainHandoff)
      || asRecord(bindings.domainHandoffRoute)
      || asRecord(bindings.domainHandoffIncoming)
    ) {
      reasons.add('persisted_edge_binding');
    }
  }

  return [...reasons];
}

export function environmentUsesCloudflare(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): boolean {
  return cloudflareUsageReasonsForEnvironment(envSpec, environment).length > 0;
}

export function specUsesCloudflare(
  spec: ProjectSpec,
  environmentsByName?: Readonly<Record<string, Pick<Environment, 'platformBindings'> | null | undefined>>
): boolean {
  return Object.entries(spec.environments).some(([name, envSpec]) =>
    environmentUsesCloudflare(envSpec, environmentsByName?.[name])
  );
}

export interface CloudflareConnectionRequirement {
  reason: string;
  /** Ordered fallback hints when exactScope is not pinned. */
  scopeHints: string[];
  /** When set (explicit dns.connectionScope), ONLY that exact connection scope satisfies this requirement. */
  exactScope?: string;
}

/**
 * Derive distinct Cloudflare connection requirements for an environment.
 * Each distinct zone or explicitly pinned connectionScope stays separate so one
 * verified zone cannot silently satisfy an unrelated zone or missing pinned scope.
 */
export function cloudflareConnectionRequirementsForEnvironment(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): CloudflareConnectionRequirement[] {
  const requirements = new Map<string, CloudflareConnectionRequirement>();
  const addRequirement = (reason: string, scopeHints: string[], exactScope?: string) => {
    const normalizedHints = exactScope
      ? [exactScope]
      : [...new Set(scopeHints.filter(Boolean))];
    const key = exactScope ? `exact:${exactScope}` : `hints:${normalizedHints.join('|')}`;
    if (!requirements.has(key)) {
      requirements.set(key, {
        reason,
        scopeHints: normalizedHints,
        ...(exactScope ? { exactScope } : {}),
      });
    }
  };
  const addDnsRequirement = (
    dns: NonNullable<EnvironmentSpec['dns']>,
    hostname: string | undefined,
    reason: string
  ) => {
    if (dns.provider !== CLOUDFLARE_PROVIDER) return;
    if (dns.connectionScope) {
      addRequirement(reason, [dns.connectionScope], dns.connectionScope);
      return;
    }
    addRequirement(reason, cloudflareScopeHintsForDomain(hostname ?? dns.zone.name, [dns.zone.name]));
  };

  if (envSpec.dns?.provider === CLOUDFLARE_PROVIDER) {
    const reason = envSpec.domainRegistration?.register ? 'domain registration and DNS' : 'domain DNS';
    addDnsRequirement(envSpec.dns, envSpec.domain, reason);
  } else if (
    envSpec.domain
    && (
      envSpec.hosting.provider === 'railway'
      || (envSpec.domainRegistration?.register && (envSpec.domainRegistration.provider ?? CLOUDFLARE_PROVIDER) === CLOUDFLARE_PROVIDER)
      || (envSpec.email?.enabled && envSpec.email.forwarding)
      || envSpec.domainTarget
      || envSpec.maintenance?.enabled === true
    )
  ) {
    const reason = envSpec.domainRegistration?.register ? 'domain registration and DNS' : 'domain DNS';
    addRequirement(reason, cloudflareScopeHintsForDomain(envSpec.domain));
  }

  for (const entry of envSpec.domains ?? []) {
    if (entry.dns?.provider === CLOUDFLARE_PROVIDER) {
      addDnsRequirement(entry.dns, entry.domain, 'domain DNS');
    }
  }
  const frontend = publicGoogleFrontend(envSpec);
  if (frontend?.dns.provider === CLOUDFLARE_PROVIDER) {
    addDnsRequirement(frontend.dns, frontend.hostname, 'domain DNS');
  }

  for (const redirect of envSpec.domainRedirects ?? []) {
    const resolvedDns = resolveDomainRedirectDns(envSpec, redirect);
    if (resolvedDns?.provider === CLOUDFLARE_PROVIDER) {
      addDnsRequirement(resolvedDns, redirect.from, 'domain redirects');
    } else {
      addRequirement('domain redirects', cloudflareScopeHintsForDomain(redirect.from));
    }
  }

  if (envSpec.turnstile) {
    const turnstileHints = envSpec.turnstile.allowedDomains.flatMap((host) => cloudflareScopeHintsForDomain(host));
    addRequirement('Cloudflare Turnstile', turnstileHints);
  }

  if (envSpec.edgeDomain?.hostname) {
    addRequirement('Cloudflare edge routing', cloudflareScopeHintsForDomain(envSpec.edgeDomain.hostname));
  }

  // Persisted Cloudflare bindings still require Cloudflare access for retirement/recovery
  // even after spec fields are changed or removed.
  const bindings = asRecord(environment?.platformBindings);
  if (bindings) {
    const domainDns = asRecord(bindings.domainDns);
    if (domainDns && (typeof domainDns.zoneId === 'string' || typeof domainDns.proxied === 'boolean')) {
      const boundName = typeof domainDns.name === 'string' && domainDns.name.trim() ? domainDns.name.trim() : undefined;
      addRequirement('domain DNS', boundName ? cloudflareScopeHintsForDomain(boundName) : []);
    }
    for (const [key, value] of Object.entries(bindings)) {
      if (!key.startsWith('dnsEngine')) continue;
      const entry = asRecord(value);
      const zone = asRecord(entry?.zone);
      if (zone?.provider === CLOUDFLARE_PROVIDER) {
        const zoneName = typeof zone.name === 'string' && zone.name.trim() ? zone.name.trim() : undefined;
        const connScope = typeof entry?.connectionScope === 'string' && entry.connectionScope.trim()
          ? entry.connectionScope.trim()
          : undefined;
        if (connScope) addRequirement('domain DNS', [connScope], connScope);
        else addRequirement('domain DNS', zoneName ? cloudflareScopeHintsForDomain(zoneName) : []);
      }
    }
    const domainRedirects = asRecord(bindings.domainRedirects);
    if (domainRedirects && Object.keys(domainRedirects).length > 0) {
      const zoneName = typeof domainRedirects.zoneName === 'string' && domainRedirects.zoneName.trim()
        ? domainRedirects.zoneName.trim()
        : undefined;
      const connScope = typeof domainRedirects.connectionScope === 'string' && domainRedirects.connectionScope.trim()
        ? domainRedirects.connectionScope.trim()
        : undefined;
      if (connScope) addRequirement('domain redirects', [connScope], connScope);
      else addRequirement('domain redirects', zoneName ? cloudflareScopeHintsForDomain(zoneName) : []);
    }
    const emailBinding = asRecord(bindings.email);
    const emailDns = asRecord(emailBinding?.dns);
    const emailForwarding = asRecord(emailBinding?.forwarding);
    if (
      emailDns?.provider === CLOUDFLARE_PROVIDER
      || (emailForwarding && Object.keys(emailForwarding).length > 0)
    ) {
      const boundDomain = typeof emailDns?.domain === 'string' && emailDns.domain.trim()
        ? emailDns.domain.trim()
        : envSpec.domain;
      addRequirement('Cloudflare email DNS', boundDomain ? cloudflareScopeHintsForDomain(boundDomain) : []);
    }
    const registrations = asRecord(bindings.domainRegistrations);
    if (registrations) {
      for (const [domainKey, entry] of Object.entries(registrations)) {
        const reg = asRecord(entry);
        if (reg && (reg.provider === CLOUDFLARE_PROVIDER || reg.provider === undefined)) {
          const domainName = typeof reg.domain === 'string' && reg.domain.trim() ? reg.domain.trim() : domainKey;
          addRequirement('domain registration and DNS', domainName ? cloudflareScopeHintsForDomain(domainName) : []);
        }
      }
    }
    const maintenance = asRecord(bindings.maintenance);
    const edgeHosts = [
      asRecord(maintenance?.edge)?.hostname,
      asRecord(maintenance?.pendingEdge)?.hostname,
      asRecord(bindings.edgeDomain)?.hostname,
      asRecord(bindings.domainHandoff)?.hostname,
      asRecord(bindings.domainHandoffRoute)?.hostname,
      asRecord(bindings.domainHandoffIncoming)?.hostname,
    ].filter((host): host is string => typeof host === 'string' && host.trim().length > 0);
    if (edgeHosts.length > 0) {
      for (const host of edgeHosts) {
        addRequirement('Cloudflare edge routing', cloudflareScopeHintsForDomain(host));
      }
    } else if (
      asRecord(maintenance?.edge)
      || asRecord(maintenance?.pendingEdge)
      || asRecord(bindings.edgeDomain)
      || asRecord(bindings.domainHandoff)
      || asRecord(bindings.domainHandoffRoute)
      || asRecord(bindings.domainHandoffIncoming)
    ) {
      addRequirement('Cloudflare edge routing', []);
    }
  }

  return [...requirements.values()];
}

/**
 * Derive ordered Cloudflare connection scope hints for an environment that uses Cloudflare.
 */
export function cloudflareScopeHintsForEnvironment(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): string[] {
  return [...new Set(
    cloudflareConnectionRequirementsForEnvironment(envSpec, environment)
      .flatMap((entry) => entry.scopeHints)
      .filter(Boolean)
  )];
}
