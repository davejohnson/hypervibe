import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { reviewDedicatedSetupInstance } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { observeDedicatedCloudSql } from './dedicated-cloud-sql-observation.js';
import type { EngineContext } from './infrastructure-engine.js';

export const workerIamFlag = 'cloudsql.iam_authentication';
type Flag = { name: string; value: string };
export async function hostWorkerSettings(project: Project, context: EngineContext, env: EnvironmentSpec) {
  const observed = await observeDedicatedCloudSql(project, context.environment, env, context.adapter);
  if (!observed) return;
  const result = await observed.read('', new URLSearchParams({ fields: 'project,name,region,connectionName,createTime,settings(databaseFlags,dataApiAccess)' }));
  if (result.status !== 200) return;
  const { database: location } = observed;
  const instance = await result.json() as {
    project?: string; name?: string; region?: string; connectionName?: string; createTime?: string; settings?: {
      dataApiAccess?: string; databaseFlags?: Flag[]
    }
  };
  if (instance.project !== context.gcpProjectId || instance.name !== location.instanceName || instance.region !== context.region
    || instance.connectionName !== observed.database.connectionName || !observed.createdAt || instance.createTime !== observed.createdAt || !instance.settings) return;
  const flags = instance.settings.databaseFlags ?? [];
  if (!Array.isArray(flags) || flags.some(flag => !flag || typeof flag.name !== 'string' || typeof flag.value !== 'string')
    || new Set(flags.map(flag => flag.name)).size !== flags.length) return;
  const original = flags.map(({ name, value }) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name));
  const desired = [...original.filter(flag => flag.name !== workerIamFlag), { name: workerIamFlag, value: 'on' }].sort((a, b) => a.name.localeCompare(b.name));
  return {
    desired, changed: instance.settings.dataApiAccess !== 'ALLOW_DATA_API' || !isDeepStrictEqual(original, desired),
    fingerprint: canonicalJsonSha256([instance.createTime, original, instance.settings.dataApiAccess ?? null])
  };
}
interface WorkerInstance {
  settings?: Array<{ database_flags?: Flag[]; data_api_access?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

function containsUnknown(value: unknown): boolean {
  return value === true || (typeof value === 'object' && value !== null && Object.values(value).some(containsUnknown));
}

const WORKER_FIELD = /^google_sql_database_instance\.settings\.0\.(data_api_access|database_flags)(\.|$)/;
const ENFORCEMENT_FIELD = /^google_sql_database_instance\.(db\.)?settings\.0\.connector_enforcement$/;

/** Reads a translated plan's changed fields on the host: whether anything but the worker settings moves, and whether an older host gains connector enforcement with them. */
export function workerSettingsFields(fields: string[]): { unrelated: boolean; refusesDirectConnections: boolean } {
  return { unrelated: fields.some(field => !WORKER_FIELD.test(field) && !ENFORCEMENT_FIELD.test(field)), refusesDirectConnections: fields.some(field => ENFORCEMENT_FIELD.test(field)) };
}

/**
 * Approve only the two worker settings on the server. All other planned values must stay known and unchanged, except
 * that a host created before connector enforcement may gain it here: every plan of that host carries the same tightening.
 */
export function reviewHostWorkerSettings(shown: unknown, scope: { projectId: string; region: string; instanceName: string; environmentId: string }, desired: Flag[]) {
  if (reviewDedicatedSetupInstance(shown, scope) !== 'present') return false;
  type Change = { before?: WorkerInstance; after?: WorkerInstance; importing?: unknown; after_unknown?: unknown };
  const rows = (shown as { resource_changes?: Array<{ address?: string; change?: Change }> }).resource_changes ?? [];
  const change = rows.find(row => row.address === 'google_sql_database_instance.db')?.change;
  if (!change?.before || !change.after || change.importing || containsUnknown(change.after_unknown)) return false;
  if (change.before.settings?.length !== 1 || change.after.settings?.length !== 1) return false;
  const { database_flags: oldFlags, data_api_access: _oldAccess, ...before } = change.before.settings[0]!;
  const { database_flags: flags, data_api_access: access, ...after } = change.after.settings[0]!;
  if (after.connector_enforcement === 'REQUIRED') before.connector_enforcement = 'REQUIRED';
  const ordered = (values: Flag[]) => values.map(({ name, value }) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name));
  const otherFlags = (values: Flag[]) => ordered(values.filter(flag => flag.name !== workerIamFlag));
  if (!Array.isArray(flags) || oldFlags != null && !Array.isArray(oldFlags)) return false;
  return access === 'ALLOW_DATA_API' && isDeepStrictEqual(ordered(flags), desired)
    && isDeepStrictEqual(otherFlags(oldFlags ?? []), otherFlags(desired))
    && isDeepStrictEqual({ ...change.before, settings: before }, { ...change.after, settings: after });
}
