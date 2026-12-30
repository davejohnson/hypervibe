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

export interface CloudflarePluginModule {
  CloudflareAdapter: {
    new (): any;
    prototype: Record<string, any>;
  };
  CloudflareApiError: new (message: string, status?: number, providerCodes?: number[], retryAfterSeconds?: number) => Error & {
    status?: number;
    providerCodes: number[];
    retryAfterSeconds?: number;
  };
  RegistrarPurchaseRejected: new (status: number) => Error & { status: number };
  CloudflareTurnstile: new (account: string, token: string, request?: typeof fetch) => any;
  CloudflareHttpDnsObserver: new (zone: any, token: string, fetchImpl?: typeof fetch) => any;
  FailureDiagnosticError: new (diagnostic: any, message: string) => Error & { diagnostic: any };
  discoverCloudflareZones: (params: { name: string; token: string; accountId?: string; signal: AbortSignal; fetchImpl?: typeof fetch }) => Promise<any[]>;
  findCloudflareZone: (adapter: any, domain: string, zoneScopeForDomain?: (domain: string) => string) => Promise<any>;
  createCloudflarePlugin: (sdk: HypervibePluginSdk) => HypervibePlugin;
}

const DIST_ENTRY = pathToFileURL(
  path.resolve(process.cwd(), 'plugins/cloudflare/dist/index.js')
).href;

let cachedModule: CloudflarePluginModule | undefined;

export async function loadCloudflarePluginModule(): Promise<CloudflarePluginModule> {
  if (!cachedModule) {
    cachedModule = await import(/* @vite-ignore */ DIST_ENTRY) as CloudflarePluginModule;
  }
  return cachedModule;
}

export async function registerCloudflarePluginForTest(): Promise<CloudflarePluginModule> {
  const mod = await loadCloudflarePluginModule();
  if (!getRegisteredPlugin('@hypervibe/plugin-cloudflare')) {
    registerPlugin(mod.createCloudflarePlugin(PLUGIN_SDK));
  }
  return mod;
}

export function unregisterCloudflarePluginForTest(): void {
  unregisterPlugin('@hypervibe/plugin-cloudflare');
}
