import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const audience = 'https://hypervibe.dev/api/v1/workflow-checkouts';
const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://run.actions.githubusercontent.com/id?api-version=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-run', CHECKOUT_REPOSITORY: 'team/client' };

describe('private workflow checkout', () => {
  it('limits the job identity to Hypervibe and revokes the masked result even on checkout failure', async () => {
    const action = parse(readFileSync('checkout/action.yml', 'utf8'));
    const [issue, checkout, cleanup] = action.runs.steps;
    expect(issue.env.CHECKOUT_REPOSITORY).toBe('${{ inputs.repository }}');
    expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(checkout.with).toMatchObject({ repository: '${{ inputs.repository }}', token: '${{ steps.issue.outputs.token }}',
      'persist-credentials': false });
    expect(cleanup.if).toContain('always()');
    expect(cleanup.env.CHECKOUT_TOKEN).toBe('${{ steps.issue.outputs.token }}');
    expect(action.outputs).toBeUndefined();
    const calls = vi.fn().mockResolvedValueOnce(Response.json({ value: 'test-identity' }))
      .mockResolvedValueOnce(Response.json({ token: 'ghs_scoped' }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const runtime = require('../../checkout/access.cjs');
    const masked = vi.fn();
    const output = vi.fn();
    await runtime.issue(env, calls, masked, output);
    expect(calls.mock.calls[0][0].searchParams.get('audience')).toEqual(audience);
    expect(calls.mock.calls[1]).toMatchObject([audience, { method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer test-identity' }, body: '{"target":"team/client"}' }]);
    expect(masked.mock.calls).toEqual([['test-identity'], ['ghs_scoped']]);
    expect(output.mock.calls).toEqual([['token=ghs_scoped\n']]);
    expect(masked.mock.invocationCallOrder[1]).toBeLessThan(output.mock.invocationCallOrder[0]);
    await runtime.revoke({ CHECKOUT_TOKEN: 'ghs_scoped' }, calls);
    expect(calls.mock.calls[2]).toMatchObject(['https://api.github.com/installation/token', {
      method: 'DELETE', redirect: 'error', headers: { Authorization: 'Bearer ghs_scoped' } }]);
  });

  it('refuses redirects, invalid scopes, missing job permission and private errors without exporting credentials', async () => {
    const runtime = require('../../checkout/access.cjs');
    const request = vi.fn();
    const output = vi.fn();
    await expect(runtime.issue({}, request, vi.fn(), output)).rejects.toThrow(/id-token/);
    await expect(runtime.issue({ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.org/id' },
      request, vi.fn(), output)).rejects.toThrow(/GitHub-hosted/);
    await expect(runtime.issue({ ...env, CHECKOUT_REPOSITORY: 'https://example.org' }, request, vi.fn(), output)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    for (const denied of [new Response('private-error', { status: 403 }), Response.json({ token: 'bad\nvalue' }, { status: 201 })]) {
      request.mockResolvedValueOnce(Response.json({ value: 'test-identity' })).mockResolvedValueOnce(denied);
      await expect(runtime.issue(env, request, vi.fn(), output)).rejects.toThrow(/checkout access/i);
    }
    expect(output).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(runtime.revoke({ CHECKOUT_TOKEN: 'ghs_scoped+/=' }, request)).rejects.toThrow(/revocation/);
  });
});
