import {
  registerBuiltinStripeIntegration,
  type StripeIntegrationHandler,
} from '../../../domain/registry/stripe-integration.registry.js';
import {
  connectionVerificationMessage,
  formatConnectionGuidance,
} from '../../../domain/services/connection-guidance.js';
import { ConnectionRepository } from '../../db/repositories/connection.repository.js';
import { getSecretStore } from '../../secrets/secret-store.js';
import {
  StripeAdapter,
  stripeApiKeyMode,
  type StripeCredentials,
} from './stripe.adapter.js';

/**
 * Temporary built-in Stripe integration bridge (PR 2).
 * Routes all core Stripe consumers through `stripe-integration.registry.ts`
 * so PR 3 can move the implementation into `@hypervibe/plugin-stripe` and delete this file.
 */
export function createBuiltinStripeIntegration(): StripeIntegrationHandler {
  return {
    owner: 'builtin:stripe',
    client(environment, options = {}) {
      if (options.boundScope && options.boundScope !== environment) {
        return {
          error: `Existing Stripe resources are bound to "${options.boundScope}". Restore that payment connection scope before planning changes to those resources.`,
        };
      }
      const connectionRepo = new ConnectionRepository();
      const connection = options.verifiedOnly
        ? connectionRepo.findPreferredMatch('stripe', environment)
        : connectionRepo.findBestMatch('stripe', environment);
      if (!connection) {
        return {
          connectionMissing: true as const,
          error: `No ${options.verifiedOnly ? 'verified ' : ''}Stripe connection found${environment ? ` for environment scope "${environment}"` : ''}. ${formatConnectionGuidance('stripe', { scope: environment })}`,
        };
      }
      if (options.verifiedOnly && connection.status !== 'verified') {
        return { error: connectionVerificationMessage(connection) };
      }

      let credentials: StripeCredentials;
      try {
        credentials = getSecretStore().decryptObject<StripeCredentials>(connection.credentialsEncrypted);
      } catch {
        return {
          error: 'Saved Stripe connection could not be decrypted. Reconnect it before continuing.',
          unreadable: true as const,
        };
      }
      const adapter = new StripeAdapter();
      adapter.connect(credentials, connectionRepo.onCredentialRejected(connection));
      if (!environment) {
        return { error: 'This Stripe operation did not select an environment. Select the payment connection for this environment.' };
      }
      if (options.boundMode && options.mode && options.boundMode !== options.mode) {
        return { error: 'The selected Stripe mode differs from the mode of the existing catalog or webhooks. Review those bindings before changing payment modes.' };
      }
      const key = credentials.secretKey ?? (credentials.sandboxSecretKey && credentials.liveSecretKey
        ? undefined : credentials.sandboxSecretKey ?? credentials.liveSecretKey);
      const keyMode = key && stripeApiKeyMode(key);
      const exactScope = connection.scope === environment && !connection.scope.endsWith('/*');
      const mode = options.mode ?? options.boundMode ?? (exactScope && keyMode);
      if (!mode) {
        return { error: `Stripe's payment mode is unknown for "${environment}". Record payments.stripe.mode or connect a single Stripe key scoped to this environment.` };
      }
      if (key && keyMode !== mode) {
        return { error: `The selected payment mode "${mode}" does not match the Stripe key available for "${environment}".` };
      }
      try {
        adapter.getRuntimeCredentials(mode);
      } catch (error) {
        return {
          error: `Stripe connection ${connection.scope ? `scope "${connection.scope}"` : 'global'} cannot target "${environment ?? mode}": ${error instanceof Error ? error.message : String(error)} ${formatConnectionGuidance('stripe', { scope: environment })}`,
        };
      }

      return {
        transport: adapter,
        mode,
        connectionId: connection.id,
        scope: connection.scope,
      };
    },
  };
}

export function registerBuiltinStripeBridge(): void {
  registerBuiltinStripeIntegration(createBuiltinStripeIntegration());
}

registerBuiltinStripeBridge();
