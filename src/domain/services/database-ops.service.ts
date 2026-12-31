import { SpecStore } from '../spec/spec.store.js';
import { ComponentRepository } from '../../adapters/db/repositories/component.repository.js';
import type { Project } from '../entities/project.entity.js';
import { adapterFactory } from './adapter.factory.js';

const componentRepo = new ComponentRepository();

export function isPostgresDatabaseUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  const lower = url.toLowerCase();
  return lower.startsWith('postgres://') || lower.startsWith('postgresql://');
}

/** A concrete Postgres URL usable from OUTSIDE the hosting provider's network (CI runners, local pg_dump). */
export function isExternallyUsableDatabaseUrl(url: string | null | undefined): url is string {
  if (!isPostgresDatabaseUrl(url) || url.includes('${{')) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
    return hostname.length > 0 && !hostname.endsWith('.internal');
  } catch {
    return false;
  }
}

/**
 * Resolve a database URL reachable from outside the hosting network.
 * Runs during hv_plan, so it must NEVER create a proxy.
 */
export async function resolveExternalDatabaseUrl(
  project: Project,
  env: { id: string; name: string; platformBindings: Record<string, unknown> },
  serviceName?: string
): Promise<string | null> {
  const direct = await resolveEnvironmentDatabaseUrl(project, env, serviceName);
  return isExternallyUsableDatabaseUrl(direct) ? direct : null;
}

export async function resolveEnvironmentDatabaseUrl(
  project: Project,
  env: { id: string; name: string; platformBindings: Record<string, unknown> },
  _serviceName?: string
): Promise<string | null> {
  const component = componentRepo.findByEnvironmentAndType(env.id, 'postgres');
  const componentBindings = component?.bindings as Record<string, unknown> | undefined;
  const componentProvider = typeof componentBindings?.provider === 'string' ? componentBindings.provider : undefined;
  if (component && componentProvider) {
    const selectedProject = componentProvider === 'cloudsql'
      ? new SpecStore().getForInspection(project)?.spec.environments[env.name]?.hosting.gcpProjectId : undefined;
    const scope = componentBindings?.providerScope as { projectId?: string } | undefined;
    if (selectedProject && scope?.projectId !== selectedProject) return null;
    const adapterResult = await adapterFactory.getDatabaseOperations(componentProvider, project, { environment: env });
    if (!adapterResult.success && componentProvider === 'cloudsql') {
      // A cached URL cannot establish access to a different or unverified Google project.
      const bound = env.platformBindings.provider === 'cloudrun' && env.platformBindings.projectId;
      if (bound || selectedProject) return null;
    }
    if (adapterResult.success && adapterResult.adapter) {
      const adapterUrl = await adapterResult.adapter.getConnectionUrl(component);
      if (adapterUrl) {
        return adapterUrl;
      }
    }
  }

  const componentUrl =
    typeof componentBindings?.connectionUrl === 'string' && componentBindings.connectionUrl.length > 0
      ? componentBindings.connectionUrl
      : typeof componentBindings?.connectionString === 'string' && componentBindings.connectionString.length > 0
        ? componentBindings.connectionString
        : undefined;
  return componentUrl ?? null;
}

export function maskDatabaseUrl(url: string): string {
  // Mask both username and password: postgres://user:pass@host → postgres://***:***@host
  return url
    .replace(/\/\/([^:@/]+):([^@]*)@/, '//***:***@')
    .replace(/\/\/([^:@/]+)@/, '//***@');
}
