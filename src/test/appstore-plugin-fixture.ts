import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getRegisteredPlugin,
  PLUGIN_SDK,
  registerPlugin,
  unregisterPlugin,
  type HypervibePlugin,
  type HypervibePluginSdk,
} from '../plugin/index.js';

export interface AppStorePluginModule {
  AppStoreConnectAdapter: {
    new (): {
      connect(credentials: { keyId: string; issuerId: string; privateKey: string }): void;
      listBetaTesters(options?: { appId?: string; groupId?: string; limit?: number; complete?: boolean }): Promise<Array<{ id: string; email?: string }>>;
      getOrCreateBetaTester(input: { email: string; firstName?: string; lastName?: string; appIds?: string[]; groupIds?: string[] }): Promise<{ tester: { id: string; email?: string }; created: boolean }>;
      [method: string]: any;
    };
    prototype: {
      listBetaTesters(options?: { appId?: string; groupId?: string; limit?: number; complete?: boolean }): Promise<Array<{ id: string; email?: string }>>;
      getOrCreateBetaTester(input: { email: string; firstName?: string; lastName?: string; appIds?: string[]; groupIds?: string[] }): Promise<{ tester: { id: string; email?: string }; created: boolean }>;
      [method: string]: any;
    };
  };
  createAppStoreConnectPlugin: (sdk: HypervibePluginSdk) => HypervibePlugin;
  isIosAction: (action: any) => boolean;
}

const DIST_ENTRY = pathToFileURL(
  path.resolve(process.cwd(), 'plugins/appstoreconnect/dist/index.js')
).href;

let cachedModule: AppStorePluginModule | undefined;

export async function loadAppStorePluginModule(): Promise<AppStorePluginModule> {
  if (!cachedModule) {
    cachedModule = await import(/* @vite-ignore */ DIST_ENTRY) as AppStorePluginModule;
  }
  return cachedModule;
}

export async function registerAppStorePluginForTest(): Promise<AppStorePluginModule> {
  const mod = await loadAppStorePluginModule();
  if (!getRegisteredPlugin('@hypervibe/plugin-appstoreconnect')) {
    registerPlugin(mod.createAppStoreConnectPlugin(PLUGIN_SDK));
  }
  return mod;
}

export function unregisterAppStorePluginForTest(): void {
  unregisterPlugin('@hypervibe/plugin-appstoreconnect');
}
