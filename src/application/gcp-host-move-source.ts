import { isDeepStrictEqual } from 'node:util';
import { gcpDedicatedDatabaseOwner } from './gcp-database-location.js';
import type { HostRestoreReview } from './gcp-host-restore-rehearsal.js';

export type HostedSourceChange = 'keep' | 'unprotect' | 'remove';
type SourceResource = { project?: string; name?: string; instance?: string; region?: string; connection_name?: string;
  settings?: { user_labels?: Record<string,string>; deletion_protection_enabled?: boolean }[]; deletion_protection?: boolean };
function sourceRow(address: string, value: SourceResource | undefined, source: HostRestoreReview['source'], env: string) {
  if (!value || value.project !== source.project) return false;
  if (address === 'google_sql_database_instance.db') return value.name === source.instance && value.connection_name === source.connection
    && value.region === source.connection.split(':')[1] && gcpDedicatedDatabaseOwner(value.settings?.[0]?.user_labels, env);
  if (value.instance !== source.instance) return false;
  return address === 'google_sql_database.app' && value.name === 'app' || address === 'google_sql_user.app_setup' && value.name === 'hv_app_setup'
    || address === 'google_sql_user.worker_waker' && !!source.worker && value.name === source.worker;
}

/** The only cross-project change is a SQL tenant. The child's engine owns only its reviewed source. */
export function reviewHostedSourceChange(raw: unknown, mode: HostedSourceChange, source: HostRestoreReview['source'], env: string): boolean {
  const rows = (raw as { resource_changes?: { address?: string; type?: string; mode?: string; deposed?: string;
    change?: { actions?: string[]; importing?: unknown; before?: SourceResource; after?: SourceResource; after_unknown?: unknown } }[] })?.resource_changes;
  if (!Array.isArray(rows)) return false;
  const sql = rows.filter(r => r.type?.startsWith('google_sql_') || r.address?.startsWith('google_sql_'));
  if (sql.filter(r => r.address === 'google_sql_database_instance.db').length !== 1) return false;
  return sql.every(r => {
    if (r.deposed || r.mode !== 'managed' || !r.address || r.change?.importing || !sourceRow(r.address, r.change?.before, source, env)) return false;
    const op = r.change?.actions, before = r.change?.before, after = r.change?.after;
    if (isDeepStrictEqual(op,['no-op'])) return true;
    if (mode === 'remove') return isDeepStrictEqual(op,['delete']) && !after;
    if (mode !== 'unprotect' || r.address !== 'google_sql_database_instance.db' || !isDeepStrictEqual(op,['update']) || !before || !after
      || !sourceRow(r.address, after, source, env) || after.deletion_protection !== false || after.settings?.[0]?.deletion_protection_enabled !== false
      || JSON.stringify(r.change?.after_unknown ?? {}).includes('true')) return false;
    const stripped = (v: SourceResource) => ({ ...v, deletion_protection: false, settings: v.settings?.map(s => ({ ...s, deletion_protection_enabled: false })) });
    return isDeepStrictEqual(stripped(before),stripped(after));
  });
}
