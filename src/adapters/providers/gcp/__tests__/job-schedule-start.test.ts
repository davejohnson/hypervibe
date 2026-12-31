import { expect, it, vi } from 'vitest';
import { readJobScheduleState, releaseImage, startJobSchedule } from '../gcp-cloud-run.client.js';
import { buildCiReleaseConfiguration } from '../tofu/gcp-ci.backend.js';

// Observed live on 2026-12-01: a scheduled job ran, and failed, every five minutes between its creation and its
// first release, because it is created on an image that cannot run its command.
const target = { gcpProjectId: 'hv-app-12345678', region: 'us-central1' } as never;
const answers = (...responses: Array<[number, unknown?]>) => {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.split('/jobs/')[1]}`);
    const [status, body] = responses.shift() ?? [500];
    return new Response(JSON.stringify(body ?? {}), { status });
  });
  return { fetchImpl: fetchImpl as never, calls };
};

it('switches on a paused schedule when its job is released', async () => {
  const { fetchImpl, calls } = answers([200, { state: 'PAUSED' }], [200, { state: 'ENABLED' }]);
  expect(await startJobSchedule('token', target, 'hv935-ticker', true, fetchImpl)).toBe('started');
  expect(calls).toEqual(['GET hv935-ticker-schedule', 'POST hv935-ticker-schedule:resume']);
});

it('leaves a running schedule and a job without one alone', async () => {
  const running = answers([200, { state: 'ENABLED' }]);
  expect(await startJobSchedule('token', target, 'hv935-ticker', false, running.fetchImpl)).toBe('none');
  expect(running.calls).toEqual(['GET hv935-ticker-schedule']);
  expect(await startJobSchedule('token', target, 'hv935-release', true, answers([404]).fetchImpl)).toBe('none');
});

it('says the job will not run yet when a first release cannot switch its schedule on', async () => {
  expect(await startJobSchedule('token', target, 'hv935-ticker', true, answers([403]).fetchImpl)).toEqual({ paused: expect.stringContaining('still paused, so it will not run yet: the schedule could not be read (HTTP 403).') });
  expect(await startJobSchedule('token', target, 'hv935-ticker', true, answers([200, { state: 'PAUSED' }], [403]).fetchImpl)).toEqual({ paused: expect.stringContaining('Google refused to switch it on (HTTP 403).') });
  // A later release that cannot read the schedule has no reason to think it is paused.
  expect(await startJobSchedule('token', target, 'hv935-ticker', false, answers([403]).fetchImpl)).toBe('none');
});

it('lets the GitHub release identity read a schedule and switch it on, and nothing more', () => {
  const configuration = buildCiReleaseConfiguration({ projectId: 'hv-app-12345678', projectNumber: '123456789', repository: 'owner/app', repositoryId: '42',
    releases: [{ environmentName: 'production', branch: 'main', autoDeploy: true }], runtimeServiceAccountEmail: 'hypervibe-runtime@hv-app-12345678.iam.gserviceaccount.com' });
  const resource = (configuration.files['ci-release.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource;
  expect(resource.google_project_iam_custom_role!.ci_schedule_start!.permissions).toEqual(['cloudscheduler.jobs.get', 'cloudscheduler.jobs.enable']);
  expect(resource.google_project_iam_member!.ci_schedule_start).toMatchObject({ member: 'serviceAccount:hypervibe-release@hv-app-12345678.iam.gserviceaccount.com', role: 'projects/hv-app-12345678/roles/hypervibeScheduleStart' });
});

it('keeps a cronPaused job schedule paused across both first and routine image releases', async () => {
  const baseUrl = 'https://run.googleapis.com/v2/projects/hv-app-12345678/locations/us-central1/jobs/hv935-catchup';
  const nextImage = `us-central1-docker.pkg.dev/hv-app-12345678/app/catchup@sha256:${'d'.repeat(64)}`;
  for (const previousImage of [
    'us-docker.pkg.dev/cloudrun/container/hello@sha256:123',
    `us-central1-docker.pkg.dev/hv-app-12345678/app/catchup@sha256:${'c'.repeat(64)}`,
  ]) {
    const schedulerCalls: string[] = [];
    let getCount = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('cloudscheduler.googleapis.com')) {
        schedulerCalls.push(`${init?.method ?? 'GET'} ${url}`);
        throw new Error('Unexpected Cloud Scheduler call for cronPaused job');
      }
      if (url === baseUrl && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        return Response.json({
          name: 'projects/hv-app-12345678/locations/us-central1/jobs/hv935-catchup',
          uid: 'job-uid-1',
          etag: 'etag-1',
          template: { template: { containers: [{ image: getCount === 1 ? previousImage : nextImage }] } },
        });
      }
      if (url === baseUrl && init?.method === 'PATCH') return Response.json({ done: true });
      return new Response(null, { status: 404 });
    });
    try {
      const released = await releaseImage('token', target, 'hv935-catchup', nextImage, 'jobs', undefined, false, undefined, { keepSchedulePaused: true });
      expect(released).toMatchObject({
        status: 'released',
        message: expect.stringContaining('Its schedule remains paused (cronPaused: true).'),
      });
      expect(schedulerCalls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }
});

it('reads Cloud Scheduler job states cleanly', async () => {
  expect(await readJobScheduleState('token', target, 'hv935-catchup', async () => Response.json({ state: 'PAUSED' }))).toBe('PAUSED');
  expect(await readJobScheduleState('token', target, 'hv935-catchup', async () => Response.json({ state: 'ENABLED' }))).toBe('ENABLED');
  expect(await readJobScheduleState('token', target, 'hv935-catchup', async () => new Response(null, { status: 404 }))).toBe('ABSENT');
  expect(await readJobScheduleState('token', target, 'hv935-catchup', async () => new Response(null, { status: 500 }))).toBe('UNKNOWN');
});
