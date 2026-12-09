import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import * as backend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import * as spend from '../../adapters/providers/aws/aws-environment-spend.js';
import * as shared from '../engine-shared.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import { createCommandContext } from '../context.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-teardown-scope-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const refusal = 'could not verify the budget account scope';

async function arrange() {
  const accountId = '111122223333', region = 'us-west-2';
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'warned-app', defaultPlatform: 'aws' });
  ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { kind: 'opentofu' } } });
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({ accountId, region,
    roleArn: `arn:aws:iam::${accountId}:role/hypervibe/hypervibe-deploy`, accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: {}, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  vi.spyOn(spend, 'awsBudgetAccountScope').mockResolvedValue('unknown');
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan: vi.fn(async () => ({ ok: true, blockers: [], actions: [] })) } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
    services: {}, spendWarning: SPEND } } });
  return { ctx, project, spec };
}
const SPEND = { monthlyAmount: 50, ownerEmail: 'owner@example.com' };

it('still refuses an ordinary plan when the account\'s place in the organization cannot be read', async () => {
  const { ctx, project, spec } = await arrange();
  expect(await awsEngine.planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' })).toEqual({ blocked: [expect.stringContaining(refusal)] });
});

it('does not hold the removal of an environment on that read', async () => {
  const { ctx, project, spec } = await arrange();
  const result = await awsEngine.planAwsTeardown(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  expect(JSON.stringify(result)).not.toContain(refusal);
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  expect(result.warnings.join(' ')).toContain('hv_connections provider="aws" action="remove-project" project="warned-app" awsAccountId="111122223333"');
});
