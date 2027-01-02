import type { EnvironmentSpec } from '../spec/spec.schema.js';
import type { Environment } from '../entities/environment.entity.js';

/** Undefined keeps native probes. Null means the restricted route lacks a matching ownership receipt. */
export function googleHealthOrigin(frontend: EnvironmentSpec['googleHttpsLoadBalancer'], environment: Environment, service: string) {
  if (!frontend?.loadBalancerOnly || frontend.service !== service) return undefined;
  const saved = (environment.platformBindings.engine as { httpsFrontend?: { service?: string; hostname?: string; proofName?: string } } | undefined)?.httpsFrontend;
  return saved?.service === service && saved.hostname === frontend.hostname && saved.proofName
    ? 'https://' + frontend.hostname : null;
}

/**
 * Default for clouds where private endpoints are checked without credentials.
 *
 * A path the app declared must answer below 400. Without one the check falls back
 * to "/", which many APIs answer with 404, so only a server error fails. A private
 * service answers 401/403 to an unauthenticated check by design, so it also keeps
 * the lenient rule: its health is not verified beyond "no server error".
 */
export function strictHealthCheck(service: { healthCheckPath?: string; public?: boolean }): boolean {
  return service.healthCheckPath !== undefined && service.public !== false;
}

/**
 * True when a private Cloud Run web service accepts a Cloud Run service-URL
 * OIDC ID token on health probes. Services behind Google IAP reject Cloud Run
 * service-audience OIDC tokens with HTTP 401 and must be probed without an
 * OIDC Authorization header instead.
 */
export function supportsPrivateCloudRunOidcProbe(service: {
  workloadKind?: string;
  public?: boolean;
  gcpIap?: boolean;
}): boolean {
  return (service.workloadKind ?? 'web') === 'web' && service.public === false && !service.gcpIap;
}

/** A declared path must answer even when the service is private. An undeclared root can legitimately be missing. */
export function cloudRunHealthProbe(service: {
  workloadKind?: string; public?: boolean; gcpIap?: boolean; healthCheckPath?: string;
}) {
  const strict = service.healthCheckPath !== undefined;
  return { path: service.healthCheckPath ?? '/', strict, oidc: strict && supportsPrivateCloudRunOidcProbe(service) };
}

// Only the provider's native service origin may receive a service-audience token.
export const CLOUD_RUN_ORIGIN = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/;

export async function cloudRunHealthHeaders(adapter: { engineIdToken(audience: string): Promise<string> }, origin: string) {
  if (!CLOUD_RUN_ORIGIN.test(origin)) throw new Error('A native Cloud Run service URL is required for an OIDC identity token.');
  const token = await adapter.engineIdToken(origin);
  if (!token.trim()) throw new Error('Google returned an empty OIDC identity token.');
  return { Authorization: `Bearer ${token}` };
}

export const CLOUD_RUN_REDIRECT = 'The health check was redirected. This does not verify the app response behind Google sign-in.';

export function healthCheckFailed(status: number, strict: boolean): boolean {
  return status >= (strict ? 400 : 500);
}
