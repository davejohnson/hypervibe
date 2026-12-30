import type {
  HypervibePluginSdk,
  PluginReadContext,
  StripeClientOptions,
  StripeClientResolution,
} from '@hypervibe/hypervibe/plugin';
import {
  StripeAdapter,
  stripeApiKeyMode,
  type StripeCredentials,
} from './stripe.adapter.js';

export function resolveStripeClient(
  ctx: PluginReadContext,
  environment?: string,
  options: Omit<StripeClientOptions, 'purpose'> = {},
  redactExactValues?: HypervibePluginSdk['redactExactValues']
): StripeClientResolution {
  if (options.boundScope && options.boundScope !== environment) {
    return {
      error: `Existing Stripe resources are bound to "${options.boundScope}". Restore that payment connection scope before planning changes to those resources.`,
    };
  }
  const resolved = ctx.resolveConnection<StripeCredentials>('stripe', {
    ...(environment !== undefined ? { scope: environment } : {}),
    verifiedOnly: options.verifiedOnly === true,
  });
  if (resolved.kind === 'missing') {
    return { connectionMissing: true, error: resolved.error };
  }
  if (resolved.kind === 'unverified') {
    return { error: resolved.error };
  }
  if (resolved.kind === 'unreadable') {
    return { error: resolved.error, unreadable: true };
  }

  const credentials = resolved.credentials;
  const adapter = new StripeAdapter({ redactExactValues });
  adapter.connect(credentials, resolved.onCredentialRejected);

  if (!environment) {
    return { error: 'This Stripe operation did not select an environment. Select the payment connection for this environment.' };
  }
  if (options.boundMode && options.mode && options.boundMode !== options.mode) {
    return { error: 'The selected Stripe mode differs from the mode of the existing catalog or webhooks. Review those bindings before changing payment modes.' };
  }
  const key = credentials.secretKey ?? (credentials.sandboxSecretKey && credentials.liveSecretKey
    ? undefined : credentials.sandboxSecretKey ?? credentials.liveSecretKey);
  const keyMode = key && stripeApiKeyMode(key);
  const exactScope = resolved.connection.scope === environment && !resolved.connection.scope.endsWith('/*');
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
    const setup = ctx.connectionSetupOptions('stripe', { scope: environment });
    const hint = setup.hint ? ` ${setup.hint}` : '';
    return {
      error: `Stripe connection ${resolved.connection.scope ? `scope "${resolved.connection.scope}"` : 'global'} cannot target "${environment ?? mode}": ${error instanceof Error ? error.message : String(error)}${hint}`,
    };
  }

  return {
    transport: adapter,
    mode,
    connectionId: resolved.connection.id,
    scope: resolved.connection.scope,
  };
}
