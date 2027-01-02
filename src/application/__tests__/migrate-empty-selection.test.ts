import * as repoSource from '../repository-source.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import * as hostingEnv from '../../domain/services/hosting-env.service.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import * as engineSecrets from '../engine-secrets.js';
import * as engine from '../infrastructure-engine.js';
import * as launch from '../launch.js';
import * as cutover from '../migration-cutover-readiness.js';
import * as transfer from '../migration-transfer-gcp.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-migrate-empty-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  registerImperativeFixtureProvider('fixture-imperative');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
});
afterEach(() => {
  unregisterImperativeFixtureProvider('fixture-imperative');
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: 'cloudrun' | 'aws' | 'azure' = 'cloudrun', bucket = false) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'empty-selection', defaultPlatform: 'cloudrun' });
  const services = { web: { workloadKind: 'web' }, worker: { workloadKind: 'worker' } };
  for (const name of Object.keys(services)) ctx.repos.services.create({ projectId: project.id, name });
  ctx.repos.environments.create({ projectId: project.id, name: 'source', platformBindings: bucket ? {
    storage: { files: { provider: 'fixture-imperative', externalId: 'source-files', instanceScope: { projectId: 'fixture', environmentId: 'source' } } },
  } : {} });
  const target = ctx.repos.environments.create({ projectId: project.id, name: 'target', platformBindings: {
    engine: { kind: 'opentofu', storage: bucket ? ['files'] : [] },
  } });
  new SpecStore().replace(project, { version: 1, project: project.name, environments: {
    source: { hosting: { provider: 'fixture-imperative' }, services,
      ...(bucket && { storage: { files: { provider: 'fixture-imperative', type: 'bucket', region: 'us-east-1', injectInto: [] } } }) },
    target: { hosting: { provider, engine: 'opentofu' }, services,
      ...(bucket && { storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } } }) },
  } });
  const read = vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({
    success: true, provider: 'cloudrun', variables: { PORT: '3000', DATABASE_URL: 'postgres://private.example/source' },
  });
  const adapter = new CloudRunAdapter();
  const token = vi.spyOn(adapter, 'engineAccessToken').mockResolvedValue('token');
  vi.spyOn(engine, 'resolveEngineContext').mockImplementation(async () => ({
    environment: ctx.repos.environments.findById(target.id)!, gcpProjectId: 'fixture-project', region: 'us-central1',
    adapter, runtimeServiceAccountEmail: 'fixture@fixture.invalid', auth: { env: {}, redact: [] },
    state: { provider: 'cloudrun', projectId: project.id, environmentId: target.id, partition: 'environment' },
  }));
  const launched = vi.spyOn(launch, 'launchEnvironment').mockImplementation(async (_ctx, params) => params.stopAfter
    ? { status: 'ready', phase: params.stopAfter, infrastructureRounds: 0 }
    : { status: 'live', urls: { web: 'https://target.invalid' }, releases: [], infrastructureRounds: 0 });
  const write = vi.spyOn(engine, 'writeSecretVersion').mockResolvedValue(undefined);
  const transferJob = vi.spyOn(transfer, 'runTransferJob');
  const writeAws = vi.fn(async (): Promise<string | undefined> => undefined);
  vi.spyOn(engineSecrets, 'engineSecretStore').mockResolvedValue({
    name: 'AWS Parameter Store', observe: async () => 'absent', write: writeAws,
  });
  const archive = vi.spyOn(repoSource, 'repositorySourceArchive').mockResolvedValue({
    commitSha: 'a'.repeat(40), archive: Buffer.alloc(0), sourceDirectory: 'app',
  });
  const commands = createCommandRegistry(ctx);
  const run = (options = {}) => commands.execute('hv_migrate', { project: project.id, from: 'source', to: 'target', ...options });
  const binding = () => ctx.repos.environments.findById(target.id)!.platformBindings.engine as engine.EngineBinding;
  return { run, binding, launched, read, token, write, writeAws, transferJob, ctx, archive, project };
}

describe('hv_migrate empty selections', () => {
  const targetPlan = { command: 'hv_plan', input: { project: 'empty-selection', env: 'target', scope: 'infrastructure' } };

  it('can review a new AWS destination by its public name before reading settings', async () => {
    const f = fixture('aws');
    new SpecStore().merge(f.project, { environmentNames: { other: 'preview' },
      environments: { other: { hosting: { provider: 'aws' }, services: { web: {} } } } });
    const result = await f.run({ to: 'preview' });
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'continue' }, next: ['hv_plan'] });
    expect(result.error?.details).toEqual({ suggestedCall: { command: 'hv_plan', input: { ...targetPlan.input, env: 'preview' } } });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.writeAws).not.toHaveBeenCalled();
  });

  it('asks before importing settings, then offers only a review of the AWS destination, including on resume', async () => {
    const f = fixture('aws');
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { APP_KEY: 'private-fixture' } });
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_secret_import' }, agentInstruction: { action: 'ask_user' } });
    expect(f.writeAws).not.toHaveBeenCalled();
    for (const input of [{ importSecrets: true }, {}]) {
      const result = await f.run(input);
      expect(result).toMatchObject({ ok: true, data: { status: 'settings_ready', secretsImported: 1 },
        agentInstruction: { action: 'continue' }, next: ['hv_plan'] });
      expect((result.data as { suggestedCall: unknown }).suggestedCall).toEqual(targetPlan);
      expect(JSON.stringify(result)).not.toContain('private-fixture');
    }
    expect(f.writeAws).toHaveBeenCalledOnce();
    expect(f.binding().importedSecrets).toEqual(['APP_KEY']);
    expect(f.launched).not.toHaveBeenCalled();
    expect(f.transferJob).not.toHaveBeenCalled();
  });

  it('can review the destination when there were no settings to copy', async () => {
    const f = fixture('aws');
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'settings_ready', secretsImported: 0,
      suggestedCall: targetPlan }, agentInstruction: { action: 'continue' }, next: ['hv_plan'] });
    expect(engineSecrets.engineSecretStore).not.toHaveBeenCalled();
  });

  it('stops after a partial settings write and keeps the failure visible', async () => {
    const f = fixture('aws');
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { A_KEY: 'first', B_KEY: 'second' } });
    f.writeAws.mockResolvedValueOnce(undefined).mockResolvedValueOnce('Access denied.');
    const result = await f.run({ importSecrets: true });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('Access denied') },
      agentInstruction: { action: 'stop_and_report' } });
    expect(result.error?.message).toMatch(/retry.*writes all/i);
    expect(f.writeAws).toHaveBeenCalledTimes(2);
    expect(f.binding().importedSecrets).toBeUndefined();
    expect(result.next).not.toContain('hv_plan');
  });

  it('stops an unsupported Azure migration before setup or reading source settings', async () => {
    const f = fixture('azure');
    const result = await f.run();
    expect(f.launched).not.toHaveBeenCalled();
    expect(engine.resolveEngineContext).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringMatching(/target.*azure/i) },
      agentInstruction: { action: 'stop_and_report' } });
  });

  it.each([{ copyData: true }, { refreshData: true }, { cutover: true }, { confirmCutover: true },
    { approveAccess: ['gcp-setup'] }, { approveAccess: [] }, { confirmActions: ['reviewed-change'] },
    { backupReviewId: 'earlier-review' }])(
    'refuses %j on a settings-only destination before importing secrets', async options => {
      const f = fixture('aws');
      const checkRoute = vi.spyOn(cutover, 'protectForwardingTarget');
      f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { APP_SETTING: 'example' } });
      const result = await f.run({ ...options, importSecrets: true });
      expect(f.writeAws).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(checkRoute).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringMatching(/settings only/i) } });
    });

  it('releases a target with no transferable settings or data, without a secret token or transfer job', async () => {
    const f = fixture();
    const review = await f.run();
    expect(review).toMatchObject({ ok: true, data: { status: 'needs_release_approval' } });
    expect(f.binding().migration).toBeUndefined();
    const { confirmRelease } = review.data as { confirmRelease: string };
    const next = 'b'.repeat(40);
    f.archive.mockResolvedValue({ commitSha: next, archive: Buffer.alloc(0), sourceDirectory: 'app' });
    const changed = await f.run({ confirmRelease });
    expect(changed).toMatchObject({ ok: true, data: { status: 'needs_release_approval', message: expect.stringContaining(next) } });
    expect(f.binding().migration).toBeUndefined();
    f.launched.mockClear();
    expect(await f.run({ confirmRelease: (changed.data as { confirmRelease: string }).confirmRelease })).toMatchObject({ ok: true, data: { status: 'migrated', secretsImported: 0, storage: [] } });
    expect(f.launched.mock.calls.map(([, params]) => params.stopAfter)).toEqual(['prepare', 'infrastructure', undefined]);
    expect(f.binding().migration?.release).toMatchObject({ status: 'complete', commit: next });
    expect(f.launched.mock.calls.at(-1)![1]).toMatchObject({ releaseCommit: next });
    f.archive.mockResolvedValue({ commitSha: 'c'.repeat(40), archive: Buffer.alloc(0), sourceDirectory: 'app' });
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'migrated' } });
    expect(f.token).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.transferJob).not.toHaveBeenCalled();
  });

  it('reports the completed migration on a later preview without releasing a new commit', async () => {
    const f = fixture();
    const initial = await f.run();
    const result = await f.run({ confirmRelease: (initial.data as { confirmRelease: string }).confirmRelease });
    expect(result).toMatchObject({ ok: true, data: { status: 'migrated' } });
    const saved = f.binding();
    f.launched.mockClear();
    f.archive.mockResolvedValue({ commitSha: 'c'.repeat(40), archive: Buffer.alloc(0), sourceDirectory: 'app' });
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'migrated' } });
    expect(f.launched.mock.calls.filter(([, params]) => !params.stopAfter)).toEqual([]);
    expect(f.binding()).toEqual(saved);
  });

  it('requests approval for the selected files when there are no settings to import', async () => {
    const f = fixture('cloudrun', true);
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_copy_approval', storage: ['files'] } });
    expect(f.binding().migration?.copyAttempt).toBeUndefined();
    expect(f.transferJob).not.toHaveBeenCalled();
  });

  it('copies settings named after the environment being moved, because the new environment takes its place', async () => {
    const f = fixture();
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { API_KEY: 'fixture-value', SOURCE_CANARY_KEY: 'canary-value', STAGING_CANARY_KEY: 'canary-value' } });
    const preview = await f.run();
    expect(preview).toMatchObject({ ok: true, data: { status: 'needs_secret_import', keys: ['API_KEY', 'SOURCE_CANARY_KEY', 'STAGING_CANARY_KEY'] } });
    expect(preview.data).not.toHaveProperty('leftOut');
    expect(JSON.stringify(preview)).not.toContain('canary-value');
  });

  it.each(['cloudrun', 'aws'] as const)('keeps destination verification keys and package tokens out of the runtime import on %s', async provider => {
    const f = fixture(provider);
    const delegated = { ownership: 'delegated', environments: ['target'], principal: 'app-owner' };
    new SpecStore().merge(f.project, {
      secrets: { SITE_KEY: delegated, SERVER_KEY: delegated, WIDGET_ID: delegated, WIDGET_SECRET: delegated, APP_KEY: delegated },
      environments: { target: {
        recaptcha: { googleProjectId: 'fixture-project', allowedDomains: ['app.example.org'], siteKeySlot: 'SITE_KEY', legacySecretSlot: 'SERVER_KEY' },
        turnstile: { cloudflareAccountId: 'a'.repeat(32), allowedDomains: ['app.example.org'], siteKeySlot: 'WIDGET_ID', secretKeySlot: 'WIDGET_SECRET' },
      } },
    });
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: {
      SITE_KEY: 'old-site', SERVER_KEY: 'old-server', WIDGET_ID: 'old-widget', WIDGET_SECRET: 'old-secret',
      NODE_AUTH_TOKEN: 'old-build', NPM_TOKEN: 'old-npm', APP_KEY: 'carry-over',
      ...(provider === 'cloudrun' && { SERVER__KEY: 'same-google-slot' }),
    } });
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_secret_import', keys: ['APP_KEY'] } });
    expect(await f.run({ importSecrets: true })).toMatchObject({ ok: true, data: { secretsImported: 1 } });
    expect(f.binding().importedSecrets).toEqual(['APP_KEY']);
    expect(provider === 'cloudrun' ? f.write : f.writeAws).toHaveBeenCalledTimes(1);
  });

  it.each(['cloudrun', 'aws'] as const)('keeps conventional reCAPTCHA keys from an unmanaged source out of a native %s migration', async provider => {
    const f = fixture(provider);
    new SpecStore().merge(f.project, {
      secrets: { SITE_KEY: {ownership:'delegated', environments:['target'], principal:'app-owner'} },
      environments: {target:{recaptcha:{googleProjectId:'fixture-project', allowedDomains:['app.example.org'], siteKeySlot:'SITE_KEY'}}},
    });
    f.read.mockResolvedValue({success:true, provider:'railway', variables:{
      RECAPTCHA_SITE_KEY:'old-site', RECAPTCHA_SECRET_KEY:'old-secret', APP_KEY:'keep',
    }});
    expect(await f.run()).toMatchObject({ok:true, data:{status:'needs_secret_import', keys:['APP_KEY']}});
  });

  it('does not reimport old reCAPTCHA credentials into a native website key environment', async () => {
    const f = fixture();
    const delegated = { ownership: 'delegated', environments: ['source', 'target'], principal: 'app-owner' };
    const key = { googleProjectId: 'fixture-project', allowedDomains: ['app.example.org'] };
    new SpecStore().merge(f.project, {
      secrets: { OLD_SITE: delegated, OLD_SERVER: delegated, SITE_KEY: delegated },
      environments: {
        source: { recaptcha: { ...key, siteKeySlot: 'OLD_SITE', legacySecretSlot: 'OLD_SERVER' } },
        target: { recaptcha: { ...key, siteKeySlot: 'SITE_KEY' } },
      },
    });
    f.read.mockResolvedValue({success:true, provider:'railway', variables:{
      OLD_SITE:'old-site', OLD_SERVER:'old-secret', OLD__SERVER:'alias', SITE_KEY:'site',
      RECAPTCHA_SECRET_KEY:'old-default', APP_KEY:'keep',
    }});
    expect(await f.run()).toMatchObject({ok:true, data:{status:'needs_secret_import', keys:['APP_KEY']}});
  });

  it('still reports an unresolved name too long for a Google secret without blocking the other settings', async () => {
    const f = fixture();
    const unresolved = 'X'.repeat(246);
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { APP_KEY: 'keep' }, unresolvedKeys: [unresolved] });
    expect(await f.run()).toMatchObject({ ok: true, data: {
      status: 'needs_secret_import', keys: ['APP_KEY'], message: expect.stringContaining(unresolved),
    } });
  });

  it('skips source settings listed in the target environment removeEnvVars', async () => {
    const f = fixture();
    const project = f.ctx.repos.projects.findByName('empty-selection')!;
    new SpecStore().merge(project, { environments: { target: { removeEnvVars: ['STALE_KEY', 'NODE_AUTH_TOKEN'] } } });
    f.read.mockResolvedValue({
      success: true,
      provider: 'railway',
      variables: { API_KEY: 'keep-me', STALE_KEY: 'drop-me', NODE_AUTH_TOKEN: 'drop-token' },
    });
    const preview = await f.run();
    expect(preview).toMatchObject({ ok: true, data: { status: 'needs_secret_import', keys: ['API_KEY'] } });
    expect(JSON.stringify(preview)).not.toContain('drop-me');
    expect(JSON.stringify(preview)).not.toContain('drop-token');
  });

  it('requests approval for a real secret and proceeds to release after approval when no data is selected', async () => {
    const f = fixture();
    f.read.mockResolvedValue({ success: true, provider: 'railway', variables: { API_KEY: 'fixture-value' } });
    const preview = await f.run();
    expect(preview).toMatchObject({ ok: true, data: { status: 'needs_secret_import', keys: ['API_KEY'] } });
    expect(JSON.stringify(preview)).not.toContain('fixture-value');
    expect(f.write).not.toHaveBeenCalled();
    expect(await f.run({ importSecrets: true })).toMatchObject({ ok: true, data: { status: 'migrated', secretsImported: 1, storage: [] } });
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.transferJob).not.toHaveBeenCalled();
  });

  it.each(['cloudrun', 'aws'] as const)('reports skipped setting names without an import approval or any values on %s', async provider => {
    const f = fixture(provider);
    f.read.mockImplementation(async ({ service }) => ({
      success: true, provider: 'railway', unresolvedKeys: ['UNRESOLVED_KEY'],
      variables: { SERVICE_KEY: service.name + '-private-value' },
    }));
    const result = await f.run();
    if (provider === 'cloudrun') expect(result).toMatchObject({ ok: true, data: { status: 'needs_release_approval' } });
    else {
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/hv_plan.*hv_apply.*hv_deploy/) },
        agentInstruction: { action: 'stop_and_report' } });
      expect(engineSecrets.engineSecretStore).not.toHaveBeenCalled();
    }
    const rendered = (result.warnings ?? []).join(' ');
    for (const key of ['SERVICE_KEY', 'UNRESOLVED_KEY']) expect(rendered).toContain(key);
    for (const value of ['private-value']) expect(JSON.stringify(result)).not.toContain(value);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.writeAws).not.toHaveBeenCalled();
  });

  it('does not infer an empty selection when a declared source service has no local record', async () => {
    const f = fixture();
    vi.spyOn(f.ctx.repos.services, 'findByProjectAndName').mockReturnValue(null);
    expect(await f.run()).toMatchObject({ ok: false, error: { message: expect.stringContaining('web') } });
    expect(f.launched.mock.calls.map(([, params]) => params.stopAfter)).toEqual(['prepare']);
  });

  it('stops before release when the source settings cannot be read', async () => {
    const f = fixture();
    f.read.mockResolvedValue({ success: false, provider: 'railway', error: 'access denied' });
    expect(await f.run()).toMatchObject({ ok: false, error: { message: expect.stringContaining('access denied') } });
    expect(f.launched.mock.calls.map(([, params]) => params.stopAfter)).toEqual(['prepare']);
  });
});
