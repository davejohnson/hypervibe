import type { Environment } from '../entities/environment.entity.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';

export const STRIPE_PLUGIN_PACKAGE = '@hypervibe/plugin-stripe';
export const STRIPE_PROVIDER = 'stripe';
export const STRIPE_PROJECTS_PROVIDER = 'stripe-projects';

export function missingStripePluginMessage(purpose = 'Stripe management'): string {
  return `${purpose} requires ${STRIPE_PLUGIN_PACKAGE}. Install it with: hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`;
}

export type StripeMode = 'sandbox' | 'live';

/** Stripe secret and restricted server keys encode their target mode. */
export function stripeApiKeyMode(key: string): StripeMode | null {
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return 'sandbox';
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return 'live';
  return null;
}

export interface StripeProduct {
  id: string;
  name: string;
  description: string | null;
  tax_code?: string | null;
  active: boolean;
  metadata: Record<string, string>;
  default_price?: string | null;
  created: number;
  updated: number;
}

export interface StripePrice {
  id: string;
  product: string;
  active: boolean;
  currency: string;
  unit_amount: number | null;
  recurring: {
    interval: 'day' | 'week' | 'month' | 'year';
    interval_count: number;
  } | null;
  type: 'one_time' | 'recurring';
  metadata: Record<string, string>;
  nickname: string | null;
  lookup_key?: string | null;
  created: number;
}

export interface StripeWebhookEndpoint {
  id: string;
  url: string;
  status: 'enabled' | 'disabled';
  enabled_events: string[];
  secret?: string; // Only returned on creation
  created: number;
  description?: string;
  metadata: Record<string, string>;
}

export interface StripeRuntimeCredentials {
  secretKey: string;
  publishableKey?: string;
  mode: StripeMode;
}

export interface StripeWebhookCredentialEvidence {
  accountId: string;
  endpointId: string;
  livemode: boolean;
  url: string;
  events: string[];
  status: 'enabled' | 'disabled';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export type StripeUsageReason =
  | 'payments_config'
  | 'catalog'
  | 'webhooks'
  | 'persisted_stripe_binding';

/**
 * Shared capability detector for whether an environment spec or its persisted
 * platform bindings require Stripe. Covers `payments.stripe` declarations and
 * retained `platformBindings.payments.stripe` bindings (products or webhooks).
 */
export function stripeUsageReasonsForEnvironment(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): StripeUsageReason[] {
  const reasons = new Set<StripeUsageReason>();

  const stripeSpec = envSpec.payments?.stripe;
  if (stripeSpec) {
    reasons.add('payments_config');
    if (stripeSpec.catalog && Object.keys(stripeSpec.catalog.products).length > 0) {
      reasons.add('catalog');
    }
    if (Object.keys(stripeSpec.webhooks ?? {}).length > 0) {
      reasons.add('webhooks');
    }
  }

  const paymentsBinding = asRecord(asRecord(environment?.platformBindings)?.payments);
  const stripeBinding = asRecord(paymentsBinding?.stripe);
  if (stripeBinding) {
    const catalogProducts = asRecord(asRecord(stripeBinding.catalog)?.products);
    const webhooks = asRecord(stripeBinding.webhooks);
    if (
      (catalogProducts && Object.keys(catalogProducts).length > 0)
      || (webhooks && Object.keys(webhooks).length > 0)
    ) {
      reasons.add('persisted_stripe_binding');
    }
  }

  return [...reasons];
}

export function environmentUsesStripe(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): boolean {
  return stripeUsageReasonsForEnvironment(envSpec, environment).length > 0;
}

export function specUsesStripe(
  spec: ProjectSpec,
  environmentsByName?: Readonly<Record<string, Pick<Environment, 'platformBindings'> | null | undefined>>
): boolean {
  return Object.entries(spec.environments).some(([name, envSpec]) =>
    environmentUsesStripe(envSpec, environmentsByName?.[name])
  );
}
