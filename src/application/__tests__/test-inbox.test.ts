import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { readTestInboxEmails } from '../test-inbox.js';
import { connectTestmailInBrowser } from '../local-connect-page.js';

let tempDir: string;

beforeEach(() => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-test-inbox-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('non-production test inbox (Testmail.app)', () => {
  it('returns actionable Testmail connectionSetup when no connection exists', async () => {
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);

    const res = await registry.execute('hv_logs', { source: 'test-inbox', tag: 'signup-1' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('MISSING_CONNECTION');
    expect(res.error?.details).toMatchObject({
      connectionSetup: {
        provider: 'testmail',
        recommendedSetupUrl: 'https://testmail.app/console',
        setupDocsUrl: 'https://testmail.app/docs',
        credentialExample: 'hv_connections provider="testmail" action="connect"',
      },
    });
  });

  it('requires an existing explicit production: false environment when env is supplied', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'cloudrun' });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: 'shop',
      environments: {
        live: {
          production: true,
          hosting: { provider: 'cloudrun' },
          services: { web: { workloadKind: 'web', public: true } },
        },
        legacy: {
          hosting: { provider: 'cloudrun' },
          services: { web: { workloadKind: 'web', public: true } },
        },
      },
    }));
    const conn = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'abc12',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-key', namespace: 'abc12' }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');
    const fetchMock = vi.fn();

    for (const env of ['live', 'Live', 'legacy', '   ']) {
      const outcome = await readTestInboxEmails(ctx, {
        project: 'shop',
        env,
        tag: 'signup-1',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(outcome).toMatchObject({ success: false, code: 'VALIDATION' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads staging signup verification email and extracted link through hv_logs', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'cloudrun' });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: 'shop',
      environments: {
        staging: {
          production: false,
          hosting: { provider: 'cloudrun' },
          services: { web: { workloadKind: 'web', public: true } },
        },
      },
    }));
    const conn = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'abc12',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-secret-key', namespace: 'abc12' }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      result: 'success',
      count: 1,
      emails: [{
        id: 'msg-signup-1',
        timestamp: 1_766_100_000_000,
        subject: 'Confirm your Shop account',
        from: 'Shop <noreply@staging.shop.test>',
        to: 'abc12.signup-42@inbox.testmail.app',
        text: 'Welcome! Click https://staging.shop.test/confirm?token=xyz123',
        html: '<a href="https://staging.shop.test/confirm?token&#x3D;xyz123">Confirm</a>',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const registry = createCommandRegistry(ctx);
    const res = await registry.execute('hv_logs', {
      project: 'shop',
      env: 'staging',
      source: 'test-inbox',
      tag: 'signup-42',
      waitSeconds: 20,
    });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      source: 'test-inbox',
      provider: 'testmail',
      project: 'shop',
      environment: 'staging',
      namespace: 'abc12',
      testAddress: 'abc12.signup-42@inbox.testmail.app',
      count: 1,
      messages: [{
        id: 'msg-signup-1',
        subject: 'Confirm your Shop account',
        links: ['https://staging.shop.test/confirm?token=xyz123'],
      }],
    });
    expect(JSON.stringify(res)).not.toContain('tm-secret-key');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects conflicting stored scope and namespace and reports undecryptable credentials without a new-key form', async () => {
    const ctx = createCommandContext();
    const conflicting = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'alpha',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-key', namespace: 'beta' }),
    });
    ctx.repos.connections.updateStatus(conflicting.id, 'verified');

    const conflictOutcome = await readTestInboxEmails(ctx, { tag: 'signup-1' });
    expect(conflictOutcome).toMatchObject({
      success: false,
      code: 'VALIDATION',
      error: expect.stringContaining('conflicting scope'),
    });

    ctx.repos.connections.delete(conflicting.id);
    const corrupt = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'abc12',
      credentialsEncrypted: 'not-valid-ciphertext',
    });
    ctx.repos.connections.updateStatus(corrupt.id, 'verified');

    const corruptOutcome = await readTestInboxEmails(ctx, { tag: 'signup-1' });
    expect(corruptOutcome).toMatchObject({
      success: false,
      code: 'PROVIDER_ERROR',
      error: expect.stringContaining('could not be decrypted'),
    });
    expect(corruptOutcome.success ? undefined : corruptOutcome.options).not.toHaveProperty('details.connectionSetup');
  });

  it('omits scope in verify hint when a global Testmail connection fails auth', async () => {
    const ctx = createCommandContext();
    const globalConn = ctx.repos.connections.create({
      provider: 'testmail',
      scope: null,
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-bad-key', namespace: 'abc12' }),
    });
    ctx.repos.connections.updateStatus(globalConn.id, 'verified');

    const outcome = await readTestInboxEmails(ctx, {
      tag: 'signup-1',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ result: 'fail', message: 'Unauthorized' }), { status: 401 })) as unknown as typeof fetch,
    });
    expect(outcome).toMatchObject({
      success: false,
      code: 'MISSING_CONNECTION',
      options: {
        hint: 'Verify the saved Testmail connection with hv_connections provider="testmail" action="verify".',
      },
    });
  });

  it('requires explicit namespace when multiple Testmail connections exist and rejects blank tags', async () => {
    const ctx = createCommandContext();
    const c1 = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'ns1',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'k1', namespace: 'ns1' }),
    });
    ctx.repos.connections.updateStatus(c1.id, 'verified');
    const c2 = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'ns2',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'k2', namespace: 'ns2' }),
    });
    ctx.repos.connections.updateStatus(c2.id, 'verified');

    const outcome = await readTestInboxEmails(ctx, { tag: 'check-1' });
    expect(outcome).toMatchObject({
      success: false,
      code: 'VALIDATION',
      error: expect.stringContaining('Multiple Testmail.app connections exist'),
    });

    const registry = createCommandRegistry(ctx);
    const blankTag = await registry.execute('hv_logs', { source: 'test-inbox', namespace: 'ns1', tag: '   ' });
    expect(blankTag.ok).toBe(false);
    expect(blankTag.error?.code).toBe('VALIDATION');
  });

  it('rejects test-inbox selectors on other hv_logs sources', async () => {
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);
    const res = await registry.execute('hv_logs', { source: 'service', tag: 'signup-1' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('VALIDATION');
    expect(res.error?.message).toContain('source="test-inbox"');
  });

  it('serves a local Testmail connect page and preserves the completed result for MCP follow-up', async () => {
    const opened: string[] = [];
    const saved: Array<{ apiKey: string; namespace: string }> = [];
    const waiting = await connectTestmailInBrowser({
      waitMs: 0,
      openBrowser: (url) => opened.push(url),
      complete: async (apiKey, namespace) => {
        saved.push({ apiKey, namespace });
        return { ok: true, scope: namespace, message: `Connected ${namespace}` };
      },
    });
    expect(waiting.status).toBe('waiting');
    expect(opened).toHaveLength(1);
    const pageUrl = opened[0]!;
    const nonce = pageUrl.split('/connect/')[1]!;

    const getRes = await fetch(pageUrl);
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('name="namespace"');
    expect(html).toContain('name="token"');
    expect(html).toContain('https://testmail.app/console');

    const postRes = await fetch(pageUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: new URL(pageUrl).origin,
      },
      body: new URLSearchParams({ nonce, namespace: 'abc12', token: 'tm-pasted-key' }),
    });
    expect(postRes.status).toBe(200);
    expect(saved).toEqual([{ apiKey: 'tm-pasted-key', namespace: 'abc12' }]);

    const followUp = await connectTestmailInBrowser({ waitMs: 0, openBrowser: (url) => opened.push(url) });
    expect(followUp).toEqual({
      status: 'connected',
      provider: 'testmail',
      scope: 'abc12',
      message: 'Connected abc12',
    });
    expect(opened).toHaveLength(1);
  });
});
