import { reviewedAccess } from './access-review.js';
import {
  ENGINE_ACTION_TYPE,
  engineSegmentOf,
  type EngineActionSegment,
  type EngineAddressOutcome,
  type EngineChangeAction,
  type EngineConfiguration,
  type EngineResourceChange,
} from '../../../domain/ports/infrastructure-engine.port.js';
import { parseLegacyEngineOperations, structuredEngineOperations } from '../../../domain/plan/engine-operations.js';
import type { PlanAction, PlanFieldDiff } from '../../../domain/plan/plan.types.js';

interface RawResourceChange {
  address?: unknown;
  type?: unknown;
  mode?: unknown;
  change?: {
    actions?: unknown;
    before?: unknown;
    after?: unknown;
    after_unknown?: unknown;
    before_sensitive?: unknown;
    after_sensitive?: unknown;
    importing?: unknown;
  };
}

// These provider attributes identify the same database copy and contain only its generated name.
const copyNames: Record<string, { provider: string; field: string }> = {
  google_sql_database_instance: { provider: 'gcp', field: 'name' },
  aws_rds_cluster: { provider: 'aws', field: 'cluster_identifier' },
  aws_rds_cluster_instance: { provider: 'aws', field: 'identifier' },
  azurerm_postgresql_flexible_server: { provider: 'azure', field: 'name' },
  azurerm_private_endpoint: { provider: 'azure', field: 'name' },
  azurerm_postgresql_flexible_server_active_directory_administrator: { provider: 'azure', field: 'server_name' },
};

function previousRecoveryCopy(raw: RawResourceChange): string | undefined {
  const field = typeof raw.type === 'string' && copyNames[raw.type]?.field;
  if (!field || raw.address !== raw.type + '.restore_copy') return;
  const before = raw.change?.before;
  const sensitive = raw.change?.before_sensitive;
  if (!before || typeof before !== 'object' || sensitive === true
    || (sensitive && typeof sensitive === 'object' && containsSensitive((sensitive as Record<string, unknown>)[field]))) return;
  const value = (before as Record<string, unknown>)[field];
  if (typeof value !== 'string') return;
  const pattern = raw.type === 'aws_rds_cluster_instance' ? /^(hv-recovery-[a-f0-9]{16})-writer$/ : /^(hv-recovery-[a-f0-9]{16})$/;
  return pattern.exec(value)?.[1];
}

function classify(actions: unknown): EngineChangeAction | 'unsupported' {
  if (!Array.isArray(actions)) return 'unsupported';
  const key = actions.join(',');
  switch (key) {
    case 'no-op': return 'noop';
    case 'create': return 'create';
    case 'update': return 'update';
    case 'delete': return 'delete';
    case 'read': return 'read';
    case 'delete,create':
    case 'create,delete': return 'replace';
    // `forget` removes a resource from state without destroying it; it is an
    // ownership change that needs its own reviewed workflow.
    default: return 'unsupported';
  }
}

function containsSensitive(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(containsSensitive);
  if (value && typeof value === 'object') return Object.values(value).some(containsSensitive);
  return false;
}

export function changedPaths(before: unknown, after: unknown, afterUnknown: unknown, path: Array<string | number> = []): Array<Array<string | number>> {
  // OpenTofu omits unknown values from `after`. A true marker may cover an
  // entire block, so keep the ancestor and require approval for any cost below it.
  if (afterUnknown === true) return [path];
  const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const left = object(before); const right = object(after); const unknown = object(afterUnknown);
  const keys = new Set([...Object.keys(left), ...Object.keys(right), ...Object.keys(unknown)]);
  if (!keys.size) return Object.is(before, after) || JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
  const list = Array.isArray(before) || Array.isArray(after) || Array.isArray(afterUnknown);
  return [...keys].flatMap(key => changedPaths(left[key], right[key], unknown[key], [...path, list ? Number(key) : key]));
}

function overlapsCostPath(changed: Array<string | number>, attribute: string): boolean {
  const cost = attribute.split('.');
  // A changed/unknown parent includes the configured cost leaf. A configured
  // parent likewise includes all its changed leaves. Siblings do not overlap.
  return changed.slice(0, cost.length).every((step, index) => cost[index] === '*'
    ? typeof step === 'number' : cost[index] === step);
}

export interface ParsedEnginePlan {
  changes: EngineResourceChange[];
  /** Addresses whose action Hypervibe cannot represent; any entry blocks the plan. */
  unsupported: string[];
}

export function parseEnginePlan(json: string): ParsedEnginePlan {
  const document = JSON.parse(json) as { resource_changes?: RawResourceChange[]; errored?: boolean };
  if (document.errored) throw new Error('OpenTofu reported an errored plan; it cannot be reviewed or applied.');
  const changes: EngineResourceChange[] = [];
  const unsupported: string[] = [];
  for (const raw of document.resource_changes ?? []) {
    if (typeof raw.address !== 'string' || typeof raw.type !== 'string') {
      throw new Error('OpenTofu plan contains a resource change without an address.');
    }
    const classified = classify(raw.change?.actions);
    const importing = raw.change?.importing;
    // A single reviewed import can include an in-place update. Never drop
    // adoption from the review to make room for a destructive operation.
    if (classified === 'unsupported' || (importing != null && (
      (classified !== 'noop' && classified !== 'update') || typeof importing !== 'object' ||
      !('id' in importing) || typeof importing.id !== 'string' || !importing.id.trim()
    ))) {
      unsupported.push(raw.address);
      continue;
    }
    if (raw.mode === 'data' || classified === 'read') continue;
    const action = importing == null ? classified : 'import';
    const paths = classified === 'noop' ? [] : changedPaths(raw.change?.before, raw.change?.after, raw.change?.after_unknown);
    const { facts: access, approve } = reviewedAccess(raw.type, raw.change ?? {}, classified, paths);
    const oldCopy = (action === 'delete' || action === 'replace') && previousRecoveryCopy(raw);
    changes.push({
      ...(oldCopy && { previousRecoveryCopy: oldCopy }),
      ...(access.length ? { access } : {}),
      ...(approve ? { accessNeedsApproval: true } : {}),
      address: raw.address,
      type: raw.type,
      action,
      ...(action === 'import' && classified === 'update' && { updateOnImport: true }),
      changedAttributes: [...new Set(paths.map(path => String(path[0] ?? '*')))].sort(),
      changedAttributePaths: paths,
      hasSensitiveValues: containsSensitive(raw.change?.before_sensitive) || containsSensitive(raw.change?.after_sensitive),
    });
  }
  return { changes, unsupported };
}

const ACTION_RANK: Record<EngineChangeAction, number> = { noop: 0, read: 0, update: 1, import: 2, create: 3, replace: 4, delete: 5 };

export interface EnginePlanTranslation {
  actions: PlanAction[];
  /** Human-readable reasons the plan must not be applied. */
  blockers: string[];
  /** Addresses in engine state that OpenTofu would delete although no declared resource maps them. */
  unmanagedDeletes: string[];
}

/**
 * Translates an engine plan into Hypervibe actions. Every engine change must
 * map to exactly one declared resource; anything unmapped or outside the
 * configuration's declared scope blocks the plan rather than being applied
 * silently.
 */
export function translateEnginePlan(params: {
  provider: string;
  parsed: ParsedEnginePlan;
  environmentState?: boolean;
  configuration: EngineConfiguration;
  segment: Omit<EngineActionSegment, 'addresses'>;
}): EnginePlanTranslation {
  const blockers = params.parsed.unsupported.map((address) =>
    `OpenTofu proposed an unsupported action for ${address}; Hypervibe will not apply it.`);
  const grouped = new Map<string, { changes: EngineResourceChange[] }>();
  const unmanagedDeletes: string[] = [];
  const mappings = { ...params.configuration.resources };
  for (const change of params.parsed.changes) {
    // Removing restoreCopy drops it from the generated configuration. Its managed state contains the
    // original provider address and refreshed native name. An unrelated unmapped delete stays blocked.
    if (!mappings[change.address] && params.environmentState && change.action === 'delete' && change.previousRecoveryCopy
      && copyNames[change.type]?.provider === params.provider) {
      mappings[change.address] = { actionId: 'database:restore-copy', kind: 'database', name: change.previousRecoveryCopy,
        dataBearing: true, billable: true, requiresConfirm: true };
    }
    // Removing a plugin service extension's private Cloud Run invoker (or the extension/service itself)
    // drops its IAM member resource; map that exact deletion cleanly with mandatory confirmation.
    const retiredExtInvoker = !mappings[change.address] && params.environmentState && change.action === 'delete'
      && params.provider === 'gcp' && change.type === 'google_cloud_run_v2_service_iam_member'
      ? /^google_cloud_run_v2_service_iam_member\.([a-z_][a-z0-9_]*)_ext_([a-z0-9_]+)_([a-z0-9_]{1,32})$/.exec(change.address)
      : null;
    if (retiredExtInvoker) {
      const [, serviceKey, extKey, memberKey] = retiredExtInvoker;
      mappings[change.address] = {
        actionId: `service-invoker:${serviceKey}:${extKey}:${memberKey}`,
        kind: 'service',
        name: `Private invoker access for ${serviceKey}`,
        requiresConfirm: true,
      };
    }
    const mapping = mappings[change.address];
    if (!mapping) {
      if (change.action === 'delete') unmanagedDeletes.push(change.address);
      if (change.action !== 'noop') {
        blockers.push(`OpenTofu proposed ${change.action} for ${change.address}, which this plan does not manage.`);
      }
      continue;
    }
    const entry = grouped.get(mapping.actionId) ?? { changes: [] };
    entry.changes.push(change);
    grouped.set(mapping.actionId, entry);
  }

  const actions: PlanAction[] = [];
  for (const [actionId, { changes }] of grouped) {
    const mapping = mappings[changes[0]!.address]!;
    const dominant = changes.reduce((best, change) =>
      ACTION_RANK[change.action] > ACTION_RANK[best.action] ? change : best);
    // Deleting one resource while creating its successor (a service becoming a worker pool) is a replacement.
    const succession = changes.some((change) => change.action === 'delete') && changes.some((change) => change.action === 'create');
    const type = succession ? ENGINE_ACTION_TYPE.replace : ENGINE_ACTION_TYPE[dominant.action as Exclude<EngineChangeAction, 'read'>];
    const destructive = changes.some((change) => change.action === 'delete' || change.action === 'replace');
    let removal = '';
    if (actionId === 'database:restore-copy' && destructive) {
      const oldCopies = new Set(changes.filter(c => c.action === 'delete' || c.action === 'replace').map(c => c.previousRecoveryCopy));
      if (oldCopies.size !== 1 || oldCopies.has(undefined)) {
        blockers.push('The database copy selected for removal could not be identified.');
        continue;
      }
      removal = ' This removes the existing database copy ' + [...oldCopies][0] + '.';
    }
    const adopting = changes.some((change) => change.action === 'import');
    // A database major-version change is irreversible and needs its own explicit approval.
    // Resizing in place changes the bill without creating anything.
    const costChange = changes.some((change) => (change.action === 'update' || change.updateOnImport)
      && mappings[change.address]?.costAttributes?.some(attribute =>
        change.changedAttributePaths.some(path => overlapsCostPath(path, attribute))));
    const majorUpgrade = changes.some((change) => (change.action === 'update' || change.updateOnImport) && change.changedAttributes.includes('database_version'));
    // Field lists help review changes to existing resources; for creates and deletes they are noise.
    const diff: PlanFieldDiff[] = changes
      .filter((change) => change.action === 'update' || change.action === 'replace' || change.updateOnImport)
      // Name the changed leaf (never its value), so "template" does not hide which setting inside it moves.
      .flatMap((change) => [...new Set(change.changedAttributePaths.map((path) => path.join('.') || '*'))].sort()
        .map((field) => ({ field: `${change.type}.${field}` })));
    const mutatingChanges = changes.filter((change) => change.action !== 'noop');
    const mutating = mutatingChanges.map((change) => change.address);
    const operations = Object.fromEntries(mutatingChanges.map((change) => [change.address, change.action]));
    const updatedOnImport = mutatingChanges
      .filter((change) => change.action === 'import' && change.updateOnImport)
      .map((change) => change.address);
    const access = changes.flatMap(change => (change.access ?? []).map(fact => ({ ...fact, field: change.address + '.' + fact.field })));
    const accessChanges = access.filter(fact => fact.from !== fact.to);
    const confirmAccess = changes.some(change => change.accessNeedsApproval
      || (change.type === 'google_cloud_run_v2_service_iam_member' && change.action === 'create'));
    diff.push(...accessChanges);
    actions.push({
      id: actionId,
      type,
      resource: { kind: mapping.kind, name: mapping.name, provider: params.provider },
      verified: true,
      reason: type === 'noop'
        ? 'OpenTofu reports no changes.'
        : `OpenTofu will ${mutatingChanges.map((c) => c.action === 'import'
          ? `adopt the explicitly selected existing ${c.address}${c.updateOnImport ? ' and update its settings' : ''}` : `${c.action} ${c.address}`).join(', ')}.${removal}`,
      ...(diff.length ? { diff } : {}),
      ...(changes.some(change => (change.action === 'delete' || change.action === 'replace')
        && mappings[change.address]?.dataBearing) ? { dataBearing: true } : {}),
      ...(costChange || (mapping.billable && (dominant.action === 'create' || dominant.action === 'replace')) ? { billable: true } : {}),
      // Replacing, deleting or adopting anything is never implied by approving the plan as a whole.
      ...(destructive || adopting || majorUpgrade || costChange || confirmAccess || (type !== 'noop' && mapping.requiresConfirm) ? { requiresConfirm: true } : {}),
      ...(type === 'noop' ? (access.length ? { metadata: { access } } : {}) : {
        metadata: {
          ...(access.length ? { access } : {}),
          engineSegment: {
            ...params.segment,
            addresses: mutating,
            operations,
            ...(updatedOnImport.length ? { updatedOnImport } : {}),
          } satisfies EngineActionSegment,
          ...(adopting ? { engineAdopt: true } : {}),
          ...(majorUpgrade ? { engineMajorUpgrade: true } : {}),
        },
      }),
    });
  }
  return { actions: actions.sort((a, b) => a.id.localeCompare(b.id)), blockers, unmanagedDeletes };
}

/**
 * Interprets `tofu apply -json` events. Only an explicit completion proves
 * success; a started change without a terminal event is unknown and must be
 * observed before any retry.
 */
export function interpretApplyEvents(stdout: string, addresses: string[]): Record<string, EngineAddressOutcome> {
  const outcomes: Record<string, EngineAddressOutcome> = Object.fromEntries(addresses.map((a) => [a, 'not_started']));
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let event: { type?: string; hook?: { resource?: { addr?: string } }; diagnostic?: { address?: string; severity?: string } };
    try { event = JSON.parse(line); } catch { continue; }
    const address = event.hook?.resource?.addr ?? event.diagnostic?.address;
    if (!address || !(address in outcomes)) continue;
    if (event.type === 'apply_start' && outcomes[address] === 'not_started') outcomes[address] = 'unknown';
    else if (event.type === 'apply_complete') outcomes[address] = 'succeeded';
    else if (event.type === 'apply_errored') outcomes[address] = 'failed';
    else if (event.type === 'diagnostic' && event.diagnostic?.severity === 'error' && outcomes[address] !== 'succeeded') {
      outcomes[address] = 'failed';
    }
  }
  return outcomes;
}

/** Whether a planned action creates this resource. Prefers structured segment operations; falls back to legacy reasons. */
export function actionCreates(action: Pick<PlanAction, 'reason' | 'metadata'> | undefined, address: string): boolean {
  if (!action) return false;
  const segment = engineSegmentOf(action);
  if (segment?.operations !== undefined) {
    const ops = structuredEngineOperations(segment);
    return Boolean(ops?.some((entry) => entry.address === address && entry.operation === 'create'));
  }
  const legacy = parseLegacyEngineOperations(action.reason, undefined, { allowTrailingSentences: true });
  return Boolean(legacy?.some((entry) => entry.address === address && entry.operation === 'create'));
}
