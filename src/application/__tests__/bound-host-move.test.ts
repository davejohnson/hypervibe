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
