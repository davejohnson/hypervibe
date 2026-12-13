/**
 * One resolver answers "where is this environment's database": Google project,
 * instance and database name. Everything else asks it, so a database on a
 * shared server in another project needs no second code path.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Environment } from '../../domain/entities/environment.entity.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { engineDatabaseComponent } from '../../domain/services/database-access.service.js';
import { gcpDatabaseConnectionName, gcpDatabaseLocation, gcpDatabasePlanBlocker } from '../gcp-database-location.js';
import type { DatabaseCredentialMetadata } from '../infrastructure-engine-database.js';
import { planDatabaseCredential } from '../infrastructure-engine.js';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const shared = { instanceName: 'hv-shared-db', gcpProjectId: 'shared-project', databaseName: 'demo_prod' };


describe('gcpDatabaseLocation', () => {
  it.each([
    ['database-credential:postgres', 'secret', { operation: 'gcpDatabaseCredentialEnsure', mode: 'rotate' }],
    ['shared-database:rotate', 'database', { operation: 'gcpSharedDatabase', step: 'rotate' }],
  ])('asks for a new review for the retired saved password action %s', (id, kind, metadata) => {
    const parsed = planRunDocumentSchema.safeParse({ kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: 'staging',
      specRevision: 1, observedFingerprint: null, warnings: [], engine: { planId: 'old-review', gcpProjectId: 'offline-project' },
      actions: [{ id, type: 'update', verified: true, reason: 'Previous release', resource: { kind, name: 'postgres', provider: 'gcp' }, metadata }] });
    expect(parsed.success).toBe(false);
  });

  it('has no location when the binding records no database', () => {
    expect(gcpDatabaseLocation('env-project', undefined)).toBeUndefined();
    expect(gcpDatabaseLocation('env-project', {})).toBeUndefined();
    expect(gcpDatabaseLocation('env-project', { database: { instanceName: '' } })).toBeUndefined();
    expect(gcpDatabaseLocation('env-project', { database: { instanceName: 7 } } as never)).toBeUndefined();
  });

  it('defaults to the environment\'s own project and the database named app', () => {
    expect(gcpDatabaseLocation('env-project', { database: { instanceName: 'hv-prod-db-a1b2c3' } }))
      .toEqual({ gcpProjectId: 'env-project', instanceName: 'hv-prod-db-a1b2c3', databaseName: 'app' });
  });

  it('respects another project and database name recorded on the binding', () => {
    expect(gcpDatabaseLocation('env-project', { database: shared })).toEqual(shared);
  });
});

describe('readers follow the location', () => {
  const environment = (database: Record<string, unknown>) => ({
    id: 'env-1', name: 'production', createdAt: 'now', updatedAt: 'now',
    platformBindings: { provider: 'cloudrun', projectId: 'env-project', region: 'us-central1', engine: { database } },
  }) as unknown as Environment;
  const plan = async (database: Record<string, unknown>) => {
    const actions = await planDatabaseCredential({
      token: 'token', context: { gcpProjectId: 'env-project', region: 'us-central1', environment: environment(database) }, environmentName: 'production',
      database: gcpDatabaseLocation('env-project', { database: database as never })!, databaseSecretId: 'production-database-url',
      labels: { 'managed-by': 'hypervibe' }, observation: { ready: false, generation: 0 }, dependsOn: [], servicesUpdating: false,
    }) as PlanAction[];
    return actions[0]!.metadata as unknown as DatabaseCredentialMetadata;
  };

  it('the query path targets the instance in the recorded project', () => {
    const component = engineDatabaseComponent(environment(shared))!;
    expect(component.externalId).toBe('hv-shared-db');
    expect(component.bindings.providerScope).toEqual({ projectId: 'shared-project', region: 'us-central1' });
    expect(engineDatabaseComponent(environment({ instanceName: 'hv-prod-db-a1b2c3' }))!.bindings.providerScope).toEqual({ projectId: 'env-project', region: 'us-central1' });
  });

  it('the login plan for an environment\'s own instance is unchanged', async () => {
    expect(JSON.stringify(await plan({ instanceName: 'hv-prod-db-a1b2c3' }))).toBe(JSON.stringify({
      operation: 'gcpDatabaseCredentialEnsure', mode: 'initialize', gcpProjectId: 'env-project', instanceName: 'hv-prod-db-a1b2c3',
      secretId: 'production-database-url', labels: { 'managed-by': 'hypervibe' }, databaseName: 'app', generation: 1,
    }));
  });

  it('reviews an opted-in permission change for the exact current login while preserving its password', async () => {
    const database = { gcpProjectId: 'env-project', instanceName: 'hv-prod-db-a1b2c3', databaseName: 'app' };
    const params = {
      token: 'token', context: { gcpProjectId: 'env-project', region: 'us-central1', environment: environment(database) },
      database, environmentName: 'production', databaseSecretId: 'hv-production-database-url',
      labels: { 'managed-by': 'hypervibe', 'hv-environment': 'env-1' },
      observation: { ready: true, generation: 2, login: 'app_b' as const, latestVersion: '7' },
      dependsOn: ['database:postgres'], servicesUpdating: false, workerIamUser: 'worker@env-project.iam',
    };
    const restricted = { ...params, appAccess: 'database-only' as const };
    expect(await planDatabaseCredential(params)).toEqual([]);
    const actions = await planDatabaseCredential(restricted);
    expect(actions).toMatchObject([{
      id: 'database-access:postgres', type: 'update', requiresConfirm: true, dependsOn: ['database:postgres'],
      resource: { kind: 'database', name: 'postgres', provider: 'gcp' },
      metadata: { operation: 'gcpDatabaseCredentialEnsure', mode: 'restrict', appAccess: 'database-only', login: 'app_b',
        generation: 2, expectedVersion: '7', databaseName: 'app', instanceName: database.instanceName, region: 'us-central1', workerIamUser: params.workerIamUser },
    }]);
    const action = (actions as PlanAction[])[0]!;
    const saved = (changes: Partial<PlanAction>) => planRunDocumentSchema.safeParse({ kind: 'hv_plan', scope: 'infrastructure-engine',
      environmentName: 'production', specRevision: 1, observedFingerprint: null, engine: { planId: 'reviewed' }, actions: [{ ...action, ...changes }] }).success;
    expect(saved({})).toBe(true);
    expect(saved({ id: 'database-credential:postgres' })).toBe(false);
    expect(saved({ requiresConfirm: false })).toBe(false);
    expect(saved({ metadata: { ...action.metadata, mode: 'rotate' } })).toBe(false);
    expect(await planDatabaseCredential({ ...restricted, observation: { ready: true, generation: 2 } })).toHaveProperty('blocked');
    const retiring = await planDatabaseCredential({ ...restricted, observation: { ...params.observation, retirePending: 'app_a' } });
    expect(retiring).toMatchObject([{ metadata: { mode: 'revoke', login: 'app_a' } }]);
    expect((retiring as PlanAction[])[0]!.metadata).not.toHaveProperty('appAccess');
    const converged = { ...params.observation, appAccess: 'database-only' as const };
    expect(await planDatabaseCredential({ ...restricted, observation: converged })).toEqual([]);
    expect(await planDatabaseCredential({ ...params, observation: converged })).toEqual([]);
    expect(await planDatabaseCredential({ ...restricted, observation: { ready: false, generation: 0 } })).toMatchObject([{
      metadata: { mode: 'initialize', appAccess: 'database-only', setupLogin: true, region: 'us-central1', workerIamUser: params.workerIamUser },
    }]);
  });

  it('names the socket with the instance\'s own project and region', () => {
    expect(gcpDatabaseConnectionName(gcpDatabaseLocation('env-project', { database: { instanceName: 'hv-prod-db-a1b2c3' } })!, 'us-central1')).toBe('env-project:us-central1:hv-prod-db-a1b2c3');
    expect(gcpDatabaseConnectionName(gcpDatabaseLocation('env-project', { database: { ...shared, region: 'europe-west1' } })!, 'us-central1')).toBe('shared-project:europe-west1:hv-shared-db');
  });
});

describe('changes are planned only for a database the environment owns', () => {
  it('plans for no database and for the environment\'s own instance', () => {
    expect(gcpDatabasePlanBlocker('env-project', undefined)).toBeUndefined();
    expect(gcpDatabasePlanBlocker('env-project', {})).toBeUndefined();
    expect(gcpDatabasePlanBlocker('env-project', { database: { instanceName: 'hv-prod-db-a1b2c3' } })).toBeUndefined();
    expect(gcpDatabasePlanBlocker('env-project', { database: { instanceName: 'hv-prod-db-a1b2c3', gcpProjectId: 'env-project', databaseName: 'app' } })).toBeUndefined();
  });

  it.each([
    ['another project', { instanceName: 'hv-shared-db', gcpProjectId: 'shared-project' }],
    ['another database name', { instanceName: 'hv-shared-db', databaseName: 'demo_prod' }],
    ['its own region', { instanceName: 'hv-shared-db', region: 'europe-west1' }],
  ])('refuses a database recorded with %s, whose logins other environments may share', (_what, database) => {
    expect(gcpDatabasePlanBlocker('env-project', { database })).toMatch(/does not own/);
  });

  it.each([['an empty name', { instanceName: '' }], ['a name that is not text', { instanceName: 7 }], ['no name', {}]])(
    'refuses a damaged record with %s instead of inventing a new instance', (_what, database) => {
      expect(gcpDatabasePlanBlocker('env-project', { database } as never)).toMatch(/damaged/);
    });
});

describe('nothing but the resolver reads a database binding directly', () => {
  // Reads such as `binding.database?.instanceName` assume the instance is in the environment's own project.
  // The scan is by text: it cannot see a read through an intermediate variable.
  const DIRECT_READ = /\.database\??\.instanceName\b/;
  const allowed: Record<string, string> = {
    'src/adapters/providers/gcp/tofu/gcp-dedicated-database.ts': 'reads the generator input for the instance it creates, never a saved binding',
  };

  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
    });
  }

  const readers = sourceFiles(sourceRoot)
    .filter((file) => readFileSync(file, 'utf8').split('\n').some((line) => DIRECT_READ.test(line)))
    .map((file) => `src/${path.relative(sourceRoot, file).split(path.sep).join('/')}`).sort();

  it('recognises the reads it is meant to stop', () => {
    expect(DIRECT_READ.test('const name = engineBinding.database?.instanceName')).toBe(true);
    expect(DIRECT_READ.test('sqlAdmin(token, project, `instances/${binding.database.instanceName}`)')).toBe(true);
    expect(DIRECT_READ.test('database: { instanceName: located.instanceName }')).toBe(false);
  });

  it('finds no direct reader outside the listed files', () => {
    expect(readers.filter((file) => !allowed[file])).toEqual([]);
  });

  it('lists no file that has stopped reading it', () => {
    expect(Object.keys(allowed).filter((file) => !readers.includes(file))).toEqual([]);
  });
});
