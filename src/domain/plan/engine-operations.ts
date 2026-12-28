import type { EngineChangeAction } from '../ports/infrastructure-engine.port.js';
import type { PlanActionType } from './plan.types.js';

export type MutatingEngineOperation = Exclude<EngineChangeAction, 'noop' | 'read'>;

export interface EnginePlannedOperation {
  address: string;
  operation: MutatingEngineOperation;
  updateOnImport?: true;
}

const MUTATING_OPERATIONS = new Set<string>(['create', 'update', 'delete', 'replace', 'import']);
const LEGACY_PREFIX = 'OpenTofu will ';
const ADOPT_PHRASE = 'adopt the explicitly selected existing';
export const PLAIN_ENGINE_ADDRESS = /^[a-z][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function isMutatingOperation(value: unknown): value is MutatingEngineOperation {
  return typeof value === 'string' && MUTATING_OPERATIONS.has(value);
}

/**
 * Reads structured per-address operations from a verified engine segment.
 * Returns undefined for pre-upgrade segments without `operations`, or when
 * `operations` / `updatedOnImport` disagree with `addresses`.
 */
export function structuredEngineOperations(
  segment: { addresses: readonly string[]; operations?: Readonly<Record<string, unknown>>; updatedOnImport?: readonly string[] } | undefined,
): EnginePlannedOperation[] | undefined {
  if (!segment?.operations || !Array.isArray(segment.addresses) || segment.addresses.length === 0) return undefined;
  const uniqueAddresses = new Set<string>();
  for (const address of segment.addresses) {
    if (typeof address !== 'string' || !address || uniqueAddresses.has(address)) return undefined;
    uniqueAddresses.add(address);
  }
  const opEntries = Object.entries(segment.operations);
  if (opEntries.length !== uniqueAddresses.size) return undefined;

  const updatedSet = new Set<string>();
  if (segment.updatedOnImport !== undefined) {
    if (!Array.isArray(segment.updatedOnImport)) return undefined;
    for (const address of segment.updatedOnImport) {
      if (typeof address !== 'string' || updatedSet.has(address) || !uniqueAddresses.has(address)) return undefined;
      if (segment.operations[address] !== 'import') return undefined;
      updatedSet.add(address);
    }
  }

  const result: EnginePlannedOperation[] = [];
  for (const address of segment.addresses) {
    if (!Object.hasOwn(segment.operations, address)) return undefined;
    const operation = segment.operations[address];
    if (!isMutatingOperation(operation)) return undefined;
    result.push({
      address,
      operation,
      ...(updatedSet.has(address) ? { updateOnImport: true as const } : {}),
    });
  }
  return result;
}

/**
 * Single compatibility parser for pre-upgrade saved plans and stripped public command
 * outputs that carry only the engine's generated `"OpenTofu will ..."` sentence.
 */
export function parseLegacyEngineOperations(
  reason: string | undefined,
  expectedAddresses?: readonly string[],
  options?: { allowTrailingSentences?: boolean },
): EnginePlannedOperation[] | undefined {
  if (typeof reason !== 'string' || !reason.startsWith(LEGACY_PREFIX) || reason.length > 8192) return undefined;
  let body: string;
  if (options?.allowTrailingSentences) {
    const rest = reason.slice(LEGACY_PREFIX.length);
    const sentenceEnd = rest.indexOf('. ');
    if (sentenceEnd >= 0) body = rest.slice(0, sentenceEnd);
    else if (rest.endsWith('.')) body = rest.slice(0, -1);
    else return undefined;
  } else {
    if (!reason.endsWith('.')) return undefined;
    body = reason.slice(LEGACY_PREFIX.length, -1);
  }
  if (!body) return undefined;

  const clauses = body.split(', ');
  if (expectedAddresses && expectedAddresses.length > 0 && expectedAddresses.length !== clauses.length) return undefined;

  const seen = new Set<string>();
  const result: EnginePlannedOperation[] = [];
  for (const [index, clause] of clauses.entries()) {
    const match = /^(create|update|delete|replace|adopt the explicitly selected existing) ([a-z][a-z0-9_]*\.[a-z_][a-z0-9_]*)( and update its settings)?$/.exec(clause);
    if (!match) return undefined;
    const [, verb, address, updated] = match;
    if (!verb || !address) return undefined;
    if (updated && verb !== ADOPT_PHRASE) return undefined;
    if (seen.has(address)) return undefined;
    if (expectedAddresses && expectedAddresses.length > 0 && expectedAddresses[index] !== address) return undefined;
    seen.add(address);
    const operation: MutatingEngineOperation = verb === ADOPT_PHRASE ? 'import' : verb as MutatingEngineOperation;
    result.push({
      address,
      operation,
      ...(updated ? { updateOnImport: true as const } : {}),
    });
  }
  return result;
}

export function hasLegacyEngineOperationClause(reason: string | undefined): boolean {
  return typeof reason === 'string' && /\bOpenTofu will /i.test(reason);
}

/** Group-level action type matching translateEnginePlan ranking (delete + create = replace). */
export function engineGroupActionType(operations: readonly EnginePlannedOperation[]): Exclude<PlanActionType, 'noop'> {
  const kinds = new Set(operations.map(entry => entry.operation));
  if (kinds.has('delete')) return kinds.has('create') ? 'replace' : 'destroy';
  if (kinds.has('replace')) return 'replace';
  if (kinds.has('create')) return 'create';
  return 'update';
}
