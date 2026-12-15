import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands.js';
import { parseCliInvocation } from '../../interfaces/cli/parser.js';
import { toMcpToolResponse } from '../../interfaces/mcp/adapter.js';
import type { CommandEnvelope } from '../results.js';

function fixture(id: string, result: CommandEnvelope) {
  const registry = new CommandRegistry();
  const handler = vi.fn(() => result);
  registry.register(id, 'Test operation', { project: z.string().optional() }, handler);
  return { registry, handler };
}

describe('compact operation replies', () => {
  const history = Array.from({ length: 30 }, (_, i) => ({ resource: 'web-' + i, field: 'exposure', applied: 'private' }));
  const accessReview = {
    declared: { endpoints: history },
    secretReaderChangesSinceAppliedSpec: [{ name: 'mail', previous: [], current: ['worker'] }],
    plannedControls: [{ resource: 'web', field: 'exposure', from: 'private', to: 'public' }],
    lastSuccessfulApply: { at: '2026-01-01', recordedControls: history },
    latestApply: { status: 'failed' },
  };

  it('uses the CLI flag only for presentation and preserves the full default response', async () => {
    const result = { ok: true, data: { environment: 'live', accessReview, partial: true, verified: false } };
    const { registry, handler } = fixture('hv_status', result);
    const { input } = await parseCliInvocation(registry, ['status', '--project', 'shop', '--compact', '--json'], async () => '');
    const short = await registry.execute('hv_status', input);
    expect(handler).toHaveBeenCalledExactlyOnceWith({ project: 'shop' });
    expect(short).toMatchObject({ ok: true, data: {
      environment: 'live', project: 'shop', partial: true, verified: false,
      accessReview: { latestApply: { status: 'failed' }, secretReaderChangesSinceAppliedSpec: accessReview.secretReaderChangesSinceAppliedSpec },
    } });
    expect(JSON.stringify(short).length).toBeLessThan(JSON.stringify(result).length / 2);
    expect(await registry.execute('hv_status', {})).toEqual(result);
    expect(await registry.execute('hv_status', { compact: false })).toEqual(result);
  });

  it('keeps the exact review, costs, access changes and blockers in MCP without duplicating history', async () => {
    const plan = { environment: 'live', actions: [{ id: 'storage', type: 'destroy', reason: 'Remove files' }],
      costReview: { monthly: '$7' }, confirmActions: ['storage'], blocked: ['Missing access'],
      reviewUrl: 'https://example.invalid/review', waitForApproval: { planId: 'plan', reviewDigest: 'abc' } };
    const { registry } = fixture('hv_plan', { ok: true, data: { ...plan, accessReview }, warnings: ['Data loss'] });
    const short = await registry.execute('hv_plan', { compact: true });
    const response = toMcpToolResponse(short, 'hv_plan');
    expect(response.structuredContent).toMatchObject({ ok: true, data: { ...plan,
      accessReview: { plannedControls: accessReview.plannedControls } }, warnings: ['Data loss'] });
    expect(JSON.stringify(response)).not.toContain('web-29');
  });

  it.each(['hv_apply', 'hv_deploy'])('keeps incomplete receipts and recovery details for %s', async id => {
    const pending = { actionId: 'ci', status: 'pending', data: { pullRequestUrl: 'https://example.invalid/pr' } };
    const data = { environment: 'live', applyRunId: 'apply', receipts: [
      { actionId: 'web', status: 'succeeded', message: 'Ready', data: {
        outcomes: Object.fromEntries(history.map(item => [item.resource, 'succeeded'])), destinationPlanId: 'save',
      } }, pending,
    ] };
    const { registry } = fixture(id, { ok: true, data });
    const short = await registry.execute(id, { compact: true });
    expect(short).toMatchObject({ ok: true, data: { applyRunId: 'apply', receipts: [
      { actionId: 'web', status: 'succeeded', message: 'Ready', data: { succeeded: 30, destinationPlanId: 'save' } }, pending,
    ] } });
    expect(JSON.stringify(short)).not.toContain('web-29');
  });

  it('retains the deployment source and health and leaves failures and unknown inputs alone', async () => {
    const data = { source: { commitSha: 'abcdef' }, results: [
      { service: 'web', status: 'released', health: { status: 200 }, releaseIdentity: { configuration: 'evidence' } },
    ] };
    const { registry } = fixture('hv_deploy', { ok: true, data });
    const short = await registry.execute('hv_deploy', { compact: true });
    expect(short).toMatchObject({ data: { source: data.source, results: [{ service: 'web', status: 'released', health: { status: 200 } }] } });
    expect(JSON.stringify(short)).not.toContain('evidence');
    const failed = { ok: false, error: { code: 'PROVIDER_ERROR', message: 'Stopped', details: data } } as const;
    const failure = fixture('hv_deploy', failed).registry;
    expect(await failure.execute('hv_deploy', { compact: true })).toEqual(await failure.execute('hv_deploy', {}));
    expect(await registry.execute('hv_deploy', { comapct: true })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await fixture('hv_health', { ok: true }).registry.execute('hv_health', { compact: true })).toMatchObject({ ok: false });
  });
});
