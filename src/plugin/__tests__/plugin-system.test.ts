import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { runCli } from '../../interfaces/cli/run.js';
import type { CliIo } from '../../interfaces/cli/io.js';
import { HYPERVIBE_SERVER_INSTRUCTIONS } from '../../server.js';
import {
  createPluginRuntimeContext,
  definePlugin,
  installPlugin,
  listPluginFailures,
  listPlugins,
  loadConfiguredPlugins,
  pluginGuidanceSection,
  pluginsConfigPath,
  registerPlugin,
  removePlugin,
  resetPlugins,
  unregisterPlugin,
  type HypervibePlugin,
} from '../index.js';

let tempDir: string;

function makeMemoryIo(): { io: CliIo; out: () => string; err: () => string } {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdinIsTTY: false,
      writeOut: (chunk) => { stdout += chunk; },
      writeErr: (chunk) => { stderr += chunk; },
      readStdin: async () => '',
      confirm: async () => false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function makeDummyPlugin(overrides: Partial<HypervibePlugin> = {}): HypervibePlugin {
  return definePlugin({
    apiVersion: 1,
    name: 'test-dummy-plugin',
    version: '1.0.0',
    description: 'Dummy plugin for contract tests.',
    providers: [
      {
        name: 'dummy-provider',
        displayName: 'Dummy Provider',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string().min(1) }),
        defaultScalarKey: 'apiKey',
        factory: () => ({ verify: async () => ({ success: true }) }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Dummy Provider',
          tokenType: 'Dummy API key',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="dummy-provider" credentialsRef="env:DUMMY_KEY"',
        },
      },
    ],
    logSources: [
      {
        name: 'dummy-events',
        description: 'dummy plugin log events',
        options: {
          dummyFilter: z.string().optional(),
        },
        read: async () => ({ success: true, data: { events: [] } }),
      },
    ],
    skill: 'Use dummy-events to inspect dummy logs.',
    ...overrides,
  });
}

beforeEach(() => {
  resetPlugins();
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-plugin-test-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
});

afterEach(() => {
  resetPlugins();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('Hypervibe plugin system', () => {
  it('keeps core lean when no plugins are installed', async () => {
    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);

    expect(providerRegistry.has('testmail')).toBe(false);
    expect(pluginGuidanceSection()).toBeUndefined();
    expect(HYPERVIBE_SERVER_INSTRUCTIONS).not.toContain('testmail');

    const logsRes = await registry.execute('hv_logs', { source: 'test-inbox' });
    expect(logsRes.ok).toBe(false);
    expect(logsRes.error?.code).toBe('VALIDATION');
  });

  it('enforces strict credential isolation in PluginRuntimeContext', async () => {
    const ctx = createCommandContext();
    const sendgridConn = ctx.repos.connections.create({
      provider: 'sendgrid',
      scope: 'example/app',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'sg-top-secret' }),
    });
    const pluginConn = ctx.repos.connections.create({
      provider: 'dummy-provider',
      scope: 'ns1',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'dummy-secret' }),
    });

    const pluginCtx = createPluginRuntimeContext(ctx, new Set(['dummy-provider']));

    // Allowed: own declared provider
    const listed = pluginCtx.listConnections();
    expect(listed.map((c) => c.provider)).toEqual(['dummy-provider']);
    expect(pluginCtx.decryptConnection(listed[0]!)).toEqual({
      kind: 'ok',
      credentials: { apiKey: 'dummy-secret' },
    });

    // Blocked: accessing undeclared core provider directly
    expect(() => pluginCtx.listConnections('sendgrid')).toThrow('undeclared provider');
    expect(() => pluginCtx.decryptConnection({
      id: sendgridConn.id,
      provider: 'sendgrid',
      scope: 'example/app',
      status: 'pending',
    })).toThrow('undeclared provider');
    await expect(pluginCtx.saveVerifiedConnection({
      provider: 'sendgrid',
      credentials: { apiKey: 'hijack' },
    })).rejects.toThrow('undeclared provider');
    expect(() => pluginCtx.connectionSetupOptions('sendgrid')).toThrow('undeclared provider');

    // Blocked: spoofing another provider's connection ID under the plugin's own provider name
    expect(pluginCtx.decryptConnection({
      id: sendgridConn.id,
      provider: 'dummy-provider',
      scope: 'ns1',
      status: 'pending',
    })).toEqual({ kind: 'unreadable' });

    // Sanity check own connection still decrypts cleanly
    expect(pluginCtx.decryptConnection({
      id: pluginConn.id,
      provider: 'dummy-provider',
      scope: 'ns1',
      status: 'pending',
    })).toEqual({ kind: 'ok', credentials: { apiKey: 'dummy-secret' } });
  });

  it('rejects invalid apiVersion, duplicate names, and built-in/plugin collisions without partial state', () => {
    expect(() => registerPlugin({ ...makeDummyPlugin(), apiVersion: 2 as never })).toThrow('Unsupported plugin apiVersion');

    // Built-in provider collision
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'collide-provider',
      providers: [{ ...makeDummyPlugin().providers![0]!, name: 'sendgrid' }],
    }))).toThrow('conflicts with an existing provider');

    // Built-in hv_logs source collision
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'collide-source',
      providers: [],
      logSources: [{ name: 'sendgrid', description: 'dup', read: async () => ({ success: true, data: {} }) }],
    }))).toThrow('conflicts with an existing hv_logs source');

    // Built-in hv_logs option collision
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'collide-option',
      providers: [],
      logSources: [{
        name: 'custom-source',
        description: 'bad opt',
        options: { recipient: z.string().optional() },
        read: async () => ({ success: true, data: {} }),
      }],
    }))).toThrow('conflicts with an existing hv_logs option');

    // Valid registration + cross-plugin option collision + clean unregister
    registerPlugin(makeDummyPlugin());
    expect(providerRegistry.has('dummy-provider')).toBe(true);
    expect(pluginGuidanceSection()).toContain('test-dummy-plugin');
    expect(() => registerPlugin(makeDummyPlugin())).toThrow('already registered');
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'other-plugin',
      providers: [],
      logSources: [{
        name: 'other-source',
        description: 'dup opt',
        options: { dummyFilter: z.string().optional() },
        read: async () => ({ success: true, data: {} }),
      }],
    }))).toThrow('conflicts with an existing hv_logs option');

    expect(unregisterPlugin('test-dummy-plugin')).toBe(true);
    expect(providerRegistry.has('dummy-provider')).toBe(false);
    expect(pluginGuidanceSection()).toBeUndefined();
  });

  it('fails soft on broken plugins in plugins.json without blocking valid plugins', async () => {
    // No plugins.json -> clean no-op
    expect(await loadConfiguredPlugins({ dataDir: tempDir })).toEqual({ loaded: [], failed: [] });

    const validPath = path.join(tempDir, 'good-plugin.mjs');
    writeFileSync(validPath, `export default ({ definePlugin }) => definePlugin({
      apiVersion: 1,
      name: 'good-local-plugin',
      version: '0.1.0',
      description: 'Valid local plugin',
      skill: 'Good plugin guidance.'
    });\n`);

    writeFileSync(pluginsConfigPath(tempDir), JSON.stringify({
      schema: 1,
      plugins: [
        { name: 'broken-plugin', source: '/does/not/exist', entry: '/does/not/exist.js', enabled: true, installedAt: new Date().toISOString() },
        { name: 'good-local-plugin', source: validPath, entry: validPath, enabled: true, installedAt: new Date().toISOString() },
      ],
    }, null, 2));

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = await loadConfiguredPlugins({ dataDir: tempDir });
    stderrSpy.mockRestore();

    expect(result.loaded.map((p) => p.name)).toEqual(['good-local-plugin']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.name).toBe('broken-plugin');
    expect(listPluginFailures()).toHaveLength(1);
    expect(listPlugins().map((p) => p.name)).toEqual(['good-local-plugin']);
    expect(pluginGuidanceSection()).toContain('Good plugin guidance.');
  });

  it('installs, lists, loads, and removes @hypervibe/plugin-testmail through the CLI', async () => {
    const pluginDir = path.resolve(process.cwd(), 'plugins/testmail');

    // Install via CLI
    const addIo = makeMemoryIo();
    const addCode = await runCli(['plugin', 'add', pluginDir, '--json'], { io: addIo.io });
    expect(addCode).toBe(0);
    const addParsed = JSON.parse(addIo.out()) as { ok: boolean; plugin: { name: string; providers: string[]; logSources: string[] } };
    expect(addParsed).toMatchObject({
      ok: true,
      plugin: {
        name: '@hypervibe/plugin-testmail',
        providers: ['testmail'],
        logSources: ['test-inbox'],
      },
    });
    expect(providerRegistry.has('testmail')).toBe(true);

    // Simulate a fresh process startup loading from plugins.json
    resetPlugins();
    expect(providerRegistry.has('testmail')).toBe(false);
    const loaded = await loadConfiguredPlugins({ dataDir: tempDir });
    expect(loaded.loaded.map((p) => p.name)).toEqual(['@hypervibe/plugin-testmail']);
    expect(providerRegistry.has('testmail')).toBe(true);

    // List via CLI
    const listIo = makeMemoryIo();
    const listCode = await runCli(['plugin', 'list', '--json'], { io: listIo.io });
    expect(listCode).toBe(0);
    const listParsed = JSON.parse(listIo.out()) as { ok: boolean; plugins: Array<{ name: string; loaded: boolean }> };
    expect(listParsed.plugins).toMatchObject([
      { name: '@hypervibe/plugin-testmail', loaded: true, providers: ['testmail'], logSources: ['test-inbox'] },
    ]);

    // Remove via CLI
    const removeIo = makeMemoryIo();
    const removeCode = await runCli(['plugin', 'remove', '@hypervibe/plugin-testmail', '--json'], { io: removeIo.io });
    expect(removeCode).toBe(0);
    expect(providerRegistry.has('testmail')).toBe(false);

    // Also verify programmatic installPlugin/removePlugin round-trip
    const installed = await installPlugin(pluginDir, { dataDir: tempDir });
    expect(installed.name).toBe('@hypervibe/plugin-testmail');
    expect(await removePlugin('@hypervibe/plugin-testmail', { dataDir: tempDir })).toMatchObject({ removed: true });
  });
});
