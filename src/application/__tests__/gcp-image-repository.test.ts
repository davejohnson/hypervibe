import { describe, expect, it, vi } from 'vitest';
import { imageRepositoryConfiguration, imageRepositoryState, observeImageRepository } from '../../adapters/providers/gcp/gcp-image-repository.js';

const name = 'projects/demo-project/locations/us-west1/repositories/hypervibe';
const reply = (status: number, body?: unknown) => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }));

describe('image repository for the environment region', () => {
  it('treats only a confirmed 404 as absent', async () => {
    expect(await observeImageRepository('t', 'demo-project', 'us-west1', reply(404))).toEqual({ state: 'absent' });
    expect((await observeImageRepository('t', 'demo-project', 'us-west1', reply(403))).state).toBe('unknown');
    expect((await observeImageRepository('t', 'demo-project', 'us-west1', reply(500))).state).toBe('unknown');
    // Right after setup Google refuses for a minute or two; the message says retrying is expected to work.
    expect(await observeImageRepository('t', 'demo-project', 'us-west1', reply(403))).toMatchObject({ reason: expect.stringContaining('try again in a minute or two') });
    expect(JSON.stringify(await observeImageRepository('t', 'demo-project', 'us-west1', reply(500)))).not.toContain('try again in a minute');
    const offline = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect((await observeImageRepository('t', 'demo-project', 'us-west1', offline)).state).toBe('unknown');
  });

  it('continues a first launch when Artifact Registry access becomes visible', async () => {
    const request = vi.fn<typeof fetch>().mockImplementationOnce(reply(403)).mockImplementation(reply(200, { name, format: 'DOCKER' }));
    expect(await observeImageRepository('t', 'demo-project', 'us-west1', request, true)).toEqual({ state: 'present' });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([403, 500])('keeps persistent HTTP %s unknown on first launch', async status => {
    const request = vi.fn<typeof fetch>().mockImplementation(reply(status));
    expect(await observeImageRepository('t', 'demo-project', 'us-west1', request, true)).toMatchObject({ state: 'unknown' });
    expect(request).toHaveBeenCalledTimes(status === 403 ? 4 : 1);
  });

  it('accepts only the exact Docker repository', async () => {
    expect(await observeImageRepository('t', 'demo-project', 'us-west1', reply(200, { name, format: 'DOCKER' }))).toEqual({ state: 'present' });
    expect((await observeImageRepository('t', 'demo-project', 'us-west1', reply(200, { name, format: 'NPM' }))).state).toBe('unknown');
    expect((await observeImageRepository('t', 'demo-project', 'us-west1', reply(200, { name: 'other', format: 'DOCKER' }))).state).toBe('unknown');
  });

  it('keeps each region in its own project-shared state, never an environment state', () => {
    expect(imageRepositoryState('p1', 'us-west1')).toEqual({ provider: 'gcp', projectId: 'p1', environmentId: 'image-repository-us-west1', partition: 'project-shared' });
    const production = imageRepositoryState('p1', 'us-west1', 'billing-app-production');
    expect(production).not.toEqual(imageRepositoryState('p1', 'us-west1'));
    expect(production).not.toEqual(imageRepositoryState('p1', 'us-west1', 'billing-app-staging'));
    const files = JSON.stringify(imageRepositoryConfiguration('demo-project', 'us-west1').files);
    expect(files).toContain('"location":"us-west1"');
    expect(files).toContain('prevent_destroy');
  });
});
