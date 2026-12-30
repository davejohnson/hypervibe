import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';
import {
  SENDGRID_PLUGIN_PACKAGE,
  missingSendGridPluginMessage,
} from '../../domain/plan/sendgrid-plugin.contract.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import {
  hasActiveSendGridIntegration,
  resolveSendGridTransportThroughRegistry,
} from '../../domain/registry/sendgrid-integration.registry.js';
import { getConnectionGuidance } from '../../domain/services/connection-guidance.js';
import { connectionRoles } from '../../domain/services/connection-roles.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  createPluginConnectContext,
  getPluginConnectHandler,
  installPlugin,
  loadConfiguredPlugins,
  removePlugin,
  resetPlugins,
} from '../../plugin/index.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';

const SENDGRID_PLUGIN_DIR = path.resolve(process.cwd(), 'plugins/sendgrid');

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-sg-cutover-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  resetPlugins();
});

afterEach(() => {
  resetPlugins();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('SendGrid PR 3 opt-in plugin cutover (@hypervibe/plugin-sendgrid)', () => {
  it('ships core without built-in SendGrid and leaves zero-plugin GCP deployments unaffected', () => {
    expect(providerRegistry.has('sendgrid')).toBe(false);
    expect(hasActiveSendGridIntegration()).toBe(false);
    expect(getConnectionGuidance('sendgrid')).toBeUndefined();
    expect(connectionRoles('sendgrid')).toEqual([]);
    expect(getPluginConnectHandler('sendgrid')).toBeUndefined();

    const ctx = createCommandContext();
    const gcpSpec = projectSpecSchema.parse({
      version: 1,
      project: 'zero-plugin-gcp',
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: {} },
        },
      },
    });
    const checklist = requiredConnectionChecklist(ctx, gcpSpec);
    expect(checklist.required.some((entry) => entry.status === 'plugin_missing')).toBe(false);
    expect(checklist.required.some((entry) => entry.provider === 'sendgrid')).toBe(false);
  });

  it('loads @hypervibe/plugin-sendgrid from disk, restores full capabilities, and revokes cleanly on removal', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'sg-cutover-app', defaultPlatform: 'cloudrun' });
    ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          email: { enabled: true, sender: { address: 'hello@example.com' } },
          services: { web: {} },
        },
      },
    });

    // Absent plugin: fails closed everywhere.
    expect(requiredConnectionChecklist(ctx, spec).required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'plugin_missing',
      guidance: missingSendGridPluginMessage(),
    });
    const beforeInstall = await createCommandRegistry(ctx).execute('hv_connections', {
      provider: 'sendgrid',
      action: 'describe',
    });
    expect(beforeInstall.ok).toBe(false);
    expect(beforeInstall.error?.code).toBe('UNSUPPORTED');
    expect(beforeInstall.error?.details).toMatchObject({
      pluginMissing: true,
      package: SENDGRID_PLUGIN_PACKAGE,
    });

    // Install and reload from plugins.json on disk (simulating fresh CLI/MCP startup).
    await installPlugin(SENDGRID_PLUGIN_DIR, { dataDir: tempDir });
    resetPlugins();
    const loaded = await loadConfiguredPlugins({ dataDir: tempDir });
    expect(loaded.loaded.map((plugin) => plugin.name)).toContain(SENDGRID_PLUGIN_PACKAGE);
    expect(loaded.failed).toEqual([]);

    expect(providerRegistry.has('sendgrid')).toBe(true);
    expect(hasActiveSendGridIntegration()).toBe(true);
    expect(getConnectionGuidance('sendgrid')?.setupUrl).toBe('https://app.sendgrid.com/settings/api_keys');
    expect(connectionRoles('sendgrid').map((role) => role.sourceVariable)).toEqual([
      'HYPERVIBE_SENDGRID_API_KEY',
      'SENDGRID_API_KEY',
    ]);
    expect(getPluginConnectHandler('sendgrid')?.pluginName).toBe(SENDGRID_PLUGIN_PACKAGE);

    const afterInstallChecklist = requiredConnectionChecklist(ctx, spec);
    expect(afterInstallChecklist.required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'missing',
    });

    const described = await createCommandRegistry(ctx).execute('hv_connections', {
      provider: 'sendgrid',
      action: 'describe',
    });
    expect(described.ok).toBe(true);
    expect((described.data as { connectionSetup?: { recommendedSetupUrl?: string } })?.connectionSetup?.recommendedSetupUrl)
      .toBe('https://app.sendgrid.com/settings/api_keys');

    // Removing the plugin immediately revokes active registration and fails closed again.
    removePlugin(SENDGRID_PLUGIN_PACKAGE, { dataDir: tempDir });
    expect(hasActiveSendGridIntegration()).toBe(false);
    expect(providerRegistry.has('sendgrid')).toBe(false);
    expect(requiredConnectionChecklist(ctx, spec).required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'plugin_missing',
    });
  });

  it('preserves mixed-case scope isolation, conflict/warning reporting, and role plugin_missing guidance (Astra review regressions)', async () => {
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);

    // 1. Without plugin, role="apiKey" still returns plugin_missing instead of role validation failure.
    for (const action of ['connect', 'describe'] as const) {
      const res = await registry.execute('hv_connections', {
        provider: 'sendgrid',
        action,
        role: 'apiKey',
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('UNSUPPORTED');
      expect(res.error?.details).toMatchObject({
        pluginMissing: true,
        package: SENDGRID_PLUGIN_PACKAGE,
      });
    }

    // 2. Mixed-case saved scopes ("Acme/Web" vs "acme/web") stay strictly distinct.
    const sgPlugin = await registerSendGridPluginForTest();
    try {
      const upper = ctx.repos.connections.create({
        provider: 'sendgrid',
        scope: 'Acme/Web',
        credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.upper-account-key' }),
      });
      ctx.repos.connections.updateStatus(upper.id, 'verified');
      const lower = ctx.repos.connections.create({
        provider: 'sendgrid',
        scope: 'acme/web',
        credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.lower-account-key' }),
      });
      ctx.repos.connections.updateStatus(lower.id, 'verified');

      const resolvedLower = await resolveSendGridTransportThroughRegistry(['acme/web'], { verifiedOnly: true });
      expect('transport' in resolvedLower).toBe(true);
      if ('transport' in resolvedLower) {
        expect(resolvedLower.connectionId).toBe(lower.id);
        expect(resolvedLower.scope).toBe('acme/web');
      }

      const resolvedUpper = await resolveSendGridTransportThroughRegistry(['Acme/Web'], { verifiedOnly: true });
      expect('transport' in resolvedUpper).toBe(true);
      if ('transport' in resolvedUpper) {
        expect(resolvedUpper.connectionId).toBe(upper.id);
        expect(resolvedUpper.scope).toBe('Acme/Web');
      }

      // 3. Connect preserves exact scope casing, propagates concurrent-rotation conflicts honestly, and keeps verify warnings.
      const handler = getPluginConnectHandler('sendgrid')!;
      const connectCtx = createPluginConnectContext(ctx, handler.pluginName, handler.allowedProviders);
      let capturedScope = '';
      let capturedAccept: ((value: string) => Promise<{ ok: true; message: string; scope?: string } | { ok: false; error: string }>) | undefined;
      vi.spyOn(connectCtx, 'servePastePage').mockImplementation(async (params) => {
        capturedScope = params.scope;
        capturedAccept = params.accept;
        return { status: 'waiting', provider: 'sendgrid', scope: params.scope, url: 'http://127.0.0.1:1/connect/test', message: 'waiting' };
      });
      await handler.provider.connect!(connectCtx, { scope: 'Acme/Web' });
      expect(capturedScope).toBe('Acme/Web');
      expect(capturedAccept).toBeDefined();

      // Concurrent rotation during verification returns the conflict message, not "SendGrid did not accept that key".
      const verifySpy = vi.spyOn(sgPlugin.SendGridAdapter.prototype, 'verify').mockImplementationOnce(async () => {
        ctx.repos.connections.upsertVerifiedBatch([{
          provider: 'sendgrid',
          scope: 'Acme/Web',
          credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.concurrently-rotated' }),
        }]);
        return { success: true };
      });
      const conflictResult = await capturedAccept!('SG.pasted-before-rotation');
      expect(conflictResult.ok).toBe(false);
      if (!conflictResult.ok) {
        expect(conflictResult.error).toContain('changed during verification');
        expect(conflictResult.error).not.toContain('SendGrid did not accept');
      }

      // Successful connect preserves permission warning (e.g. missing webhook scopes).
      verifySpy.mockResolvedValueOnce({
        success: true,
        warning: 'SendGrid API key cannot configure delivery-event webhooks.',
      });
      const okResult = await capturedAccept!('SG.limited-valid-key');
      expect(okResult.ok).toBe(true);
      if (okResult.ok) {
        expect(okResult.message).toContain('cannot configure delivery-event webhooks');
      }
    } finally {
      unregisterSendGridPluginForTest();
    }
  });
});
