import { createHash } from 'node:crypto';

/** A proposed project ID. Bootstrap verifies the project and reviews any creation. */
export function proposedGcpProjectId(label: string, scope: string): string {
  const name = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 17) || 'app';
  const suffix = createHash('sha256').update(scope).digest('hex').slice(0, 8);
  return `hv-${name}-${suffix}`;
}
