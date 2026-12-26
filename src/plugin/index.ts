export {
  HYPERVIBE_PLUGIN_API_VERSION,
  definePlugin,
  type HypervibePlugin,
  type HypervibePluginExport,
  type HypervibePluginLogSource,
  type HypervibePluginProvider,
  type HypervibePluginSdk,
  type PluginConnectContext,
  type PluginConnectResult,
  type PluginConnectionGuidance,
  type PluginConnectionStatus,
  type PluginConnectionSummary,
  type PluginDecryptedCredentials,
  type PluginEnvironmentInspection,
  type PluginLogSourceOutcome,
  type PluginProjectSummary,
  type PluginReadContext,
  type PluginRuntimeContext,
} from './types.js';

export {
  BUILTIN_RESERVED_CONNECTION_PROVIDERS,
  getPluginConnectHandler,
  getPluginLogSource,
  getPluginLogSources,
  getRegisteredPlugin,
  listPluginFailures,
  listPlugins,
  pluginGuidanceSection,
  registerPlugin,
  resetPlugins,
  toSharedOptionalLogOption,
  unregisterPlugin,
} from './registry.js';

export {
  getPluginInventory,
  installPlugin,
  isLocalPathSpecifier,
  loadConfiguredPlugins,
  managedPluginInstallsDir,
  npmInvocationForPlatform,
  pluginsConfigPath,
  readPluginConfig,
  removePlugin,
  type PluginConfigEntry,
  type PluginConfigFile,
} from './loader.js';

export { createPluginConnectContext, createPluginReadContext } from './runtime-context.js';
export { escapeHtml } from '../application/local-paste-page.js';
export { contextRows, type ConnectContext } from '../presentation/local-page-shell.js';
