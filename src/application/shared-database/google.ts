import { cloudRunJobRequest } from '../../adapters/providers/gcp/gcp-cloud-run.client.js';
import { sqlAdmin } from '../../adapters/providers/gcp/gcp-data.client.js';
import { readSecretVersionValue } from '../../adapters/providers/gcp/gcp-secret-manager.client.js';
import { setCloudSqlLoginPassword, withCloudSqlSession } from '../infrastructure-engine-database.js';
import { recoverTerminalTransferResources, runTransferJob, sameGcpProject, scopedCloudRunName, type TransferResources } from '../migration-transfer-gcp.js';
import { observeRecordedSecret } from '../gcp-secret-recorded.js';
import { recordSecretVersionMetadata, writeSecretVersion } from '../infrastructure-engine.js';
import { SERVER_BUSY } from './administrator.js';
import type { SeenServer, SharedDatabaseCloud } from './ports.js';

interface ListedInstance {
  name?: string; connectionName?: string; createTime?: string; project?: string; region?: string; state?: string; databaseVersion?: string; instanceType?: string;
  settings?: { userLabels?: Record<string, string>; deletionProtectionEnabled?: boolean; backupConfiguration?: { enabled?: boolean; backupTier?: string } };
}

interface OlderJob {
  name?: string; uid?: string; creator?: string; labels?: Record<string, string>;
  template?: { template?: { serviceAccount?: string; containers?: Array<{ env?: Array<{ name?: string; valueSource?: { secretKeyRef?: { secret?: string; version?: string } } }> }>;
    volumes?: Array<{ cloudSqlInstance?: { instances?: string[] } }> } };
}

/**
 * Google Cloud behind the module's ports: Cloud SQL's admin interface, Secret
 * Manager and the Cloud SQL connector, all as the app's deployment identity.
 * The deployment account also identifies jobs an older move did not journal.
 */
export function googleSharedDatabaseCloud(access: { token: string; operatorToken?: string; credentials: () => Record<string, unknown>; jobs?: { region: string; runtimeServiceAccountEmail: string; environmentLabel: string } }): SharedDatabaseCloud {
  const { token } = access;
  return {
    async listServers(gcpProjectId) {
      const servers: SeenServer[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 50; page++) {
        let response: Response;
        try {
          response = await sqlAdmin(token, gcpProjectId, `instances${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ''}`);
        } catch {
          return { state: 'unknown', reason: 'Google could not be reached to list this project\'s database servers. Nothing was planned; try again.' };
        }
        if (!response.ok) return { state: 'unknown', reason: `Google did not list this project's database servers (HTTP ${response.status}). Nothing was planned.` };
        const body = await response.json() as { items?: ListedInstance[]; nextPageToken?: string; warnings?: unknown[] };
        // Google answers 200 with warnings when a region could not be reached: the list is then not the whole list.
        if (Array.isArray(body.warnings) && body.warnings.length) return { state: 'unknown', reason: 'Google could not reach every region while listing this project\'s database servers, so the list may be incomplete. Nothing was planned; try again.' };
        for (const item of body.items ?? []) {
          if (typeof item.name !== 'string' || typeof item.region !== 'string') return { state: 'unknown', reason: 'Google listed a database server without a name or region. Nothing was planned.' };
          const postgres = /^POSTGRES_[1-9][0-9]$/.test(item.databaseVersion ?? '');
          const backups = item.settings?.backupConfiguration;
          const labels = item.settings?.userLabels ?? {};
          servers.push({ instanceName: item.name, region: item.region, runnable: item.state === 'RUNNABLE',
            ...(typeof item.settings?.deletionProtectionEnabled === 'boolean' && { deletionProtection: item.settings.deletionProtectionEnabled }),
            ...(postgres && item.project === gcpProjectId && item.instanceType === 'CLOUD_SQL_INSTANCE' ? { nativeConnectionName: item.connectionName, createdAt: item.createTime } : {}),
            ...(postgres ? { majorVersion: Number(item.databaseVersion!.slice(9)) } : {}), labels,
            ...(postgres && item.project === gcpProjectId && item.instanceType === 'CLOUD_SQL_INSTANCE'
              && backups?.backupTier === 'STANDARD' && typeof backups.enabled === 'boolean'
              ? { automatedBackups: backups.enabled } : {}) });
        }
        pageToken = body.nextPageToken;
        if (!pageToken) return { state: 'listed', servers };
      }
      return { state: 'unknown', reason: 'This project has more database servers than Hypervibe could list. Nothing was planned.' };
    },

    async setServerLogin(gcpProjectId, instanceName, login, password) {
      const users = await sqlAdmin(token, gcpProjectId, `instances/${instanceName}/users`);
      if (!users.ok) return { success: false, status: 'blocked', message: `Listing the shared database server's logins returned HTTP ${users.status}.` };
      const exists = ((await users.json() as { items?: Array<{ name?: string }> }).items ?? []).some((item) => item.name === login);
      const set = await setCloudSqlLoginPassword(token, gcpProjectId, instanceName, login, password, exists);
      if (set === 'done') return undefined;
      // Cloud SQL runs one change per server at a time; a second one is turned away, not queued.
      return set.error === 'HTTP 409' ? { success: false, status: 'pending', message: SERVER_BUSY } : set;
    },

    observeConnectionSecret: (gcpProjectId, secretId) => observeRecordedSecret(token, gcpProjectId, secretId),

    readSecretVersion: (gcpProjectId, secretId, version) => readSecretVersionValue(token, gcpProjectId, secretId, version),
    publishConnectionSecret: (gcpProjectId, secretId, labels, value) => writeSecretVersion(token, gcpProjectId, secretId, labels, value),
    relabelConnectionSecret: recordSecretVersionMetadata,

    withSession: (target, work) => withCloudSqlSession(access.credentials(), target.connectionName, target.user, target.password, target.database,
      (client) => work({ query: (text, values) => client.query(text, values) }), access.operatorToken),

    async earlierCopyJobs(gcpProjectId, source, target) {
      if (!access.jobs) return undefined;
      const scope = { gcpProjectId, region: access.jobs.region };
      const context = { ...scope, token: async () => token };
      const ownsRef = async (seen: string | undefined, id: string) => {
        if (seen === id) return true;
        const ref = /^projects\/([^/]+)\/secrets\/([^/]+)$/.exec(seen ?? '');
        return !!ref && ref[2] === id && sameGcpProject(context, ref[1]!);
      };
      const found: TransferResources[] = [];
      const pages = new Set<string>();
      let pageToken = '';
      // Older jobs have a random name and no environment label. Only ask for their identities and pinned
      // secret references. Neither the script, secret values nor literal environment variables are read.
      const fields = 'nextPageToken,jobs(name,uid,creator,labels,template(template(serviceAccount,containers(env(name,valueSource(secretKeyRef))),volumes(cloudSqlInstance(instances)))))';
      for (let page = 0; page < 100; page++) {
        const query = new URLSearchParams({ fields, pageSize: '100', ...(pageToken && { pageToken }) });
        const response = await cloudRunJobRequest(token, scope, `?${query}`);
        if (!response.ok) return undefined;
        const inventory = await response.json() as { jobs?: OlderJob[]; nextPageToken?: string };
        if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory) || Object.keys(inventory).some(key => key !== 'jobs' && key !== 'nextPageToken')
          || (inventory.jobs !== undefined && !Array.isArray(inventory.jobs))) return undefined;
        for (const job of inventory.jobs ?? []) {
          if (typeof job?.name !== 'string') return undefined;
          const jobId = job.name.split('/').pop()!;
          if (!/^hv-migrate-database-[a-f0-9]{16}$/.test(jobId)) continue;
          const task = job.template?.template;
          const env = task?.containers?.[0]?.env;
          if (task?.containers?.length !== 1 || !Array.isArray(env)) return undefined;
          if (!env.some(entry => entry.name === 'MOVE_RESET_TARGET')) continue;
          const ref = (name: string) => env.find(entry => entry.name === name)?.valueSource?.secretKeyRef;
          const destination = ref('DATABASE_URL');
          if (!destination?.secret) return undefined;
          if (destination.secret.split('/').pop() !== target.secretId) continue;
          const mounts = task?.volumes?.flatMap(volume => volume.cloudSqlInstance?.instances ?? []);
          const ownershipToken = job.labels?.['hv-transfer'];
          if (!await scopedCloudRunName(context, job.name, new RegExp(`^jobs/${jobId}$`))
            || !/^[1-9][0-9]*$/.test(ref('SOURCE_DATABASE_URL')?.version ?? '') || mounts?.length !== 2
            || !await ownsRef(destination.secret, target.secretId) || destination.version !== target.version || !await ownsRef(ref('SOURCE_DATABASE_URL')?.secret, source.secretId)
            || !mounts.includes(source.connectionName) || !mounts.includes(target.connectionName) || !job.uid
            || task?.serviceAccount !== access.jobs.runtimeServiceAccountEmail || !job.creator || job.creator !== access.credentials().client_email
            || job.labels?.['managed-by'] !== 'hypervibe' || job.labels['hv-temporary'] !== 'true'
            || !ownershipToken || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(ownershipToken)) return undefined;
          found.push({ ...scope, jobId, jobUid: job.uid, ownershipToken, secretIds: [], recordedAt: Date.now() });
        }
        if (inventory.nextPageToken === undefined || inventory.nextPageToken === '') return found;
        if (typeof inventory.nextPageToken !== 'string' || pages.has(inventory.nextPageToken)) return undefined;
        pageToken = inventory.nextPageToken;
        pages.add(pageToken);
      }
      return undefined;
    },

    async recoverCopyJob(gcpProjectId, previous, onResult) {
      return !!access.jobs && recoverTerminalTransferResources({ token: async () => token, gcpProjectId, ...access.jobs }, previous, onResult);
    },

    async runCopyJob(gcpProjectId, job, recordTransferResources) {
      if (!access.jobs) return undefined;
      return runTransferJob({ token: async () => token, gcpProjectId, ...access.jobs, recordTransferResources }, job);
    },
  };
}
