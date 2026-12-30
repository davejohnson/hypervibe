import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { ensurePrivateDirectory, getDataDir, hardenPrivateFile, PRIVATE_FILE_MODE } from '../adapters/storage/paths.js';
import { escapeHtml } from '../application/local-paste-page.js';
import { connectionSetupUrl } from '../domain/services/connection-guidance.js';
import { dnsZoneScopeForDomain } from '../domain/services/domain-scope.js';
import { primaryWorkspaceDirectory } from '../lib/workspace-context.js';
import { contextRows } from '../presentation/local-page-shell.js';
import { parseEnvFile } from '../utils/env-parser.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
import {
  getRegisteredPlugin,
  listPluginFailures,
  listPlugins,
  recordPluginLoadFailure,
  registerPlugin,
  unregisterPlugin,
} from './registry.js';
import { definePlugin, type HypervibePlugin, type HypervibePluginSdk } from './types.js';

const execFileAsync = promisify(execFile);

export const PLUGIN_SDK: HypervibePluginSdk = {
  z,
  definePlugin,
  escapeHtml,
  contextRows,
  dnsZoneScopeForDomain,
  connectionSetupUrl,
  redactSensitiveString,
  redactExactValues,
  primaryWorkspaceDirectory,
  parseEnvFile,
};

const pluginConfigEntrySchema = z.object({
  name: z.string().min(1),
  source: z.string().min(1),
  entry: z.string().min(1),
  managedNpm: z.boolean().optional(),
  installDir: z.string().min(1).optional(),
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

export function managedPluginInstallsDir(dataDir = getDataDir()): string {
  return path.join(managedPluginsDir(dataDir), 'installs');
}

function isInsideDirectory(candidate: string, parentDir: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedParent, resolvedCandidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Read `<dataDir>/plugins.json` after validating it is a regular private file (never following symlinks).
 */
export function readPluginConfig(dataDir = getDataDir()): PluginConfigFile {
  const filePath = pluginsConfigPath(dataDir);
  if (!hardenPrivateFile(filePath)) return { schema: 1, plugins: [] };
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  return pluginConfigFileSchema.parse(raw);
}

/**
 * Re-check plugins.json on disk to verify a configured plugin is still installed
 * and enabled. Fails closed if the config was removed, corrupted, or no longer
 * lists the plugin as enabled.
 */
export function isConfiguredPluginEnabled(name: string, dataDir = getDataDir()): boolean {
  try {
    const config = readPluginConfig(dataDir);
    return config.plugins.some((entry) => entry.name === name && entry.enabled);
  } catch {
    return false;
  }
}

/**
 * Atomically write `<dataDir>/plugins.json` using an O_EXCL private temp file and rename,
 * rejecting any existing symlink or non-regular file at the target path.
 */
export function writePluginConfig(config: PluginConfigFile, dataDir = getDataDir()): void {
  ensurePrivateDirectory(dataDir);
  const filePath = pluginsConfigPath(dataDir);
  // Reject an existing symlink or special file before replacing it.
  hardenPrivateFile(filePath);
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const tmpPath = path.join(dataDir, `.plugins.${process.pid}.${crypto.randomUUID()}.tmp`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, flags, PRIVATE_FILE_MODE);
    writeFileSync(fd, payload, 'utf8');
    closeSync(fd);
    fd = undefined;
    hardenPrivateFile(tmpPath);
    renameSync(tmpPath, filePath);
    hardenPrivateFile(filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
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

/**
 * Only explicit local path markers are treated as local filesystem paths so a
 * bare npm package name can never silently execute repository-controlled code.
 */
export function isLocalPathSpecifier(specifier: string): boolean {
  return specifier === '.'
    || specifier === '..'
    || specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith('.\\')
    || specifier.startsWith('..\\')
    || specifier.startsWith('/')
    || specifier === '~'
    || specifier.startsWith('~/')
    || /^[a-zA-Z]:[\\/]/.test(specifier);
}

const VALID_NPM_SPECIFIER = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-zA-Z0-9._^~-]+)?$/;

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
 * Invoke npm safely across POSIX and Windows without shell-interpolating user input.
 * The caller must validate `specifier` against VALID_NPM_SPECIFIER before invoking.
 */
export function npmInvocationForPlatform(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  npmExecPath: string | null = process.env.npm_execpath ?? null,
  nodeExecPath: string = process.execPath
): { command: string; args: string[] } {
  if (npmExecPath && existsSync(npmExecPath)) {
    return { command: nodeExecPath, args: [npmExecPath, ...args] };
  }
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', ...args] };
  }
  return { command: 'npm', args };
}

async function installNpmPackageIntoStage(stageDir: string, specifier: string): Promise<string> {
  ensurePrivateDirectory(stageDir);
  const pkgJson = path.join(stageDir, 'package.json');
  writeFileSync(pkgJson, JSON.stringify({ name: 'hypervibe-plugin-stage', private: true }, null, 2) + '\n', {
    mode: PRIVATE_FILE_MODE,
  });
  const invocation = npmInvocationForPlatform(['install', '--no-audit', '--no-fund', '--', specifier]);
  await execFileAsync(invocation.command, invocation.args, {
    cwd: stageDir,
    timeout: 120_000,
  });
  const pkgName = npmPackageNameFromSpecifier(specifier);
  const installedDir = path.join(stageDir, 'node_modules', ...pkgName.split('/'));
  return resolvePackageEntry(installedDir);
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSensitiveString(raw);
}

/**
 * Load all enabled plugins declared in `<dataDir>/plugins.json`.
 * Fast no-op when `plugins.json` does not exist.
 * Broken plugins record a redacted failure and log to stderr without crashing Hypervibe core.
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
    const message = safeErrorMessage(error);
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
      registerPlugin(plugin, { isEnabledOnDisk: () => isConfiguredPluginEnabled(plugin.name, dataDir) });
      loaded.push(plugin);
      alreadyLoaded.add(plugin.name);
    } catch (error) {
      const message = safeErrorMessage(error);
      const failure = { name: entry.name, source: entry.source, error: message };
      recordPluginLoadFailure(failure);
      failed.push(failure);
      process.stderr.write(`Hypervibe plugin warning: failed to load "${entry.name}": ${message}\n`);
    }
  }
  return { loaded, failed };
}

/**
 * Install a plugin from an explicit local path (`./...`, `/...`, `~/...`) or an npm package
 * specifier, validate its contract against all currently enabled plugins, and atomically
 * persist `<dataDir>/plugins.json`.
 *
 * Managed npm installations are staged in isolated per-install directories so a failed
 * upgrade never mutates or breaks a previously working installation.
 */
export async function installPlugin(
  specifier: string,
  options: { dataDir?: string; cwd?: string } = {}
): Promise<PluginConfigEntry & { plugin: HypervibePlugin }> {
  const trimmed = specifier.trim();
  if (!trimmed) throw new Error('Plugin specifier is required (npm package name or explicit local path).');
  const dataDir = options.dataDir ?? getDataDir();
  const cwd = options.cwd ?? process.cwd();

  // Load any already-configured enabled plugins first so conflicts with existing
  // installed plugins are rejected immediately during `plugin add`, not on next startup.
  await loadConfiguredPlugins({ dataDir });

  let entryPath: string;
  let source: string;
  let managedNpm = false;
  let stagedInstallDir: string | undefined;

  if (isLocalPathSpecifier(trimmed)) {
    const absPath = path.resolve(cwd, expandHome(trimmed));
    if (!existsSync(absPath)) {
      throw new Error(`Local plugin path "${absPath}" does not exist.`);
    }
    entryPath = absPath.endsWith('.js') || absPath.endsWith('.mjs')
      ? absPath
      : resolvePackageEntry(absPath);
    source = absPath;
  } else {
    if (!VALID_NPM_SPECIFIER.test(trimmed)) {
      throw new Error(
        'Invalid plugin specifier. Use an npm package name (for example "@hypervibe/plugin-testmail") or an explicit local path starting with "./", "../", "~/", or "/".'
      );
    }
    const installsRoot = managedPluginInstallsDir(dataDir);
    ensurePrivateDirectory(managedPluginsDir(dataDir));
    ensurePrivateDirectory(installsRoot);
    const safeName = npmPackageNameFromSpecifier(trimmed).replace(/[^a-zA-Z0-9._-]+/g, '_');
    stagedInstallDir = path.join(installsRoot, `${safeName}-${crypto.randomUUID()}`);
    try {
      entryPath = await installNpmPackageIntoStage(stagedInstallDir, trimmed);
    } catch (error) {
      rmSync(stagedInstallDir, { recursive: true, force: true });
      throw error;
    }
    source = `npm:${trimmed}`;
    managedNpm = true;
  }

  let plugin: HypervibePlugin;
  try {
    plugin = await importPluginModule(entryPath);
  } catch (error) {
    if (stagedInstallDir) rmSync(stagedInstallDir, { recursive: true, force: true });
    throw error;
  }

  const config = readPluginConfig(dataDir);
  const previousEntry = config.plugins.find((entry) => entry.name === plugin.name);
  const previousPlugin = getRegisteredPlugin(plugin.name);

  if (previousPlugin) unregisterPlugin(plugin.name);
  let committed = false;
  const diskEnabledCheck = () => !committed || isConfiguredPluginEnabled(plugin.name, dataDir);
  const restorePrevious = () => {
    // Only restore a previously loaded plugin if plugins.json on disk still has it enabled;
    // never resurrect a plugin removed out-of-band by another process (OWASP A01/A08).
    if (!previousPlugin || !previousEntry?.enabled) return;
    try {
      registerPlugin(previousPlugin, {
        isEnabledOnDisk: () => isConfiguredPluginEnabled(previousPlugin.name, dataDir),
      });
    } catch { /* best-effort restore */ }
  };
  try {
    registerPlugin(plugin, { isEnabledOnDisk: diskEnabledCheck });
  } catch (error) {
    restorePrevious();
    if (stagedInstallDir) rmSync(stagedInstallDir, { recursive: true, force: true });
    throw error;
  }

  const record: PluginConfigEntry = {
    name: plugin.name,
    source,
    entry: entryPath,
    ...(managedNpm ? { managedNpm: true } : {}),
    ...(stagedInstallDir ? { installDir: stagedInstallDir } : {}),
    enabled: true,
    installedAt: new Date().toISOString(),
  };
  const filtered = config.plugins.filter((entry) => entry.name !== plugin.name);
  try {
    writePluginConfig({ schema: 1, plugins: [...filtered, record] }, dataDir);
    committed = true;
  } catch (error) {
    unregisterPlugin(plugin.name);
    restorePrevious();
    if (stagedInstallDir) rmSync(stagedInstallDir, { recursive: true, force: true });
    throw error;
  }

  // Clean up superseded managed install directory only after the new config is persisted.
  if (
    previousEntry?.installDir
    && previousEntry.installDir !== stagedInstallDir
    && isInsideDirectory(previousEntry.installDir, managedPluginInstallsDir(dataDir))
  ) {
    try { rmSync(previousEntry.installDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }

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

  if (target.installDir && isInsideDirectory(target.installDir, managedPluginInstallsDir(dataDir))) {
    try { rmSync(target.installDir, { recursive: true, force: true }); } catch { /* best-effort */ }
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
        serviceExtensions: (plugin.serviceExtensions ?? []).map((e) => e.name),
        commands: (plugin.commands ?? []).map((c) => c.name),
        ...(plugin.iosIntegration ? { iosIntegration: plugin.iosIntegration.provider } : {}),
        ...(plugin.cloudflareIntegration ? { cloudflareIntegration: plugin.cloudflareIntegration.provider } : {}),
      } : {}),
      ...(error ? { error } : {}),
    };
  });
}
