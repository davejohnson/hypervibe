import { afterEach, expect, it, vi } from 'vitest';
import { claimDatabaseHostReceipt, freshHostConsumer, resolveDatabaseHost, type HostReceipt } from '../gcp-database-host.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as engineShared from '../engine-shared.js';
import type { SharedDatabaseCloud } from '../shared-database/index.js';
import * as infrastructure from '../infrastructure-engine.js';
import * as dedicatedCloudSql from '../dedicated-cloud-sql-observation.js';
import * as engineDatabase from '../infrastructure-engine-database.js';
import * as secretManager from '../../adapters/providers/gcp/gcp-secret-manager.client.js';
import * as appDbPermissions from '../gcp-app-database-permissions.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext, type CommandContext } from '../context.js';
import type { Project } from '../../domain/entities/project.entity.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

afterEach(() => vi.restoreAllMocks());

it('refuses attaching a database host to an environment that already owns a dedicated database', async () => {
  const project = { id: 'app', name: 'app' } as Project;
  const target = (id: string) => ({
    environment: { id, name: id, projectId: project.id, platformBindings: {
      provider: 'cloudrun', projectId: id + '-project', environmentId: 'us-central1',
      engine: { kind: 'opentofu', database: { instanceName: id + '-instance' } },
    } }, region: 'us-central1', gcpProjectId: id + '-project', runtimeServiceAccountEmail: 'runtime@' + id + '-project.iam.gserviceaccount.com',
    adapter: { engineAccessToken: async () => 'synthetic', engineConnection: () => ({ projectId: id + '-project' }) },
  }) as unknown as infrastructure.EngineContext;
  const child = target('staging'), host = target('production');
  const ctx = { repos: { environments: { findByProjectAndName: () => host.environment } } } as unknown as CommandContext;
  const hosting = { provider: 'cloudrun', region: 'us-central1' };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { ...hosting, gcpProjectId: child.gcpProjectId }, services: {}, database: { hostEnvironment: 'production', version: 16 } },
    production: { hosting: { ...hosting, gcpProjectId: host.gcpProjectId }, services: {}, database: { appAccess: 'database-only' } },
  } });
  const observed = await resolveDatabaseHost(ctx, project, spec, child, false);
  expect(observed).toMatchObject({ blocked: expect.stringMatching(/fresh consumer/i) });
});


it('can finish releasing a hosted tenant after OpenTofu has removed its last resource', async () => {
  const engine = new OpenTofuEngine({ binary: '/unused', cipher: { encrypt: vi.fn(), decrypt: vi.fn() } });
  vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue(engine);
  const context = { environment: { id: 'consumer' }, gcpProjectId: 'consumer-project' } as infrastructure.EngineContext;
  const listServers = vi.fn().mockResolvedValue({ state: 'listed', servers: [] });
  const cloud = { listServers } as unknown as SharedDatabaseCloud;
  // The pinned OpenTofu show -json emits only format_version after removing the last resource.
  let state: unknown = { format_version: '1.0' };
  vi.spyOn(engine, 'inspectState').mockImplementation(async input => ({ ok: true, present: true, value: input.project(state) }));
  expect(await freshHostConsumer(context, cloud)).toBe(true);
  listServers.mockResolvedValueOnce({ state: 'listed', servers: [{ labels: { 'hv-environment': 'consumer' } }] });
  expect(await freshHostConsumer(context, cloud)).toBe(false);
  listServers.mockResolvedValueOnce({ state: 'unknown' });
  expect(await freshHostConsumer(context, cloud)).toBe(false);
  for (state of [{}, { format_version: '1.0', values: {} }, { values: { root_module: { resources: [{ type: 'google_sql_user' }] } } }]) {
    expect(await freshHostConsumer(context, cloud)).toBe(false);
  }
});

it('ignores retired moveSource on saved databaseHost receipts while keeping real mismatches and unknown fields blocked', async () => {
  const project = { id: 'app', name: 'app' } as Project;
  const createdAt = '2026-11-19T23:56:13.875Z';
  const identity = {
    id: 'prod-env-id',
    name: 'production',
    gcpProjectId: 'prod-project',
    region: 'us-central1',
    instanceName: 'prod-instance',
    createdAt,
  };
  const baseReceipt: HostReceipt = {
    identity,
    consumerProjectId: 'staging-project',
    runtimeServiceAccountEmail: 'runtime@staging-project.iam.gserviceaccount.com',
    clientAccounts: ['runtime@staging-project.iam.gserviceaccount.com'],
    onDemand: true,
  };
  const retiredMoveSource = {
    project: 'staging-project',
    instance: 'old-staging-db',
    connection: 'staging-project:us-central1:old-staging-db',
    createdAt: '2026-11-06T23:59:12.268Z',
    major: 18,
    databaseIdentity: '7705238519991226382:617070',
    version: '3',
    worker: 'runtime@staging-project.iam',
  };

  const hostEnv = {
    id: identity.id,
    name: identity.name,
    projectId: project.id,
    platformBindings: { provider: 'cloudrun', projectId: identity.gcpProjectId, environmentId: identity.region, engine: { kind: 'opentofu' } },
  };
  const hostContext = {
    environment: hostEnv,
    region: identity.region,
    gcpProjectId: identity.gcpProjectId,
    runtimeServiceAccountEmail: 'runtime@prod-project.iam.gserviceaccount.com',
    state: { kind: 'gcs' },
    auth: { operatorToken: 'op' },
    adapter: {
      engineAccessToken: async () => 'host-token',
      engineConnection: () => ({ projectId: identity.gcpProjectId, credentials: '{}' }),
    },
  } as unknown as infrastructure.EngineContext;

  vi.spyOn(infrastructure, 'resolveEngineContext').mockResolvedValue(hostContext);
  vi.spyOn(dedicatedCloudSql, 'observeDedicatedCloudSql').mockResolvedValue({
    database: {
      instanceName: identity.instanceName,
      gcpProjectId: identity.gcpProjectId,
      region: identity.region,
      connectionName: `${identity.gcpProjectId}:${identity.region}:${identity.instanceName}`,
      databaseName: 'app',
      activeLogin: 'app_a',
    },
    createdAt,
    majorVersion: 16,
  } as never);
  const engine = new OpenTofuEngine({ binary: '/unused', cipher: { encrypt: vi.fn(), decrypt: vi.fn() } });
  vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue(engine);
  vi.spyOn(engine, 'inspectState').mockResolvedValue({ ok: true, present: true, value: true });
  vi.spyOn(engineDatabase, 'observeDatabaseCredential').mockResolvedValue({
    ready: true,
    latestVersion: '1',
    appAccess: 'database-only',
    login: 'app_a',
  } as never);
  vi.spyOn(secretManager, 'readSecretVersionValue').mockResolvedValue({
    state: 'present',
    value: `postgresql://app_a:pw@/app?host=/cloudsql/${identity.gcpProjectId}:${identity.region}:${identity.instanceName}`,
  } as never);
  vi.spyOn(engineDatabase, 'withCloudSqlSession').mockImplementation(async (_c, _conn, _u, _p, _db, work) => {
    await work({ query: async () => ({ rows: [] }) } as never);
  });
  vi.spyOn(appDbPermissions, 'verifyGcpAppDatabasePermissions').mockResolvedValue(undefined);

  const ctx = { repos: { environments: { findByProjectAndName: () => hostEnv } } } as unknown as CommandContext;
  const spec = projectSpecSchema.parse({
    version: 1,
    project: project.name,
    environments: {
      staging: {
        hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId: 'staging-project' },
        services: {
          web: { workloadKind: 'web', public: true },
          worker: { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT 0' } },
        },
        database: { provider: 'cloudsql', engine: 'postgres', placement: 'app', hostEnvironment: 'production', version: 16 },
      },
      production: {
        hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId: 'prod-project' },
        services: { web: { workloadKind: 'web', public: true } },
        database: { provider: 'cloudsql', engine: 'postgres', appAccess: 'database-only' },
      },
    },
  });

  const makeChild = (savedHost: unknown) => ({
    environment: {
      id: 'staging-env-id',
      name: 'staging',
      projectId: project.id,
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'staging-project',
        environmentId: 'us-central1',
        engine: {
          kind: 'opentofu',
          database: { instanceName: identity.instanceName, hostEnvironment: identity },
          databaseHost: savedHost,
        },
      },
    },
    region: 'us-central1',
    gcpProjectId: 'staging-project',
    runtimeServiceAccountEmail: baseReceipt.runtimeServiceAccountEmail,
    adapter: { engineAccessToken: async () => 'child-token', engineConnection: () => ({ projectId: 'staging-project' }) },
  }) as unknown as infrastructure.EngineContext;

  const resolved = await resolveDatabaseHost(ctx, project, spec, makeChild({ ...baseReceipt, moveSource: retiredMoveSource }), false, { identities: {} } as never);
  expect(resolved).toBeDefined();
  expect(resolved && 'blocked' in resolved ? resolved.blocked : undefined).toBeUndefined();
  expect(resolved && 'receipt' in resolved ? resolved.receipt : undefined).toEqual(baseReceipt);

  const unknownField = await resolveDatabaseHost(ctx, project, spec, makeChild({ ...baseReceipt, unexpectedField: true }), false, { identities: {} } as never);
  expect(unknownField).toMatchObject({ blocked: expect.stringMatching(/different set of runtime identities or on-demand workers/i) });

  const changedOnDemand = await resolveDatabaseHost(ctx, project, spec, makeChild({ ...baseReceipt, onDemand: false }), false, { identities: {} } as never);
  expect(changedOnDemand).toMatchObject({ blocked: expect.stringMatching(/different set of runtime identities or on-demand workers/i) });

  // Also verify claimDatabaseHostReceipt matches legacy moveSource receipts while rejecting other differences.
  const dir = mkdtempSync(path.join(tmpdir(), 'hv-host-receipt-'));
  try {
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(dir, 'test.db')).migrate();
    const dbCtx = createCommandContext();
    const dbProject = dbCtx.repos.projects.create({ name: 'claim-app', defaultPlatform: 'cloudrun' });
    const dbEnv = dbCtx.repos.environments.create({
      projectId: dbProject.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: baseReceipt.consumerProjectId,
        engine: { kind: 'opentofu', databaseHost: { ...baseReceipt, moveSource: retiredMoveSource } },
      },
    });
    expect(await claimDatabaseHostReceipt(dbCtx, dbEnv.id, baseReceipt, { consumerToken: 'c', hostToken: 'h' })).toBe(true);
    expect(await claimDatabaseHostReceipt(dbCtx, dbEnv.id, { ...baseReceipt, onDemand: false }, { consumerToken: 'c', hostToken: 'h' })).toBe(false);
  } finally {
    SqliteAdapter.resetInstance();
    rmSync(dir, { recursive: true, force: true });
  }
});
