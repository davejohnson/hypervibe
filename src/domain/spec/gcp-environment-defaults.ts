import { createHash } from 'node:crypto';
import { primaryEnvironment } from './environment-purpose.js';
import type { ProjectSpec } from './spec.schema.js';

/** Keep the repository connection as the default unless the app uses one explicit Google project. */
export function recordGcpProjectDefaults(spec: ProjectSpec, existing: ReadonlySet<string>) {
  const environments = Object.entries(spec.environments).filter(([, env]) => env.hosting.provider === 'cloudrun');
  const primaryName = primaryEnvironment(spec);
  const primary = environments.find(([name]) => name === primaryName);
  const configured = environments.filter(([name, env]) => existing.has(name) || env.hosting.gcpProjectId);
  const projects = new Set(configured.map(([, env]) => env.hosting.gcpProjectId));
  const projectId = primary ? primary[1].hosting.gcpProjectId : projects.size === 1 ? configured[0]?.[1].hosting.gcpProjectId : undefined;
  if (!projectId) return;
  for (const [name, env] of environments) {
    if (!existing.has(name) && !env.database?.hostEnvironment) env.hosting.gcpProjectId ??= projectId;
  }
}

/** A proposed project ID. Bootstrap verifies the project and reviews any creation. */
export function proposedGcpProjectId(label: string, scope: string): string {
  const name = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 17) || 'app';
  const suffix = createHash('sha256').update(scope).digest('hex').slice(0, 8);
  return `hv-${name}-${suffix}`;
}
