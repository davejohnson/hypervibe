import {
  missingStripePluginMessage,
  type StripeMode,
  type StripePrice,
  type StripeProduct,
  type StripeRuntimeCredentials,
  type StripeWebhookCredentialEvidence,
  type StripeWebhookEndpoint,
} from '../plan/stripe-plugin.contract.js';

export interface StripeTransport {
  getRuntimeCredentials(mode: StripeMode): StripeRuntimeCredentials;
  listProducts(mode: StripeMode, limit?: number, includeInactive?: boolean): Promise<StripeProduct[]>;
  listPrices(mode: StripeMode, limit?: number, includeInactive?: boolean): Promise<StripePrice[]>;
  getProduct(mode: StripeMode, productId: string): Promise<StripeProduct | null>;
  getPrice(mode: StripeMode, priceId: string): Promise<StripePrice | null>;
  createProduct(
    mode: StripeMode,
    product: Partial<StripeProduct> & { id?: string },
    options?: { idempotencyKey?: string }
  ): Promise<StripeProduct>;
  updateProduct(
    mode: StripeMode,
    productId: string,
    product: Pick<Partial<StripeProduct>, 'name' | 'description' | 'tax_code' | 'active' | 'metadata'>
  ): Promise<StripeProduct>;
  createPrice(
    mode: StripeMode,
    price: Partial<StripePrice> & { product: string },
    options?: { idempotencyKey?: string }
  ): Promise<StripePrice>;
  updatePrice(
    mode: StripeMode,
    priceId: string,
    price: Pick<Partial<StripePrice>, 'active' | 'nickname' | 'metadata'>
  ): Promise<StripePrice>;
  listWebhookEndpoints(mode: StripeMode): Promise<StripeWebhookEndpoint[]>;
  getWebhookEndpoint(mode: StripeMode, endpointId: string): Promise<StripeWebhookEndpoint | null>;
  inspectWebhookCredential(mode: StripeMode, endpointId: string): Promise<StripeWebhookCredentialEvidence>;
  createWebhookEndpoint(
    mode: StripeMode,
    url: string,
    events: string[],
    options?: { description?: string; metadata?: Record<string, string>; idempotencyKey?: string }
  ): Promise<StripeWebhookEndpoint>;
  updateWebhookEndpoint(
    mode: StripeMode,
    endpointId: string,
    updates: { url?: string; enabled_events?: string[]; description?: string; disabled?: boolean }
  ): Promise<StripeWebhookEndpoint>;
  deleteWebhookEndpoint(mode: StripeMode, endpointId: string): Promise<{ id: string; deleted: boolean }>;
}

export interface StripeClientOptions {
  verifiedOnly?: boolean;
  mode?: StripeMode;
  boundMode?: StripeMode;
  boundScope?: string;
  purpose?: string;
}

export type StripeClientResolution =
  | { transport: StripeTransport; mode: StripeMode; connectionId?: string; scope?: string | null }
  | { error: string; connectionMissing?: true; unreadable?: true; pluginMissing?: true };

export interface StripeIntegrationHandler {
  /** Plugin or temporary built-in source name for ownership/diagnostics. */
  owner: string;
  /** Cross-process disk-liveness check (revokes execution immediately on removal). */
  isActive?: () => boolean;
  /** Resolve a Stripe transport and effective mode for the target environment scope. */
  client: (
    environment?: string,
    options?: Omit<StripeClientOptions, 'purpose'>
  ) => StripeClientResolution | Promise<StripeClientResolution>;
}

let pluginStripeIntegration: StripeIntegrationHandler | undefined;
let builtinStripeIntegration: StripeIntegrationHandler | undefined;

export function registerPluginStripeIntegration(handler: StripeIntegrationHandler): void {
  if (pluginStripeIntegration) {
    throw new Error(
      `A Stripe integration is already registered by "${pluginStripeIntegration.owner}".`
    );
  }
  pluginStripeIntegration = handler;
}

export function unregisterPluginStripeIntegration(owner: string): void {
  if (pluginStripeIntegration?.owner === owner) {
    pluginStripeIntegration = undefined;
  }
}

/** Temporary built-in fallback slot used during PR 2 until PR 3 cutover removes it. */
export function registerBuiltinStripeIntegration(handler: StripeIntegrationHandler | undefined): void {
  builtinStripeIntegration = handler;
}

export function getActiveStripeIntegration(): StripeIntegrationHandler | undefined {
  if (pluginStripeIntegration) {
    if (pluginStripeIntegration.isActive && !pluginStripeIntegration.isActive()) {
      pluginStripeIntegration = undefined;
    } else {
      return pluginStripeIntegration;
    }
  }
  return builtinStripeIntegration;
}

export function hasActiveStripeIntegration(): boolean {
  return Boolean(getActiveStripeIntegration());
}

export async function resolveStripeTransportThroughRegistry(
  environment?: string,
  options?: StripeClientOptions
): Promise<StripeClientResolution> {
  const active = getActiveStripeIntegration();
  if (!active) {
    return {
      error: missingStripePluginMessage(options?.purpose ?? 'Stripe management'),
      pluginMissing: true,
    };
  }
  return await active.client(environment, options);
}
