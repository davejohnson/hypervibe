import { hasWorkloadDiagnostics, type WorkloadActivity } from '../ports/workload-diagnostics.port.js';
import { classifyErrorToDiagnostic, type FailureDiagnostic } from '../errors/failure-diagnostic.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { serviceWorkloadKind } from '../entities/service.entity.js';
import type { Environment } from '../entities/environment.entity.js';
import { UNCONFIGURED_HOSTING_PROVIDER, type Project } from '../entities/project.entity.js';
import type { Service } from '../entities/service.entity.js';
import { hostingWorkloadTarget, parseHostingBindings } from '../ports/hosting.port.js';
import { ownedEdgeEndpoint } from '../plan/domain-handoff.js';
import { adapterFactory } from './adapter.factory.js';
import { cloudRunHealthHeaders } from './release-health.js';
import { redactExactValues } from '../../utils/redact-exact-values.js';

const serviceRepo = new ServiceRepository();

export type HealthCheckResult = {
  name: string;
  url: string;
  ok: boolean;
  status?: number;
  statusText?: string;
  latencyMs: number;
  redirected?: boolean;
  finalUrl?: string;
  headers?: Record<string, string>;
  setCookie?: {
    count: number;
    headers: string[];
  };
  json?: unknown;
  bodyPreview?: string;
  bodyTruncated?: boolean;
  error?: string;
};

export type DeploymentHealthState = 'healthy' | 'failed' | 'unknown';

export type ProjectDeploymentHealth = {
  state: DeploymentHealthState;
  environments: Array<{
    environment: string;
    provider: string;
    state: DeploymentHealthState;
    services: Array<{
      service: string;
      state: DeploymentHealthState;
      status: string;
      presence?: 'present' | 'absent' | 'unknown';
      runtime?: WorkloadActivity;
      url?: string;
      reason?: string;
      diagnostic?: FailureDiagnostic;
    }>;
    reason?: string;
  }>;
  failures: Array<{
    environment: string;
    provider: string;
    service: string;
    status: string;
  }>;
};

const FAILED_DEPLOYMENT_STATUSES = new Set([
  'canceled',
  'cancelled',
  'crash',
  'crashed',
  'error',
  'failed',
  'failure',
  'update_failed',
]);

const HEALTHY_DEPLOYMENT_STATUSES = new Set([
  'active',
  'deployed',
  'live',
  'ready',
  'running',
  'success',
  'succeeded',
]);

export function classifyDeploymentStatus(status: string): DeploymentHealthState {
  const normalized = status.trim().toLowerCase();
  if (FAILED_DEPLOYMENT_STATUSES.has(normalized)) return 'failed';
  if (HEALTHY_DEPLOYMENT_STATUSES.has(normalized)) return 'healthy';
  return 'unknown';
}

/**
 * Observe the latest bound deployment for every service/environment without
 * turning unsupported reads or provider failures into healthy state.
 */
export async function collectProjectDeploymentHealth(params: {
  project: Project;
  environments: Environment[];
  unverified?: ReadonlyMap<string, string>;
  desiredServiceNamesByEnvironment: Record<string, readonly string[]>;
}): Promise<ProjectDeploymentHealth> {
  let remainingReads = 100;
  const environmentResults: ProjectDeploymentHealth['environments'] = [];
  for (const [name, provider] of params.unverified ?? []) {
    environmentResults.push({ environment: name, provider, state: 'unknown',
      services: [], reason: 'Repository bindings differ from the local record. No deployment was queried.' });
  }

  for (const environment of [...params.environments].sort((a, b) => a.name.localeCompare(b.name))) {
    if (params.unverified?.has(environment.name)) continue;
    const bindings = parseHostingBindings(environment);
    const provider = bindings.provider ?? params.project.defaultPlatform;
    const desiredServiceNames = [...new Set(
      params.desiredServiceNamesByEnvironment[environment.name] ?? []
    )].sort((a, b) => a.localeCompare(b));
    if (desiredServiceNames.length === 0) {
      environmentResults.push({
        environment: environment.name,
        provider,
        state: 'unknown',
        services: [],
        reason: 'No current desired services are available for deployment observation.',
      });
      continue;
    }

    if (!provider || provider === UNCONFIGURED_HOSTING_PROVIDER) {
      environmentResults.push({
        environment: environment.name,
        provider: UNCONFIGURED_HOSTING_PROVIDER,
        state: 'unknown',
        services: [],
        reason: 'No reviewed hosting provider is available for deployment observation.',
      });
      continue;
    }
    const resolved = await adapterFactory.getProviderAdapter(provider, params.project, undefined, { environment });
    if (!resolved.success || !resolved.adapter || !hasWorkloadDiagnostics(resolved.adapter) && typeof resolved.adapter.getDeployStatus !== 'function') {
      const reason = resolved.success
        ? `${provider} does not support deployment-status observation.`
        : `No verified ${provider} hosting connection is available for deployment-status observation.${resolved.error ? ` ${resolved.error}` : ''}`;
      environmentResults.push({
        environment: environment.name,
        provider,
        state: 'unknown',
        services: desiredServiceNames.map((service) => ({
          service,
          state: 'unknown',
          status: 'unknown',
          reason,
        })),
        reason,
      });
      continue;
    }

    const services = [] as ProjectDeploymentHealth['environments'][number]['services'];
    for (const service of desiredServiceNames) {
      const serviceId = hostingWorkloadTarget(bindings.services?.[service])?.resource;
      if (!serviceId) {
        services.push({
          service,
          state: 'unknown',
          status: 'unknown',
          reason: `No provider binding is recorded for desired service "${service}".`,
        });
        continue;
      }
      if (remainingReads-- <= 0) {
        services.push({ service, state: 'unknown', status: 'unknown', reason: 'Deployment observation exceeded its bound of 100 workloads.' });
        continue;
      }
      try {
        const observed = hasWorkloadDiagnostics(resolved.adapter)
          ? await resolved.adapter.readDeployment(environment, service)
          : await resolved.adapter.getDeployStatus!(environment, serviceId);
        const state = classifyDeploymentStatus(observed.status);
        services.push({
          service,
          state,
          status: observed.status,
          ...('runtime' in observed && observed.runtime ? { runtime: observed.runtime as WorkloadActivity } : {}),
          ...('presence' in observed && (observed.presence === 'present' || observed.presence === 'absent' || observed.presence === 'unknown') ? { presence: observed.presence } : {}),
          ...(observed.url ? { url: observed.url } : {}),
          ...(observed.reason
            ? { reason: observed.reason }
            : state === 'unknown'
              ? { reason: `${provider} returned deployment status "${observed.status}".` }
              : {}),
          ...('diagnostic' in observed && observed.diagnostic ? { diagnostic: observed.diagnostic } : {}),
        });
      } catch (error) {
        services.push({
          service,
          state: 'unknown',
          status: 'unknown',
          reason: error instanceof Error ? error.message : String(error),
          diagnostic: classifyErrorToDiagnostic(error, { provider, operation: 'read_deployment' }),
        });
      }
    }

    const state = services.some((service) => service.state === 'failed')
      ? 'failed'
      : services.every((service) => service.state === 'healthy')
        ? 'healthy'
        : 'unknown';
    const unknownReason = state === 'unknown'
      ? services
        .filter((service) => service.state === 'unknown')
        .map((service) => `${service.service}: ${service.reason ?? `status ${service.status}`}`)
        .join('; ')
      : undefined;
    environmentResults.push({
      environment: environment.name,
      provider,
      state,
      services,
      ...(unknownReason ? { reason: unknownReason } : {}),
    });
  }

  if (params.unverified?.size) environmentResults.sort((a, b) => a.environment.localeCompare(b.environment));
  const failures = environmentResults.flatMap((environment) =>
    environment.services
      .filter((service) => service.state === 'failed')
      .map((service) => ({
        environment: environment.environment,
        provider: environment.provider,
        service: service.service,
        status: service.status,
      }))
  );

  return {
    state: failures.length > 0
      ? 'failed'
      : environmentResults.length > 0
        && environmentResults.every((environment) => environment.state === 'healthy')
        ? 'healthy'
        : 'unknown',
    environments: environmentResults,
    failures,
  };
}

export function resolveHealthService(projectId: string, serviceName?: string): Service | null {
  if (serviceName) {
    return serviceRepo.findByProjectAndName(projectId, serviceName);
  }

  return serviceRepo.findByProjectAndName(projectId, 'web')
    ?? serviceRepo.findByProjectId(projectId).find((service) => serviceWorkloadKind(service) === 'web')
    ?? serviceRepo.findByProjectId(projectId)[0]
    ?? null;
}

function withHttps(urlOrHost: string): string {
  const trimmed = urlOrHost.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function normalizeBaseUrl(urlOrHost: string): string {
  const parsed = new URL(withHttps(urlOrHost));
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function joinUrl(baseUrl: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizeBaseUrl(baseUrl)}${normalizedPath}`;
}

export function resolveServiceBaseUrl(
  environment: Environment,
  serviceName: string,
  declaredDomain?: string
): string | null {
  const edge = ownedEdgeEndpoint(environment);
  if (edge?.service === serviceName) return edge.publicUrl;
  const bindings = parseHostingBindings(environment);
  const serviceBinding = bindings.services?.[serviceName];
  const candidate = serviceBinding?.url ?? serviceBinding?.customDomains?.[0];
  if (candidate) {
    return normalizeBaseUrl(candidate);
  }

  const domainBindings = environment.platformBindings.domains;
  for (const [domain, domainBinding] of Object.entries(
    domainBindings && typeof domainBindings === 'object' && !Array.isArray(domainBindings)
      ? domainBindings
      : {}
  )) {
    if (!domainBinding || typeof domainBinding !== 'object' || Array.isArray(domainBinding)) continue;
    if (domainBinding?.service === serviceName) {
      return normalizeBaseUrl(domain);
    }
  }

  if (declaredDomain) {
    return normalizeBaseUrl(declaredDomain);
  }

  return null;
}

function maskSetCookieHeader(header: string): string {
  const [nameValue, ...attributes] = header.split(';');
  const cookieName = nameValue.split('=')[0]?.trim() || 'cookie';
  return [`${cookieName}=***`, ...attributes.map((part) => part.trim()).filter(Boolean)].join('; ');
}

function getSetCookieHeaders(headers: Headers): string[] {
  const extendedHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof extendedHeaders.getSetCookie === 'function') {
    return extendedHeaders.getSetCookie();
  }

  const header = headers.get('set-cookie');
  return header ? [header] : [];
}

function headersToObject(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = key.toLowerCase() === 'set-cookie' ? maskSetCookieHeader(value) : value;
  });
  return result;
}

function parseJsonPreview(text: string, contentType: string | null): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!contentType?.toLowerCase().includes('json') && !/^[{[]/.test(trimmed)) {
    return undefined;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export type PrivateCloudRunHealthAuthResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; error: string; hint?: string };

type IdTokenProviderAdapter = {
  engineIdToken: (audience: string) => Promise<string>;
};

function hasEngineIdToken(adapter: unknown): adapter is IdTokenProviderAdapter {
  return (
    typeof adapter === 'object'
    && adapter !== null
    && 'engineIdToken' in adapter
    && typeof adapter.engineIdToken === 'function'
  );
}

/**
 * Mints a short-lived Google OIDC identity token for authenticated health checks
 * against private (`public: false`, non-IAP) Cloud Run web services.
 * Never falls back to unauthenticated requests.
 */
export async function resolvePrivateCloudRunHealthAuth(params: {
  project: Project;
  environment: Environment;
  baseUrl: string;
  service: string;
  deploymentHealth: ProjectDeploymentHealth | undefined;
}): Promise<PrivateCloudRunHealthAuthResult> {
  const observed = params.deploymentHealth?.environments
    .find(env => env.provider === 'cloudrun' && env.environment === params.environment.name)
    ?.services.find(service => service.service === params.service);
  if (!observed || observed.state === 'unknown' || observed.url !== params.baseUrl) {
    return { ok: false, error: 'Cloud Run could not confirm the saved address for this service. No health request was sent.',
      hint: 'Check the service and its current address with hv_status.' };
  }
  const resolved = await adapterFactory.getProviderAdapter('cloudrun', params.project, undefined, {
    environment: params.environment,
  });
  if (!resolved.success || !resolved.adapter) {
    const detail = resolved.error ? ` ${resolved.error}` : '';
    return {
      ok: false,
      error: `Private Cloud Run health check could not mint an OIDC identity token: no verified Google Cloud connection is available.${detail}`,
    };
  }
  if (!hasEngineIdToken(resolved.adapter)) {
    return {
      ok: false,
      error: 'Private Cloud Run health check could not mint an OIDC identity token: the Cloud Run adapter does not support OIDC identity tokens.',
    };
  }

  try {
    return { ok: true, headers: await cloudRunHealthHeaders(resolved.adapter, params.baseUrl) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Private Cloud Run health check failed to mint an OIDC identity token: ${message}` };
  }
}

export async function runHttpCheck(params: {
  name: string;
  url: string;
  method: 'GET' | 'HEAD';
  timeoutMs: number;
  followRedirects: boolean;
  expectedStatusMin: number;
  expectedStatusMax: number;
  bodyPreviewBytes: number;
  headers?: Record<string, string>;
  maxResponseBytes?: number;
}): Promise<HealthCheckResult> {
  const startedAt = Date.now();
  const bearer = params.headers?.Authorization?.replace(/^Bearer /, '');
  const secrets = bearer ? [bearer] : [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const fetchResponse = await fetch(params.url, {
      method: params.method,
      redirect: params.followRedirects ? 'follow' : 'manual',
      signal: controller.signal,
      ...(params.headers ? { headers: params.headers } : {}),
    });
    const latencyMs = Date.now() - startedAt;
    const setCookieHeaders = getSetCookieHeaders(fetchResponse.headers);
    let body = '';
    if (params.method !== 'HEAD') {
      if (params.maxResponseBytes !== undefined && fetchResponse.body) {
        const reader = fetchResponse.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
        for (;;) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.byteLength;
          if (size > params.maxResponseBytes) { await reader.cancel(); throw new Error('Application receipt exceeded its bounded response size.'); }
          chunks.push(chunk.value); }
        body = Buffer.concat(chunks).toString('utf8');
      } else body = await fetchResponse.text();
    }
    // The endpoint can echo a token across the preview boundary.
    const bodyPreview = redactExactValues(body, secrets).slice(0, params.bodyPreviewBytes);
    const json = parseJsonPreview(body, fetchResponse.headers.get('content-type'));
    const ok = fetchResponse.status >= params.expectedStatusMin && fetchResponse.status <= params.expectedStatusMax;

    return redactExactValues({
      name: params.name,
      url: params.url,
      ok,
      status: fetchResponse.status,
      statusText: fetchResponse.statusText,
      latencyMs,
      redirected: fetchResponse.redirected,
      finalUrl: fetchResponse.url,
      headers: headersToObject(fetchResponse.headers),
      setCookie: {
        count: setCookieHeaders.length,
        headers: setCookieHeaders.map(maskSetCookieHeader),
      },
      ...(json !== undefined ? { json } : {}),
      ...(bodyPreview ? { bodyPreview } : {}),
      ...(body.length > params.bodyPreviewBytes ? { bodyTruncated: true } : {}),
    }, secrets);
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const message = error instanceof Error && error.name === 'AbortError'
      ? `Timed out after ${params.timeoutMs}ms`
      : error instanceof Error ? error.message : String(error);
    return {
      name: params.name,
      url: params.url,
      ok: false,
      latencyMs,
      error: redactExactValues(message, secrets),
    };
  } finally {
    clearTimeout(timer);
  }
}
