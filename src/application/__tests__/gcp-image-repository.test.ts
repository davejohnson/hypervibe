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

  it.each([
    { details: [{ reason: 'SERVICE_DISABLED' }] },
    { message: 'Artifact Registry API has not been used in project 123 before or it is disabled.' },
    { message: 'Artifact Registry API is not enabled for this project.' },
  ])('stops immediately when Google reports a disabled API (%j)', async error => {
    const request = vi.fn<typeof fetch>().mockImplementation(reply(403, { error }));
    const result = await observeImageRepository('t', 'demo-project', 'us-west1', request, true);
    expect(request).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/Artifact Registry API.*disabled/) });
  });

  it('bounds every access attempt and stops on timeout', async () => {
    const request = vi.fn<typeof fetch>().mockImplementationOnce(reply(403)).mockImplementationOnce(async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    });
    const deadlines = vi.spyOn(AbortSignal, 'timeout');
    try {
      expect((await observeImageRepository('t', 'demo-project', 'us-west1', request, true)).state).toBe('unknown');
      expect(request).toHaveBeenCalledTimes(2);
      for (const [index, [, init]] of request.mock.calls.entries()) {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(init?.signal).toBe(deadlines.mock.results[index]?.value);
      }
      expect(request.mock.calls[0]![1]?.signal).not.toBe(request.mock.calls[1]![1]?.signal);
    } finally { deadlines.mockRestore(); }
  });

  it('reports an interrupted repository response as unverified', async () => {
    const stream = new ReadableStream({ start(controller) { controller.error(new DOMException('Timed out', 'TimeoutError')); } });
    const result = await observeImageRepository('t', 'demo-project', 'us-west1', async () => new Response(stream));
    expect(result).toMatchObject({ state: 'unknown', reason: expect.stringContaining('try again') });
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
