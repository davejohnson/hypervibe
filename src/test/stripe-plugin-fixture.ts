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

export interface StripePluginModule {
  StripeAdapter: {
    new (options?: { redactExactValues?: HypervibePluginSdk['redactExactValues'] }): any;
    prototype: Record<string, any>;
  };
  StripeApiError: new (message: string, status: number, kind?: string) => Error & { status: number; kind: string };
  StripeProjectsAdapter: {
    new (options?: any): any;
    prototype: Record<string, any>;
  };
  createStripeCredentialsSchema: (z: HypervibePluginSdk['z']) => any;
  createStripeProjectsCredentialsSchema: (z: HypervibePluginSdk['z']) => any;
  findStripeProjectRoot: (startDirectory: string) => string;
  stripeApiKeyMode: (key: string) => 'sandbox' | 'live' | null;
  createStripePlugin: (sdk: HypervibePluginSdk) => HypervibePlugin;
}

const DIST_ENTRY = pathToFileURL(
  path.resolve(process.cwd(), 'plugins/stripe/dist/index.js')
).href;

let cachedModule: StripePluginModule | undefined;

export async function loadStripePluginModule(): Promise<StripePluginModule> {
  if (!cachedModule) {
    cachedModule = await import(/* @vite-ignore */ DIST_ENTRY) as StripePluginModule;
  }
  return cachedModule;
}

export async function registerStripePluginForTest(): Promise<StripePluginModule> {
  const mod = await loadStripePluginModule();
  if (!getRegisteredPlugin('@hypervibe/plugin-stripe')) {
    registerPlugin(mod.createStripePlugin(PLUGIN_SDK));
  }
  return mod;
}

export function unregisterStripePluginForTest(): void {
  unregisterPlugin('@hypervibe/plugin-stripe');
}
