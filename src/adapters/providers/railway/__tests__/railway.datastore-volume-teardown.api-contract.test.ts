import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Component } from '../../../../domain/entities/component.entity.js';
import { createRailwayCacheAdapter } from '../railway-cache.factory.js';
import { createRailwayDatabaseAdapter } from '../railway-database.factory.js';
import { productionId, projectId, railwayHttpFixture, stagingId } from './railway-http.fixture.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.stubEnv('HYPERVIBE_RAILWAY_DELETE_ATTEMPTS', '2');
  vi.stubEnv('HYPERVIBE_RAILWAY_DELETE_DELAY_MS', '0');
});

// Reconstructed from a production teardown receipt: after service deletion the
// exact same project, environment, volume and mount remained with serviceId null.
// Identities, other environments and failure cases below are synthetic.
async function fixture(type: 'postgres' | 'redis' = 'postgres') {
  const f = await railwayHttpFixture({ detachVolumesOnServiceDelete: true, pageSize: 1 });
  const serviceId = 'retiring-service';
  const mountPath = type === 'postgres' ? '/var/lib/postgresql/data' : '/bitnami/redis/data';
  const service = f.addService(serviceId, type, stagingId).instances.get(stagingId)!;
  const volume = f.addVolume(serviceId, stagingId, mountPath);
  const unrelated = f.addVolume('production-postgres-db', productionId, mountPath);
  const component: Component = {
    id: 'local-db', environmentId: f.environment.id, type, externalId: serviceId,
    createdAt: new Date(), updatedAt: new Date(),
    // Existing bindings can derive the standard mount from the datastore type.
    bindings: { provider: 'railway', resourceKind: 'service', volumeId: volume.id,
      providerScope: { projectId, environmentId: stagingId } },
  };
  const deps = { hostingAdapter: f.adapter, envRepo: { findById: () => f.environment } };
  const datastore = type === 'postgres' ? createRailwayDatabaseAdapter(deps)
    : createRailwayCacheAdapter({ ...deps, envRepo: deps.envRepo as never });
  return { ...f, database: createRailwayDatabaseAdapter(deps), datastore, service, volume, unrelated, component, mountPath };
}

describe('Railway datastore disk teardown', () => {
  it.each(['postgres', 'redis'] as const)('deletes only the reviewed %s disk when service deletion detaches it', async type => {
    const f = await fixture(type);
    const result = await f.datastore.destroy(f.component);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(f.mutations.map(m => m.field)).toEqual(['serviceDelete', 'volumeDelete']);
    expect(f.volumes.has(f.volume.id)).toBe(false);
    expect(f.volumes.has(f.unrelated.id)).toBe(true);
    expect(f.contractErrors).toEqual([]);
  });

  it('resumes a partial teardown with the bound disk, then retries without repeating either deletion', async () => {
    const f = await fixture();
    f.service.deletedAt = '2026-09-12T00:00:00Z';
    f.volume.instance.serviceId = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await f.datastore.destroy(f.component);
      expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    }
    expect(f.mutations).toEqual([{ field: 'volumeDelete', args: { volumeId: f.volume.id } }]);
    expect(f.volumes.has(f.unrelated.id)).toBe(true);
    expect(f.contractErrors).toEqual([]);
  });

  it.each(['service still present', 'wrong mount', 'foreign service', 'second environment', 'moved disk'] as const)(
    'preserves the reviewed disk when the inventory shows %s', async scenario => {
      const f = await fixture();
      if (scenario !== 'service still present') f.service.deletedAt = '2026-09-12T00:00:00Z';
      f.volume.instance.serviceId = scenario === 'foreign service' ? 'new-owner' : null;
      if (scenario === 'wrong mount') f.volume.instance.mountPath = '/new-mount';
      if (scenario === 'second environment' || scenario === 'moved disk') {
        f.addVolume('production-postgres-db', productionId, f.mountPath, { volume: { id: f.volume.id, projectId } });
        if (scenario === 'moved disk') f.volumes.delete(f.volume.id);
      }
      expect((await f.datastore.destroy(f.component)).success).toBe(false);
      expect(f.mutations).toEqual([]);
    });

  it.each(['postgres', 'redis'] as const)('rejects conflicting environment bindings on a legacy %s volume', async type => {
    const f = await fixture(type);
    f.component.bindings.providerScope = { projectId, environmentId: productionId };
    expect((await f.datastore.destroy(f.component)).success).toBe(false);
    expect(f.mutations).toEqual([]);
  });

  it.each(['omitted service id', 'unreadable sibling', 'unknown service', 'wrong project', 'duplicate instance'] as const)(
    'blocks detached cleanup on %s', async scenario => {
      const f = await fixture();
      f.service.deletedAt = '2026-09-12T00:00:00Z';
      f.volume.instance.serviceId = null;
      if (scenario === 'wrong project') f.volume.instance.volume.projectId = 'another-project';
      if (scenario === 'duplicate instance') f.addVolume(null, stagingId, f.mountPath, { volume: { id: f.volume.id, projectId } });
      const transport = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body));
        const response = await transport(url, init);
        const body = await response.json() as { data?: { environment?: { volumeInstances?: {
          edges: Array<{ node: { volume: { id: string }; serviceId?: string | null } }>;
        } } } };
        if (scenario === 'unreadable sibling' && request.variables.environmentId === productionId
          || scenario === 'unknown service' && request.query.includes('serviceInstance(')) {
          return Response.json({ errors: [{ message: 'Observation unavailable' }] });
        }
        const node = body.data?.environment?.volumeInstances?.edges[0]?.node;
        if (scenario === 'omitted service id' && node?.volume.id === f.volume.id) delete node.serviceId;
        return Response.json(body);
      });
      expect((await f.datastore.destroy(f.component)).success).toBe(false);
      expect(f.mutations).toEqual([]);
    });

  it.each(['rejected', 'lost after deletion', 'project still lists disk'] as const)(
    'verifies the outcome of volumeDelete when %s', async outcome => {
      const f = await fixture();
      f.service.deletedAt = '2026-09-12T00:00:00Z';
      f.volume.instance.serviceId = null;
      const transport = fetch;
      let attempts = 0;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const { query } = JSON.parse(String(init.body));
        if (query.includes('volumeDelete(')) {
          attempts++;
          if (outcome === 'rejected') return Response.json({ data: { volumeDelete: false } });
          const response = await transport(url, init);
          if (outcome === 'lost after deletion') throw new TypeError('response lost');
          return response;
        }
        if (attempts && outcome === 'project still lists disk' && query.includes('volumes(first:')) {
          return Response.json({ data: { project: { id: projectId, inventory: {
            edges: [{ node: { id: f.volume.id } }], pageInfo: { hasNextPage: false, endCursor: null },
          } } } });
        }
        return transport(url, init);
      });
      expect((await f.datastore.destroy(f.component)).success).toBe(outcome === 'lost after deletion');
      expect(attempts).toBe(1);
      expect(f.volumes.has(f.unrelated.id)).toBe(true);
    });

  it('waits for the project definition to disappear after the exact instance disappears, without repeating volumeDelete', async () => {
    const f = await fixture();
    const transport = fetch;
    let projectReads = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const { query } = JSON.parse(String(init.body));
      if (query.includes('volumes(first:') && !f.volumes.has(f.volume.id) && ++projectReads === 1) {
        return Response.json({ data: { project: { id: projectId, inventory: {
          edges: [{ node: { id: f.volume.id } }], pageInfo: { hasNextPage: false, endCursor: null },
        } } } });
      }
      return transport(url, init);
    });
    expect(await f.datastore.destroy(f.component)).toMatchObject({ success: true });
    expect(f.mutations.map(m => m.field)).toEqual(['serviceDelete', 'volumeDelete']);
    expect(projectReads).toBeGreaterThan(1);
  });

  it.each(['unknown grace state', 'pending instance', 'deleted instance', 'wrong instance', 'disk gone'] as const)(
    'reads the recorded disk after service deletion without a mutation: %s', async scenario => {
      const f = await fixture();
      f.service.deletedAt = '2026-09-12T00:00:00Z';
      f.volumes.delete(f.volume.id);
      f.component.bindings.volumeInstanceId = f.volume.instance.id;
      const transport = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body));
        if (scenario !== 'disk gone' && query.includes('volumes(first:')) {
          return Response.json({ data: { project: { id: projectId, inventory: {
            edges: [{ node: { id: f.volume.id } }], pageInfo: { hasNextPage: false, endCursor: null },
          } } } });
        }
        if (query.includes('volumeInstance(id:')) {
          expect(variables.id).toBe(f.volume.instance.id);
          if (scenario === 'unknown grace state') return Response.json({ errors: [{ message: 'No instance evidence' }] });
          return Response.json({ data: { volumeInstance: { ...f.volume.instance, serviceId: null,
            state: scenario === 'deleted instance' ? null : 'DELETING',
            deletedAt: scenario === 'deleted instance' ? '2026-12-03T23:20:00Z' : null,
            isPendingDeletion: scenario !== 'deleted instance',
            id: scenario === 'wrong instance' ? 'other-instance' : f.volume.instance.id } } });
        }
        return transport(url, init);
      });
      const observation = await f.database.observeTeardownVolume!(f.environment, f.component);
      const state = scenario === 'disk gone' ? 'absent' : scenario === 'pending instance' ? 'pending' : 'definition-only';
      expect(observation).toMatchObject({ volumeId: f.volume.id, state });
      if (scenario === 'deleted instance') expect(observation.detail).toMatch(/original disk instance deleted/);
      expect(f.mutations).toEqual([]);
    });

  it.each(['postgres', 'redis'] as const)('retains the %s binding without a recorded disk id on both sides of service deletion', async type => {
    const f = await fixture(type);
    delete f.component.bindings.volumeId;
    f.component.bindings.volumeTarget = {
      projectId, environmentId: stagingId, serviceId: f.service.serviceId, mountPath: f.mountPath,
    };
    f.addVolume('another-service', productionId, f.mountPath, { volume: { id: f.volume.id, projectId } });
    f.service.source = { image: type === 'postgres' ? 'postgres:17' : 'redis:7' };
    for (const retainedCleanup of [false, true]) {
      f.component.bindings.retainedCleanup = retainedCleanup;
      if (retainedCleanup) delete f.component.bindings.volumeTarget;
      for (const absent of [false, true]) {
        f.service.deletedAt = absent ? '2026-09-12T00:00:00Z' : null;
        f.volume.instance.serviceId = absent ? null : f.service.serviceId;
        expect((await f.datastore.destroy(f.component)).success).toBe(false);
        expect(f.mutations).toEqual([]);
      }
    }
  });

  it('keeps standalone volume deletion attachment-specific', async () => {
    const f = await fixture();
    f.volume.instance.serviceId = null;
    f.service.deletedAt = '2026-09-12T00:00:00Z';
    const result = await f.adapter.deleteVolume(f.volume.id, {
      projectId, environmentId: stagingId, serviceId: f.service.serviceId, mountPath: f.mountPath,
    });
    expect(result.success).toBe(false);
    expect(f.mutations).toEqual([]);
  });
});
