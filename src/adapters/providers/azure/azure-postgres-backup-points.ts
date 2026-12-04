import { nativeRecoveryTime } from '../../../domain/services/native-recovery-time.js';
import { ARM, AZURE_SCOPES, azureRest, type AzureTokenProvider } from './azure-ops.client.js';

const backupType = 'Microsoft.DBforPostgreSQL/flexibleServers/backups';
const apiVersion = '2024-08-01';

interface Backup {
  name?: unknown; id?: unknown; type?: unknown;
  properties?: { source?: string; backupType?: string; completedTime?: string };
}

/** Lists only the verified server's automatic full backups. Incomplete lists cannot establish the latest backup. */
export async function latestAzurePostgresBackup(tokens: AzureTokenProvider, serverId: string): Promise<string | undefined> {
  const list = new URL(`${ARM}${serverId}/backups`);
  list.searchParams.set('api-version', apiVersion);
  let next = list.href;
  let latest: string | undefined;
  const seen = new Set<string>();
  for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
    if (seen.has(next)) return;
    seen.add(next);
    const page = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', next);
    if (page.status !== 200 || !Array.isArray(page.body.value)) return;
    for (const backup of page.body.value as Backup[]) {
      if (!backup || typeof backup.name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(backup.name)
        || typeof backup.id !== 'string' || backup.id.toLowerCase() !== `${serverId}/backups/${backup.name}`.toLowerCase()
        || typeof backup.type !== 'string' || backup.type.toLowerCase() !== backupType.toLowerCase()) return;
      if (backup.properties?.source === 'Customer Initiated') continue;
      if (backup.properties?.source !== 'Automatic' || backup.properties.backupType !== 'Full') return;
      const completed = nativeRecoveryTime(backup.properties.completedTime);
      if (!completed) return;
      if (!latest || completed > latest) latest = completed;
    }
    if (page.body.nextLink === undefined || page.body.nextLink === null) return latest;
    if (typeof page.body.nextLink !== 'string') return;
    const link = new URL(page.body.nextLink);
    if (link.origin !== list.origin || link.pathname.toLowerCase() !== list.pathname.toLowerCase()
      || link.username || link.password || link.hash || link.searchParams.get('api-version') !== apiVersion) return;
    next = link.href;
  }
}
