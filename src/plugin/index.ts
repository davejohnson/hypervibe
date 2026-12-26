export {
  HYPERVIBE_PLUGIN_API_VERSION,
  definePlugin,
  type HypervibePlugin,
  type HypervibePluginExport,
  type HypervibePluginLogSource,
  type HypervibePluginProvider,
  type HypervibePluginSdk,
  type PluginConnectResult,
  type PluginConnectionStatus,
  type PluginConnectionSummary,
  type PluginDecryptedCredentials,
  type PluginEnvironmentInspection,
  type PluginLogSourceOutcome,
  type PluginProjectSummary,
  type PluginRuntimeContext,
} from './types.js';

export {
  getPluginConnectHandler,
  getPluginLogSource,
  getPluginLogSources,
  listPluginFailures,
  listPlugins,
  pluginGuidanceSection,
  registerPlugin,
  resetPlugins,
  unregisterPlugin,
} from './registry.js';

export {
  getPluginInventory,
  installPlugin,
  loadConfiguredPlugins,
  pluginsConfigPath,
  readPluginConfig,
  removePlugin,
  type PluginConfigEntry,
  type PluginConfigFile,
} from './loader.js';

export { createPluginRuntimeContext } from './runtime-context.js';
export { escapeHtml } from '../application/local-paste-page.js';
export { contextRows, type ConnectContext } from '../presentation/local-page-shell.js';
