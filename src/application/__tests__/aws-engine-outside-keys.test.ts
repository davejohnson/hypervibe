import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteParameterCommand, GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { parameterGeneration, deleteRuntimeParameter } from '../../adapters/providers/aws/aws-engine.client.js';
import { afterWorkloads, managedRuntimeKeys, preflightKeyRetirements, planEngineSecrets, recordEnginePlan, retireRuntimeKey } from '../engine-shared.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { engineOutsideKeys } from '../engine-secrets.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import * as awsBackend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { resolveAwsEngineContext } from '../infrastructure-engine-aws.js';
import { planInfrastructureEngine } from '../infrastructure-engine.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-outside-keys-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'aws-outside-keys', defaultPlatform: 'aws' });
  const connections = new ConnectionRepository();
  const connection = connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({
    accessKeyId: 'test-access-key-1234', secretAccessKey: 'test-secret-key-for-aws-fixture-only',
    roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy-fixture', accountId: '123456789012', region: 'us-west-2',
  }) });
  connections.updateStatus(connection.id, 'verified');
  vi.spyOn(awsBackend, 'awsEngineAuthentication').mockResolvedValue({ env: {
    AWS_ACCESS_KEY_ID: 'test-access-key', AWS_SECRET_ACCESS_KEY: 'test-secret-key', AWS_SESSION_TOKEN: 'test-session',
  }, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name,
    environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: {} } } },
    secrets: { ACME_API_KEY: { ownership: 'delegated', principal: 'owner@example.com', environments: ['testing'] } },
  });
  return { ctx, project, spec };
}

describe('AWS outside-key collection continuation', () => {
  const target = { accountId: '123456789012', region: 'us-west-2', prefix: 'testing' };
  it.each([false, true])('uses a prior credential only if required on this exact target (required=%s)', required => {
    const { ctx, project, spec } = fixture();
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
    const prior = projectSpecSchema.parse({ ...spec, secrets: { OPENAI_API_KEY: {
      ownership: 'delegated', principal: 'team', environments: ['testing'], required,
    } } });
    new ProjectSpecRepository().insert(project.id, 1, prior);
    const applied = { projectId: project.id, environmentId: env.id, environmentName: 'testing', specRevision: 1 };
    const plan = recordEnginePlan({ ...applied, actions: [], warnings: [], engine: { planId: 'previous', build: {}, aws: target } });
    const run = ctx.repos.runs.reserveApply({ ...applied, planRunId: plan.planRunId });
    if (!run.reserved) throw new Error('Missing previous apply');
    ctx.repos.runs.updateStatus(run.run.id, 'succeeded');
    const desired = projectSpecSchema.parse({ ...spec, secrets: { OPENAI_API_KEY: {
      ownership: 'federated', provider: 'openai', environments: ['testing'],
      federation: { identityProviderId: 'idp_target', serviceAccountId: 'sa_target' },
    } } });
    expect(managedRuntimeKeys(ctx, env, desired, target).has('OPENAI_API_KEY')).toBe(required);
    expect(managedRuntimeKeys(ctx, env, desired, { ...target, accountId: '111111111111' }).size).toBe(0);
  });

  it.each(['confirmed', 'response lost'])('retires only the reviewed parameter and clears the import once (%s)', async outcome => {
    const { ctx, project, spec } = fixture();
    const key = 'OPENAI_API_KEY';
    const name = '/hypervibe/testing/' + key;
    const accountId = '123456789012';
    const arn = 'arn:aws:ssm:us-west-2:123456789012:parameter' + name;
    const access = { region: 'us-west-2', credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture', sessionToken: 'fixture' } };
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'testing',
      platformBindings: { engine: { importedSecrets: [key, 'OTHER'] } } });
    const desired = projectSpecSchema.parse({ ...spec, secrets: { [key]: {
      ownership: 'federated', provider: 'openai', environments: ['testing'],
      federation: { identityProviderId: 'idp_target', serviceAccountId: 'sa_target' },
    } } });
    const outside = engineOutsideKeys(desired, 'testing', [key, 'OTHER']);
    expect(outside).toEqual(['OTHER']);
    expect(engineOutsideKeys(desired, 'other', [key])).toEqual([key]);
    const deletes: string[] = [];
    let denied = true;
    let version = 1;
    let absent = false;
    vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async command => {
      if (command instanceof GetParameterCommand) {
        expect(command.input).toEqual({ Name: name, WithDecryption: false });
        if (absent) throw new ParameterNotFound({ message: 'missing', $metadata: {} });
        return { Parameter: { Name: name, ARN: arn, Type: 'SecureString', Version: version,
          LastModifiedDate: new Date('2026-01-15T00:00:00Z'), Value: 'never-print' } };
      }
      if (!(command instanceof DeleteParameterCommand) || command.input.Name !== name) throw new Error('Unreviewed deletion');
      if (denied) throw new Error('AccessDenied');
      deletes.push(command.input.Name);
      absent = true;
      if (outcome === 'response lost') throw new Error('Connection interrupted');
      return {};
    });
    const retirement = {
      scope: { accountId }, owned: managedRuntimeKeys(ctx, env, desired, target), destination: () => arn,
      inspect: () => parameterGeneration(access, accountId, name), remove: () => deleteRuntimeParameter(access, name),
    };
    const result = await planEngineSecrets({
      spec: desired, environmentName: 'testing', storeName: 'AWS Parameter Store', importedSecrets: [key],
      generated: [], outside: [], retirement, observe: async () => 'absent', action: () => { throw new Error('Unexpected create'); },
    });
    if ('blocked' in result) throw new Error(result.blocked.join(' '));
    const actions = afterWorkloads([{ id: 'service:web', type: 'update', verified: true, reason: 'Switch to OIDC',
      resource: { provider: 'aws', kind: 'service', name: 'web' } }], result.retirements);
    expect(JSON.stringify(actions)).not.toContain('never-print');
    const deletion = actions[1];
    if (!deletion) throw new Error('Missing retirement');
    expect(deletion.dependsOn).toEqual(['service:web']);
    expect(await preflightKeyRetirements(actions, env, desired, () => retirement)).toBeUndefined();
    version++;
    expect(await preflightKeyRetirements(actions, env, desired, () => retirement)).toMatch(/changed after review/);
    expect(await retireRuntimeKey(ctx, env, desired, deletion, retirement)).toMatchObject({ status: 'blocked' });
    version--;
    expect(await retireRuntimeKey(ctx, env, desired, deletion, { ...retirement, destination: () => 'elsewhere' })).toMatchObject({ status: 'blocked' });
    expect(deletes).toEqual([]);
    await expect(retireRuntimeKey(ctx, env, desired, deletion, retirement)).rejects.toThrow('AccessDenied');
    denied = false;
    expect(ctx.repos.environments.findById(env.id)?.platformBindings.engine).toEqual({ importedSecrets: [key, 'OTHER'] });
    if (outcome === 'response lost') {
      await expect(retireRuntimeKey(ctx, env, desired, deletion, retirement)).rejects.toThrow('Connection interrupted');
      expect(ctx.repos.environments.findById(env.id)?.platformBindings.engine).toEqual({ importedSecrets: [key, 'OTHER'] });
    } else {
      expect(await retireRuntimeKey(ctx, env, desired, deletion, retirement)).toMatchObject({ success: true });
    }
    expect(await retireRuntimeKey(ctx, env, desired, deletion, retirement)).toMatchObject({ success: true });
    expect(deletes).toEqual([name]);
    expect(ctx.repos.environments.findById(env.id)?.platformBindings.engine).toEqual({ importedSecrets: ['OTHER'] });
  });

  it('returns missing keys for shared launch collection after Parameter Store confirms absence', async () => {
    const f = fixture();
    const reads: string[] = [];
    vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetParameterCommand)) throw new Error('Planning cannot write parameters.');
      reads.push(command.input.Name!);
      throw new ParameterNotFound({ message: 'Missing parameter', $metadata: { httpStatusCode: 400 } });
    });
    const planned = await planInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'testing' });
    expect(planned).toMatchObject({ blocked: [expect.stringContaining('ACME_API_KEY')], missingOutsideKeys: ['ACME_API_KEY'] });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/^\/hypervibe\/[^/]+\/ACME_API_KEY$/);
  });

  it('does not request collection when Parameter Store could not be read', async () => {
    const f = fixture();
    vi.spyOn(SSMClient.prototype, 'send').mockRejectedValue(Object.assign(new Error('Read denied'), { name: 'AccessDeniedException' }));
    const planned = await planInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'testing' });
    expect(planned).toMatchObject({ blocked: [expect.stringContaining('could not be read')] });
    expect(planned).not.toHaveProperty('missingOutsideKeys');
  });
});

describe('reviewed AWS placement', () => {
  it('uses the explicit region before checking secrets or generating the shared cluster identity', async () => {
    const f = fixture(); f.spec.environments.testing!.hosting.region = 'ca-central-1';
    vi.spyOn(SSMClient.prototype, 'send').mockRejectedValue(new ParameterNotFound({ message: 'missing', $metadata: {} }));
    await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'testing' });
    expect(vi.mocked(awsBackend.awsEngineAuthentication).mock.calls[0]?.[0].region).toBe('ca-central-1');
    const context = await resolveAwsEngineContext(f.ctx, f.project, 'testing', f.spec);
    expect(context).toMatchObject({ connection: { region: 'ca-central-1' }, shared: { clusterArn: expect.stringContaining(':rds:ca-central-1:123456789012:') } });
  });

  it.each(['native scope', 'storage placement', 'shared database placement'] as const)('blocks conflicting %s before AWS access', async kind => {
    const f = fixture(); const target = f.spec.environments.testing!;
    target.hosting.region = 'ca-central-1';
    if (kind === 'native scope') f.ctx.repos.environments.create({ projectId: f.project.id, name: 'testing',
      platformBindings: { provider: 'aws', projectId: '123456789012', environmentId: 'us-west-2' } });
    if (kind === 'storage placement') target.storage = { media: { provider: 's3', type: 'bucket', injectInto: [], region: 'us-west-2' } };
    if (kind === 'shared database placement') {
      target.database = { provider: 'rds', engine: 'postgres' };
      f.spec.environments.feature = { ...target, hosting: { provider: 'aws', region: 'us-west-2' } };
    }
    vi.spyOn(SSMClient.prototype, 'send').mockRejectedValue(new Error('unexpected read'));
    const plan = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'testing' });
    expect(plan).toMatchObject({ blocked: [expect.stringMatching(/region|placement/i)] });
    expect(awsBackend.awsEngineAuthentication).not.toHaveBeenCalled();
  });
});
