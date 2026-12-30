import type pg from 'pg';
import { acquireMigrationTargetLease } from '../adapters/db/migration-target-lease.js';
import { sqlAdmin } from '../adapters/providers/gcp/gcp-data.client.js';
import { readSecretVersionValue } from '../adapters/providers/gcp/gcp-secret-manager.client.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import { databaseImportAction, type DatabaseImportReview } from '../domain/plan/database-import.contract.js';
import { ArchiveError, inspectArchive, restoreArchive, withReviewedArchive } from '../domain/services/postgres-archive.service.js';
import { databaseManifest } from '../domain/services/postgres-transfer.service.js';
import { gcpDatabaseRecoverySource, gcpDatabasePlanBlocker } from './gcp-database-location.js';
import { verifyImportAccess } from './gcp-app-database-permissions.js';
import { ENGINE_DATABASE_URL_KEY, engineSecretId, resolveEngineContext, type EngineBinding } from './infrastructure-engine.js';
import { isReviewedInstance, observeDatabaseCredential, parseConnectionUrl, withCloudSqlSession, type SqlInstance } from './infrastructure-engine-database.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';

export async function emptyDatabase(client: pg.Client, applying: boolean) {
  if (applying) {
    const lock = await client.query('SELECT pg_catalog.pg_try_advisory_lock(193720225, 1) AS acquired');
    if (lock.rows[0]?.acquired !== true) throw new ArchiveError('Another import is in progress.');
  }
  const result = await client.query(`
    SELECT d.oid::text AS oid, current_setting('server_version_num')::int / 10000 AS version,
      NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public'))
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_type WHERE typnamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_stat_activity WHERE datid = d.oid AND pid <> pg_backend_pid()
                      AND (backend_type IS NULL OR backend_type = 'client backend')) AS empty
    FROM pg_catalog.pg_database d WHERE d.datname = current_database()`);
  const row = result.rows[0];
  if (row?.empty !== true) throw new ArchiveError('The target database must be empty and idle. No import was started.');
  return { oid: row.oid as string, version: row.version as number };
}

async function withTarget<T>(ctx: CommandContext, params: EnginePlanParams, applying: boolean,
  work: (target: Omit<DatabaseImportReview, 'fileName' | 'sha256' | 'bytes'>, client: pg.Client, password: string) => Promise<T>) {
  const { spec, project, environmentName } = params;
  const selected = spec.environments[environmentName];
  const database = selected?.database;
  const env = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (!env || env.projectId !== project.id || env.name !== environmentName || env.platformBindings.provider !== 'cloudrun'
    || selected?.hosting.provider !== 'cloudrun' || database?.provider !== 'cloudsql' || database.engine !== 'postgres'
    || database.placement !== 'dedicated' || database.appAccess !== 'database-only'
    || ctx.repos.components.findByEnvironmentId(env.id).some(c => c.type === 'postgres')) {
    throw new ArchiveError('Choose an existing dedicated Google PostgreSQL database with restricted app access.');
  }
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context || context.environment.id !== env.id || context.gcpProjectId !== env.platformBindings.projectId
    || context.region !== env.platformBindings.region) throw new ArchiveError('The database connection does not match this Google project and region.');
  const { gcpProjectId: cloudProject, region, adapter } = context;
  const binding = context.environment.platformBindings.engine as EngineBinding | undefined;
  const source = binding && gcpDatabaseRecoverySource({ projectId: project.id, cloudProject, environmentId: env.id, region }, binding);
  if (binding?.kind !== 'opentofu' || binding.releaseRun || binding.cutoverRelease || binding.teardownResourceIds?.length
    || gcpDatabasePlanBlocker(cloudProject, binding, env.id) || source?.owner.tag !== 'hv-environment' || source.databaseName !== 'app') {
    throw new ArchiveError('A dedicated database with a settled deployment is required.');
  }
  const instance = source.instanceName;
  const token = await adapter.engineAccessToken();
  const response = await sqlAdmin(token, cloudProject, 'instances/' + instance);
  const native = response.ok ? await response.json() as SqlInstance : undefined;
  if (!native || native.state !== 'RUNNABLE' || !native.createTime ||
    !isReviewedInstance(native, { gcpProjectId: cloudProject, region, instanceName: instance }, env.id)) {
    throw new ArchiveError('Google could not confirm this environment owns the running database.');
  }
  const createdAt = native.createTime;
  const secretId = engineSecretId(environmentName, ENGINE_DATABASE_URL_KEY);
  const credential = await observeDatabaseCredential(token, cloudProject, secretId, instance, env.id.toLowerCase());
  if ('blocked' in credential || !credential.ready || credential.appAccess !== 'database-only' || !credential.latestVersion
    || credential.retirePending) throw new ArchiveError('The restricted application login is not ready.');
  const saved = await readSecretVersionValue(token, cloudProject, secretId, credential.latestVersion);
  const login = saved.state === 'present' ? parseConnectionUrl(saved.value) : undefined;
  if (!login || login.login !== credential.login || login.databaseName !== source.databaseName || login.connectionName !== native.connectionName) {
    throw new ArchiveError('The database login belongs to a different target.');
  }
  const connection = adapter.engineConnection();
  return withCloudSqlSession(JSON.parse(connection.credentials), login.connectionName, login.login, login.password, login.databaseName, async client => {
    await verifyImportAccess(client, login.databaseName);
    const identity = await emptyDatabase(client, applying);
    if ('POSTGRES_' + identity.version !== native.databaseVersion || client.port !== 5432 || client.user !== login.login) throw new ArchiveError('The connected database does not match Google’s record.');
    return work({ operation: 'postgresArchiveImport', projectId: project.id, environmentId: env.id, environmentName, cloudProject,
      region, instance, createdAt, database: 'app', ...identity }, client, login.password);
  }, connection.operatorToken);
}

export async function planDatabaseImport(ctx: CommandContext, params: EnginePlanParams, file: string) {
  try {
    const archive = await inspectArchive(file);
    const action = await withTarget(ctx, params, false, async target => databaseImportAction({ ...target, ...archive }));
    const run = ctx.repos.runs.create({ projectId: params.project.id, environmentId: action.metadata.environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'database-import', environmentName: params.environmentName, specRevision: params.specRevision,
      observedFingerprint: null, actions: [action], reviewConfirmActions: [action.id],
      postgresArchiveEncrypted: ctx.secretStore.encryptObject({ file, actionId: action.id }) } });
    ctx.repos.runs.updateStatus(run.id, 'succeeded');
    return { planId: run.id, confirmActions: [action.id], action: { id: action.id, change: action.reason } };
  } catch (error) {
    return { blocked: error instanceof ArchiveError ? error.message : 'Could not verify the local backup, database login and empty target.' };
  }
}

export async function applyDatabaseImport(ctx: CommandContext, params: EnginePlanParams & { planId: string; confirmActions: string[] },
  reviewed: DatabaseImportReview, encrypted: string) {
  const result = await new ConvergeExecutor().execute({ planRunId: params.planId, currentSpecRevision: params.specRevision,
    confirmActions: params.confirmActions, handler: async (action): Promise<ActionResult> => {
      if (action.id !== databaseImportAction(reviewed).id || params.confirmActions.length !== 1 || params.confirmActions[0] !== action.id) {
        return { success: false, status: 'blocked', message: 'Approve this exact backup and destination first.' };
      }
      const lease = acquireMigrationTargetLease(params.project.id, params.environmentName);
      if (!lease) return { success: false, status: 'blocked', message: 'Another operation is using this database.' };
      let started = false;
      try {
        if (lease.pending() || lease.sourcePause()) throw new ArchiveError('Finish the earlier migration before importing a backup.');
        const saved = ctx.secretStore.decryptObject<{ file: string; actionId: string }>(encrypted);
        if (saved.actionId !== action.id) throw new ArchiveError('The saved backup does not match this review.');
        return await withReviewedArchive(saved.file, reviewed, archive => withTarget(ctx, params, true, async (target, client, password) => {
          if (databaseImportAction({ ...reviewed, ...target }).id !== action.id) throw new ArchiveError('The Google database changed after review.');
          started = true;
          await restoreArchive(archive, { host: client.host, port: client.port, user: client.user!, password, database: target.database });
          const manifest = await databaseManifest(client, 'physical');
          if (manifest.tables.length !== archive.tables) throw new ArchiveError('The restored table count differs from the backup.');
          return { success: true, message: `Imported ${reviewed.fileName}. Found ${manifest.tables.length} tables and ${manifest.totalRows} rows.`,
            data: { tables: manifest.tables.length, rows: manifest.totalRows, sha256: reviewed.sha256 } };
        }));
      } catch (error) {
        if (started) return { success: false, data: { outcome: 'unconfirmed' }, message: 'The import or verification did not finish cleanly. Inspect the database before retrying.' };
        return { success: false, status: 'blocked', message: error instanceof ArchiveError ? error.message : 'The backup or destination could not be verified.' };
      } finally { lease.close(); }
    } });
  return { kind: 'executed' as const, envName: params.environmentName, result, actionScopedWarnings: [] };
}
