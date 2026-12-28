import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  createPluginConnectContext,
  createPluginReadContext,
  definePlugin,
  installPlugin,
  isLocalPathSpecifier,
  listPluginFailures,
  listPlugins,
  loadConfiguredPlugins,
  npmInvocationForPlatform,
  pluginGuidanceSection,
  pluginsConfigPath,
  readPluginConfig,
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

  it('enforces provider scoping on PluginReadContext and PluginConnectContext', async () => {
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

    const readCtx = createPluginReadContext(ctx, new Set(['dummy-provider']));
    const connectCtx = createPluginConnectContext(ctx, 'test-dummy-plugin', new Set(['dummy-provider']));

    // Read context must not expose credential mutation or paste-page APIs
    expect('saveVerifiedConnection' in readCtx).toBe(false);
    expect('servePastePage' in readCtx).toBe(false);

    // Allowed: own declared provider
    const listed = readCtx.listConnections();
    expect(listed.map((c) => c.provider)).toEqual(['dummy-provider']);
    expect(readCtx.decryptConnection(listed[0]!)).toEqual({
      kind: 'ok',
      credentials: { apiKey: 'dummy-secret' },
    });

    // Blocked: accessing undeclared core provider directly
    expect(() => readCtx.listConnections('sendgrid')).toThrow('undeclared provider');
    expect(() => readCtx.decryptConnection({
      id: sendgridConn.id,
      provider: 'sendgrid',
      scope: 'example/app',
      status: 'pending',
    })).toThrow('undeclared provider');
    await expect(connectCtx.saveVerifiedConnection({
      provider: 'sendgrid',
      credentials: { apiKey: 'hijack' },
    })).rejects.toThrow('undeclared provider');
    expect(() => readCtx.connectionSetupOptions('sendgrid')).toThrow('undeclared provider');

    // Blocked: spoofing another provider's connection ID under the plugin's own provider name
    expect(readCtx.decryptConnection({
      id: sendgridConn.id,
      provider: 'dummy-provider',
      scope: 'ns1',
      status: 'pending',
    })).toEqual({ kind: 'unreadable' });

    // Sanity check own connection still decrypts cleanly
    expect(readCtx.decryptConnection({
      id: pluginConn.id,
      provider: 'dummy-provider',
      scope: 'ns1',
      status: 'pending',
    })).toEqual({ kind: 'ok', credentials: { apiKey: 'dummy-secret' } });
  });

  it('rejects invalid apiVersion, reserved connection names, unsafe env keys, bad schemas, and collisions', () => {
    expect(() => registerPlugin({ ...makeDummyPlugin(), apiVersion: 99 as never })).toThrow('Unsupported plugin apiVersion');

    // Built-in provider, secret manager, and connect-only reserved names
    for (const reserved of ['sendgrid', 'aws-secrets', 'stripe-projects', 'openai', 'anthropic']) {
      expect(() => registerPlugin(makeDummyPlugin({
        name: `collide-${reserved}`,
        providers: [{ ...makeDummyPlugin().providers![0]!, name: reserved }],
      }))).toThrow('conflicts with an existing or reserved provider');
    }

    // Unsafe management credential env key (missing HYPERVIBE_ prefix)
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'unsafe-env-plugin',
      providers: [{
        ...makeDummyPlugin().providers![0]!,
        roles: [{
          issuer: 'Dummy',
          sourceVariable: 'SAMPLE_ADMIN_API_KEY',
          credentialKey: 'apiKey',
          destinationRole: 'provider-management',
          description: 'Unsafe management key',
          permissions: ['read'],
          creationUrl: 'https://example.test/keys',
        }],
      }],
    }))).toThrow('HYPERVIBE_');

    // Built-in hv_logs source & option collisions
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'collide-source',
      providers: [],
      logSources: [{ name: 'sendgrid', description: 'dup', read: async () => ({ success: true, data: {} }) }],
    }))).toThrow('conflicts with an existing hv_logs source');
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

    // Schemas that break MCP JSON Schema discovery (z.date() or non-Zod values)
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'bad-date-schema',
      providers: [],
      logSources: [{
        name: 'date-source',
        description: 'date opt',
        options: { when: z.date().optional() },
        read: async () => ({ success: true, data: {} }),
      }],
    }))).toThrow('MCP JSON Schema');
    expect(() => registerPlugin(makeDummyPlugin({
      name: 'non-zod-schema',
      providers: [],
      logSources: [{
        name: 'nonzod-source',
        description: 'bad opt',
        options: { topic: 'string' as never },
        read: async () => ({ success: true, data: {} }),
      }],
    }))).toThrow('Zod schema');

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

  it('isolates required/defaulted plugin log options from unrelated hv_logs sources and gives log readers a read-only context', async () => {
    let receivedCtx: unknown;
    let receivedOptions: unknown;
    registerPlugin(makeDummyPlugin({
      name: 'strict-log-plugin',
      providers: [],
      logSources: [{
        name: 'strict-logs',
        description: 'requires channel and defaults level',
        options: {
          channel: z.string().min(1),
          level: z.string().default('info'),
        },
        read: async (ctx, input) => {
          receivedCtx = ctx;
          receivedOptions = input.options;
          return { success: true, data: { ok: true } };
        },
      }],
    }));

    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);

    // Unrelated built-in source must NOT fail because of plugin required/defaulted options
    const serviceRes = await registry.execute('hv_logs', { source: 'service' });
    expect(serviceRes.error?.message ?? '').not.toContain('channel');
    expect(serviceRes.error?.message ?? '').not.toContain('level');

    // Selected plugin source enforces required option and applies defaults
    const missingRequired = await registry.execute('hv_logs', { source: 'strict-logs' });
    expect(missingRequired.ok).toBe(false);
    expect(missingRequired.error?.code).toBe('VALIDATION');

    const okRes = await registry.execute('hv_logs', { source: 'strict-logs', channel: 'alerts' });
    expect(okRes.ok).toBe(true);
    expect(receivedOptions).toEqual({ channel: 'alerts', level: 'info' });
    expect(receivedCtx && typeof receivedCtx === 'object' && 'saveVerifiedConnection' in receivedCtx).toBe(false);
    expect(receivedCtx && typeof receivedCtx === 'object' && 'servePastePage' in receivedCtx).toBe(false);
  });

  it('requires explicit local path markers, rejects symlinked plugins.json, redacts CLI errors, and handles Windows npm launch', async () => {
    // Explicit local path rules: bare npm name must never resolve to a local directory in cwd
    const sneakyDir = path.join(tempDir, 'sneaky-pkg');
    mkdirSync(sneakyDir, { recursive: true });
    expect(isLocalPathSpecifier('sneaky-pkg')).toBe(false);
    expect(isLocalPathSpecifier('@hypervibe/plugin-testmail')).toBe(false);
    expect(isLocalPathSpecifier('./plugins/testmail')).toBe(true);
    expect(isLocalPathSpecifier('../plugins/testmail')).toBe(true);
    expect(isLocalPathSpecifier('/abs/plugin')).toBe(true);
    expect(isLocalPathSpecifier('~/my-plugin')).toBe(true);
    expect(isLocalPathSpecifier('C:\\plugins\\demo')).toBe(true);

    // Windows npm invocation uses cmd.exe /d /s /c npm.cmd when npm_execpath is unset
    expect(npmInvocationForPlatform(['install', '--', '@hypervibe/plugin-testmail'], 'win32', null)).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'npm.cmd', 'install', '--', '@hypervibe/plugin-testmail'],
    });
    expect(npmInvocationForPlatform(['install', '--', '@hypervibe/plugin-testmail'], 'linux', null)).toEqual({
      command: 'npm',
      args: ['install', '--', '@hypervibe/plugin-testmail'],
    });

    // Symlinked plugins.json is refused on read and write
    const outsideTarget = path.join(tempDir, 'outside.json');
    writeFileSync(outsideTarget, '{"schema":1,"plugins":[]}');
    symlinkSync(outsideTarget, pluginsConfigPath(tempDir));
    expect(() => readPluginConfig(tempDir)).toThrow('symbolic link');
    rmSync(pluginsConfigPath(tempDir));

    // CLI redacts credentials in rejected specifiers/errors
    const badIo = makeMemoryIo();
    const badCode = await runCli(['plugin', 'add', 'https://user:super-secret-pass@evil.example/pkg', '--json'], { io: badIo.io });
    expect(badCode).toBe(1);
    expect(badIo.out()).not.toContain('super-secret-pass');
  });

  it('detects conflicts against already-installed plugins in a fresh CLI process before writing plugins.json', async () => {
    const p1 = path.join(tempDir, 'p1.mjs');
    const p2 = path.join(tempDir, 'p2.mjs');
    writeFileSync(p1, `export default ({ z, definePlugin }) => definePlugin({
      apiVersion: 1, name: 'plugin-one', version: '1.0.0', description: 'First',
      logSources: [{ name: 'shared-src', description: 'one', read: async () => ({ success: true, data: {} }) }],
    });\n`);
    writeFileSync(p2, `export default ({ z, definePlugin }) => definePlugin({
      apiVersion: 1, name: 'plugin-two', version: '1.0.0', description: 'Second',
      logSources: [{ name: 'shared-src', description: 'two', read: async () => ({ success: true, data: {} }) }],
    });\n`);

    await installPlugin(p1, { dataDir: tempDir });
    // Simulate a fresh CLI process where in-memory registry starts empty
    resetPlugins();
    await expect(installPlugin(p2, { dataDir: tempDir })).rejects.toThrow('conflicts with an existing hv_logs source');
    expect(readPluginConfig(tempDir).plugins.map((p) => p.name)).toEqual(['plugin-one']);
  });

  it('fails soft on broken plugins in plugins.json without blocking valid plugins', async () => {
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

    const listIo = makeMemoryIo();
    const listCode = await runCli(['plugin', 'list', '--json'], { io: listIo.io });
    expect(listCode).toBe(0);
    const listParsed = JSON.parse(listIo.out()) as { ok: boolean; plugins: Array<{ name: string; loaded: boolean }> };
    expect(listParsed.plugins).toMatchObject([
      { name: '@hypervibe/plugin-testmail', loaded: true, providers: ['testmail'], logSources: ['test-inbox'] },
    ]);

    const removeIo = makeMemoryIo();
    const removeCode = await runCli(['plugin', 'remove', '@hypervibe/plugin-testmail', '--json'], { io: removeIo.io });
    expect(removeCode).toBe(0);
    expect(providerRegistry.has('testmail')).toBe(false);

    const installed = await installPlugin(pluginDir, { dataDir: tempDir });
    expect(installed.name).toBe('@hypervibe/plugin-testmail');
    expect(await removePlugin('@hypervibe/plugin-testmail', { dataDir: tempDir })).toMatchObject({ removed: true });
  });
});
