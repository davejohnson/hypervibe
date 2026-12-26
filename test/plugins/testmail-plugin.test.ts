import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../src/adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../src/application/context.js';
import { createCommandRegistry } from '../../src/application/commands.js';
import { recordMcpClient, resetMcpClient } from '../../src/application/requesting-agent.js';
import { SpecStore } from '../../src/domain/spec/spec.store.js';
import { projectSpecSchema } from '../../src/domain/spec/spec.schema.js';
import {
  createPluginReadContext,
  installPlugin,
  resetPlugins,
} from '../../src/plugin/index.js';
import {
  extractEmailLinks,
  readTestInboxEmails,
  TestmailAdapter,
  TestmailApiError,
} from '../../plugins/testmail/src/index.js';

let tempDir: string;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('TestmailAdapter (@hypervibe/plugin-testmail)', () => {
  it('decodes HTML numeric/named entities including &#x3D; and preserves quoted href tokens', () => {
    const html = '<p><a href="https://staging.example.com/verify?token&#x3D;abc.&amp;next&#x3D;/app">Verify</a></p>';
    const text = 'Help: https://staging.example.com/help.';
    expect(extractEmailLinks(text, html)).toEqual([
      'https://staging.example.com/verify?token=abc.&next=/app',
      'https://staging.example.com/help',
    ]);
  });

  it('verifies credentials with namespace from scope and returns address pattern', async () => {
    const fetchMock = vi.fn(async (_url: string) => jsonResponse({ result: 'success', count: 0, emails: [] }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-123' });

    const res = await adapter.verify('abc12');
    expect(res).toEqual({
      success: true,
      details: {
        namespace: 'abc12',
        addressPattern: 'abc12.<tag>@inbox.testmail.app',
        messageCount: 0,
      },
    });
    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://api.testmail.app/api/json');
    expect(calledUrl.searchParams.get('apikey')).toBe('tm-secret-key-123');
    expect(calledUrl.searchParams.get('namespace')).toBe('abc12');
    expect(calledUrl.searchParams.get('limit')).toBe('1');
  });

  it('rejects conflicting credentials.namespace and connection scope', async () => {
    const fetchMock = vi.fn();
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'beta' });

    const res = await adapter.verify('alpha');
    expect(res.success).toBe(false);
    expect(res.error).toContain('does not match connection scope');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts apiKey from failed verification errors and all returned message metadata', async () => {
    const failFetch = vi.fn(async () => jsonResponse({
      result: 'fail',
      message: 'Unauthorized apikey tm-secret-key-999 for namespace abc12',
    }));
    const failAdapter = new TestmailAdapter(failFetch as unknown as typeof fetch);
    failAdapter.connect({ apiKey: 'tm-secret-key-999', namespace: 'abc12' });

    const verifyRes = await failAdapter.verify();
    expect(verifyRes.success).toBe(false);
    expect(verifyRes.error).not.toContain('tm-secret-key-999');
    expect(verifyRes.error).toContain('[redacted]');

    const leakKey = 'tm-leak-secret-777';
    const metaFetch = vi.fn(async () => jsonResponse({
      result: 'success',
      count: 1,
      emails: [{
        id: `id-${leakKey}`,
        timestamp: 1_766_100_000_000,
        subject: 'Subj',
        from: 'App <noreply@example.test>',
        to: 'abc12.tag1@inbox.testmail.app',
        tag: `tag-${leakKey}`,
        text: 'Body',
        attachments: [{ filename: `file-${leakKey}.txt`, contentType: `text/${leakKey}`, size: 12 }],
      }],
    }));
    const metaAdapter = new TestmailAdapter(metaFetch as unknown as typeof fetch);
    metaAdapter.connect({ apiKey: leakKey, namespace: 'abc12' });
    const readRes = await metaAdapter.readEmails();
    expect(JSON.stringify(readRes)).not.toContain(leakKey);
    expect(readRes.messages[0]!.attachments[0]!.filename).toBe('file-[redacted].txt');
  });

  it('rejects incomplete, inconsistent, or malformed-field Testmail success payloads in both verify and readEmails', async () => {
    const missingEmails = vi.fn(async () => jsonResponse({ result: 'success', count: 1 }));
    const a1 = new TestmailAdapter(missingEmails as unknown as typeof fetch);
    a1.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a1.readEmails()).rejects.toMatchObject({ category: 'invalid_response' });

    const countMismatch = vi.fn(async () => jsonResponse({ result: 'success', count: 2, emails: [] }));
    const a2 = new TestmailAdapter(countMismatch as unknown as typeof fetch);
    a2.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a2.readEmails()).rejects.toMatchObject({ category: 'invalid_response' });

    const badField = vi.fn(async () => jsonResponse({ result: 'success', count: 1, emails: [{ text: 42 }] }));
    const a3 = new TestmailAdapter(badField as unknown as typeof fetch);
    a3.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    expect(await a3.verify()).toMatchObject({ success: false });
    await expect(a3.readEmails()).rejects.toMatchObject({ category: 'invalid_response' });
  });

  it('queries with tag, sinceMs, and livequery=true and returns bounded messages with extracted links', async () => {
    const longBody = 'Reset link: https://staging.example.com/reset?code=777\n' + 'x'.repeat(5_000);
    const fetchMock = vi.fn(async (_url: string) => jsonResponse({
      result: 'success',
      count: 1,
      emails: [
        {
          id: 'email-1',
          timestamp: 1_766_100_000_000,
          subject: 'Reset your password',
          from: 'App <no-reply@staging.example.com>',
          to: 'abc12.reset-42@inbox.testmail.app',
          text: longBody,
          html: '<a href="https://staging.example.com/reset?code&#x3D;777&amp;src=email">Reset</a>',
          attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', size: 1024 }],
        },
      ],
    }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-abc', namespace: 'abc12' });

    const result = await adapter.readEmails({
      tag: 'reset-42',
      sinceMs: 1_766_099_000_000,
      limit: 5,
      waitSeconds: 30,
    });
    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.searchParams.get('tag')).toBe('reset-42');
    expect(calledUrl.searchParams.get('timestamp_from')).toBe('1766099000000');
    expect(calledUrl.searchParams.get('livequery')).toBe('true');

    expect(result.testAddress).toBe('abc12.reset-42@inbox.testmail.app');
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      id: 'email-1',
      subject: 'Reset your password',
      tag: 'reset-42',
      textTruncated: true,
      links: [
        'https://staging.example.com/reset?code=777&src=email',
        'https://staging.example.com/reset?code=777',
      ],
      attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', size: 1024 }],
    });
    expect(result.messages[0]!.text.length).toBe(4_000);
  });

  it('confirms reachability after livequery timeout and fails when transport stays unreachable', async () => {
    const timeoutErr = () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      return err;
    };

    const reachableFetch = vi.fn()
      .mockRejectedValueOnce(timeoutErr())
      .mockResolvedValueOnce(jsonResponse({ result: 'success', count: 0, emails: [] }));
    const a1 = new TestmailAdapter(reachableFetch as unknown as typeof fetch);
    a1.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    const res = await a1.readEmails({ tag: 'signup-1', waitSeconds: 10 });
    expect(res).toEqual({
      namespace: 'abc12',
      addressPattern: 'abc12.<tag>@inbox.testmail.app',
      testAddress: 'abc12.signup-1@inbox.testmail.app',
      count: 0,
      messages: [],
    });
    expect(reachableFetch).toHaveBeenCalledTimes(2);
    expect(new URL(String(reachableFetch.mock.calls[1]?.[0])).searchParams.has('livequery')).toBe(false);

    const unreachableFetch = vi.fn()
      .mockRejectedValueOnce(timeoutErr())
      .mockRejectedValueOnce(timeoutErr());
    const a2 = new TestmailAdapter(unreachableFetch as unknown as typeof fetch);
    a2.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a2.readEmails({ tag: 'signup-1', waitSeconds: 10 })).rejects.toMatchObject({ category: 'timeout' });
  });

  it('rejects blank or invalid tags before making any network call', async () => {
    const fetchMock = vi.fn();
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'abc12' });

    await expect(adapter.readEmails({ tag: '   ' })).rejects.toThrow(TestmailApiError);
    await expect(adapter.readEmails({ tag: 'bad tag with spaces!' })).rejects.toThrow(TestmailApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('@hypervibe/plugin-testmail end-to-end', () => {
  beforeEach(async () => {
    resetPlugins();
    SqliteAdapter.resetInstance();
    tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-testmail-plugin-'));
    vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
    SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
    await installPlugin(path.resolve(process.cwd(), 'plugins/testmail'), { dataDir: tempDir });
  });

  afterEach(() => {
    resetMcpClient();
    resetPlugins();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    rmSync(tempDir, { recursive: true, force: true });
  });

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
    const pluginCtx = createPluginReadContext(ctx, new Set(['testmail']));

    for (const env of ['live', 'Live', 'legacy', '   ']) {
      const outcome = await readTestInboxEmails(pluginCtx, {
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
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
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
    }));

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
    const pluginCtx = createPluginReadContext(ctx, new Set(['testmail']));
    const conflicting = ctx.repos.connections.create({
      provider: 'testmail',
      scope: 'alpha',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-key', namespace: 'beta' }),
    });
    ctx.repos.connections.updateStatus(conflicting.id, 'verified');

    const conflictOutcome = await readTestInboxEmails(pluginCtx, { tag: 'signup-1' });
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

    const corruptOutcome = await readTestInboxEmails(pluginCtx, { tag: 'signup-1' });
    expect(corruptOutcome).toMatchObject({
      success: false,
      code: 'PROVIDER_ERROR',
      error: expect.stringContaining('could not be decrypted'),
    });
    expect(corruptOutcome.success ? undefined : corruptOutcome.options).not.toHaveProperty('details.connectionSetup');
  });

  it('omits scope in verify hint when a global Testmail connection fails auth', async () => {
    const ctx = createCommandContext();
    const pluginCtx = createPluginReadContext(ctx, new Set(['testmail']));
    const globalConn = ctx.repos.connections.create({
      provider: 'testmail',
      scope: null,
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'tm-bad-key', namespace: 'abc12' }),
    });
    ctx.repos.connections.updateStatus(globalConn.id, 'verified');

    const outcome = await readTestInboxEmails(pluginCtx, {
      tag: 'signup-1',
      fetchImpl: vi.fn(async () => jsonResponse({ result: 'fail', message: 'Unauthorized' }, 401)) as unknown as typeof fetch,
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
    const pluginCtx = createPluginReadContext(ctx, new Set(['testmail']));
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

    const outcome = await readTestInboxEmails(pluginCtx, { tag: 'check-1' });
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

  it('serves a local Testmail connect page via hv_connections, verifies live once, and preserves completion for MCP follow-up', async () => {
    recordMcpClient({ name: 'codex-mcp-client' });
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);
    const nativeFetch = globalThis.fetch;
    let testmailCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.testmail.app/')) {
        testmailCalls += 1;
        return jsonResponse({ result: 'success', count: 0, emails: [] });
      }
      return nativeFetch(input, init);
    });

    const waiting = await registry.execute('hv_connections', {
      provider: 'testmail',
      action: 'connect',
    });
    expect(waiting.ok).toBe(true);
    const waitingData = waiting.data as { status: string; url?: string; connectionSetup?: { roles?: Array<{ sourceVariable: string }> } };
    expect(waitingData.status).toBe('waiting');
    expect(waitingData.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/connect\//);
    expect(waitingData.connectionSetup?.roles?.map((r) => r.sourceVariable)).toEqual(['HYPERVIBE_TESTMAIL_API_KEY']);

    const pageUrl = waitingData.url!;
    const nonce = pageUrl.split('/connect/')[1]!;
    const getRes = await nativeFetch(pageUrl);
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('name="namespace"');
    expect(html).toContain('name="token"');
    expect(html).toContain('https://testmail.app/console');

    const postRes = await nativeFetch(pageUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: new URL(pageUrl).origin,
      },
      body: new URLSearchParams({ nonce, namespace: 'abc12', token: 'tm-pasted-key' }),
    });
    expect(postRes.status).toBe(200);
    expect(testmailCalls).toBe(1);

    const followUp = await registry.execute('hv_connections', {
      provider: 'testmail',
      action: 'connect',
    });
    expect(followUp.ok).toBe(true);
    expect(followUp.data).toMatchObject({
      status: 'connected',
      provider: 'testmail',
      scope: 'abc12',
    });
    expect(followUp.next).toEqual(['hv_logs']);
    expect(ctx.repos.connections.findAll().find((c) => c.provider === 'testmail')?.status).toBe('verified');
  });
});
