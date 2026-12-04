import { GCP_DATABASE_SETUP_ADDRESS, matchesDedicatedSetupLogin } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';

type Scope = { projectId: string; instanceName: string };
interface Entry {
  address?: string; type?: string; mode?: string; deposed?: unknown; tainted?: boolean; values?: unknown;
  change?: { before?: unknown; after?: unknown; actions?: string[]; importing?: unknown };
}

function setupEntry(rows: Entry[] | undefined) {
  const matches = Array.isArray(rows) ? rows.filter(row => row.address === GCP_DATABASE_SETUP_ADDRESS) : [];
  if (matches.length === 1 && matches[0]?.mode === 'managed' && matches[0].type === 'google_sql_user'
    && !matches[0].deposed && !matches[0].tainted) return matches[0];
}

/** A previous initialization can leave the setup user in state before the app credential is published. */
export function retainedDatabaseSetupLogin(shown: unknown, scope: Scope): boolean {
  const row = setupEntry((shown as { resource_changes?: Entry[] } | null)?.resource_changes);
  const change = row?.change;
  return Boolean(change?.actions?.length === 1 && change.actions[0] === 'delete' && !change.importing
    && change.after === null && matchesDedicatedSetupLogin(change.before, scope));
}

/** Project only proof of this exact engine-owned role. Nothing else in the private state leaves this read. */
export function databaseSetupLoginInState(state: unknown, scope: Scope): boolean {
  const values = (state as { values?: { root_module?: { resources?: Entry[] } } } | null)?.values;
  const row = setupEntry(values?.root_module?.resources);
  return Boolean(row && matchesDedicatedSetupLogin(row.values, scope));
}
