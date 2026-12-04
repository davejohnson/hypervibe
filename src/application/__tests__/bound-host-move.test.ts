import { afterEach, expect, it, vi } from 'vitest';
import { freshHostConsumer, resolveDatabaseHost } from '../gcp-database-host.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as engineShared from '../engine-shared.js';
import type { SharedDatabaseCloud } from '../shared-database/index.js';
import * as infrastructure from '../infrastructure-engine.js';
import type { CommandContext } from '../context.js';
import type { Project } from '../../domain/entities/project.entity.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

afterEach(() => vi.restoreAllMocks());

it.each([
  [undefined, /staging.*PostgreSQL 18.*production.*PostgreSQL 16/],
  [{ from: 'old', copiedAt: '2026-11-01T00:00:00Z' }, /staging.*PostgreSQL 18.*production.*PostgreSQL 16/],
  [{ from: 'old', copiedAt: '2026-11-01T00:00:00Z', copyAttempt: { status: 'incomplete' } }, /Finish the current data migration/],
  [{ from: 'old', copiedAt: '2026-11-01T00:00:00Z', release: { status: 'pending' } }, /Finish the current data migration/],
] as const)('rehearses a populated database after an earlier migration has finished (%j)', async (migration, message) => {
  const project = { id: 'app', name: 'app' } as Project;
  const target = (id: string) => ({
    environment: { id, name: id, projectId: project.id, platformBindings: {
      provider: 'cloudrun', projectId: id + '-project', environmentId: 'us-central1',
      engine: { kind: 'opentofu', database: { instanceName: id + '-instance' }, ...(id === 'staging' && { migration }) },
    } }, region: 'us-central1', gcpProjectId: id + '-project', runtimeServiceAccountEmail: 'runtime@' + id + '-project.iam.gserviceaccount.com',
    adapter: { engineAccessToken: async () => 'synthetic', engineConnection: () => ({ projectId: id + '-project' }) },
  }) as unknown as infrastructure.EngineContext;
  const child = target('staging'), host = target('production');
  const ctx = { repos: { environments: { findByProjectAndName: () => host.environment } } } as unknown as CommandContext;
  vi.spyOn(infrastructure, 'resolveEngineContext').mockResolvedValue(host);
  const reads: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init?.method ?? 'GET').toBe('GET');
    const request = new URL(String(url));
    if (request.hostname !== 'sqladmin.googleapis.com') return new Response(null, { status: 404 });
    const path = request.pathname;
    const current = path.endsWith('/instances/staging-instance') ? child : host;
    reads.push(current.environment.id);
    const name = current.environment.name + '-instance';
    return Response.json({ project: current.gcpProjectId, name, region: current.region, state: 'RUNNABLE', instanceType: 'CLOUD_SQL_INSTANCE',
      connectionName: [current.gcpProjectId, current.region, name].join(':'), createTime: '2026-11-01T00:00:00Z',
      databaseVersion: current === child ? 'POSTGRES_18' : 'POSTGRES_16', settings: { userLabels: { 'managed-by': 'hypervibe', 'hv-environment': current.environment.id } } });
  });
  const hosting = { provider: 'cloudrun', region: 'us-central1' };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { ...hosting, gcpProjectId: child.gcpProjectId }, services: {}, database: { hostEnvironment: 'production', version: 16 } },
    production: { hosting: { ...hosting, gcpProjectId: host.gcpProjectId }, services: {}, database: { appAccess: 'database-only' } },
  } });
  const observed = await resolveDatabaseHost(ctx, project, spec, child, false);
  expect(observed).toMatchObject({ blocked: expect.stringMatching(message) });
  expect(reads.sort()).toEqual(['production', 'staging']);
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
  const source = { project: 'consumer-project', instance: 'db', major: 16, createdAt: '2026-11-01T00:00:00Z',
    connection: 'consumer-project:us-central1:db', databaseIdentity: 'original', secret: 'url', version: '1' };
  listServers.mockResolvedValueOnce({ state: 'listed', servers: [{ labels: { 'hv-environment': 'consumer' }, instanceName: source.instance,
    createdAt: source.createdAt, nativeConnectionName: source.connection, majorVersion: source.major, runnable: true }] });
  expect(await freshHostConsumer(context, cloud, source)).toBe(false);
  listServers.mockResolvedValueOnce({ state: 'unknown' });
  expect(await freshHostConsumer(context, cloud)).toBe(false);
  for (state of [{}, { format_version: '1.0', values: {} }, { values: { root_module: { resources: [{ type: 'google_sql_user' }] } } }]) {
    expect(await freshHostConsumer(context, cloud)).toBe(false);
  }
});
