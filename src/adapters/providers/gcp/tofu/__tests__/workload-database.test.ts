/**
 * Workloads can be pointed at a database that is named outright, while the
 * database the environment itself creates stays in the configuration: the
 * state a move between two databases passes through. Nothing passes this
 * input yet; without it the generated output is the recorded one
 * (database-seam.test.ts).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCloudRunConfiguration, secretEngineKey, type GcpCloudRunEngineInput, type GcpCloudRunServiceInput } from '../gcp-engine.backend.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const IMAGE = `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`;
const runtime = 'hv-runtime@demo-project.iam.gserviceaccount.com';
const own = { secretId: 'prod-database-url', version: '4' };
const moved = { secretId: 'prod-database-url-move', version: '1' };
const workload = { initialImage: IMAGE, runtimeServiceAccountEmail: runtime, public: false, secretEnv: { DATABASE_URL: own, DIRECT_URL: own, JOBS_DB: own, API_KEY: { secretId: 'prod-api-key', version: '2' } } };
const web = { ...workload, logicalName: 'web', resourceName: 'web-prod', workload: 'web' as const, public: true };
const worker = { ...workload, logicalName: 'jobs', resourceName: 'jobs-prod', workload: 'worker' as const };
const cron = { ...workload, logicalName: 'nightly', resourceName: 'nightly-prod', workload: 'job' as const, schedule: '0 3 * * *', jobCommand: 'npm run nightly' };
const releaseJob = { ...workload, logicalName: 'release', resourceName: 'release-prod', workload: 'web' as const, jobCommand: 'npm run migrate' };
const base: GcpCloudRunEngineInput = { projectId: 'demo-project', region: 'us-central1', environmentId: 'ENV123', runtimeServiceAccountEmail: runtime, services: [web, worker, cron], releaseJob,
  secrets: [own, moved, { secretId: 'prod-api-key' }].map(({ secretId }) => ({ secretId, labels: { 'managed-by': 'hypervibe', 'hv-environment': 'env123' } })) };
const ownInstance = { instanceName: 'hv-prod-db-a1b2c3', databaseName: 'app', wireServices: true, deletionProtection: true };
const OWN_SOCKET = '${google_sql_database_instance.db.connection_name}';
const ELSEWHERE = 'demo-project:us-central1:hv-demo-shared-d4e5f6';
const elsewhere = { connection: { connectionName: ELSEWHERE, wireServices: true, workerQuery: { projectId: 'demo-project', instanceName: 'hv-demo-shared-d4e5f6', databaseName: 'app_production_0123456789ab' } }, credential: moved,
  databaseSecretIds: [own.secretId, moved.secretId] };

type Json = Record<string, any>;
const SECRET_IDS = [own.secretId, moved.secretId, 'prod-api-key'];
const files = (input: GcpCloudRunEngineInput) => buildCloudRunConfiguration(input).files as Record<string, Json>;
/** Every workload's container, by what it is. */
function containers(input: GcpCloudRunEngineInput): Record<string, Json> {
  const generated = files(input);
  return {
    web: generated['cloudrun.tf.json']!.resource.google_cloud_run_v2_service.web.template[0],
    worker: generated['workerpools.tf.json']!.resource.google_cloud_run_v2_worker_pool.jobs.template[0],
    cron: generated['jobs.tf.json']!.resource.google_cloud_run_v2_job.nightly.template[0].template[0],
    release: generated['jobs.tf.json']!.resource.google_cloud_run_v2_job.release_command.template[0].template[0],
  };
}
/**
 * What one workload connects with: its socket and every secret it reads. A workload with a socket has it in four places
 * (two variables, the volume and the volume's mount); all four must be there and agree, or none.
 */
function wiring(template: Json) {
  const container = template.containers[0];
  const env = container.env as Array<{ name: string; value?: string; value_source?: Array<{ secret_key_ref: Array<{ secret: string; version: string }> }> }>;
  const value = (name: string) => env.find((entry) => entry.name === name)?.value;
  const volumes = (template.volumes ?? []).filter((volume: Json) => volume.cloud_sql_instance);
  const mounts = (container.volume_mounts ?? []).filter((mount: Json) => mount.name === 'cloudsql');
  const places = { name: value('CLOUD_SQL_CONNECTION_NAME'), host: value('PGHOST')?.replace(/^\/cloudsql\//, ''), volume: volumes[0]?.cloud_sql_instance[0].instances.join(','), mount: mounts[0] && volumes[0]?.cloud_sql_instance[0].instances.join(',') };
  const found = Object.values(places).filter((place) => place !== undefined);
  if (found.length !== 0 && (found.length !== 4 || new Set(found).size !== 1 || volumes.length !== 1 || mounts.length !== 1 || volumes[0].name !== 'cloudsql' || mounts[0].mount_path !== '/cloudsql')) {
    throw new Error(`A workload's socket is not the same in every place: ${JSON.stringify(places)}`);
  }
  return {
    sockets: [found[0]],
    secrets: Object.fromEntries(env.filter((entry) => entry.value_source).map((entry) => {
      const { secret, version } = entry.value_source![0]!.secret_key_ref[0]!;
      // A secret this configuration holds is referred to by its address; that is turned back into its id.
      return [entry.name, `${SECRET_IDS.find((id) => secret === `\${google_secret_manager_secret.${secretEngineKey(id)}.secret_id}`) ?? secret}@${version}`];
    })),
  };
}
const ON_OWN = { sockets: [OWN_SOCKET], secrets: { API_KEY: 'prod-api-key@2', DATABASE_URL: 'prod-database-url@4', DIRECT_URL: 'prod-database-url@4', JOBS_DB: 'prod-database-url@4' } };
const ON_ELSEWHERE = { sockets: [ELSEWHERE], secrets: { API_KEY: 'prod-api-key@2', DATABASE_URL: 'prod-database-url-move@1', DIRECT_URL: 'prod-database-url-move@1', JOBS_DB: 'prod-database-url-move@1' } };

describe('without a named database, nothing changes', () => {
  it('every workload is on the environment\'s own instance, as before', () => {
    for (const template of Object.values(containers({ ...base, database: ownInstance }))) expect(wiring(template)).toEqual(ON_OWN);
  });

  it('the generator still decides the connection in one place, with the named database first', () => {
    const source = readFileSync(path.join(here, '..', 'gcp-engine.backend.ts'), 'utf8');
    expect(source.split('\n').filter((line) => /const connection = /.test(line))).toEqual([
      '  const connection = input.workloadDatabase?.connection ?? dedicatedDatabaseConnection(input.projectId, input.database) ?? input.databaseConnection;']);
    // It learns nothing about what kind of database that is.
    expect(readFileSync(path.join(here, '..', 'gcp-workload-database.ts'), 'utf8')).not.toMatch(/shared|tenant|dedicated|placement/i);
  });
});

describe('with a database named for the workloads', () => {
  it('every workload uses it for the socket, the connection secret and every alias together, while the own instance stays exactly as declared', () => {
    const before = files({ ...base, database: ownInstance });
    const after = files({ ...base, database: ownInstance, workloadDatabase: elsewhere });
    for (const [name, template] of Object.entries(containers({ ...base, database: ownInstance, workloadDatabase: elsewhere }))) expect(wiring(template), name).toEqual(ON_ELSEWHERE);
    // The instance the environment created is not touched by the switch: same resources, same protection, same addresses.
    expect(after['cloudsql.tf.json']).toEqual(before['cloudsql.tf.json']);
    expect(after['cloudsql.tf.json']!.resource.google_sql_database_instance.db).toMatchObject({ name: 'hv-prod-db-a1b2c3', deletion_protection: true });
    const withName = buildCloudRunConfiguration({ ...base, database: ownInstance, workloadDatabase: elsewhere });
    expect(withName.resources['google_sql_database_instance.db']).toEqual(buildCloudRunConfiguration({ ...base, database: ownInstance }).resources['google_sql_database_instance.db']);
    // Nothing a workload runs with mentions the own instance or its secret version any more.
    const workloads = JSON.stringify([after['cloudrun.tf.json'], after['workerpools.tf.json'], after['jobs.tf.json']]);
    expect(workloads).not.toContain('google_sql_database_instance');
    expect(workloads).not.toContain(`\${google_secret_manager_secret.${secretEngineKey(own.secretId)}.secret_id}`);
  });

  it('works the same when the environment creates no instance at all, and when its own instance is not ready for workloads', () => {
    for (const template of Object.values(containers({ ...base, workloadDatabase: elsewhere }))) expect(wiring(template)).toEqual(ON_ELSEWHERE);
    for (const template of Object.values(containers({ ...base, database: { ...ownInstance, wireServices: false }, workloadDatabase: elsewhere }))) expect(wiring(template)).toEqual(ON_ELSEWHERE);
  });

  it('attaches every staging workload to the owner socket, with staging credentials and a staging-only wake query', () => {
    const host = { id: 'owner', name: 'live', gcpProjectId: 'host-project', instanceName: 'production-server', region: base.region, createdAt: '2026-01-01T00:00:00Z' };
    const socket = host.gcpProjectId + ':' + host.region + ':' + host.instanceName;
    const credential = { secretId: 'staging-database-url', version: '3' };
    const childDatabase = 'app_staging_0123456789ab';
    const target = { connection: { ...elsewhere.connection, connectionName: socket, hostEnvironment: host,
      workerQuery: { projectId: host.gcpProjectId, instanceName: host.instanceName, databaseName: childDatabase } },
      credential, databaseSecretIds: [own.secretId, credential.secretId] };
    const input = { ...base, services: [web, { ...worker, pendingWorkQuery: 'SELECT count(*) FROM jobs' }, cron], workloadDatabase: target };
    for (const template of Object.values(containers(input))) {
      const refs = wiring(template);
      expect(refs.sockets).toEqual([socket]);
      expect(refs.secrets.DATABASE_URL).toBe('staging-database-url@3');
    }
    const wake = files(input)['workerpools.tf.json']!.resource.google_workflows_workflow.jobs_waker;
    expect(wake.project).toBe(base.projectId);
    expect(wake.service_account).toBe(runtime);
    expect(wake.source_contents).toContain('/projects/host-project/instances/production-server/executeSql');
    expect(wake.source_contents).toContain('"database":"' + childDatabase + '"');
    expect(wake.source_contents).toContain('/projects/' + base.projectId + '/locations/' + base.region + '/workerPools/');
    const wrong = { ...target, connection: { ...target.connection, workerQuery: { ...target.connection.workerQuery, databaseName: 'app' } } };
    expect(() => files({ ...input, workloadDatabase: wrong })).toThrow(/consumer database/);
  });

  it('points an on-demand worker\'s pending-work check at it too, and nothing in that check names the own instance', () => {
    const counting = { ...worker, pendingWorkQuery: 'SELECT count(*) FROM jobs' };
    const check = (input: GcpCloudRunEngineInput): string => files(input)['workerpools.tf.json']!.resource.google_workflows_workflow.jobs_waker.source_contents;
    const named = check({ ...base, services: [web, counting], database: ownInstance, workloadDatabase: elsewhere });
    expect(named).toContain('instances/hv-demo-shared-d4e5f6/');
    expect(named).toContain('app_production_0123456789ab');
    expect(named).not.toContain('hv-prod-db-a1b2c3');
    const before = check({ ...base, services: [web, counting], database: ownInstance });
    expect(before).toContain('instances/hv-prod-db-a1b2c3/');
    expect(before).not.toContain('hv-demo-shared-d4e5f6');
  });

  it('makes no pending-work check against a named database that is not ready for workloads: the worker would be started with no way in', () => {
    const waiting = { ...elsewhere, connection: { ...elsewhere.connection, wireServices: false } };
    const counting = { ...worker, secretEnv: { API_KEY: worker.secretEnv.API_KEY }, pendingWorkQuery: 'SELECT count(*) FROM jobs' };
    expect(() => files({ ...base, services: [counting], releaseJob: undefined, database: ownInstance, workloadDatabase: waiting }))
      .toThrow('Worker jobs counts pending work in a database that is not ready for workloads.');
  });

  it('connects nothing while the named database is not ready for workloads, and refuses a workload that already carries a connection secret', () => {
    const waiting = { ...elsewhere, connection: { ...elsewhere.connection, wireServices: false } };
    const bare = (service: GcpCloudRunServiceInput): GcpCloudRunServiceInput => ({ ...service, secretEnv: { API_KEY: service.secretEnv!.API_KEY! } });
    const quiet = containers({ ...base, services: [bare(web), bare(worker), bare(cron)], releaseJob: bare(releaseJob), database: ownInstance, workloadDatabase: waiting });
    for (const template of Object.values(quiet)) expect(wiring(template)).toEqual({ sockets: [undefined], secrets: { API_KEY: 'prod-api-key@2' } });
    expect(() => files({ ...base, database: ownInstance, workloadDatabase: waiting })).toThrow('Workload web has a database connection secret (DATABASE_URL), but the database it is pointed at is not ready for workloads.');
    // The same for a workload with no DATABASE_URL but an alias left on either database's secret.
    for (const left of [own, moved]) {
      expect(() => files({ ...base, services: [{ ...bare(web), secretEnv: { JOBS_DB: left } }], releaseJob: undefined, database: ownInstance, workloadDatabase: waiting }))
        .toThrow('Workload web has a database connection secret (JOBS_DB), but the database it is pointed at is not ready for workloads.');
    }
  });

  it.each([
    ['a workload with no connection secret', (input: GcpCloudRunEngineInput) => ({ ...input, services: [web, { ...worker, secretEnv: { API_KEY: worker.secretEnv.API_KEY } }] }),
      'Workload jobs would be connected to a database it has no connection secret for.'],
    ['a release job with no connection secret', (input: GcpCloudRunEngineInput) => ({ ...input, releaseJob: { ...releaseJob, secretEnv: {} } }), 'Workload release would be connected to a database it has no connection secret for.'],
    ['an alias on another version of the secret it is leaving', (input: GcpCloudRunEngineInput) => ({ ...input, services: [{ ...web, secretEnv: { ...web.secretEnv, OLD_DB: { secretId: own.secretId, version: '3' } } }] }),
      'Workload web would use two databases at once: OLD_DB points at another connection than DATABASE_URL.'],
    ['an alias on another version of the secret it is going to', (input: GcpCloudRunEngineInput) => ({ ...input, services: [{ ...web, secretEnv: { ...web.secretEnv, NEXT_DB: { secretId: moved.secretId, version: '2' } } }] }),
      'Workload web would use two databases at once: NEXT_DB points at another connection than DATABASE_URL.'],
    ['a workload already on the named connection secret with an alias still on the other database', (input: GcpCloudRunEngineInput) => ({ ...input, services: [{ ...web, secretEnv: { ...web.secretEnv, DATABASE_URL: moved } }] }),
      'Workload web would use two databases at once: DIRECT_URL points at another connection than DATABASE_URL.'],
    ['an alias on a third database secret the caller named', (input: GcpCloudRunEngineInput) => ({ ...input, services: [{ ...web, secretEnv: { ...web.secretEnv, REPORTS_DB: { secretId: 'prod-database-url-copy', version: '1' } } }],
      workloadDatabase: { ...elsewhere, databaseSecretIds: [...elsewhere.databaseSecretIds, 'prod-database-url-copy'] } }),
      'Workload web would use two databases at once: REPORTS_DB points at another connection than DATABASE_URL.'],
    ['a list of database secrets that is not a list of secret ids', (input: GcpCloudRunEngineInput) => ({ ...input, workloadDatabase: { ...elsewhere, databaseSecretIds: ['not a secret id'] } }), 'The named database needs the ids of every secret that holds a database connection.'],
    ['a connection secret that is not pinned', (input: GcpCloudRunEngineInput) => ({ ...input, workloadDatabase: { ...elsewhere, credential: { secretId: moved.secretId, version: 'latest' } } }), 'The named database needs one pinned version of its connection secret.'],
    ['two ways of naming the workloads\' database', (input: GcpCloudRunEngineInput) => ({ ...input, database: undefined, databaseConnection: elsewhere.connection }), 'A configuration names the database its workloads use in one way only.'],
  ])('refuses %s', (_what, change, message) => {
    expect(() => files(change({ ...base, database: ownInstance, workloadDatabase: elsewhere }) as GcpCloudRunEngineInput)).toThrow(message);
  });

  it('leaves the caller\'s input as it was', () => {
    const input = { ...base, database: ownInstance, workloadDatabase: elsewhere };
    const copy = JSON.stringify(input);
    files(input);
    expect(JSON.stringify(input)).toBe(copy);
  });
});
