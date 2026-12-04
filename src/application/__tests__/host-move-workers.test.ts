import { expect, it, vi } from 'vitest';
import { reconcileHostMoveWakers, type HostMoveWakeState } from '../../adapters/providers/gcp/gcp-host-move-wakers.js';
import { wakerWorkflow } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';

it('retains the original schedule through a queued execution and a lost pause response, then resumes the same bound worker', async () => {
  const projectId = 'stage-project', region = 'us-central1', runtime = 'worker@stage-project.iam.gserviceaccount.com';
  const root = `projects/${projectId}/locations/${region}`, workflow = root + '/workflows/pool-waker', pool = root + '/workerPools/pool', scheduler = root + '/jobs/pool-waker';
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': 'stage' };
  const input = { projectId, region, runtime, environmentId: 'stage', token: 'fixture', workers: [{ name: 'worker', pool: 'pool', resourceUid: 'uid', environmentLabel: 'stage', query: 'select count(*) from jobs' }],
    database: { projectId, instanceName: 'source', databaseName: 'app' } };
  let saved: HostMoveWakeState | undefined, paused = false, inFlight = true, scale = 1, lost = true, drift = false;
  let unknownExecution = false, repeatedCursor = false;
  let poolUid = 'uid';
  let poolLabels: Record<string, string> = { 'managed-by': 'hypervibe', 'hv-service': 'worker' };
  const writes: string[] = [];
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const link = new URL(String(url)), method = init?.method ?? 'GET';
    if (method !== 'GET') { expect(saved).toBeDefined(); writes.push(method + ' ' + link.pathname); }
    if (link.pathname.endsWith(':pause')) { paused = true; if (lost) { lost = false; throw Error('lost response'); } }
    if (link.pathname.endsWith(':resume')) paused = false;
    if (method === 'PATCH') scale = JSON.parse(String(init?.body)).scaling.manualInstanceCount;
    if (link.hostname === 'cloudscheduler.googleapis.com') return Response.json({ name: scheduler, state: paused ? 'PAUSED' : 'ENABLED',
      httpTarget: { httpMethod: 'POST', uri: 'https://workflowexecutions.googleapis.com/v1/' + workflow + '/executions', oauthToken: { serviceAccountEmail: runtime } } });
    if (link.hostname === 'run.googleapis.com') return Response.json({ name: pool, generation: '3', observedGeneration: '3', terminalCondition: { state: 'CONDITION_SUCCEEDED' },
      uid: poolUid, etag: 'etag', labels: poolLabels, scaling: { manualInstanceCount: scale } });
    if (link.hostname === 'workflows.googleapis.com') return Response.json({ name: workflow, labels, state: 'ACTIVE', serviceAccount: runtime, createTime: '2026-01-01',
      sourceContents: drift ? '{}' : wakerWorkflow(input, { resourceName: 'pool', pendingWorkQuery: input.workers[0]!.query }, 'worker', input.database).replaceAll('$${', '${') });
    if (link.searchParams.get('filter')?.includes('UNAVAILABLE')) return new Response(null, { status: 400 });
    if (link.searchParams.get('filter')) return Response.json({});
    expect(link.searchParams.get('view')).toBe('BASIC');
    expect(link.searchParams.get('fields')).toBe('executions(state),nextPageToken');
    if (!link.searchParams.get('pageToken')) return Response.json({ executions: [{ state: 'SUCCEEDED' }], nextPageToken: 'second' });
    return Response.json({ executions: [{ state: unknownExecution ? 'UNAVAILABLE' : inFlight ? 'QUEUED' : 'CANCELLED' }], ...(repeatedCursor && { nextPageToken: 'second' }) });
  });
  const run = (operation: 'pause' | 'resume') => reconcileHostMoveWakers({ ...input, operation, saved, save: s => { saved = s; return true; } });
  try {
    expect((await reconcileHostMoveWakers({ ...input, operation: 'inspect' })).success).toBe(true);
    poolUid = 'replacement';
    expect((await reconcileHostMoveWakers({ ...input, operation: 'inspect' })).success).toBe(false);
    poolUid = 'uid';
    poolLabels = { ...poolLabels, 'hv-environment': 'other' };
    expect((await reconcileHostMoveWakers({ ...input, operation: 'inspect' })).success).toBe(false);
    delete poolLabels['hv-environment'];
    drift = true;
    expect(await reconcileHostMoveWakers({ ...input, operation: 'inspect' })).toMatchObject({ success: false, message: expect.stringContaining('deployed worker workflow') });
    expect([writes, saved]).toEqual([[], undefined]);
    drift = false;
    expect((await run('pause')).success).toBe(false);
    expect([scale, paused, saved?.phase]).toEqual([1,true,'pausing']);
    expect((await run('pause')).success).toBe(false);
    inFlight = false;
    unknownExecution = true;
    expect((await run('pause')).success).toBe(false);
    unknownExecution = false;
    repeatedCursor = true;
    expect((await run('pause')).success).toBe(false);
    repeatedCursor = false;
    expect((await run('pause')).success).toBe(true);
    expect([scale, paused, saved?.phase]).toEqual([0,true,'paused']);
    drift = true;
    expect((await run('resume')).success).toBe(false);
    expect(scale).toBe(0);
    drift = false;
    expect((await run('resume')).success).toBe(true);
    expect([scale, paused, saved?.phase]).toEqual([1,false,'resumed']);
    const afterResume = [...writes];
    drift = true;
    expect((await run('resume')).success).toBe(false);
    drift = false;
    expect((await run('resume')).success).toBe(true);
    expect(writes).toEqual(afterResume);
    expect(writes.filter(w => w.endsWith(':pause'))).toHaveLength(1);
    paused = true;
    expect((await run('pause')).success).toBe(true);
    paused = false; inFlight = true; scale = 1;
    expect((await run('resume')).success).toBe(false);
    expect(paused).toBe(true);
    inFlight = false;
    expect((await run('resume')).success).toBe(true);
    expect(paused).toBe(true);
    saved = undefined;
    expect((await run('resume')).success).toBe(false);
  } finally { mock.mockRestore(); }
});
