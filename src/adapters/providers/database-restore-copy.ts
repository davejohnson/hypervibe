import { createHash } from 'node:crypto';
import type { DatabaseRestoreCopy } from '../../domain/spec/spec.schema.js';
import type { EngineConfiguration, EngineResourceMapping } from '../../domain/ports/infrastructure-engine.port.js';

export interface DatabaseRecoverySource {
  /** Native source verified against the environment's recorded database binding. */
  source: string;
  database: string;
  point: DatabaseRestoreCopy;
}

/** A different recovery point receives a different server. Retrying the same point keeps its identity. */
export function recoveryCopyName(source: DatabaseRecoverySource): string {
  const point = 'at' in source.point ? new Date(source.point.at).toISOString() : source.point.backupRunId;
  const suffix = createHash('sha256').update(JSON.stringify([source.source, source.database, point])).digest('hex').slice(0, 16);
  return 'hv-recovery-' + suffix;
}

export function addRecoveryCopy<T extends DatabaseRecoverySource>(configuration: EngineConfiguration, addresses: string[],
  source: T | undefined, build: (name: string, selection: T) => object): void {
  const name = source && recoveryCopyName(source);
  const description = source && name
    ? `${name} (copy of the whole PostgreSQL server ${source.source} at ${'at' in source.point ? source.point.at : 'backup ' + source.point.backupRunId}, including ${source.database})`
    : 'PostgreSQL recovery copy';
  const mapping: EngineResourceMapping = { actionId: 'database:restore-copy', kind: 'database', name: description,
    dataBearing: true, billable: true, requiresConfirm: true };
  // Preserve the mapping after removal from the spec so deletion uses the ordinary reviewed engine plan.
  for (const address of addresses) configuration.resources[address] = mapping;
  if (source && name) configuration.files['restore-copy.tf.json'] = build(name, source);
}
