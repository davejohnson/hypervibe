import type {
  HypervibePlugin,
  HypervibePluginSdk,
} from '@hypervibe/hypervibe/plugin';
import {
  StripeAdapter,
  StripeApiError,
  createStripeCredentialsSchema,
  stripeApiKeyMode,
} from './stripe.adapter.js';
import { resolveStripeClient } from './stripe-ops.js';
import {
  StripeProjectsAdapter,
  createStripeProjectsCredentialsSchema,
  findStripeProjectRoot,
} from './stripe-projects.adapter.js';

export const STRIPE_SETUP_URL = 'https://dashboard.stripe.com/apikeys';
export const STRIPE_DOCS_URL = 'https://docs.stripe.com/keys';

export {
  StripeAdapter,
  StripeApiError,
  StripeProjectsAdapter,
  createStripeCredentialsSchema,
  createStripeProjectsCredentialsSchema,
  findStripeProjectRoot,
  resolveStripeClient,
  stripeApiKeyMode,
};
export type {
  StripeApiErrorKind,
  StripeCredentials,
  StripeMode,
  StripePrice,
  StripeProduct,
  StripeRuntimeCredentials,
  StripeWebhookCredentialEvidence,
  StripeWebhookEndpoint,
} from './stripe.adapter.js';
export type {
  StripeProjectsAdapterOptions,
  StripeProjectsCliResult,
  StripeProjectsCliRunner,
} from './stripe-projects.adapter.js';

export function createStripePlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin } = sdk;
  const stripeCredentialsSchema = createStripeCredentialsSchema(z);
  const stripeProjectsCredentialsSchema = createStripeProjectsCredentialsSchema(z);

  return definePlugin({
    apiVersion: 4,
    name: '@hypervibe/plugin-stripe',
    version: '0.1.0',
    description: 'Stripe catalog/webhook reconciliation, runtime credential projection, and Stripe Projects local secret references.',
    providers: [
      {
        name: 'stripe',
        displayName: 'Stripe',
        category: 'payment',
        credentialsSchema: stripeCredentialsSchema,
        factory: (credentials) => {
          const adapter = new StripeAdapter({ redactExactValues: sdk.redactExactValues });
          adapter.connect(credentials);
          return adapter;
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Stripe',
          tokenType: 'Stripe server API key for one environment: a restricted key (rk_test_... for a named sandbox or rk_live_... for production) is preferred; unrestricted sk_test_.../sk_live_... keys also work. Pass it in secretKey with the optional matching publishableKey (pk_test_.../pk_live_...). Legacy global sandboxSecretKey/liveSecretKey fields remain supported',
          setupUrl: STRIPE_SETUP_URL,
          setupDocsUrl: STRIPE_DOCS_URL,
          setupUrls: [
            { label: 'Create or replace a named development sandbox', url: 'https://dashboard.stripe.com/' },
            { label: 'Create the selected sandbox API key', url: STRIPE_SETUP_URL },
            { label: 'Stripe sandbox setup guide', url: 'https://docs.stripe.com/sandboxes/dashboard/manage' },
          ],
          permissions: [
            'For Hypervibe reconciliation, a restricted key needs Accounts: Read plus Products, Prices, and Webhook Endpoints: Write. Write includes read. An unrestricted secret key is a broader fallback.',
            'If the same key is projected to an application seed that creates development fixtures, also grant only the resources that seed uses—normally Customers and Subscriptions: Write, plus Payment Methods or Test Clocks: Write when those workflows are declared by the application.',
            'Create a separate scoped connection for each isolated Stripe sandbox and for production; the scope should match payments.stripe.environment (normally development, staging, or production).',
          ],
          credentialExample: 'hv_connections provider="stripe" scope="development" credentialsRef="dotenv:/absolute/path/.env.stripe.development" credentialsMap={"secretKey":"STRIPE_SECRET_KEY","publishableKey":"STRIPE_PUBLISHABLE_KEY"}',
          notes: [
            'Fresh development workflow: in the Stripe account picker choose Switch to sandbox -> Create sandbox, name it for the project or workflow, open it, create its API key, save the key pair in a gitignored .env.stripe.development file, then run the scoped hv_connections example. Ordinary sandbox keys cannot create another sandbox.',
            'To reset development later, create a new named sandbox, replace the two local dotenv values, and run the same hv_connections call again. hv_plan will observe an empty Stripe target and review recreation of the catalog and webhooks; the old sandbox remains untouched until you delete it in Stripe.',
            'Keep customer, subscription, persona, and entitlement fixtures in the application database.seedCommand. In managed CI, Hypervibe deploys and verifies the exact desired commit before starting a newly declared seed command.',
            'Stripe idempotency keys are retry protection, not durable fixture identity. The application seed should reconcile stored Stripe IDs and deterministic metadata before creating missing customers or subscriptions.',
            'Omit publishableKey from both the spec credential projection and credentialsMap when the application does not use it.',
            'For a shared Stripe connection, record payments.stripe.mode as sandbox or live. Separate scoped connections select the right account when two environments use different Stripe sandboxes.',
          ],
        },
      },
    ],
    secretManagers: [
      {
        name: 'stripe-projects',
        displayName: 'Stripe Projects',
        credentialsSchema: stripeProjectsCredentialsSchema,
        supportsNativeCliAuth: true,
        factory: () => new StripeProjectsAdapter({
          cwd: sdk.primaryWorkspaceDirectory ? sdk.primaryWorkspaceDirectory() : process.cwd(),
          parseEnvFile: sdk.parseEnvFile,
        }),
        guidance: {
          setupMethod: 'native',
          displayName: 'Stripe Projects',
          tokenType: 'Official Stripe CLI with the Projects plugin, a linked repository, and an already-pulled active project environment; Hypervibe stores no Stripe Projects credential value',
          setupUrl: 'https://projects.dev/',
          setupUrls: [
            { label: 'Install the official Stripe CLI', url: 'https://docs.stripe.com/stripe-cli/install' },
            { label: 'Set up Stripe Projects', url: 'https://projects.dev/' },
          ],
          permissions: [
            'The local Stripe Projects setup must include the provider/service and environment fields Hypervibe should read.',
            'Run the explicit Stripe Projects pull as the signed-in operator after selecting the intended environment; Hypervibe reads only that existing local output.',
          ],
          credentialExample: 'hv_connections provider="stripe-projects"',
          notes: [
            'References use stripe-projects://<environment>/<provider>/<service>, for example stripe-projects://production/cloudflare/workers.',
            'Map the exact service fields reported by Stripe Projects into the destination provider with credentialsMap, for example hv_connections provider="cloudflare" credentialsRef="stripe-projects://production/cloudflare/workers" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_WORKERS_ACCOUNT_ID"}.',
            'Hypervibe never runs Stripe Projects pull, refresh, environment selection/update, provider linking, provisioning, or credential rotation. If the selected environment or local output is stale, it stops with the exact explicit Stripe CLI commands for the operator.',
            'The Stripe-managed output must be a regular, non-symlink file inside the linked repository and owner-only on POSIX systems (chmod 600).',
          ],
        },
      },
    ],
    stripeIntegration: {
      provider: 'stripe',
      client: (ctx, environment, options) => resolveStripeClient(ctx, environment, options, sdk.redactExactValues),
    },
    skill: [
      'Use `@hypervibe/plugin-stripe` for Stripe payment reconciliation and Stripe Projects secret references:',
      '1. Connect one scoped Stripe API key per sandbox or live environment with `hv_connections provider="stripe" scope="<env>" credentialsRef="dotenv:..."` and declare `payments.stripe` in `hv_spec`.',
      '2. Inspect live webhook endpoint status with `hv_logs source="stripe-webhooks" project="<project>" env="<env>"`.',
      '3. Read operator-pulled Stripe CLI Projects secrets with `hv_connections provider="stripe-projects"` and `stripe-projects://<environment>/<provider>/<service>` references.',
    ].join('\n'),
  });
}

export default createStripePlugin;
