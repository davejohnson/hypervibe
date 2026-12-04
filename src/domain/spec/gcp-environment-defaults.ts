import { createHash } from 'node:crypto';
import { primaryEnvironment } from './environment-purpose.js';
import type { ProjectSpec } from './spec.schema.js';

export function primaryCloudSqlHost(spec: ProjectSpec) {
  const name = primaryEnvironment(spec);
  if (!name) return;
  const environment = spec.environments[name];
  const database = environment?.database;
  if (environment?.production !== false && environment?.hosting.provider === 'cloudrun'
    && database?.provider === 'cloudsql' && database.placement !== 'app' && !database.hostEnvironment) {
    return { name, hosting: environment.hosting, database };
  }
}

/** A proposed project ID. Bootstrap verifies the project and reviews any creation. */
export function proposedGcpProjectId(label: string, scope: string): string {
  const name = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 17) || 'app';
  const suffix = createHash('sha256').update(scope).digest('hex').slice(0, 8);
  return `hv-${name}-${suffix}`;
}
