import { z } from 'zod';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';

const row = z.object({
  address: z.string(), type: z.string(), mode: z.literal('managed'), provider_name: z.string(),
  values: z.record(z.string(), z.unknown()), tainted: z.literal(false).optional(), deposed: z.never().optional(), deposed_key: z.never().optional(), index: z.never().optional(),
});
const state = z.object({ values: z.object({ root_module: z.object({ resources: z.array(row), child_modules: z.array(z.unknown()).max(0).optional() }) }) });

export function requireStoreEvidence(value: unknown): asserts value {
  if (!value) throw new Error('The original state store, encryption key or access settings could not be verified.');
}

export function projectStoreTags(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const tags = value as Record<string, unknown>;
  return tags['managed-by'] === 'hypervibe' && tags.purpose === 'project-engine-state';
}

/** Keep the cloud's complete, reviewed bootstrap graph separate from the application's resources. */
export function projectStoreRows(raw: unknown, provider: string, configuration: EngineConfiguration) {
  const parsed = state.safeParse(raw);
  requireStoreEvidence(parsed.success);
  const rows = new Map<string, Record<string, unknown>>();
  for (const resource of parsed.data.values.root_module.resources) {
    requireStoreEvidence(resource.provider_name === 'registry.opentofu.org/hashicorp/' + provider &&
      resource.address.split('.')[0] === resource.type && Object.hasOwn(configuration.resources, resource.address) && !rows.has(resource.address));
    rows.set(resource.address, resource.values);
  }
  requireStoreEvidence(rows.size === Object.keys(configuration.resources).length);
  return (address: string) => rows.get(address)!;
}
