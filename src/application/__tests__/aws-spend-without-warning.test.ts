import { expect, it, vi } from 'vitest';
import * as awsEngine from '../infrastructure-engine-aws.js';
import { awsSpend } from '../environment-spend.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

const spec = (spendWarning?: unknown) => projectSpecSchema.parse({ version: 1, project: 'app', environments: { live: { hosting: { provider: 'aws', engine: 'opentofu' },
  services: {}, ...(spendWarning ? { spendWarning } : {}) } } });
const environment = { id: 'env', name: 'live', projectId: 'project', platformBindings: { projectId: '111122223333' } } as never;

it('says no spend warning is set, and does not ask AWS for a budget that cannot exist', async () => {
  const resolve = vi.spyOn(awsEngine, 'resolveAwsEngineContext');
  const report = await awsSpend({ ctx: {} as never, project: { id: 'project', name: 'app' } as never, environment, spec: spec(), signal: new AbortController().signal });
  expect(report).toMatchObject({ state: 'unknown', reason: expect.stringContaining('none is set') });
  expect(resolve).not.toHaveBeenCalled();
});

it('still reads the budget when a warning is set', async () => {
  const resolve = vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockResolvedValue({ blocked: 'stop here' });
  const report = await awsSpend({ ctx: {} as never, project: { id: 'project', name: 'app' } as never, environment,
    spec: spec({ monthlyAmount: 50, ownerEmail: 'owner@example.com' }), signal: new AbortController().signal });
  expect(resolve).toHaveBeenCalled();
  expect(report).toMatchObject({ state: 'unknown', reason: 'The AWS billing account could not be verified.' });
});
