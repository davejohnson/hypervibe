import {
  CLOUDFLARE_PLUGIN_PACKAGE,
  missingCloudflarePluginMessage,
} from '../plan/cloudflare-plugin.contract.js';
import {
  APPSTORE_PLUGIN_PACKAGE,
  missingAppStorePluginMessage,
} from '../plan/ios-action.contract.js';
import {
  SENDGRID_PLUGIN_PACKAGE,
  missingSendGridPluginMessage,
} from '../plan/sendgrid-plugin.contract.js';
import {
  STRIPE_PLUGIN_PACKAGE,
  missingStripePluginMessage,
} from '../plan/stripe-plugin.contract.js';
import { hasActiveCloudflareIntegration } from './cloudflare-integration.registry.js';
import { hasActiveIosIntegration } from './ios-integration.registry.js';
import { secretManagerRegistry } from './secretmanager.registry.js';
import { hasActiveSendGridIntegration } from './sendgrid-integration.registry.js';
import { hasActiveStripeIntegration } from './stripe-integration.registry.js';

export interface OptionalProviderPluginEntry {
  packageName: string;
  displayName: string;
  isActive: () => boolean;
  missingMessage: (purpose?: string) => string;
}

/**
 * Shared host-owned map of optional provider/secret-manager plugins so tools
 * (`hv_connections`, `hv_inspect`, `hv_secrets`, `SecretResolver`) fail closed
 * with consistent install guidance without duplicating per-provider `if` chains.
 */
const OPTIONAL_PROVIDER_PLUGINS: ReadonlyMap<string, OptionalProviderPluginEntry> = new Map<
  string,
  OptionalProviderPluginEntry
>([
  [
    'cloudflare',
    {
      packageName: CLOUDFLARE_PLUGIN_PACKAGE,
      displayName: 'Cloudflare',
      isActive: hasActiveCloudflareIntegration,
      missingMessage: missingCloudflarePluginMessage,
    },
  ],
  [
    'sendgrid',
    {
      packageName: SENDGRID_PLUGIN_PACKAGE,
      displayName: 'SendGrid',
      isActive: hasActiveSendGridIntegration,
      missingMessage: missingSendGridPluginMessage,
    },
  ],
  [
    'stripe',
    {
      packageName: STRIPE_PLUGIN_PACKAGE,
      displayName: 'Stripe',
      isActive: hasActiveStripeIntegration,
      missingMessage: missingStripePluginMessage,
    },
  ],
  [
    'stripe-projects',
    {
      packageName: STRIPE_PLUGIN_PACKAGE,
      displayName: 'Stripe Projects',
      isActive: () => secretManagerRegistry.has('stripe-projects'),
      missingMessage: (purpose) => missingStripePluginMessage(purpose ?? 'Stripe Projects secrets'),
    },
  ],
  [
    'appstoreconnect',
    {
      packageName: APPSTORE_PLUGIN_PACKAGE,
      displayName: 'App Store Connect',
      isActive: hasActiveIosIntegration,
      missingMessage: missingAppStorePluginMessage,
    },
  ],
]);

export interface MissingOptionalPluginInfo {
  packageName: string;
  displayName: string;
  message: string;
}

/**
 * Returns missing-plugin metadata if `provider` belongs to a known optional
 * plugin that is not currently active; returns `undefined` for core providers
 * or active plugins.
 */
export function missingOptionalProviderPlugin(
  provider: string,
  purpose?: string | ((displayName: string) => string)
): MissingOptionalPluginInfo | undefined {
  const entry = OPTIONAL_PROVIDER_PLUGINS.get(provider.trim().toLowerCase());
  if (!entry || entry.isActive()) return undefined;
  const resolvedPurpose = typeof purpose === 'function' ? purpose(entry.displayName) : purpose;
  return {
    packageName: entry.packageName,
    displayName: entry.displayName,
    message: entry.missingMessage(resolvedPurpose),
  };
}

/**
 * Returns missing-plugin metadata if `ref` uses `<scheme>://...` for a known
 * optional secret-manager plugin that is not currently active.
 */
export function missingOptionalSecretRefPlugin(
  ref: string,
  purpose?: string | ((displayName: string) => string)
): MissingOptionalPluginInfo | undefined {
  const match = ref.trim().match(/^([a-z][a-z0-9-]*):\/\//i);
  if (!match) return undefined;
  return missingOptionalProviderPlugin(match[1]!, purpose);
}
