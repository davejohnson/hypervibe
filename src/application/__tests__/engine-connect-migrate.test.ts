import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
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
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { reviewDetail, reviewIndex } from '../../presentation/local-review.js';
import type { BrowserSignInReview } from '../browser-sign-in.js';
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

  function accessFixture(provider: 'aws' | 'azure') {
    const { commands, project } = fixture();
    const accountId = '123456789012', subscriptionId = '22222222-2222-4222-8222-222222222222';
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const change: awsSetup.AwsSetupChange = { id: 'permissions', change: 'Deploy the app', state: 'update' };
    const awsPlan = { accountId, region: 'us-east-1', signedInAs: 'operator', deployRole: 'deploy', githubOwners: [],
      retiringRoles: [], changes: [change], ready: false };
    const azurePlan = { tenantId, subscriptionId, subscriptionName: 'Example', location: 'westus2', signedInAs: 'operator',
      resourceGroup: 'app', appName: 'deploy', vaultName: 'vault', environments: [], changes: [change], ready: false };
    const awsSignIn = vi.spyOn(awsLogin, 'signInToAws').mockResolvedValue({ status: 'signed_in', session: { accountId } } as never);
    const azureSignIn = vi.spyOn(azureLogin, 'signInToAzure').mockResolvedValue({ status: 'signed_in', session: { tenantId } } as never);
    vi.spyOn(awsSetup, 'planAwsSetup').mockResolvedValue(awsPlan);
    vi.spyOn(azureSetup, 'listAzureSubscriptions').mockResolvedValue({ subscriptions: [{ subscriptionId, tenantId, displayName: 'Example' }], unreachable: [] });
    vi.spyOn(azureSetup, 'planAzureSetup').mockResolvedValue(azurePlan);
    const awsApply = vi.spyOn(awsSetup, 'applyAwsSetup').mockResolvedValue({ roleArn: 'deploy', key: { accessKeyId: 'local', secretAccessKey: 'synthetic-credential-canary' } });
    const azureApply = vi.spyOn(azureSetup, 'applyAzureSetup').mockResolvedValue({ resourceGroup: 'app', clientId: 'deploy', servicePrincipalId: 'principal',
      secret: { value: 'synthetic-credential-canary', expiresAt: '2030-01-01T00:00:00Z' } });
    vi.spyOn(connections, 'saveConnection').mockResolvedValue({ success: true } as never);
    vi.spyOn(connections, 'verifyConnection').mockResolvedValue({ kind: 'verified' } as never);

    const run = (input: Record<string, unknown> = {}) => commands.execute('hv_connections', { action: 'connect', provider, project: project.name, ...input });
    const target = provider === 'aws' ? { awsAccountId: accountId } : { azureSubscriptionId: subscriptionId, azureApproved: true };
    const apply = provider === 'aws' ? awsApply : azureApply;
    return { run, project, change, target, apply, awsSignIn, azureSignIn, awsPlan, azurePlan, accountId, subscriptionId, tenantId };
  }

  it.each([['azure', 'swedencentral'], ['aws', 'ca-central-1']] as const)(
    'uses the declared %s region in setup regardless of the other cloud', async (provider, region) => {
      const { project, run } = accessFixture(provider);
      const other = { hosting: { provider: 'cloudrun', region: 'us-west1' }, services: { web: {} } };
      const app = { hosting: { provider, region, allowedRegions: [region] }, services: { web: {} } };
      for (const [index, environments] of [{ other, app }, { app, other }].entries()) {
        new ProjectSpecRepository().insert(project.id, index + 1, projectSpecSchema.parse({ version: 1, project: project.name, environments }));
        await run();
        const plan = provider === 'aws' ? awsSetup.planAwsSetup : azureSetup.planAzureSetup;
        expect(vi.mocked(plan).mock.calls.at(-1)?.[1]).toMatchObject(provider === 'aws' ? { region } : { location: region });
      }
    });

  it.each(['aws', 'azure'] as const)('checks the selected %s region before sign-in', async provider => {
    const { project, run, awsSignIn, azureSignIn } = accessFixture(provider);
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { test: { hosting: { provider, region: 'invalid region' }, services: { web: {} } } } }));
    const result = await run();
    expect(provider === 'aws' ? awsSignIn : azureSignIn).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain('hosting.region');
  });

  it('stops before Azure sign-in when environments sharing the network require different regions', async () => {
    const { project, run, azureSignIn } = accessFixture('azure');
    const app = (region: string) => ({ hosting: { provider: 'azure', region }, services: { web: {} } });
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { test: app('eastus2'), live: app('swedencentral') } }));
    const result = await run();
    expect(azureSignIn).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain('one region');
  });

  it('keeps an existing Azure setup but stops a new vault outside the allowed regions', async () => {
    const { project, run, change, apply } = accessFixture('azure');
    const hosting = { provider: 'azure', allowedRegions: ['swedencentral'] };
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { app: { hosting, services: { web: {} } } } }));
    Object.assign(change, { id: 'key-vault', state: 'create' });
    expect(JSON.stringify(await run())).toContain('allowedRegions');
    expect(apply).not.toHaveBeenCalled();
  });

  it('lets Azure verify an existing group when the default is outside several permitted regions', async () => {
    const { project, run, azurePlan } = accessFixture('azure');
    azurePlan.location = 'eastus2';
    const hosting = { provider: 'azure', allowedRegions: ['eastus2', 'centralus'] };
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { app: { hosting, services: { web: {} } } } }));
    const result = await run();
    expect(azureSetup.planAzureSetup).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).toContain('eastus2');
  });

  it('shows the distinct app and setup locations before anyone approves Azure access', async () => {
    const { project, run, azureSignIn, apply } = accessFixture('azure');
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { live: { hosting: { provider: 'azure', region: 'swedencentral' }, services: { web: {} } } } }));
    let review: BrowserSignInReview | undefined;
    azureSignIn.mockImplementationOnce(async params => {
      review = await params.review!({ tenantId: 'synthetic' } as never);
      return { status: 'waiting', url: 'http://127.0.0.1', message: 'Review' };
    });
    await run();
    expect(review?.leadHtml).toMatch(/westus2.*swedencentral/);
    expect(JSON.stringify(await run())).toMatch(/westus2.*swedencentral/);
    expect(apply).not.toHaveBeenCalled();
  });

  describe.each(['aws', 'azure'] as const)('%s access review history', provider => {
    it.each(['browser', 'chat'] as const)('keeps echoed sign-in credentials out of the %s review', async flow => {
      const f = accessFixture(provider);
      const secrets = Array.from({ length: provider === 'aws' ? 3 : 2 }, () => randomUUID());
      const session = provider === 'aws'
        ? { accountId: f.accountId, accessKeyId: secrets[0], secretAccessKey: secrets[1], sessionToken: secrets[2] }
        : { tenantId: f.tenantId, accessToken: secrets[0], refreshToken: secrets[1] };
      // Model a provider echo in ordinary role descriptions or the subscription's display name.
      if (provider === 'aws') f.change.change = 'Remove old roles ' + secrets.join(', ');
      else {
        f.azurePlan.subscriptionName = 'Example ' + secrets[0];
        vi.mocked(azureSetup.listAzureSubscriptions).mockResolvedValue({ subscriptions: [{
          subscriptionId: f.subscriptionId, tenantId: f.tenantId, displayName: f.azurePlan.subscriptionName,
        }], unreachable: [] });
        f.change.change = 'Update the role ' + secrets[1];
      }
      let shown: BrowserSignInReview | undefined;
      const signIn = async (params: { review?: (session: never) => Promise<BrowserSignInReview | undefined> }) => {
        if (flow === 'chat') return { status: 'signed_in' as const, session: session as never };
        shown = await params.review!(session as never);
        return { status: 'waiting' as const, url: 'http://127.0.0.1', message: 'Review in browser' };
      };
      if (provider === 'aws') f.awsSignIn.mockImplementation(signIn);
      else f.azureSignIn.mockImplementation(signIn);
      const preview = await f.run();
      const catalog = new LocalReviewCatalog(directory);
      const [saved] = catalog.list();
      expect(saved?.status).toBe('Preview');
      const contents = [
        readFileSync(path.join(directory, 'local-reviews.sqlite')).toString('latin1'),
        reviewDetail(catalog.get(saved!.id)!, '/reviews/', '/reviews/r/' + saved!.id, []),
        JSON.stringify(shown ?? preview.data),
      ];
      expect(contents.map(content => secrets.some(secret => content.includes(secret)))).toEqual([false, false, false]);
      expect(f.apply).not.toHaveBeenCalled();
    });

    it('distinguishes existing permissions from requested changes in the saved chat review', async () => {
      const f = accessFixture(provider);
      const plan = provider === 'aws' ? f.awsPlan : f.azurePlan;
      plan.changes.push({ id: 'existing', change: 'Read deployment logs', state: 'ok' });
      const preview = await f.run();
      expect(preview.data).toMatchObject({ status: 'needs_approval', changes: [{ state: 'update' }, { state: 'ok' }] });
      const catalog = new LocalReviewCatalog(directory);
      const [saved] = catalog.list();
      await f.run({ ...f.target, setupPreviewId: (preview.data as { setupPreviewId: string }).setupPreviewId });
      const completed = catalog.get(saved!.id);
      expect(completed?.status).toBe('Setup completed');
      for (const change of plan.changes) {
        const detail = completed?.details.find(line => line.includes(change.change));
        expect(detail).toBeDefined();
        if (change.state === 'ok') expect(detail).not.toBe(change.change);
      }
    });
  });

  it('keeps a tenant-exchanged token out of the Azure subscription picker and saved review', async () => {
    const f = accessFixture('azure');
    const otherTenant = randomUUID(), tenantToken = randomUUID();
    const session = { tenantId: f.tenantId, accessToken: randomUUID(), refreshToken: randomUUID(),
      username: 'operator', expiresAt: '2030-01-01T00:00:00Z' };
    f.azureSignIn.mockResolvedValue({ status: 'signed_in', session });
    vi.mocked(azureSetup.listAzureSubscriptions).mockRestore();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/tenants') return Response.json({ value: [{ tenantId: otherTenant }] });
      if (pathname === '/' + otherTenant + '/oauth2/v2.0/token') return Response.json({ access_token: tenantToken });
      if (pathname === '/subscriptions' && new Headers(init.headers).get('authorization') === 'Bearer ' + tenantToken) {
        return Response.json({ value: [
          { subscriptionId: f.subscriptionId, displayName: 'Deployment ' + tenantToken, state: 'Enabled' },
          { subscriptionId: '44444444-4444-4444-8444-444444444444', displayName: 'Other', state: 'Enabled' },
        ] });
      }
      throw new Error('Unexpected Azure fixture request');
    });
    vi.mocked(azureSetup.planAzureSetup).mockImplementation(async (_session, { subscription }) => ({
      ...f.azurePlan, subscriptionId: subscription.subscriptionId, subscriptionName: subscription.displayName,
      tenantId: subscription.tenantId,
    }));
    const picker = await f.run();
    expect(picker.data).toMatchObject({ status: 'needs_subscription', subscriptions: [
      { subscriptionId: f.subscriptionId, tenantId: otherTenant }, { displayName: 'Other' },
    ] });
    const preview = await f.run({ azureSubscriptionId: f.subscriptionId });
    expect(preview.data).toMatchObject({ status: 'needs_approval', subscriptionId: f.subscriptionId });
    const catalog = new LocalReviewCatalog(directory);
    const [saved] = catalog.list();
    expect(saved?.accessScope).toContain(f.subscriptionId);
    const outputs = [JSON.stringify(picker.data), JSON.stringify(preview.data),
      readFileSync(path.join(directory, 'local-reviews.sqlite')).toString('latin1'),
      reviewDetail(catalog.get(saved!.id)!, '/reviews/', '/reviews/r/' + saved!.id, [])];
    expect(outputs.map(output => output.includes(tenantToken))).toEqual([false, false, false, false]);
    expect(saved?.accessScope).toContain('Deployment [redacted]');
    expect(f.apply).not.toHaveBeenCalled();
  });

  it.each(['aws', 'azure'] as const)('requires fresh chat approval when %s permissions change within the same target', async provider => {
    const { run, change, target, apply } = accessFixture(provider);
    const catalog = new LocalReviewCatalog(directory);
    const preview = await run();
    const first = preview.data as { setupPreviewId?: string; message?: string; cloudTarget?: unknown };
    expect(preview.data).toMatchObject({
      status: 'needs_approval',
      cloudTarget: provider === 'aws'
        ? { provider: 'aws', accountId: '123456789012', region: 'us-east-1' }
        : { provider: 'azure', subscriptionId: expect.any(String) },
      changes: [{ change: 'Deploy the app' }],
    });
    if (provider === 'aws') {
      expect(first.message).toContain('as operator');
    }
    const [original] = catalog.list();
    expect(original).toMatchObject({
      status: 'Preview',
      cloudAccount: { status: 'signed_in', user: 'operator' },
      details: expect.arrayContaining(['Deploy the app']),
    });
    expect(original!.id).not.toContain(first.setupPreviewId);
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
    expect(catalog.get(original!.id)).toEqual(original);
    expect(catalog.list()).toContainEqual(expect.objectContaining({ status: 'Setup completed', previouslyApproved: true,
      details: expect.arrayContaining([change.change]) }));
  });

  it.each(['aws', 'azure'] as const)('records unsuccessful %s setup without saving the provider error', async provider => {
    const f = accessFixture(provider);
    const preview = await f.run();
    vi.mocked(connections.verifyConnection).mockRejectedValueOnce(new Error('synthetic-provider-error-canary'));
    await f.run({ ...f.target, setupPreviewId: (preview.data as { setupPreviewId: string }).setupPreviewId }).catch(() => undefined);
    expect(new LocalReviewCatalog(directory).list()).toContainEqual(expect.objectContaining({ status: 'Setup failed', previouslyApproved: true }));
    expect(readFileSync(path.join(directory, 'local-reviews.sqlite')).includes(Buffer.from('synthetic-provider-error-canary'))).toBe(false);
  });

  it('keeps verified access when the last history write is interrupted', async () => {
    const f = accessFixture('aws');
    const preview = await f.run();
    const db = new Database(path.join(directory, 'local-reviews.sqlite'));
    try {
      db.exec("CREATE TRIGGER interrupt_completion BEFORE UPDATE ON access_reviews WHEN NEW.stage='completed' BEGIN SELECT RAISE(ABORT,'simulated write failure'); END");
      const result = await f.run({ ...f.target, setupPreviewId: (preview.data as { setupPreviewId: string }).setupPreviewId });
      expect(result.data).toMatchObject({ status: 'connected', message: expect.stringContaining('Saved reviews could not record this outcome') });
      expect(new LocalReviewCatalog(directory).list()).toContainEqual(expect.objectContaining({ status: 'Approved · No completion recorded' }));
      expect(f.apply).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });

  it.each(['aws', 'azure'] as const)('reopens the %s browser access review before, during and after setup', async provider => {
    const f = accessFixture(provider);
    const catalog = new LocalReviewCatalog(directory);
    let shown: BrowserSignInReview | undefined;
    const callback = async (params: { review?: (session: never) => Promise<BrowserSignInReview | undefined> }) => {
      shown = await params.review!({ accountId: f.accountId, tenantId: f.tenantId, sessionToken: 'synthetic-session-canary' } as never);
      return { status: 'waiting' as const, url: 'http://127.0.0.1', message: 'Review in browser' };
    };
    if (provider === 'aws') f.awsSignIn.mockImplementation(callback);
    else f.azureSignIn.mockImplementation(callback);
    await f.run();
    const [preview] = catalog.list();
    expect(preview).toMatchObject({ kind: 'access', status: 'Preview', project: 'connect-fixture' });
    expect(preview!.details).toContain(shown!.items[0]);
    expect(preview!.accessScope).toContain(provider === 'aws' ? f.accountId : f.subscriptionId);
    expect(reviewIndex(catalog.list(), '/reviews/')).toContain('/reviews/r/' + preview!.id);
    const render = () => reviewDetail(catalog.get(preview!.id)!, '/reviews/', '/reviews/r/' + preview!.id, [], 'unused-token');
    expect(render()).not.toContain('<form');
    expect(() => catalog.approve(preview!.id, 'a'.repeat(64))).toThrow();
    expect(f.apply).not.toHaveBeenCalled();
    // A fresh reader sees only the approval if the process stops or loses its response at this boundary.
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.mocked(connections.verifyConnection).mockImplementationOnce(async () => { await gate; return { kind: 'verified' } as never; });
    const execution = shown!.apply();
    expect(new LocalReviewCatalog(directory).get(preview!.id)?.status).toBe('Approved · No completion recorded');
    resume();
    expect(await execution).toMatchObject({ ok: true });
    expect(render()).toContain('class="state done"');
    expect(f.apply).toHaveBeenCalledOnce();
    const recorded = readFileSync(path.join(directory, 'local-reviews.sqlite'));
    for (const value of ['synthetic-session-canary', 'synthetic-credential-canary']) expect(recorded.includes(Buffer.from(value))).toBe(false);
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
    const project = ctx.repos.projects.create({ name: 'migrate-fixture', defaultPlatform: 'cloudrun' });
    const source = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const target = ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
    ctx.repos.services.create({ projectId: project.id, name: 'web' });
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name, secrets: {
      ANTHROPIC_API_KEY: { ownership: 'federated', provider: 'anthropic', environments: ['testing'],
        federation: { federationRuleId: 'fdrl_demo', organizationId: '11111111-1111-1111-1111-111111111111' } },
    }, environments: {
      production: { hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql' },
        services: { web: { databaseEnvAliases: { SOURCE_APP_DB: 'DATABASE_URL' } } } },
      testing: { hosting: { provider: 'aws', engine: 'opentofu' }, database: { provider: 'rds' },
        services: { web: { databaseEnvAliases: { TARGET_APP_DB: 'DATABASE_URL' } } }, envVars: { PORT: '3000' } },
    } }));
    vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({ success: true, provider: 'cloudrun',
      variables: { STRIPE_KEY: 'sk_live_value', SENTRY_DSN: 'https://dsn.example', PORT: '8080', EMPTY: '',
        ANTHROPIC_API_KEY: 'obsolete', ANTHROPIC_AUTH_TOKEN: 'obsolete',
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
    expect(result).toMatchObject({ status: 'settings_ready', secretsImported: 2, message: expect.stringContaining('AWS Parameter Store') });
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
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining('Parameter Store did not accept STRIPE_KEY (AccessDenied).') });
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
