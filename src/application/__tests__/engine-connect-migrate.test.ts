import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import * as hostingEnv from '../../domain/services/hosting-env.service.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import * as awsConnect from '../aws-connect.js';
import * as azureConnect from '../azure-connect.js';
import * as awsLogin from '../aws-sign-in.js';
import * as azureLogin from '../azure-sign-in.js';
import * as awsSetup from '../../adapters/providers/aws/aws-setup.client.js';
import * as azureSetup from '../../adapters/providers/azure/azure-setup.client.js';
import * as connections from '../../domain/services/connection-ops.service.js';
import { cloudEngineForConnection } from '../cloud-engines.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { applyDatabaseAliasImports, databaseAliasImportReview } from '../engine-database-alias-imports.js';
import * as engineSecrets from '../engine-secrets.js';
import { azureVaultSecretName } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import * as paste from '../local-paste-page.js';
import * as reveal from '../local-reveal-page.js';
import { migrateEnvironment } from '../migrate.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-engine-connect-migrate-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

// Contract: generic code selects a cloud's behavior from the engine registry
// (ARCHITECTURE.md, Enforced Boundaries); the tool only renders the step it gets back.
describe('guided connection through the engine registry', () => {
  function fixture() {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'connect-fixture', defaultPlatform: 'aws' });
    const commands = new CommandRegistry();
    registerConnectionsTools(commands, ctx);
    return { project, commands };
  }

  it.each(['aws', 'azure'] as const)('requires fresh chat approval when %s permissions change within the same target', async provider => {
    const { commands, project } = fixture();
    const accountId = '123456789012', subscriptionId = '22222222-2222-4222-8222-222222222222';
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const change = { id: 'permissions', change: 'Deploy the app', state: 'update' as const };
    const awsPlan = { accountId, region: 'us-east-1', signedInAs: 'operator', deployRole: 'deploy', githubOwners: [],
      retiringRoles: [], changes: [change], ready: false };
    const azurePlan = { tenantId, subscriptionId, subscriptionName: 'Example', location: 'westus2', signedInAs: 'operator',
      resourceGroup: 'app', appName: 'deploy', vaultName: 'vault', environments: [], changes: [change], ready: false };
    vi.spyOn(awsLogin, 'signInToAws').mockResolvedValue({ status: 'signed_in', session: { accountId } } as never);
    vi.spyOn(azureLogin, 'signInToAzure').mockResolvedValue({ status: 'signed_in', session: { tenantId } } as never);
    vi.spyOn(awsSetup, 'planAwsSetup').mockResolvedValue(awsPlan);
    vi.spyOn(azureSetup, 'listAzureSubscriptions').mockResolvedValue({ subscriptions: [{ subscriptionId, tenantId, displayName: 'Example' }], unreachable: [] });
    vi.spyOn(azureSetup, 'planAzureSetup').mockResolvedValue(azurePlan);
    const awsApply = vi.spyOn(awsSetup, 'applyAwsSetup').mockResolvedValue({ roleArn: 'deploy', key: { accessKeyId: 'local', secretAccessKey: 'fixture' } });
    const azureApply = vi.spyOn(azureSetup, 'applyAzureSetup').mockResolvedValue({ resourceGroup: 'app', clientId: 'deploy', servicePrincipalId: 'principal',
      secret: { value: 'fixture', expiresAt: '2030-01-01T00:00:00Z' } });
    vi.spyOn(connections, 'saveConnection').mockResolvedValue({ success: true } as never);
    vi.spyOn(connections, 'verifyConnection').mockResolvedValue({ kind: 'verified' } as never);

    const run = (input: Record<string, unknown> = {}) => commands.execute('hv_connections', { action: 'connect', provider, project: project.name, ...input });
    const target = provider === 'aws' ? { awsAccountId: accountId } : { azureSubscriptionId: subscriptionId, azureApproved: true };
    const apply = provider === 'aws' ? awsApply : azureApply;
    const preview = await run();
    const first = preview.data as { setupPreviewId?: string };
    expect(preview.data).toMatchObject({ status: 'needs_approval', changes: [{ change: 'Deploy the app' }] });
    // The permission changes while the provider account, change ID and number of changes all stay the same.
    change.change = 'Deploy the app and read application logs';
    const stale = await run({ ...target, setupPreviewId: first.setupPreviewId });
    expect(apply).not.toHaveBeenCalled();
    expect(stale.data).toMatchObject({ status: 'needs_approval', changes: [{ change: change.change }] });
    const current = (stale.data as { setupPreviewId: string }).setupPreviewId;
    expect(current).toBeTruthy();
    expect(current).not.toBe(first.setupPreviewId);
    expect((await run(target)).data).toMatchObject({ status: 'needs_approval' });
    expect(apply).not.toHaveBeenCalled();
    const approvals = await Promise.all([run({ ...target, setupPreviewId: current }), run({ ...target, setupPreviewId: current })]);
    expect(approvals.map(result => (result.data as { status: string }).status).sort()).toEqual(['connected', 'needs_approval']);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('offers a guided connection for AWS and Azure only', () => {
    expect(['aws', 'azure', 'cloudrun', 'railway'].map((provider) => Boolean(cloudEngineForConnection(provider)))).toEqual([true, true, false, false]);
  });

  it.each([
    ['needs_approval', { result: { accountId: '123456789012' }, hint: 'Show the list.', ask: 'Ask to approve.' }, { ok: true, ask: 'Ask to approve.' }],
    ['waiting', { result: { url: 'http://127.0.0.1:1/connect/x' }, ask: 'Ask to sign in.' }, { ok: true, ask: 'Ask to sign in.' }],
    ['connected', { result: { accountId: '123456789012' }, next: ['hv_launch', 'hv_plan'] }, { ok: true }],
    ['failed', { result: {}, message: 'AWS refused the role.' }, { ok: false, code: 'PROVIDER_ERROR' }],
    ['invalid', { result: {}, message: 'Bad input.' }, { ok: false, code: 'VALIDATION' }],
  ] as const)('renders an engine step with status %s', async (status, step, expected) => {
    const f = fixture();
    const connect = vi.spyOn(awsConnect, 'connectAwsStep').mockResolvedValue({ status, ...step } as never);
    const result = await f.commands.execute('hv_connections', { provider: 'aws', action: 'connect', project: f.project.name, awsAccountId: '123456789012' }) as any;
    expect(connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ project: expect.objectContaining({ id: f.project.id }), input: expect.objectContaining({ awsAccountId: '123456789012' }) }));
    expect(result.ok).toBe(expected.ok);
    if ('code' in expected) expect(result.error).toMatchObject({ code: expected.code, message: (step as { message?: string }).message });
    if ('ask' in expected) expect(result.agentInstruction).toEqual({ action: 'ask_user', message: expected.ask });
    if (status === 'connected') expect(result.next).toEqual(['hv_launch', 'hv_plan']);
  });

  it('routes Azure to its own step and rejects approval without a subscription before any sign-in', async () => {
    const f = fixture();
    const result = await f.commands.execute('hv_connections', { provider: 'azure', action: 'connect', project: f.project.name, azureApproved: true }) as any;
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: 'azureApproved needs the azureSubscriptionId from the preview.' } });
    const step = vi.spyOn(azureConnect, 'connectAzureStep').mockResolvedValue({ status: 'needs_choice', result: { subscriptions: [] }, ask: 'Ask which subscription.' });
    const chosen = await f.commands.execute('hv_connections', { provider: 'azure', action: 'connect', project: f.project.name }) as any;
    expect(step).toHaveBeenCalledOnce();
    expect(chosen).toMatchObject({ ok: true, agentInstruction: { action: 'ask_user', message: 'Ask which subscription.' } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// Contract (docs/opentofu-engine-aws.md): migrating into AWS copies runtime settings
// into the secret store after the user sees their names; values are never shown.
describe('settings-only migration', () => {
  function fixture(write: (key: string, value: string) => Promise<string | undefined> = async () => undefined) {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'migrate-fixture', defaultPlatform: 'railway' });
    const source = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const target = ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
    ctx.repos.services.create({ projectId: project.id, name: 'web' });
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name, environments: {
      production: { hosting: { provider: 'railway' }, database: { provider: 'railway' },
        services: { web: { databaseEnvAliases: { SOURCE_APP_DB: 'DATABASE_URL' } } } },
      testing: { hosting: { provider: 'aws', engine: 'opentofu' }, database: { provider: 'rds' },
        services: { web: { databaseEnvAliases: { TARGET_APP_DB: 'DATABASE_URL' } } }, envVars: { PORT: '3000' } },
    } }));
    vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({ success: true, provider: 'railway',
      variables: { STRIPE_KEY: 'sk_live_value', SENTRY_DSN: 'https://dsn.example', PORT: '8080', EMPTY: '',
        SOURCE_APP_DB: 'service=legacy', TARGET_APP_DB: 'service=old' } } as never);
    const writes: string[] = [];
    vi.spyOn(engineSecrets, 'engineSecretStore').mockResolvedValue({
      name: 'AWS Parameter Store', observe: async () => 'absent',
      write: async (key, value) => { const failure = await write(key, value); if (!failure) writes.push(key); return failure; },
    });
    const imported = () => (ctx.repos.environments.findById(target.id)!.platformBindings as { engine?: { importedSecrets?: string[] } }).engine?.importedSecrets;
    const migrate = (importSecrets?: boolean) => migrateEnvironment(ctx, { project, from: source.name, to: target.name, ...(importSecrets ? { importSecrets } : {}) });
    return { migrate, writes, imported, ctx, project, target };
  }

  it('previews the setting names and writes nothing until approved', async () => {
    const f = fixture();
    const preview = await f.migrate();
    expect(preview).toMatchObject({ status: 'needs_secret_import', keys: ['SENTRY_DSN', 'STRIPE_KEY'], message: expect.stringContaining('into AWS Parameter Store for testing') });
    expect(JSON.stringify(preview)).not.toContain('sk_live_value');
    expect(f.writes).toEqual([]);
    expect(f.imported()).toBeUndefined();
  });

  it('copies each setting, records the names, and says what to run next', async () => {
    const f = fixture();
    const result = await f.migrate(true);
    expect(f.writes).toEqual(['SENTRY_DSN', 'STRIPE_KEY']);
    expect(f.imported()).toEqual(['SENTRY_DSN', 'STRIPE_KEY']);
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/2 runtime setting\(s\) are in AWS Parameter Store for testing.*hv_plan scope="infrastructure"/) });
    expect(JSON.stringify(result)).not.toContain('sk_live_value');
  });

  it('keeps a retired pending-only import out of later transfers after the target alias is removed', async () => {
    const f = fixture();
    const specs = new ProjectSpecRepository();
    const spec = projectSpecSchema.parse(specs.findLatest(f.project.id)!.document);
    const targetSpec = spec.environments.testing!;
    const pending = f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { pendingImportedSecrets: ['TARGET_APP_DB'] } })!;
    const [reviewed] = databaseAliasImportReview(pending, targetSpec, { accountId: '111122223333' }).actions;
    expect(applyDatabaseAliasImports(f.ctx, f.target.id, targetSpec, reviewed!.metadata?.keys)).toMatchObject({ success: true });
    expect(f.imported()).toBeUndefined();
    delete targetSpec.services.web!.databaseEnvAliases;
    specs.insert(f.project.id, 2, spec);

    expect(await f.migrate()).toMatchObject({ status: 'needs_secret_import', keys: ['SENTRY_DSN', 'STRIPE_KEY'] });
    await f.migrate(true);
    expect(f.writes).toEqual(['SENTRY_DSN', 'STRIPE_KEY']);
    expect(f.imported()).toEqual(f.writes);
  });

  it('records nothing as imported when the store rejects a value', async () => {
    const f = fixture(async (key) => key === 'STRIPE_KEY' ? 'Parameter Store did not accept STRIPE_KEY (AccessDenied).' : undefined);
    const result = await f.migrate(true);
    expect(result).toMatchObject({ status: 'blocked', message: 'Parameter Store did not accept STRIPE_KEY (AccessDenied). Nothing was recorded as imported. Run the migration again.' });
    expect(f.imported()).toBeUndefined();
  });
});

describe.each(['aws', 'azure'] as const)('%s retained database imports', provider => {
  it('blocks collection and reveal when a new declaration reuses a retired destination', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'retained', defaultPlatform: provider });
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
    const key = provider === 'azure' ? 'APP__DB' : 'APP_DB';
    const spec = projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { testing: { hosting: { provider }, services: { web: {} } } },
      secrets: { [key]: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['testing'] } },
    });
    const observe = vi.fn(async () => 'present' as const);
    const write = vi.fn(async () => undefined);
    const read = vi.fn(async () => ({ value: 'synthetic-old-value' }));
    vi.spyOn(cloudEngineForConnection(provider)!, 'secretStore').mockResolvedValue({
      name: 'test store', nativeSecretId: name => provider === 'azure' ? azureVaultSecretName('testing', name) : name, observe, read, write,
    });
    const existing = await engineSecrets.engineSecretStore(ctx, project, spec, 'testing');
    if ('blocked' in existing) throw new Error(existing.blocked);
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { retainedDatabaseAliasImports: ['APP_DB'] } });
    // An earlier page holds this same store when its owner clicks after retirement.
    expect(await existing.read!(key)).toEqual({ error: expect.stringContaining('previous database alias import') });
    expect(await existing.write(key, 'synthetic-outside-value')).toContain('previous database alias import');
    vi.spyOn(reveal, 'serveRevealPage').mockImplementation(async page => { await page.read(); return { status: 'viewed', message: 'viewed' }; });
    vi.spyOn(paste, 'serveMultiPastePage').mockImplementation(async page => {
      await page.accept(key, 'synthetic-outside-value');
      return { status: 'connected', provider: page.provider, scope: page.scope, message: 'saved' };
    });
    const params = { project, spec, environmentName: 'testing' };
    const viewed = await engineSecrets.revealGeneratedSecret(ctx, { ...params, key });
    spec.secrets[key] = { ownership: 'delegated', principal: 'owner', environments: ['testing'], required: true, driftPolicy: 'preserve' };
    const collected = await engineSecrets.collectOutsideKeys(ctx, { ...params, keys: [key] });
    expect({ viewed: viewed.status, collected: collected.status, reads: read.mock.calls.length, writes: write.mock.calls.length })
      .toEqual({ viewed: 'blocked', collected: 'blocked', reads: 0, writes: 0 });
    expect(viewed.message).toContain('previous database alias import');
    expect(reveal.serveRevealPage).not.toHaveBeenCalled();
    expect(paste.serveMultiPastePage).not.toHaveBeenCalled();
    expect(await existing.write('PARTNER', 'synthetic-setting')).toBeUndefined();
    expect(write).toHaveBeenCalledExactlyOnceWith('PARTNER', 'synthetic-setting');
  });
});
