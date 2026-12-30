import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SendGridAdapter } from '../../adapters/providers/sendgrid/sendgrid.adapter.js';
import { registerBuiltinSendGridBridge } from '../../adapters/providers/sendgrid/builtin-bridge.js';
import { SendGridLogsError } from '../../adapters/providers/sendgrid/sendgrid-email-logs.js';
import {
  SENDGRID_LOGS_SAFE_MESSAGES,
  SENDGRID_PLUGIN_PACKAGE,
  assessSendGridScopes,
  environmentUsesSendGrid,
  isSendGridLogsError,
  missingSendGridPluginMessage,
  normalizeSendGridLogsError,
  sendgridUsageReasonsForEnvironment,
  specUsesSendGrid,
} from '../../domain/plan/sendgrid-plugin.contract.js';
import {
  createSendGridTransportForApiKeyThroughRegistry,
  getActiveSendGridIntegration,
  hasActiveSendGridIntegration,
  registerBuiltinSendGridIntegration,
  resolveSendGridTransportThroughRegistry,
  type SendGridTransport,
} from '../../domain/registry/sendgrid-integration.registry.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { definePlugin, registerPlugin, resetPlugins, unregisterPlugin } from '../../plugin/index.js';
import { createCommandContext } from '../context.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';

let tempDir: string;
let savedBuiltinSendGrid: RegisteredProvider | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-sg-contract-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  resetPlugins();
  registerBuiltinSendGridIntegration(undefined);
  if (!savedBuiltinSendGrid) savedBuiltinSendGrid = providerRegistry.get('sendgrid');
  if (savedBuiltinSendGrid && !providerRegistry.has('sendgrid')) {
    providerRegistry.register(savedBuiltinSendGrid);
  }
});

afterEach(() => {
  resetPlugins();
  registerBuiltinSendGridBridge();
  if (savedBuiltinSendGrid && !providerRegistry.has('sendgrid')) {
    providerRegistry.register(savedBuiltinSendGrid);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('SendGrid PR 1 plugin contract, capability detector, and Plugin API v4 seam', () => {
  it('detects SendGrid usage across spec features and persisted bindings while excluding Cloudflare-only forwarding', () => {
    const cloudOnly = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      services: { web: {} },
    });
    expect(environmentUsesSendGrid(cloudOnly)).toBe(false);

    const cloudflareForwardingOnly = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      dns: { provider: 'cloudflare', zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) } },
      email: {
        enabled: true,
        forwarding: {
          aliases: { hello: 'owner@example.net' },
        },
      },
      services: { web: {} },
    });
    expect(environmentUsesSendGrid(cloudflareForwardingOnly, {
      platformBindings: { email: { forwarding: { enabled: true }, dns: { provider: 'cloudflare' } } },
    })).toBe(false);

    const fullSendGrid = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      email: {
        enabled: true,
        sender: { address: 'hello@app.example.com' },
        inbound: { hostname: 'mail.app.example.com', service: 'web', path: '/webhooks/inbound' },
        deliveryEvents: { service: 'web', path: '/webhooks/events', events: ['delivered', 'bounce'] },
      },
      services: { web: {} },
    });
    expect(sendgridUsageReasonsForEnvironment(fullSendGrid)).toEqual(
      expect.arrayContaining(['transactional_email', 'inbound_parse', 'delivery_events'])
    );

    // Persisted SendGrid bindings keep requiring SendGrid for safe retirement even if email spec is disabled.
    expect(sendgridUsageReasonsForEnvironment(cloudOnly, {
      platformBindings: { email: { provider: 'sendgrid', authorization: { domainId: 42 } } },
    })).toEqual(['persisted_email_binding']);
    expect(sendgridUsageReasonsForEnvironment(cloudOnly, {
      platformBindings: { email: { eventSigning: { endpointId: 'ep-1' } } },
    })).toEqual(['persisted_email_binding']);

    // Runtime SENDGRID_API_KEY with managed email disabled still requires SendGrid (email-sender-readiness).
    const runtimeKeyOnly = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      envVars: { SENDGRID_API_KEY: '${SENDGRID_API_KEY}', TRANSACTIONAL_EMAIL_FROM: 'noreply@example.com' },
      services: { web: {} },
    });
    expect(sendgridUsageReasonsForEnvironment(runtimeKeyOnly)).toEqual(['runtime_api_key']);
    expect(environmentUsesSendGrid(runtimeKeyOnly)).toBe(true);

    const projectSpec = projectSpecSchema.parse({
      version: 1,
      project: 'sg-detector',
      environments: { staging: cloudOnly, production: fullSendGrid },
    });
    expect(specUsesSendGrid(projectSpec)).toBe(true);
    expect(specUsesSendGrid(projectSpecSchema.parse({
      version: 1,
      project: 'no-sg',
      environments: { staging: cloudOnly, cf: cloudflareForwardingOnly },
    }))).toBe(false);
  });

  it('registers sendgridIntegration via Plugin API v4, enforces liveness/revocation, and fails closed when absent', async () => {
    // When neither plugin nor built-in bridge is registered, registry fails closed with pluginMissing.
    expect(hasActiveSendGridIntegration()).toBe(false);
    await expect(resolveSendGridTransportThroughRegistry(['example.com'])).resolves.toMatchObject({
      pluginMissing: true,
      error: expect.stringContaining(SENDGRID_PLUGIN_PACKAGE),
    });
    expect(createSendGridTransportForApiKeyThroughRegistry('SG.test')).toMatchObject({
      pluginMissing: true,
      error: missingSendGridPluginMessage('SendGrid management'),
    });

    // Rejects sendgridIntegration on apiVersion < 4.
    if (providerRegistry.has('sendgrid')) providerRegistry.unregister('sendgrid');
    expect(() => registerPlugin(definePlugin({
      apiVersion: 3,
      name: '@test/sendgrid-v3',
      version: '0.1.0',
      description: 'invalid v3 sendgrid plugin',
      providers: [{
        name: 'sendgrid',
        displayName: 'SendGrid',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string() }),
        factory: () => ({}),
        guidance: {
          setupMethod: 'manual',
          displayName: 'SendGrid',
          tokenType: 'API key',
          setupUrl: 'https://app.sendgrid.com/settings/api_keys',
          setupDocsUrl: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
          permissions: [],
          credentialExample: 'hv_connections provider="sendgrid"',
        },
      }],
      sendgridIntegration: {
        provider: 'sendgrid',
        client: () => ({ error: 'none', connectionMissing: true }),
        clientForApiKey: () => ({} as SendGridTransport),
      },
    }))).toThrow(/requires apiVersion 4/);

    // Registers cleanly on apiVersion 4 with a real SendGridAdapter implementing SendGridTransport
    // and revokes immediately when disk-liveness flips false.
    let enabledOnDisk = true;
    const realAdapter: SendGridTransport = new SendGridAdapter();
    vi.spyOn(realAdapter, 'getScopes').mockResolvedValue(['whitelabel.read', 'whitelabel.create', 'whitelabel.update']);
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: SENDGRID_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'test sendgrid v4 plugin',
      providers: [{
        name: 'sendgrid',
        displayName: 'SendGrid',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string().min(1) }),
        factory: () => new SendGridAdapter(),
        guidance: {
          setupMethod: 'manual',
          displayName: 'SendGrid',
          tokenType: 'API key',
          setupUrl: 'https://app.sendgrid.com/settings/api_keys',
          setupDocsUrl: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
          permissions: [],
          credentialExample: 'hv_connections provider="sendgrid" action="connect"',
        },
      }],
      sendgridIntegration: {
        provider: 'sendgrid',
        packageName: SENDGRID_PLUGIN_PACKAGE,
        client: () => ({ transport: realAdapter }),
        clientForApiKey: () => realAdapter,
      },
    }), { isEnabledOnDisk: () => enabledOnDisk });

    expect(hasActiveSendGridIntegration()).toBe(true);
    expect(getActiveSendGridIntegration()?.owner).toBe(SENDGRID_PLUGIN_PACKAGE);

    const resolved = await resolveSendGridTransportThroughRegistry(['example.com']);
    expect('transport' in resolved).toBe(true);
    if (!('transport' in resolved)) throw new Error('expected transport');
    await expect(resolved.transport.getScopes()).resolves.toEqual(['whitelabel.read', 'whitelabel.create', 'whitelabel.update']);

    // Simulate cross-process `hypervibe plugin remove` while transport handle is still held.
    enabledOnDisk = false;
    expect(() => resolved.transport.getScopes()).toThrow(/no longer active/);
    expect(hasActiveSendGridIntegration()).toBe(false);
    expect(unregisterPlugin(SENDGRID_PLUGIN_PACKAGE)).toBe(false);
  });

  it('preserves duck-typed SendGridLogsError classification, scope assessment, and pre-extraction checklist baseline', () => {
    const err = new SendGridLogsError('rate_limited', 429);
    expect(isSendGridLogsError(err)).toBe(true);
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'safe', category: 'not_found', status: 404 })).toBe(true);
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'bad', category: 'bogus_category' })).toBe(false);
    // Rejects malformed optional status or validation fields (OWASP A10).
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'bad', category: 'not_found', status: '404' })).toBe(false);
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'bad', category: 'not_found', status: 999 })).toBe(false);
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'bad', category: 'invalid_response', validation: { stage: 'message', reason: 'schema', fields: 7 } })).toBe(false);
    expect(isSendGridLogsError({ name: 'SendGridLogsError', message: 'bad', category: 'invalid_response', validation: { stage: 'bogus', reason: 'schema', fields: [] } })).toBe(false);
    // Normalizer replaces arbitrary plugin error messages with fixed host-owned public messages.
    expect(normalizeSendGridLogsError({
      name: 'SendGridLogsError',
      message: 'SG.leaked_secret_from_plugin',
      category: 'access_denied',
      status: 403,
    })).toEqual({
      name: 'SendGridLogsError',
      category: 'access_denied',
      message: SENDGRID_LOGS_SAFE_MESSAGES.access_denied,
      status: 403,
    });
    expect(isSendGridLogsError(new Error('other'))).toBe(false);

    const audit = assessSendGridScopes(['whitelabel.*']);
    expect(audit.setupReady).toBe(true);
    expect(audit.canManageDomainAuthentication).toBe(true);
    expect(audit.hasMailSend).toBe(false);

    const ctx = createCommandContext();
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'sg-baseline',
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          email: { enabled: true, sender: { address: 'hello@example.com' } },
          services: { web: {} },
        },
      },
    });
    const checklistWithoutIntegration = requiredConnectionChecklist(ctx, spec);
    expect(checklistWithoutIntegration.required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'plugin_missing',
      guidance: missingSendGridPluginMessage(),
    });

    registerBuiltinSendGridBridge();
    const checklistWithBridge = requiredConnectionChecklist(ctx, spec);
    expect(checklistWithBridge.required.find((entry) => entry.provider === 'sendgrid')).toMatchObject({
      provider: 'sendgrid',
      status: 'missing',
    });
  });
});
