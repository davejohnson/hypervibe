import {
  missingStripePluginMessage,
  stripeApiKeyMode,
  type StripeMode,
  type StripePrice,
  type StripeProduct,
  type StripeRuntimeCredentials,
  type StripeWebhookCredentialEvidence,
  type StripeWebhookEndpoint,
} from '../plan/stripe-plugin.contract.js';
import { redactExactValues } from '../../utils/redact-exact-values.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';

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

function collectTransportSecrets(transport: StripeTransport, mode: StripeMode): string[] {
  try {
    const creds = transport.getRuntimeCredentials(mode);
    return [creds.secretKey].filter((value): value is string => typeof value === 'string' && value.length > 0);
  } catch {
    return [];
  }
}

function sanitizeTransportError(error: unknown, secrets: string[]): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const scrubbed = redactSensitiveString(redactExactValues(raw, secrets));
  return new Error(scrubbed);
}

function assertExpectedMode(expected: StripeMode, actual: StripeMode): void {
  if (actual !== expected) {
    throw new Error(`Stripe operation requested "${actual}" mode on a "${expected}" transport.`);
  }
}

function assertRuntimeCredentialsMode(mode: StripeMode, creds: StripeRuntimeCredentials): StripeRuntimeCredentials {
  const keyMode = stripeApiKeyMode(creds.secretKey);
  if (creds.mode !== mode || (keyMode !== null && keyMode !== mode)) {
    throw new Error(`Stripe runtime credentials do not match the selected "${mode}" payment mode.`);
  }
  if (creds.publishableKey) {
    if (mode === 'sandbox' && creds.publishableKey.startsWith('pk_live_')) {
      throw new Error('Stripe publishableKey is a live key but sandbox mode was selected.');
    }
    if (mode === 'live' && creds.publishableKey.startsWith('pk_test_')) {
      throw new Error('Stripe publishableKey is a sandbox key but live mode was selected.');
    }
  }
  return creds;
}

function guardStripeTransport(transport: StripeTransport, resolvedMode: StripeMode): StripeTransport {
  const runAsync = <T>(callMode: StripeMode, fn: () => Promise<T>): Promise<T> => {
    assertExpectedMode(resolvedMode, callMode);
    try {
      return Promise.resolve(fn()).catch((error) => {
        throw sanitizeTransportError(error, collectTransportSecrets(transport, resolvedMode));
      });
    } catch (error) {
      throw sanitizeTransportError(error, collectTransportSecrets(transport, resolvedMode));
    }
  };

  return {
    getRuntimeCredentials(mode) {
      assertExpectedMode(resolvedMode, mode);
      try {
        return assertRuntimeCredentialsMode(resolvedMode, transport.getRuntimeCredentials(mode));
      } catch (error) {
        throw sanitizeTransportError(error, collectTransportSecrets(transport, resolvedMode));
      }
    },
    listProducts: (mode, limit, includeInactive) =>
      runAsync(mode, () => transport.listProducts(mode, limit, includeInactive)),
    listPrices: (mode, limit, includeInactive) =>
      runAsync(mode, () => transport.listPrices(mode, limit, includeInactive)),
    getProduct: (mode, productId) =>
      runAsync(mode, () => transport.getProduct(mode, productId)),
    getPrice: (mode, priceId) =>
      runAsync(mode, () => transport.getPrice(mode, priceId)),
    createProduct: (mode, product, options) =>
      runAsync(mode, () => transport.createProduct(mode, product, options)),
    updateProduct: (mode, productId, product) =>
      runAsync(mode, () => transport.updateProduct(mode, productId, product)),
    createPrice: (mode, price, options) =>
      runAsync(mode, () => transport.createPrice(mode, price, options)),
    updatePrice: (mode, priceId, price) =>
      runAsync(mode, () => transport.updatePrice(mode, priceId, price)),
    listWebhookEndpoints: (mode) =>
      runAsync(mode, () => transport.listWebhookEndpoints(mode)),
    getWebhookEndpoint: (mode, endpointId) =>
      runAsync(mode, () => transport.getWebhookEndpoint(mode, endpointId)),
    inspectWebhookCredential: (mode, endpointId) =>
      runAsync(mode, () => transport.inspectWebhookCredential(mode, endpointId)),
    createWebhookEndpoint: (mode, url, events, options) =>
      runAsync(mode, () => transport.createWebhookEndpoint(mode, url, events, options)),
    updateWebhookEndpoint: (mode, endpointId, updates) =>
      runAsync(mode, () => transport.updateWebhookEndpoint(mode, endpointId, updates)),
    deleteWebhookEndpoint: (mode, endpointId) =>
      runAsync(mode, () => transport.deleteWebhookEndpoint(mode, endpointId)),
  };
}

export async function resolveStripeTransportThroughRegistry(
  environment?: string,
  options?: StripeClientOptions
): Promise<StripeClientResolution> {
  const active = getActiveStripeIntegration();
  const purpose = options?.purpose ?? 'Stripe management';
  if (!active) {
    return {
      error: missingStripePluginMessage(purpose),
      pluginMissing: true,
    };
  }
  // Host-owned safety boundary: enforce retained scope and mode constraints before and after plugin resolution.
  if (options?.boundScope && environment !== options.boundScope) {
    return {
      error: `Existing Stripe resources are bound to "${options.boundScope}". Restore that payment connection scope before planning changes to those resources.`,
    };
  }
  if (options?.boundMode && options?.mode && options.boundMode !== options.mode) {
    return {
      error: 'The selected Stripe mode differs from the mode of the existing catalog or webhooks. Review those bindings before changing payment modes.',
    };
  }
  const { purpose: _purpose, ...clientOptions } = options ?? {};
  try {
    const resolved = await active.client(environment, clientOptions);
    if ('error' in resolved) {
      return { ...resolved, error: redactSensitiveString(resolved.error) };
    }
    if (resolved.mode !== 'sandbox' && resolved.mode !== 'live') {
      return { error: 'The Stripe integration returned an invalid payment mode.' };
    }
    if (options?.boundMode && resolved.mode !== options.boundMode) {
      return {
        error: 'The selected Stripe mode differs from the mode of the existing catalog or webhooks. Review those bindings before changing payment modes.',
      };
    }
    if (options?.mode && resolved.mode !== options.mode) {
      return {
        error: `The selected payment mode "${options.mode}" does not match the Stripe key available for "${environment ?? resolved.mode}".`,
      };
    }
    return {
      ...resolved,
      transport: guardStripeTransport(resolved.transport, resolved.mode),
    };
  } catch (error) {
    if (active.isActive && !active.isActive()) {
      if (pluginStripeIntegration === active) pluginStripeIntegration = undefined;
      return {
        error: missingStripePluginMessage(purpose),
        pluginMissing: true,
      };
    }
    const raw = error instanceof Error ? error.message : String(error);
    return {
      error: redactSensitiveString(raw),
    };
  }
}
