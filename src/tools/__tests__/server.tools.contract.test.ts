import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectActionableConnectionSetup, parseToolEnvelope } from './tool-result.js';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { HYPERVIBE_VERSION } from '../../version.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { PRESENTED_COMMAND_IDS } from '../../application/presentation.js';
import { resetPlugins } from '../../plugin/index.js';
import {
  registerAppStorePluginForTest,
  unregisterAppStorePluginForTest,
} from '../../test/appstore-plugin-fixture.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';

let tempDir: string;

beforeEach(() => {
  resetPlugins();
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-server-contract-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
});

afterEach(() => {
  resetPlugins();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

/** The pinned default core tool surface (opt-in plugins extend this explicitly). */
const EXPECTED_TOOLS = [
  // Core spec/plan/apply loop
  'hv_spec', 'hv_plan', 'hv_apply', 'hv_status', 'hv_inspect', 'hv_import', 'hv_destroy',
  // Connections
  'hv_connections',
  // Deploy + observability
  'hv_deploy', 'hv_rollback', 'hv_logs', 'hv_health',
  // Guided launch and migration
  'hv_launch', 'hv_migrate',
  // Data recovery and database access
  'hv_backup_file', 'hv_db_query',
  // Secrets
  'hv_secrets',
  // CI
  'hv_ci_status', 'hv_ci_trigger',
  // DevX
  'hv_runs', 'hv_review_wait',
  // Hypervibe cloud
  'hv_cloud_pair', 'hv_cloud_requests', 'hv_cloud_secrets', 'hv_cloud_connections',
].sort();

async function makeClient(workspaceRoot?: string, identity = { name: 'server-contract-client', version: '1.0.0' }, extensionFolder?: string | null) {
  const { createServer } = await import('../../server.js');
  const server = createServer(undefined, extensionFolder);
  const client = new Client(
    identity,
    workspaceRoot ? { capabilities: { roots: {} } } : undefined
  );
  if (workspaceRoot) {
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(workspaceRoot).href, name: path.basename(workspaceRoot) }],
    }));
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

describe('server tool surface', () => {
  // Independent client contract: Claude truncates startup instructions at
  // 4,096 characters since 2.1.296, and at 2,048 on older versions.
  // https://code.claude.com/docs/en/mcp#tool-search-for-mcp-server-authors
  // Other clients retain complete guidance; this is no capability restriction.
  it.each([
    ['claude-code', '2.1.295', 2048],
    ['claude-code', '2.1.296', 4096],
    ['claude-code', 'unknown', 2048],
  ])('fits %s %s startup while retaining full discoverable guidance', async (name, version, limit) => {
    const { client, server } = await makeClient(undefined, { name, version });
    try {
      const instructions = client.getInstructions()!;
      expect(instructions.length).toBeLessThanOrEqual(limit);
      expect(instructions).toContain('hv_spec');
      expect(instructions).toContain('GCP always uses OpenTofu');
      expect(instructions).toContain('complete query string');
      expect(instructions).toContain('setupDocsUrl');
      expect(instructions).toContain('Never use browser automation');
      expect(instructions).toContain('action="describe"');
      expect(instructions).toContain('hypervibe://guidance');
      expect(instructions).toContain('Always name the service selected');
      const resources = await client.listResources();
      expect(resources.resources).toContainEqual(expect.objectContaining({ uri: 'hypervibe://guidance' }));
      const guidance = await client.readResource({ uri: 'hypervibe://guidance' });
      const { HYPERVIBE_SERVER_INSTRUCTIONS } = await import('../../server.js');
      expect(HYPERVIBE_SERVER_INSTRUCTIONS).toContain('Never use browser automation');
      expect(guidance.contents).toContainEqual(expect.objectContaining({ text: HYPERVIBE_SERVER_INSTRUCTIONS }));
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(EXPECTED_TOOLS);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(['codex-mcp-client', 'opencode', 'another-mcp-client'])('preserves full startup guidance for %s', async name => {
    const { client, server } = await makeClient(undefined, { name, version: '1.0.0' });
    try {
      const { HYPERVIBE_SERVER_INSTRUCTIONS } = await import('../../server.js');
      expect(client.getInstructions()).toBe(HYPERVIBE_SERVER_INSTRUCTIONS);
      expect(client.getInstructions()).toContain('Always name the service selected');
      expect(client.getInstructions()!.length).toBeGreaterThan(4096);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('identifies the MCP server with the package version', async () => {
    const { client, server } = await makeClient();
    expect(client.getServerVersion()).toEqual({
      name: 'hypervibe',
      version: HYPERVIBE_VERSION,
    });
    await client.close();
    await server.close();
  });

  it('answers a missing GitHub connection with the browser sign-in and no key to create', async () => {
    const { client, server } = await makeClient(tempDir);
    try {
      const response = await client.callTool({
        name: 'hv_connections',
        arguments: { action: 'add', provider: 'github', scope: 'acme/storefront' },
      });
      const body = parseToolEnvelope(response);
      expect(body.ok).toBe(false);
      const setup = expectActionableConnectionSetup(
        (body.error?.details as { connectionSetup: unknown }).connectionSetup,
        { provider: 'github', scope: 'acme/storefront' }
      );
      expect(setup.credentialExample).toBe('hv_connections provider="github" scope="acme/storefront" action="connect"');
      expect(setup.roles).toBeUndefined();
      const text = JSON.stringify(response.content);
      expect(text).not.toContain('github.com/settings/');
      expect(text).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|read:packages|packageReadToken/);
      // The instruction must match the setup it travels with: a sign-in to start, not a page to open or a key to save.
      expect(body.agentInstruction?.action).toBe('ask_user');
      expect(body.agentInstruction?.message).toContain('browser sign-in');
      expect(body.agentInstruction?.message).toContain('credentialExample');
      expect(body.agentInstruction?.message).not.toMatch(/recommendedSetupUrl|setupDocsUrl|where to save|query string/);

      const missingCf = parseToolEnvelope(await client.callTool({ name: 'hv_connections', arguments: { action: 'add', provider: 'cloudflare', scope: 'example.com' } }));
      expect(missingCf).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', details: { pluginMissing: true } } });

      await registerCloudflarePluginForTest();
      const form = parseToolEnvelope(await client.callTool({ name: 'hv_connections', arguments: { action: 'add', provider: 'cloudflare', scope: 'example.com' } }));
      expect(form.agentInstruction?.message).toContain('Preserve the complete query string');
      expect(form.agentInstruction?.message).toContain('name and description');
    } finally {
      unregisterCloudflarePluginForTest();
      await client.close();
      await server.close();
    }
  });

  it('registers exactly the declared hv_* tools', async () => {
    const { client, server } = await makeClient();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(EXPECTED_TOOLS);
    expect(tools.find((tool) => tool.name === 'hv_ci_status')?.description).toContain(
      'Use this instead of gh, GitHub connectors/apps, browser/UI inspection, or direct CI/provider API calls.'
    );
    expect(tools.find((tool) => tool.name === 'hv_ci_trigger')?.description).toContain(
      'The only supported dispatch path'
    );
    expect(names).not.toContain('hv_db_migrate');
    expect(tools.find(tool => tool.name === 'hv_backup_file')?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((tool) => tool.name === 'hv_logs')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'hv_runs')?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((tool) => tool.name === 'hv_review_wait')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'hv_apply')?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((tool) => tool.name === 'hv_cloud_secrets')?.annotations?.readOnlyHint).toBe(false);
    await client.close();
    await server.close();
  });

  it('returns structured validation errors for unknown MCP arguments instead of dropping them', async () => {
    const { client, server } = await makeClient();
    const result = await client.callTool({
      name: 'hv_logs',
      arguments: { source: 'service', limti: 1 },
    });
    const body = parseToolEnvelope(result);

    expect(body).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(JSON.stringify(body.error?.details)).toContain('limti');
    expect(result.isError).toBe(true);
    await client.close();
    await server.close();
  });

  it('advertises collection, private reveal and environment copy on the write-capable secret tool', async () => {
    // MCP annotations describe the whole tool, not a selected input mode:
    // https://modelcontextprotocol.io/specification/2025-06-18/schema#toolannotations
    // Collection can write a value. Reveal opens it privately.
    const { client, server } = await makeClient();
    try {
      const tool = (await client.listTools()).tools.find(({ name }) => name === 'hv_secrets')!;
      expect(tool.inputSchema.properties?.action).toMatchObject({ enum: ['collect', 'reveal', 'copy'] });
      expect(tool.inputSchema.properties?.fromEnv).toMatchObject({ type: 'string' });
      expect(tool.inputSchema.properties?.view).toBeUndefined();
      expect(tool.annotations?.readOnlyHint).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps registry, MCP ids, and friendly CLI routes in one-to-one parity', async () => {
    const registry = createCommandRegistry(createCommandContext());
    const definitions = registry.list();
    const ids = definitions.map((definition) => definition.id).sort();
    const cliPaths = definitions.map((definition) => definition.cliPath.join(' '));

    expect(ids).toEqual(EXPECTED_TOOLS);
    expect([...PRESENTED_COMMAND_IDS].sort()).toEqual(ids);
    expect(new Set(cliPaths).size).toBe(ids.length);
    expect(registry.get('hv_cloud_requests')?.cliPath).toEqual(['cloud', 'requests']);
    expect(registry.get('hv_cloud_requests')?.access).toBe('write');
    expect(registry.get('hv_cloud_secrets')?.cliPath).toEqual(['cloud', 'secrets']);
    expect(registry.get('hv_cloud_connections')?.cliPath).toEqual(['cloud', 'connections']);
    expect(registry.get('hv_cloud_connections')?.inputShape.credentials).toBeUndefined();
    expect(registry.get('hv_spec')?.cliPath).toEqual(['spec']);
    expect(registry.get('hv_connections')?.cliPath).toEqual(['connections']);
    expect(registry.get('hv_secrets')?.cliPath).toEqual(['secrets']);
    expect(registry.get('hv_connections')?.inputShape.project).toBeDefined();
    expect(registry.get('hv_connections')?.inputShape.adminAuth.description).toContain(
      'Google Application Default Credentials'
    );
    expect(registry.get('hv_connections')?.inputShape.action.safeParse('bootstrap').success).toBe(true);
    expect(registry.get('hv_connections')?.inputShape.billingAccountName.description).toContain(
      'exact open billing account name'
    );
    expect(registry.get('hv_connections')?.inputShape.project.description).toContain(
      'Required explicitly for action="bootstrap"'
    );
    expect(registry.get('hv_connections')?.inputShape.scope.description).toContain(
      'never creates global GCP access'
    );
    expect(registry.get('hv_connections')?.inputShape.confirm.description).toContain(
      'omit for a read-only preview'
    );
    expect(registry.get('hv_connections')?.inputShape.memorystoreAccess.description).toContain(
      'roles/redis.viewer'
    );
    expect(registry.get('hv_connections')?.inputShape.queueAccess.description).toContain(
      'remove that exact role'
    );
    expect(registry.get('hv_secrets')?.inputShape.project).toBeDefined();
    expect(registry.get('hv_spec')?.inputShape.project.description).toContain('typos can be corrected safely');
    expect(registry.get('hv_connections')?.description).toContain('{} lists every connection/provider');
    expect(registry.get('hv_spec')?.description).toContain('fresh git repository');
    expect(registry.get('hv_connections')?.description).toContain('{project} lists');
    expect(registry.get('hv_connections')?.description).toContain('opinionated GCP setup');
    expect(registry.get('hv_secrets')?.description).toContain('{} or {project} lists sources');
    expect(registry.get('hv_secrets')?.description).toContain('Hosting mode requires explicit env');
    expect(registry.get('hv_inspect')?.description).toContain('{provider,project,env}');
    expect(registry.get('hv_secrets')?.access).toBe('write');
    expect(registry.get('hv_plan')?.cliPath).toEqual(['plan']);
    expect(registry.get('hv_plan')?.inputShape.scope).toBeDefined();
    expect(registry.get('hv_plan')?.description).toContain('scope="retained-cleanup"');
    expect(registry.get('hv_db_query')?.cliPath).toEqual(['db', 'query']);
    expect(registry.get('hv_cloud_pair')?.cliPath).toEqual(['cloud', 'pair']);
    expect(registry.get('hv_db_migrate')).toBeUndefined();
  });

  it('returns the same structured envelope through the registry and MCP', async () => {
    const registry = createCommandRegistry(createCommandContext());
    const direct = await registry.execute('hv_spec', { project: 'does-not-exist' });
    const { client, server } = await makeClient();
    const overMcp = parseToolEnvelope(await client.callTool({
      name: 'hv_spec',
      arguments: { project: 'does-not-exist' },
    }));

    expect(overMcp).toEqual(direct);
    await client.close();
    await server.close();
  });

  it('keeps the desktop extension on the chosen app when the client advertises another folder', async () => {
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const other = path.join(tempDir, 'Other app');
    const chosen = path.join(other, 'Chosen app');
    for (const root of [chosen, other]) {
      mkdirSync(path.join(root, '.git'), { recursive: true });
      mkdirSync(path.join(root, '.hypervibe'));
      writeFileSync(path.join(root, '.hypervibe', 'spec.json'), JSON.stringify({
        version: 1, project: root === chosen ? 'chosen' : 'other',
        runtime: { kind: 'node', version: '24' },
        environments: { staging: { hosting: { provider: 'railway' }, services: {
          worker: { workloadKind: 'worker', startCommand: 'npm run worker' },
        } } },
      }));
    }
    const { client, server } = await makeClient(other, undefined, chosen);
    try {
      expect(parseToolEnvelope(await client.callTool({ name: 'hv_spec', arguments: {} })))
        .toMatchObject({ ok: true, data: { project: { name: 'chosen' } } });
      const marker = path.join(chosen, '.git');
      renameSync(marker, marker + '.old');
      expect(parseToolEnvelope(await client.callTool({ name: 'hv_spec', arguments: {} })))
        .toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      renameSync(marker + '.old', marker);
      expect(parseToolEnvelope(await client.callTool({ name: 'hv_spec', arguments: {} })))
        .toMatchObject({ ok: true, data: { project: { name: 'chosen' } } });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('does not select a saved app when the extension has no folder yet', async () => {
    new ProjectRepository().create({ name: 'some-other-client' });
    const { client, server } = await makeClient(undefined, undefined, null);
    const cwd = process.cwd();
    try {
      process.chdir(tempDir);
      for (const name of ['hv_spec', 'hv_status']) {
        const result = parseToolEnvelope(await client.callTool({ name, arguments: {} }));
        expect(result.ok).toBe(false);
        expect(result.error?.code).toBe('AMBIGUOUS_PROJECT');
      }
      // A user may keep their Windows profile under version control.
      mkdirSync(path.join(tempDir, '.git'));
      expect(parseToolEnvelope(await client.callTool({ name: 'hv_inspect', arguments: {} }))).toMatchObject({ ok: true });
      expect(parseToolEnvelope(await client.callTool({ name: 'hv_spec', arguments: {} })))
        .toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    } finally {
      process.chdir(cwd);
      await client.close();
      await server.close();
    }
  });

  it('resolves omitted projects from the MCP client workspace root, not the server launch directory', async () => {
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    new ProjectRepository().create({ name: 'hypervibe-domain-conformance' });
    const workspaceRoot = path.join(tempDir, 'invoice-perfect');
    mkdirSync(path.join(workspaceRoot, '.git'), { recursive: true });
    mkdirSync(path.join(workspaceRoot, '.hypervibe'), { recursive: true });
    writeFileSync(path.join(workspaceRoot, '.hypervibe', 'spec.json'), `${JSON.stringify({
      version: 1,
      project: 'invoiceperfect.com',
      runtime: { kind: 'node', version: '24' },
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: {
            worker: { workloadKind: 'worker', startCommand: 'npm run worker' },
          },
        },
      },
    }, null, 2)}\n`);
    writeFileSync(path.join(workspaceRoot, '.hypervibe', 'bindings.json'), `${JSON.stringify({
      version: 1,
      project: 'invoiceperfect.com',
      environments: {
        staging: {
          platformBindings: {
            provider: 'cloudrun',
            projectId: 'gcp-project',
            environmentId: 'us-central1',
            services: { worker: { serviceId: 'cloudrun-worker' } },
          },
        },
      },
    }, null, 2)}\n`);

    const { client, server } = await makeClient(workspaceRoot);
    expect(server.server.getClientCapabilities()?.roots).toEqual({});
    await expect(server.server.listRoots()).resolves.toMatchObject({
      roots: [{ uri: pathToFileURL(workspaceRoot).href }],
    });
    const result = parseToolEnvelope(await client.callTool({ name: 'hv_spec', arguments: {} }));

    expect(result.ok).toBe(true);
    expect((result.data as { project?: { name?: string } }).project?.name).toBe('invoiceperfect.com');

    const logsResult = parseToolEnvelope(await client.callTool({
      name: 'hv_logs',
      arguments: {
        env: 'staging',
        service: 'worker',
        source: 'service',
        errorsOnly: true,
        limit: 50,
      },
    }));
    expect(logsResult.ok).toBe(false);
    expect(logsResult.error).toMatchObject({ code: 'MISSING_CONNECTION' });
    expect(logsResult.error?.details).toMatchObject({
      connectionSetup: expect.objectContaining({
        provider: 'cloudrun',
        project: 'invoiceperfect.com',
      }),
    });
    await client.close();
    await server.close();
  });

  it('every tool responds with the structured envelope on error paths', async () => {
    const { client, server } = await makeClient();
    // Representative spread across files: each must return the ok/error envelope, not a protocol error.
    const probes: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'hv_spec', args: { project: 'does-not-exist' } },
      { name: 'hv_plan', args: { project: 'does-not-exist' } },
      { name: 'hv_deploy', args: { project: 'does-not-exist' } },
      { name: 'hv_db_query', args: { project: 'does-not-exist', sql: 'SELECT 1' } },
      { name: 'hv_secrets', args: { project: 'does-not-exist', env: 'production' } },
      { name: 'hv_runs', args: { project: 'does-not-exist' } },
    ];
    for (const probe of probes) {
      const result = await client.callTool({ name: probe.name, arguments: probe.args });
      const body = parseToolEnvelope(result);
      expect(body.ok, `${probe.name} should return ok:false`).toBe(false);
      expect(body.error?.code, `${probe.name} should carry an error code`).toBeTruthy();
      expect(body.error?.message, `${probe.name} should carry an error message`).toBeTruthy();
      expect((result.content as Array<{ text: string }>)[0].text.trim().startsWith('{')).toBe(false);
    }
    await client.close();
    await server.close();
  });

  it('adds App Store Connect tools and guidance only when @hypervibe/plugin-appstoreconnect is installed', async () => {
    await registerAppStorePluginForTest();
    try {
      const { client, server } = await makeClient();
      try {
        const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
        expect(names).toEqual([...EXPECTED_TOOLS, 'hv_appstore_status', 'hv_appstore_submit'].sort());
        const guidance = await client.readResource({ uri: 'hypervibe://guidance' });
        const text = guidance.contents.map((item) => ('text' in item ? item.text : '')).join('\n');
        expect(text).toContain('@hypervibe/plugin-appstoreconnect');
        expect(text).toContain('hv_appstore_status');
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      unregisterAppStorePluginForTest();
    }

    const { client: cleanClient, server: cleanServer } = await makeClient();
    try {
      const cleanNames = (await cleanClient.listTools()).tools.map((tool) => tool.name).sort();
      expect(cleanNames).toEqual(EXPECTED_TOOLS);
    } finally {
      await cleanClient.close();
      await cleanServer.close();
    }
  });
});
