import { createHash } from 'node:crypto';
import { recordedGcpProjectId } from '../services/gcp-environment-target.js';
import { primaryEnvironment } from './environment-purpose.js';
import type { ProjectSpec } from './spec.schema.js';

type EnvironmentBindings = (name: string) => Record<string, unknown> | undefined;

/** Reuse a known project without moving a bound environment. */
export function gcpProjectSelection(spec: ProjectSpec, name: string, bindings: EnvironmentBindings): { projectId?: string; source?: string } {
  const selected = spec.environments[name];
  if (selected?.hosting.provider !== 'cloudrun') return {};
  if (selected.hosting.gcpProjectId || selected.database?.hostEnvironment) return { projectId: selected.hosting.gcpProjectId };
  const primary = primaryEnvironment(spec);
  if (!primary || primary === name || spec.environments[primary]?.hosting.provider !== 'cloudrun') return {};
  const projectId = recordedGcpProjectId(bindings(primary)) ?? spec.environments[primary].hosting.gcpProjectId;
  const current = bindings(name);
  const existingProject = recordedGcpProjectId(current);
  // An existing unpinned deployment keeps its repository connection, even for the same project.
  if (!existingProject || (existingProject === projectId && current?.gcpRuntime !== undefined)) return { projectId, source: primary };
  return {};
}

export function gcpEnvironmentProject(spec: ProjectSpec, name: string, bindings: EnvironmentBindings): string | undefined {
  return gcpProjectSelection(spec, name, bindings).projectId;
}

export function recordGcpProjectDefaults(spec: ProjectSpec, existing: ReadonlySet<string>, bindings: EnvironmentBindings) {
  for (const [name, { hosting }] of Object.entries(spec.environments)) {
    if (existing.has(name) || hosting.provider !== 'cloudrun' || hosting.gcpProjectId) continue;
    const inherited = gcpEnvironmentProject(spec, name, bindings);
    if (inherited) hosting.gcpProjectId = inherited;
  }
}

/** A proposed project ID. Bootstrap verifies the project and reviews any creation. */
export function proposedGcpProjectId(label: string, scope: string): string {
  const name = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 17) || 'app';
  const suffix = createHash('sha256').update(scope).digest('hex').slice(0, 8);
  return `hv-${name}-${suffix}`;
}
