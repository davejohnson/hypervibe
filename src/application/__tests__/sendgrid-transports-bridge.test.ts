import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { registerBuiltinSendGridBridge } from '../../adapters/providers/sendgrid/builtin-bridge.js';
import { z } from 'zod';
import { definePlugin, registerPlugin, resetPlugins } from '../../plugin/index.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { createCommandContext } from '../context.js';
import { verifyDnsIntegrationSource } from '../dns-integrations.js';
import { migrationInboundHandoff } from '../migration-inbound-email.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';
import { createCommandRegistry } from '../commands.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import {
  SENDGRID_LOGS_SAFE_MESSAGES,
  SENDGRID_PLUGIN_PACKAGE,
  missingSendGridPluginMessage,
  type SendGridDomainAuthentication,
} from '../../domain/plan/sendgrid-plugin.contract.js';
import {
  registerBuiltinSendGridIntegration,
  registerPluginSendGridIntegration,
  unregisterPluginSendGridIntegration,
  type SendGridTransport,
} from '../../domain/registry/sendgrid-integration.registry.js';
import { inspectEmailSenderReadiness } from '../../domain/services/email-sender-readiness.service.js';
import { fetchSendGridEmailLogs, fetchSendGridTraceReceipt } from '../../domain/services/sendgrid-ops.service.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { applyEmailAction } from '../../domain/services/email-apply.service.js';
import { EMAIL_OPERATIONS, emailAuthorizationConfigHash, resolveEmailIntegrationState } from '../../domain/services/email-plan.service.js';

let tempDir: string;
let savedBuiltinSendGridProvider: RegisteredProvider | undefined;

function makeMockTransport(overrides: Partial<SendGridTransport> = {}): SendGridTransport {
  return {
    readEmailLogs: vi.fn().mockResolvedValue({
      observedAt: '2026-04-20T00:00:00.000Z',
      window: { since: '2026-04-19T00:00:00.000Z', until: '2026-04-20T00:00:00.000Z', field: 'message-created-at' },
      recipientFiltered: false,
      errorsOnly: false,
      messages: [],
      truncated: false,
    }),
    readTraceReceipt: vi.fn().mockResolvedValue(undefined),
    getScopes: vi.fn().mockResolvedValue(['whitelabel.read', 'whitelabel.create', 'whitelabel.update']),
    listDomainAuthentications: vi.fn().mockResolvedValue([]),
    getDomainAuthentication: vi.fn().mockResolvedValue(null),
    validateDomainAuthentication: vi.fn().mockResolvedValue({ id: 1, valid: true, validation_results: {} }),
    createDomainAuthentication: vi.fn().mockRejectedValue(new Error('not implemented')),
    listVerifiedSenders: vi.fn().mockResolvedValue([]),
    checkSenderIdentities: vi.fn().mockResolvedValue(['unknown']),
    inspectSenderIdentities: vi.fn().mockResolvedValue([{ status: 'verified-domain' }]),
    createVerifiedSender: vi.fn().mockRejectedValue(new Error('not implemented')),
    getEventWebhookSettings: vi.fn().mockRejectedValue(new Error('not implemented')),
    resolveEventWebhookSigning: vi.fn().mockRejectedValue(new Error('not implemented')),
    getEventWebhookSigning: vi.fn().mockRejectedValue(new Error('not implemented')),
    setEventWebhookSigning: vi.fn().mockResolvedValue(undefined),
    updateEventWebhookSettings: vi.fn().mockRejectedValue(new Error('not implemented')),
    getInboundParseWebhook: vi.fn().mockResolvedValue({
      hostname: 'mail.example.com',
      url: 'https://example.com/webhooks/inbound',
      spam_check: true,
      send_raw: false,
    }),
    getInboundParseSecurityPolicy: vi.fn().mockRejectedValue(new Error('not implemented')),
    attachInboundParseSecurityPolicy: vi.fn().mockResolvedValue(undefined),
    listInboundParseWebhooks: vi.fn().mockResolvedValue([]),
    createInboundParseWebhook: vi.fn().mockRejectedValue(new Error('not implemented')),
    ...overrides,
  };
}

function seedProjectAndEnv(ctx: ReturnType<typeof createCommandContext>, name = 'sg-bridge-app') {
  const project = ctx.repos.projects.create({ name, defaultPlatform: 'cloudrun' });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
  return { project, env };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-sg-bridge-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  unregisterPluginSendGridIntegration('test-plugin');
  resetPlugins();
  if (!savedBuiltinSendGridProvider) savedBuiltinSendGridProvider = providerRegistry.get('sendgrid');
  if (savedBuiltinSendGridProvider && !providerRegistry.has('sendgrid')) {
    providerRegistry.register(savedBuiltinSendGridProvider);
  }
  registerBuiltinSendGridBridge();
});

afterEach(() => {
  unregisterPluginSendGridIntegration('test-plugin');
  resetPlugins();
  if (savedBuiltinSendGridProvider && !providerRegistry.has('sendgrid')) {
    providerRegistry.register(savedBuiltinSendGridProvider);
  }
  registerBuiltinSendGridBridge();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('SendGrid PR 2 transport routing and plugin_missing boundaries', () => {
  it('surfaces plugin_missing in requiredConnectionChecklist and PlanService.preflight when no SendGrid integration is active', () => {
    const ctx = createCommandContext();
    const { project, env } = seedProjectAndEnv(ctx);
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

    registerBuiltinSendGridIntegration(undefined);

    const checklist = requiredConnectionChecklist(ctx, spec);
    expect(checklist.required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'plugin_missing',
      guidance: missingSendGridPluginMessage(),
    });

    const preflight = new PlanService().preflight(spec.environments.production, 'production', spec, env);
    expect(preflight).toContainEqual(expect.objectContaining({
      category: 'prerequisite',
      provider: 'sendgrid',
      policy: 'hard',
      reason: missingSendGridPluginMessage(),
    }));

    // Persisted SendGrid platform bindings also surface plugin_missing even if email.enabled is false.
    const disabledSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          email: { enabled: false },
          services: { web: {} },
        },
      },
    });
    const boundEnv = ctx.repos.environments.updatePlatformBindings(env.id, {
      email: { provider: 'sendgrid', authorization: { id: '123' } },
    })!;
    expect(requiredConnectionChecklist(ctx, disabledSpec).required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'plugin_missing',
    });
    expect(new PlanService().preflight(disabledSpec.environments.production, 'production', disabledSpec, boundEnv)).toContainEqual(
      expect.objectContaining({ category: 'prerequisite', provider: 'sendgrid', policy: 'hard' })
    );
  });

  it('fails closed in hv_connections and hv_inspect when SendGrid integration is absent while keeping remove available', async () => {
    const ctx = createCommandContext();
    const saved = ctx.repos.connections.create({
      provider: 'sendgrid',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.stale-key' }),
    });
    ctx.repos.connections.updateStatus(saved.id, 'verified');

    const registry = createCommandRegistry(ctx);

    registerBuiltinSendGridIntegration(undefined);

    for (const action of ['connect', 'describe', 'verify', 'add'] as const) {
      const res = await registry.execute('hv_connections', {
        provider: 'sendgrid',
        action,
        ...(action === 'add' ? { credentials: { apiKey: 'SG.new-key' } } : {}),
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('UNSUPPORTED');
      expect(res.error?.details).toMatchObject({
        pluginMissing: true,
        package: SENDGRID_PLUGIN_PACKAGE,
      });
    }

    const inspectResult = await registry.execute('hv_inspect', { provider: 'sendgrid' });
    expect(inspectResult.ok).toBe(false);
    expect(inspectResult.error?.code).toBe('UNSUPPORTED');
    expect(inspectResult.error?.details).toMatchObject({
      pluginMissing: true,
      package: SENDGRID_PLUGIN_PACKAGE,
    });

    // Stale saved SendGrid connections remain removable without the plugin.
    const removed = await registry.execute('hv_connections', {
      provider: 'sendgrid',
      action: 'remove',
    });
    expect(removed.ok).toBe(true);
    expect(ctx.repos.connections.findById(saved.id)).toBeNull();
  });

  it('routes SendGrid email logs, trace receipts, and OWASP A10 error normalization through the registry', async () => {
    const ctx = createCommandContext();
    const { project, env } = seedProjectAndEnv(ctx, 'sg-logs-app');
    const registry = createCommandRegistry(ctx);

    // 1. Missing plugin returns UNSUPPORTED with pluginMissing metadata.
    registerBuiltinSendGridIntegration(undefined);
    const logsResult = await registry.execute('hv_logs', {
      source: 'sendgrid',
      project: project.name,
      env: env.name,
    });
    expect(logsResult.ok).toBe(false);
    expect(logsResult.error?.code).toBe('UNSUPPORTED');
    expect(logsResult.error?.details).toEqual({
      pluginMissing: true,
      package: SENDGRID_PLUGIN_PACKAGE,
    });
    await expect(fetchSendGridTraceReceipt(project, env, 'ref-1', 'msg-1', 'nonce-1')).resolves.toBeUndefined();

    // 2. Registered plugin transport handles logs and trace receipts, normalizing unsafe plugin errors.
    const readEmailLogs = vi.fn().mockRejectedValue({
      name: 'SendGridLogsError',
      category: 'access_denied',
      status: 403,
      message: 'SG.leaked_secret_must_never_reach_user',
    });
    const readTraceReceipt = vi.fn().mockResolvedValue({
      provider: 'sendgrid' as const,
      stage: 'delivered' as const,
      at: '2026-04-20T01:02:03.000Z',
    });
    const transport = makeMockTransport({ readEmailLogs, readTraceReceipt });

    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({ transport }),
      clientForApiKey: () => transport,
    });

    const logFailure = await fetchSendGridEmailLogs(project, env, { limit: 10 });
    expect(logFailure).toEqual({
      success: false,
      code: 'PROVIDER_ERROR',
      error: SENDGRID_LOGS_SAFE_MESSAGES.access_denied,
      details: {
        provider: 'sendgrid',
        operation: 'email-log-read',
        category: 'access_denied',
        status: 403,
      },
    });
    expect(JSON.stringify(logFailure)).not.toContain('SG.leaked_secret');

    const receipt = await fetchSendGridTraceReceipt(project, env, 'ref-1', 'msg-1', 'nonce-1');
    expect(receipt).toEqual({
      provider: 'sendgrid',
      stage: 'delivered',
      at: '2026-04-20T01:02:03.000Z',
    });

    // 3. Unreadable credential uses host-owned fixed message (never echoes raw plugin error) and reports PROVIDER_ERROR.
    unregisterPluginSendGridIntegration('test-plugin');
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({ error: 'raw secret leak SG.should-never-appear', unreadable: true }),
      clientForApiKey: () => transport,
    });
    const unreadable = await fetchSendGridEmailLogs(project, env, { limit: 5 });
    expect(unreadable).toMatchObject({
      success: false,
      code: 'PROVIDER_ERROR',
      error: 'Saved SendGrid connection could not be decrypted. Reconnect it before continuing.',
    });
    expect(JSON.stringify(unreadable)).not.toContain('SG.should-never-appear');

    // 4. Successful log reads strictly allowlist fields so extra PII fields (e.g. to_email) never leak.
    unregisterPluginSendGridIntegration('test-plugin');
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({
        transport: makeMockTransport({
          readEmailLogs: vi.fn().mockResolvedValue({
            observedAt: '2026-04-20T00:00:00.000Z',
            window: { since: '2026-04-19T00:00:00.000Z', until: '2026-04-20T00:00:00.000Z', field: 'message-created-at' },
            recipientFiltered: true,
            errorsOnly: false,
            truncated: false,
            to_email: 'private-recipient@example.com',
            messages: [{
              messageId: 'msg-123',
              status: 'delivered',
              createdAt: '2026-04-20T00:00:00.000Z',
              to_email: 'private-recipient@example.com',
              subject: 'Reset password code 999999',
              events: [{ event: 'delivered', occurredAt: '2026-04-20T00:00:01.000Z', ip: '1.2.3.4' }],
            }],
          } as never),
        }),
      }),
      clientForApiKey: () => transport,
    });
    const sanitizedLogs = await fetchSendGridEmailLogs(project, env, { limit: 5 });
    expect(sanitizedLogs.success).toBe(true);
    expect(JSON.stringify(sanitizedLogs)).not.toContain('private-recipient@example.com');
    expect(JSON.stringify(sanitizedLogs)).not.toContain('Reset password');
    expect(JSON.stringify(sanitizedLogs)).not.toContain('1.2.3.4');
  });

  it('routes DNS consumer verification, migration inbound checks, and sender readiness through the registry', async () => {
    const ctx = createCommandContext();
    const { project, env } = seedProjectAndEnv(ctx, 'sg-dns-app');
    const conn = ctx.repos.connections.create({
      provider: 'sendgrid',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.verify-key' }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      email: { enabled: true, sender: { address: 'hello@example.com' } },
      services: { web: {} },
    });

    const auth: SendGridDomainAuthentication = {
      id: 42,
      domain: 'example.com',
      subdomain: 'em1234',
      username: 'user',
      valid: false,
      default: false,
      legacy: false,
      dns: {
        mail_cname: { host: 'em1234.example.com', type: 'cname', data: 'u123.wl.sendgrid.net', valid: false },
        dkim1: { host: 's1._domainkey.example.com', type: 'cname', data: 's1.domainkey.u123.wl.sendgrid.net', valid: false },
        dkim2: { host: 's2._domainkey.example.com', type: 'cname', data: 's2.domainkey.u123.wl.sendgrid.net', valid: false },
      },
    };
    const frozenSource = {
      kind: 'sendgrid-domain',
      domain: 'example.com',
      authorizationId: '42',
      connectionId: conn.id,
      records: [
        { name: 'em1234.example.com', type: 'CNAME', content: 'u123.wl.sendgrid.net' },
        { name: 's1._domainkey.example.com', type: 'CNAME', content: 's1.domainkey.u123.wl.sendgrid.net' },
        { name: 's2._domainkey.example.com', type: 'CNAME', content: 's2.domainkey.u123.wl.sendgrid.net' },
      ],
    };

    // Missing integration blocks DNS verification, migration inbound check, and degrades sender readiness with install guidance.
    registerBuiltinSendGridIntegration(undefined);
    const blockedDns = await verifyDnsIntegrationSource(ctx, project, envSpec, frozenSource);
    expect(blockedDns).toEqual({
      ready: false,
      reason: missingSendGridPluginMessage('SendGrid email DNS verification'),
    });

    const railwaySourceSpec = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'example.com',
      email: {
        enabled: true,
        inbound: { hostname: 'mail.example.com', service: 'web', path: '/webhooks/inbound', aliases: ['support'] },
      },
      services: { web: {} },
    });
    const blockedMigration = await migrationInboundHandoff(
      project, env, railwaySourceSpec, env, envSpec, 'example.com', 'web'
    );
    expect(blockedMigration).toEqual({
      state: 'blocked',
      problem: missingSendGridPluginMessage('Inspecting SendGrid Inbound Parse routes'),
    });

    const readinessMissing = await inspectEmailSenderReadiness({
      project,
      environmentSpec: envSpec,
      observed: null,
      runtimeValues: { SENDGRID_API_KEY: 'SG.runtime-key' },
    });
    expect(readinessMissing?.status).toBe('unknown');
    expect(readinessMissing?.guidance).toContain(SENDGRID_PLUGIN_PACKAGE);

    // Active plugin transport succeeds for DNS verification and migration inbound read.
    const clientForApiKey = vi.fn().mockReturnValue(makeMockTransport({
      listDomainAuthentications: vi.fn().mockResolvedValue([auth]),
    }));
    const getInboundParseWebhook = vi.fn().mockResolvedValue({
      hostname: 'mail.example.com',
      url: 'https://example.com/webhooks/inbound',
      spam_check: true,
      send_raw: false,
    });
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({ transport: makeMockTransport({ getInboundParseWebhook }) }),
      clientForApiKey,
    });

    const verifiedDns = await verifyDnsIntegrationSource(ctx, project, envSpec, frozenSource);
    expect(verifiedDns).toEqual({ ready: true });
    expect(clientForApiKey).toHaveBeenCalledWith('SG.verify-key');

    const migrationResult = await migrationInboundHandoff(
      project, env, railwaySourceSpec, env, envSpec, 'example.com', 'web'
    );
    expect(migrationResult).toMatchObject({ state: 'public', hostname: 'mail.example.com' });
    expect(getInboundParseWebhook).toHaveBeenCalledWith('mail.example.com');
  });

  it('degrades email observation and fails email apply cleanly when SendGrid integration is absent', async () => {
    const ctx = createCommandContext();
    const { project, env } = seedProjectAndEnv(ctx, 'sg-email-apply');
    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      email: { enabled: true, sender: { address: 'hello@example.com' } },
      services: { web: {} },
    });

    registerBuiltinSendGridIntegration(undefined);

    const state = await resolveEmailIntegrationState({
      project,
      environment: env,
      environmentSpec: envSpec,
      observed: null,
    });
    expect(state.domainAuthentications.status).toBe('unknown');
    expect(state.warnings.join(' ')).toContain(SENDGRID_PLUGIN_PACKAGE);

    const applied = await applyEmailAction({
      project,
      environmentName: env.name,
      environmentSpec: envSpec,
      action: {
        id: 'email:sendgrid:authorization',
        type: 'create',
        verified: false,
        resource: { kind: 'email', name: 'example.com', provider: 'sendgrid' },
        reason: 'Ensure SendGrid domain authorization',
        dependsOn: [],
        metadata: {
          operation: EMAIL_OPERATIONS.authorizationEnsure,
          configHash: emailAuthorizationConfigHash(envSpec),
        },
      },
    });
    expect(applied.success).toBe(false);
    expect(applied.error).toContain(SENDGRID_PLUGIN_PACKAGE);
  });

  it('hardens sender readiness, migration rejection handling, and plugin connect guard (Astra review regressions)', async () => {
    const ctx = createCommandContext();
    const { project, env } = seedProjectAndEnv(ctx, 'sg-hardening');
    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      email: { enabled: true, sender: { address: 'hello@example.com' } },
      services: { web: {} },
    });

    // 1. Malformed or short inspectSenderIdentities responses never falsely report verified (OWASP A08).
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({ transport: makeMockTransport() }),
      clientForApiKey: () => makeMockTransport({
        inspectSenderIdentities: vi.fn().mockResolvedValue([{ status: 'pending' } as never]),
      }),
    });
    const malformedReadiness = await inspectEmailSenderReadiness({
      project,
      environmentSpec: envSpec,
      observed: null,
      runtimeValues: { SENDGRID_API_KEY: 'SG.runtime-key' },
    });
    expect(malformedReadiness?.status).toBe('unknown');

    unregisterPluginSendGridIntegration('test-plugin');
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: () => ({ transport: makeMockTransport() }),
      clientForApiKey: () => makeMockTransport({
        inspectSenderIdentities: vi.fn().mockResolvedValue([]),
      }),
    });
    const shortReadiness = await inspectEmailSenderReadiness({
      project,
      environmentSpec: envSpec,
      observed: null,
      runtimeValues: { SENDGRID_API_KEY: 'SG.runtime-key' },
    });
    expect(shortReadiness?.status).toBe('unknown');

    // 2. Rejecting transport resolution in migrationInboundHandoff returns blocked instead of throwing (OWASP A10).
    unregisterPluginSendGridIntegration('test-plugin');
    registerPluginSendGridIntegration({
      owner: 'test-plugin',
      client: async () => { throw new Error('plugin revoked mid-call'); },
      clientForApiKey: () => makeMockTransport(),
    });
    const railwaySourceSpec = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'example.com',
      email: {
        enabled: true,
        inbound: { hostname: 'mail.example.com', service: 'web', path: '/webhooks/inbound', aliases: ['support'] },
      },
      services: { web: {} },
    });
    const rejectedMigration = await migrationInboundHandoff(
      project, env, railwaySourceSpec, env, envSpec, 'example.com', 'web'
    );
    expect(rejectedMigration).toEqual({
      state: 'blocked',
      problem: 'Verify SendGrid read access and the current Inbound Parse destination for @mail.example.com before cutover.',
    });

    // 3. A plugin registering a SendGrid connect handler without sendgridIntegration is blocked before dispatch (OWASP A06).
    unregisterPluginSendGridIntegration('test-plugin');
    registerBuiltinSendGridIntegration(undefined);
    providerRegistry.unregister('sendgrid');
    const connectSpy = vi.fn().mockResolvedValue({ status: 'connected', provider: 'sendgrid' });
    registerPlugin(definePlugin({
      name: 'partial-sendgrid-plugin',
      version: '1.0.0',
      description: 'partial sendgrid plugin without sendgridIntegration',
      apiVersion: 4,
      providers: [{
        name: 'sendgrid',
        displayName: 'SendGrid',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string() }),
        factory: () => ({
          name: 'sendgrid',
          connect() {},
          async verify() { return { valid: true }; },
        }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'SendGrid',
          tokenType: 'API key',
          setupUrl: 'https://app.sendgrid.com/settings/api_keys',
          setupDocsUrl: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
          permissions: [],
          credentialExample: 'hv_connections provider="sendgrid"',
        },
        connect: connectSpy,
      }],
    }));
    const registry = createCommandRegistry(ctx);
    const connectResult = await registry.execute('hv_connections', {
      provider: 'sendgrid',
      action: 'connect',
    });
    expect(connectResult.ok).toBe(false);
    expect(connectResult.error?.code).toBe('UNSUPPORTED');
    expect(connectSpy).not.toHaveBeenCalled();
  });
});
