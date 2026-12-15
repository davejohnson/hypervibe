import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { StripeAdapter, stripeApiKeyMode } from '../../adapters/providers/stripe/stripe.adapter.js';
import type { StripeCredentials, StripeMode } from '../../adapters/providers/stripe/stripe.adapter.js';
import type { Connection } from '../entities/connection.entity.js';
import { connectionVerificationMessage, formatConnectionGuidance } from './connection-guidance.js';

const connectionRepo = new ConnectionRepository();

export function getStripeAdapter(
  environment?: string,
  options: { verifiedOnly?: boolean; mode?: StripeMode; boundMode?: StripeMode; boundScope?: string } = {}
): { adapter: StripeAdapter; credentials: StripeCredentials; connection: Connection; mode: StripeMode } | { error: string; connectionMissing?: true } {
  if (options.boundScope && options.boundScope !== environment) {
    return { error: `Existing Stripe resources are bound to "${options.boundScope}". Restore that payment connection scope before planning changes to those resources.` };
  }
  const connection = options.verifiedOnly
    ? connectionRepo.findPreferredMatch('stripe', environment)
    : connectionRepo.findBestMatch('stripe', environment);
  if (!connection) {
    return {
      connectionMissing: true,
      error: `No ${options.verifiedOnly ? 'verified ' : ''}Stripe connection found${environment ? ` for environment scope "${environment}"` : ''}. ${formatConnectionGuidance('stripe', { scope: environment })}`,
    };
  }
  if (options.verifiedOnly && connection.status !== 'verified') return { error: connectionVerificationMessage(connection) };

  const secretStore = getSecretStore();
  const credentials = secretStore.decryptObject<StripeCredentials>(connection.credentialsEncrypted);
  const adapter = new StripeAdapter();
  adapter.connect(credentials, connectionRepo.onCredentialRejected(connection));
  if (!environment) return { error: 'This Stripe operation did not select an environment. Select the payment connection for this environment.' };
  if (options.boundMode && options.mode && options.boundMode !== options.mode) {
    return { error: 'The selected Stripe mode differs from the mode of the existing catalog or webhooks. Review those bindings before changing payment modes.' };
  }
  const key = credentials.secretKey ?? (credentials.sandboxSecretKey && credentials.liveSecretKey
    ? undefined : credentials.sandboxSecretKey ?? credentials.liveSecretKey);
  const keyMode = key && stripeApiKeyMode(key);
  const exactScope = connection.scope === environment && !connection.scope.endsWith('/*');
  const mode = options.mode ?? options.boundMode ?? (exactScope && keyMode);
  if (!mode) return { error: `Stripe's payment mode is unknown for "${environment}". Record payments.stripe.mode or connect a single Stripe key scoped to this environment.` };
  if (key && keyMode !== mode) return { error: `The selected payment mode "${mode}" does not match the Stripe key available for "${environment}".` };
  try {
    adapter.getRuntimeCredentials(mode);
  } catch (error) {
    return {
      error: `Stripe connection ${connection.scope ? `scope "${connection.scope}"` : 'global'} cannot target "${environment ?? mode}": ${error instanceof Error ? error.message : String(error)} ${formatConnectionGuidance('stripe', { scope: environment })}`,
    };
  }

  return { adapter, credentials, connection, mode };
}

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
    code: 'MISSING_CONNECTION' | 'VALIDATION' | 'PROVIDER_ERROR';
    connectionMissing?: true;
    error: string;
  };

/** Read webhook status through the same environment-scoped Stripe connection as reconciliation. */
export async function fetchStripeWebhookStatuses(
  environment: string,
  requestedMode?: StripeMode,
  settings: { mode?: StripeMode; boundMode?: StripeMode; boundScope?: string } = {}
): Promise<StripeWebhookStatusRead> {
  const stripe = getStripeAdapter(environment, { ...settings, verifiedOnly: true });
  if ('error' in stripe) {
    return { success: false, code: 'MISSING_CONNECTION', ...stripe };
  }
  if (requestedMode && requestedMode !== stripe.mode) {
    return {
      success: false,
      code: 'VALIDATION',
      error: `Stripe environment "${environment}" uses ${stripe.mode} mode, not requested ${requestedMode} mode.`,
    };
  }

  try {
    const webhooks = await stripe.adapter.listWebhookEndpoints(stripe.mode);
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
      error: `Stripe webhook inspection failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
