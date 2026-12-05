import { describe, expect, it, vi } from 'vitest';
import { assertFailedWebRelease, readReleaseProof, readinessConfigurationChange } from './failed-release-proof.js';

const original = { releaseId: 'baseline-shop', record: 'adebb749-d7f8-4211-a7c9-7573e6025dea', entrypoint: true, startedWith: null };
const origin = 'https://shop.example.com';
const requestFor = (data: unknown) => vi.fn(async () => Response.json(data));

describe('disposable failed release proof', () => {
  it('records only the committed readiness change and its time, even when the Dockerfile contains other settings', () => {
    const baseline = 'FROM node:22-alpine\nENV OTHER_SETTING=private-fixture-value\n';
    const change = '\nENV CONFORMANCE_RELEASE_ID=unhealthy-candidate CONFORMANCE_FAIL_READINESS=1\n';
    const timestamp = '2026-01-12T12:34:56-08:00';
    expect(readinessConfigurationChange(baseline, baseline + change, timestamp)).toEqual({
      setting: 'CONFORMANCE_FAIL_READINESS', before: 'unset', after: 'force-readiness-failure', committedAt: '2026-01-12T20:34:56.000Z',
    });
    for (const candidate of [baseline, baseline + change.replace('READINESS=1', 'READINESS=other-private-value'), baseline + change + 'ENV EXTRA=private-fixture-value\n']) {
      expect(() => readinessConfigurationChange(baseline, candidate, timestamp)).toThrow('The committed images do not show the expected readiness change.');
    }
    expect(() => readinessConfigurationChange(baseline + change, baseline + change + change, timestamp)).toThrow();
  });

  it('samples the original hostname, image marker, existing record and command on both sides', async () => {
    const request = requestFor(original);
    const before = await readReleaseProof(origin, original.releaseId, undefined, request);
    await expect(readReleaseProof(origin, original.releaseId, before, request)).resolves.toEqual(before);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ hostname: 'shop.example.com', pathname: '/release-proof' }),
      expect.objectContaining({ redirect: 'error', cache: 'no-store' }));
    expect(request.mock.calls[0]).not.toEqual(request.mock.calls[1]);
  });

  it.each([{ releaseId: 'candidate' }, { record: '4f84696a-1822-4daf-8d5e-76886514ff6d' }, { startedWith: 'other' },
    { entrypoint: false }, { record: null }])('rejects changed recovery evidence %j even with a 200 homepage', async change => {
    await expect(readReleaseProof(origin, original.releaseId, original, requestFor({ ...original, ...change }))).rejects.toThrow();
  });

  const failure = (result: unknown, environment = 'fx-example') => ({ ok: false, error: { code: 'PROVIDER_ERROR', details: { environment, results: [result] } } });
  const rejected = { service: 'web', status: 'failed', imageUri: 'example.test/app@sha256:' + 'a'.repeat(64), message: 'The health check failed', health: { status: 503 } };
  it('accepts Azure’s terminal candidate failure when the previous image is still serving', () => {
    const result = { ...rejected, message: 'The candidate did not complete rollout. /health returned HTTP 200.', health: { status: 200 },
      observedServing: { image: 'example.test/app@sha256:' + 'b'.repeat(64) } };
    expect(() => assertFailedWebRelease(failure(result), 'fx-example', 'azure')).not.toThrow();
    expect(() => assertFailedWebRelease(failure({ ...result, observedServing: { image: result.imageUri } }), 'fx-example', 'azure')).toThrow();
    expect(() => assertFailedWebRelease(failure({ ...result, status: 'unknown' }), 'fx-example', 'azure')).toThrow();
  });

  it('requires a terminal web health failure in the selected environment', () => {
    expect(() => assertFailedWebRelease(failure(rejected), 'fx-example')).not.toThrow();
    for (const change of [{ status: 'unknown' }, { service: 'worker' }, { imageUri: undefined }, { health: { status: 403 } }]) {
      expect(() => assertFailedWebRelease(failure({ ...rejected, ...change }), 'fx-example')).toThrow();
    }
    expect(() => assertFailedWebRelease(failure(rejected, 'another'), 'fx-example')).toThrow();
    expect(() => assertFailedWebRelease({ ok: true, data: {} }, 'fx-example')).toThrow();
  });
});
