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

export interface SendGridPluginModule {
  SendGridAdapter: {
    new (): any;
    prototype: Record<string, any>;
  };
  SendGridApiError: new (message: string, status: number) => Error & { status: number };
  SendGridLogsError: new (category: any, status?: number, validation?: any) => Error & {
    category: string;
    status?: number;
    validation?: unknown;
  };
  SENDGRID_SCOPE_REQUIREMENTS: Record<string, readonly string[]>;
  assessSendGridScopes: (scopes: string[]) => any;
  missingSendGridScopes: (scopes: string[], requiredScopes: readonly string[]) => string[];
  createSendGridPlugin: (sdk: HypervibePluginSdk) => HypervibePlugin;
}

const DIST_ENTRY = pathToFileURL(
  path.resolve(process.cwd(), 'plugins/sendgrid/dist/index.js')
).href;

let cachedModule: SendGridPluginModule | undefined;

export async function loadSendGridPluginModule(): Promise<SendGridPluginModule> {
  if (!cachedModule) {
    cachedModule = await import(/* @vite-ignore */ DIST_ENTRY) as SendGridPluginModule;
  }
  return cachedModule;
}

export async function registerSendGridPluginForTest(): Promise<SendGridPluginModule> {
  const mod = await loadSendGridPluginModule();
  if (!getRegisteredPlugin('@hypervibe/plugin-sendgrid')) {
    registerPlugin(mod.createSendGridPlugin(PLUGIN_SDK));
  }
  return mod;
}

export function unregisterSendGridPluginForTest(): void {
  unregisterPlugin('@hypervibe/plugin-sendgrid');
}
