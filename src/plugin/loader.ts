import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { ensurePrivateDirectory, getDataDir, hardenPrivateFile } from '../adapters/storage/paths.js';
import { escapeHtml } from '../application/local-paste-page.js';
import { contextRows } from '../presentation/local-page-shell.js';
import {
  listPluginFailures,
  listPlugins,
  recordPluginLoadFailure,
  registerPlugin,
  unregisterPlugin,
} from './registry.js';
import { definePlugin, type HypervibePlugin, type HypervibePluginSdk } from './types.js';

const PLUGIN_SDK: HypervibePluginSdk = {
  z,
  definePlugin,
  escapeHtml,
  contextRows,
};

const execFileAsync = promisify(execFile);

const pluginConfigEntrySchema = z.object({
  name: z.string().min(1),
  source: z.string().min(1),
  entry: z.string().min(1),
  managedNpm: z.boolean().optional(),
  enabled: z.boolean().default(true),
  installedAt: z.string().min(1),
});

const pluginConfigFileSchema = z.object({
  schema: z.literal(1),
  plugins: z.array(pluginConfigEntrySchema),
});

export type PluginConfigEntry = z.infer<typeof pluginConfigEntrySchema>;
export type PluginConfigFile = z.infer<typeof pluginConfigFileSchema>;

export function pluginsConfigPath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'plugins.json');
}

export function managedPluginsDir(dataDir = getDataDir()): string {
  return path.join(dataDir, 'plugins');
}

export function readPluginConfig(dataDir = getDataDir()): PluginConfigFile {
  const filePath = pluginsConfigPath(dataDir);
  if (!existsSync(filePath)) return { schema: 1, plugins: [] };
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  return pluginConfigFileSchema.parse(raw);
}

export function writePluginConfig(config: PluginConfigFile, dataDir = getDataDir()): void {
  ensurePrivateDirectory(dataDir);
  const filePath = pluginsConfigPath(dataDir);
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  hardenPrivateFile(filePath);
}

function resolvePackageEntry(pkgDir: string): string {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`No package.json found in plugin directory "${pkgDir}".`);
  }
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    main?: string;
    exports?: string | { '.'?: string | { import?: string; default?: string } };
  };
  let relativeEntry: string | undefined;
  if (typeof pkg.exports === 'string') {
    relativeEntry = pkg.exports;
  } else if (pkg.exports && typeof pkg.exports === 'object') {
    const rootExport = pkg.exports['.'];
    if (typeof rootExport === 'string') relativeEntry = rootExport;
    else if (rootExport && typeof rootExport === 'object') {
      relativeEntry = rootExport.import ?? rootExport.default;
    }
  }
  relativeEntry ??= pkg.main;
  if (!relativeEntry) {
    throw new Error(`Plugin package "${pkgDir}" must declare "exports" or "main" in package.json.`);
  }
  const resolved = path.resolve(pkgDir, relativeEntry);
  if (!existsSync(resolved)) {
    throw new Error(`Plugin entry file "${resolved}" does not exist. Build the plugin first if installing from source.`);
  }
  return resolved;
}

async function importPluginModule(entryPath: string): Promise<HypervibePlugin> {
  const url = pathToFileURL(entryPath).href;
  const mod = (await import(url)) as { default?: unknown; plugin?: unknown };
  const exported = mod.default ?? mod.plugin;
  const candidate = typeof exported === 'function'
    ? (exported as (sdk: HypervibePluginSdk) => unknown)(PLUGIN_SDK)
    : exported;
  if (!candidate || typeof candidate !== 'object') {
    throw new Error(`Plugin module "${entryPath}" must default-export a HypervibePlugin object or factory function (or named export "plugin").`);
  }
  return candidate as HypervibePlugin;
}

function expandHome(specifier: string): string {
  if (specifier === '~') return homedir();
  if (specifier.startsWith('~/')) return path.join(homedir(), specifier.slice(2));
  return specifier;
}

function isLocalPathSpecifier(specifier: string): boolean {
  return specifier.startsWith('.')
    || specifier.startsWith('/')
    || specifier === '~'
    || specifier.startsWith('~/')
    || existsSync(path.resolve(specifier));
}

function npmPackageNameFromSpecifier(specifier: string): string {
  if (specifier.startsWith('@')) {
    const slash = specifier.indexOf('/');
    if (slash === -1) return specifier;
    const atAfterScope = specifier.indexOf('@', slash + 1);
    return atAfterScope === -1 ? specifier : specifier.slice(0, atAfterScope);
  }
  const at = specifier.indexOf('@');
  return at === -1 ? specifier : specifier.slice(0, at);
}

/**
 * Load all enabled plugins declared in `<dataDir>/plugins.json`.
 * Fast zero-IO no-op when `plugins.json` does not exist.
 * Broken plugins record a failure and log to stderr without crashing Hypervibe core.
 */
export async function loadConfiguredPlugins(options: { dataDir?: string } = {}): Promise<{
  loaded: HypervibePlugin[];
  failed: Array<{ name: string; source: string; error: string }>;
}> {
  const dataDir = options.dataDir ?? getDataDir();
  const filePath = pluginsConfigPath(dataDir);
  if (!existsSync(filePath)) return { loaded: [], failed: [] };

  let config: PluginConfigFile;
  try {
    config = readPluginConfig(dataDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = { name: 'plugins.json', source: filePath, error: `Invalid plugins.json: ${message}` };
    recordPluginLoadFailure(failure);
    process.stderr.write(`Hypervibe plugin warning: ${failure.error}\n`);
    return { loaded: [], failed: [failure] };
  }

  const alreadyLoaded = new Set(listPlugins().map((plugin) => plugin.name));
  const loaded: HypervibePlugin[] = [];
  const failed: Array<{ name: string; source: string; error: string }> = [];

  for (const entry of config.plugins) {
    if (!entry.enabled || alreadyLoaded.has(entry.name)) continue;
    try {
      const plugin = await importPluginModule(entry.entry);
      registerPlugin(plugin);
      loaded.push(plugin);
      alreadyLoaded.add(plugin.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = { name: entry.name, source: entry.source, error: message };
      recordPluginLoadFailure(failure);
      failed.push(failure);
      process.stderr.write(`Hypervibe plugin warning: failed to load "${entry.name}": ${message}\n`);
    }
  }
  return { loaded, failed };
}

/**
 * Install a plugin from a local directory (or entry file) or an npm package specifier,
 * validate its HypervibePlugin contract, and record it in `<dataDir>/plugins.json`.
 */
export async function installPlugin(
  specifier: string,
  options: { dataDir?: string; cwd?: string } = {}
): Promise<PluginConfigEntry & { plugin: HypervibePlugin }> {
  const trimmed = specifier.trim();
  if (!trimmed) throw new Error('Plugin specifier is required (npm package name or local path).');
  const dataDir = options.dataDir ?? getDataDir();
  const cwd = options.cwd ?? process.cwd();

  let entryPath: string;
  let source: string;
  let managedNpm = false;

  if (isLocalPathSpecifier(trimmed) || existsSync(path.resolve(cwd, trimmed))) {
    const absPath = path.resolve(cwd, expandHome(trimmed));
    if (!existsSync(absPath)) {
      throw new Error(`Local plugin path "${absPath}" does not exist.`);
    }
    entryPath = absPath.endsWith('.js') || absPath.endsWith('.mjs')
      ? absPath
      : resolvePackageEntry(absPath);
    source = absPath;
  } else {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-zA-Z0-9._^~-]+)?$/.test(trimmed)) {
      throw new Error(`Invalid npm plugin specifier "${trimmed}".`);
    }
    const prefixDir = managedPluginsDir(dataDir);
    ensurePrivateDirectory(prefixDir);
    const pkgJson = path.join(prefixDir, 'package.json');
    if (!existsSync(pkgJson)) {
      writeFileSync(pkgJson, JSON.stringify({ name: 'hypervibe-plugins', private: true }, null, 2) + '\n', { mode: 0o600 });
    }
    await execFileAsync('npm', ['install', '--prefix', prefixDir, '--no-audit', '--no-fund', trimmed], {
      timeout: 120_000,
    });
    const pkgName = npmPackageNameFromSpecifier(trimmed);
    const installedDir = path.join(prefixDir, 'node_modules', ...pkgName.split('/'));
    entryPath = resolvePackageEntry(installedDir);
    source = `npm:${trimmed}`;
    managedNpm = true;
  }

  const plugin = await importPluginModule(entryPath);
  const config = readPluginConfig(dataDir);
  const alreadyRegistered = listPlugins().some((entry) => entry.name === plugin.name);
  if (alreadyRegistered) unregisterPlugin(plugin.name);
  registerPlugin(plugin);

  const record: PluginConfigEntry = {
    name: plugin.name,
    source,
    entry: entryPath,
    ...(managedNpm ? { managedNpm: true } : {}),
    enabled: true,
    installedAt: new Date().toISOString(),
  };
  const filtered = config.plugins.filter((entry) => entry.name !== plugin.name);
  writePluginConfig({ schema: 1, plugins: [...filtered, record] }, dataDir);
  return { ...record, plugin };
}

export async function removePlugin(
  name: string,
  options: { dataDir?: string } = {}
): Promise<{ removed: boolean; entry?: PluginConfigEntry }> {
  const dataDir = options.dataDir ?? getDataDir();
  const config = readPluginConfig(dataDir);
  const target = config.plugins.find((entry) => entry.name === name);
  if (!target) return { removed: false };

  unregisterPlugin(target.name);
  writePluginConfig({
    schema: 1,
    plugins: config.plugins.filter((entry) => entry.name !== name),
  }, dataDir);

  if (target.managedNpm) {
    const prefixDir = managedPluginsDir(dataDir);
    try {
      const pkgName = npmPackageNameFromSpecifier(target.source.replace(/^npm:/, ''));
      await execFileAsync('npm', ['uninstall', '--prefix', prefixDir, '--no-audit', '--no-fund', pkgName], {
        timeout: 60_000,
      });
    } catch {
      // Removal from plugins.json already stops Hypervibe from loading the plugin.
    }
  }
  return { removed: true, entry: target };
}

export function getPluginInventory(dataDir = getDataDir()) {
  const config = readPluginConfig(dataDir);
  const loaded = new Map(listPlugins().map((plugin) => [plugin.name, plugin]));
  const failures = new Map(listPluginFailures().map((failure) => [failure.name, failure.error]));
  return config.plugins.map((entry) => {
    const plugin = loaded.get(entry.name);
    const error = failures.get(entry.name);
    return {
      name: entry.name,
      source: entry.source,
      enabled: entry.enabled,
      loaded: Boolean(plugin),
      ...(plugin ? {
        version: plugin.version,
        description: plugin.description,
        providers: (plugin.providers ?? []).map((p) => p.name),
        logSources: (plugin.logSources ?? []).map((s) => s.name),
      } : {}),
      ...(error ? { error } : {}),
    };
  });
}
