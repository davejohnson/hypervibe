import {
  STRIPE_PLUGIN_PACKAGE,
  missingStripePluginMessage,
  type StripeMode,
} from '../plan/stripe-plugin.contract.js';
import { resolveStripeTransportThroughRegistry } from '../registry/stripe-integration.registry.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';

export type StripeWebhookStatusRead =
  | {
    success: true;
    mode: StripeMode;
    webhooks: Array<{
      id: string;
      url: string;
      status: string;
      enabledEvents: number;
      description?: string | null;
    }>;
  }
  | {
    success: false;
    code: 'MISSING_CONNECTION' | 'VALIDATION' | 'PROVIDER_ERROR' | 'UNSUPPORTED';
    connectionMissing?: true;
    details?: Record<string, unknown>;
    error: string;
  };

/** Read webhook status through the same environment-scoped Stripe connection as reconciliation. */
export async function fetchStripeWebhookStatuses(
  environment: string,
  requestedMode?: StripeMode,
  settings: { mode?: StripeMode; boundMode?: StripeMode; boundScope?: string } = {}
): Promise<StripeWebhookStatusRead> {
  const stripe = await resolveStripeTransportThroughRegistry(environment, {
    ...settings,
    verifiedOnly: true,
    purpose: 'Inspecting Stripe webhooks',
  });
  if ('error' in stripe) {
    if (stripe.pluginMissing) {
      return {
        success: false,
        code: 'UNSUPPORTED',
        error: missingStripePluginMessage('Inspecting Stripe webhooks'),
        details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
      };
    }
    if (stripe.unreadable) {
      return {
        success: false,
        code: 'PROVIDER_ERROR',
        error: 'Saved Stripe connection could not be decrypted. Reconnect it before continuing.',
      };
    }
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      ...(stripe.connectionMissing ? { connectionMissing: true } : {}),
      error: redactSensitiveString(stripe.error),
    };
  }
  if (requestedMode && requestedMode !== stripe.mode) {
    return {
      success: false,
      code: 'VALIDATION',
      error: `Stripe environment "${environment}" uses ${stripe.mode} mode, not requested ${requestedMode} mode.`,
    };
  }

  try {
    const webhooks = await stripe.transport.listWebhookEndpoints(stripe.mode);
    return {
      success: true,
      mode: stripe.mode,
      webhooks: webhooks.map((webhook) => ({
        id: webhook.id,
        url: webhook.url,
        status: webhook.status,
        enabledEvents: webhook.enabled_events.length,
        description: webhook.description,
      })),
    };
  } catch (error) {
    return {
      success: false,
      code: 'PROVIDER_ERROR',
      error: redactSensitiveString(`Stripe webhook inspection failed: ${error instanceof Error ? error.message : String(error)}`),
    };
  }
}
