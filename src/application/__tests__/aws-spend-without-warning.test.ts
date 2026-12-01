import { afterEach, expect, it, vi } from 'vitest';
import * as awsEngine from '../infrastructure-engine-aws.js';
import * as budgets from '../../adapters/providers/aws/aws-environment-spend.js';
import { awsSpend } from '../environment-spend.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

afterEach(() => { vi.restoreAllMocks(); });

const spec = (spendWarning?: unknown) => projectSpecSchema.parse({ version: 1, project: 'app', environments: { live: { hosting: { provider: 'aws', engine: 'opentofu' },
  services: {}, ...(spendWarning ? { spendWarning } : {}) } } });
const environment = { id: 'env', name: 'live', projectId: 'project', platformBindings: { projectId: '111122223333' } } as never;
const read = (specification: ReturnType<typeof spec>) => awsSpend({ ctx: {} as never, project: { id: 'project', name: 'app' } as never, environment, spec: specification, signal: new AbortController().signal });
const missing = Object.assign(new Error("Unable to get budget: hv-budget-app-live - the budget doesn't exist."), { name: 'NotFoundException' });
const context = () => vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockResolvedValue({ environment, connection: { accountId: '111122223333', region: 'us-west-2' }, prefix: 'hv-app-live', credentials: {} } as never);

it('says no spend warning is set when AWS has no budget and none was asked for', async () => {
  context(); vi.spyOn(budgets, 'readAwsBudget').mockRejectedValue(missing);
  expect(await read(spec())).toMatchObject({ state: 'unknown', reason: expect.stringContaining('none is set') });
});

it('treats a missing budget as a failed read when a warning was asked for', async () => {
  context(); vi.spyOn(budgets, 'readAwsBudget').mockRejectedValue(missing);
  await expect(read(spec({ monthlyAmount: 50, ownerEmail: 'owner@example.com' }))).rejects.toThrow("doesn't exist");
});

it('does not relabel any other failure', async () => {
  context(); vi.spyOn(budgets, 'readAwsBudget').mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
  await expect(read(spec())).rejects.toThrow('denied');
});

it('returns a budget that exists even when the setup names no warning', async () => {
  context(); vi.spyOn(budgets, 'readAwsBudget').mockResolvedValue({ state: 'unknown', checkedAt: 'now', reason: 'from the budget' } as never);
  expect(await read(spec())).toMatchObject({ reason: 'from the budget' });
});
