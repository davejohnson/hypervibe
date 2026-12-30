import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import '../../../server.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../../test/sendgrid-plugin-fixture.js';
import {
  registerStripePluginForTest,
  unregisterStripePluginForTest,
} from '../../../test/stripe-plugin-fixture.js';
import { providerRegistry } from '../../registry/provider.registry.js';
import { secretManagerRegistry } from '../../registry/secretmanager.registry.js';
import { connectionRoles } from '../connection-roles.js';
import { commandError } from '../../../application/results.js';
import {
  CLOUDFLARE_TOKEN_URLS,
  connectionSetupDetails,
  credentialFieldsFromSchema,
  formatConnectionGuidance,
  getConnectionGuidance,
} from '../connection-guidance.js';

describe('connection guidance', () => {
  beforeEach(async () => { await registerCloudflarePluginForTest(); await registerSendGridPluginForTest(); await registerStripePluginForTest(); });
  afterEach(() => { unregisterCloudflarePluginForTest(); unregisterSendGridPluginForTest(); unregisterStripePluginForTest(); });
  const noSetupUrlExpected = new Set(['database', 'github', 'local', 'xcode']);

  it('separates SendGrid setup access from the delegated application sending key', () => {
    const guidance = getConnectionGuidance('sendgrid')!;
    // The management key is pasted on Hypervibe's local page, not kept in the app's .env.
    expect(guidance.credentialExample).toBe('hv_connections provider="sendgrid" action="connect"');
    expect(getConnectionGuidance('railway')!.credentialExample).toBe('hv_connections provider="railway" action="connect"');
    expect(connectionSetupDetails('cloudflare', { scope: 'example.com', requiredCredentialKeys: ['apiToken'] }).credentialExample)
      .toBe('hv_connections provider="cloudflare" scope="example.com" action="connect"');
    for (const provider of ['sendgrid', 'railway']) {
      expect(getConnectionGuidance(provider)!.credentialExample).not.toContain('dotenv:');
      // A key already kept in a private file still has a documented reference.
      expect(getConnectionGuidance(provider)!.notes!.join(' ')).toContain('credentialsRef=');
    }
    expect(guidance.permissions.join(' ')).not.toContain('mail.send');
    expect(guidance.notes?.join(' ')).toContain('SENDGRID_API_KEY');
    expect(guidance.notes?.join(' ')).toContain('mail.send');
    expect(guidance.notes?.join(' ')).toContain('every other permission No Access');
    expect(guidance.notes?.join(' ')).toContain('delegated runtime secret');
  });

  it('keeps every registered provider and secret manager actionable', () => {
    const providers = [...providerRegistry.names(), ...secretManagerRegistry.names()].sort();
    const missing = providers.filter((provider) => !getConnectionGuidance(provider));

    expect(missing).toEqual([]);
    for (const provider of providers) {
      const record = getConnectionGuidance(provider)!;
      const formatted = formatConnectionGuidance(provider);
      const setup = connectionSetupDetails(provider);
      const scope = provider === 'google-recaptcha' ? 'owner/example#gcp:example-project' : 'owner/example';
      const scopedSetup = connectionSetupDetails(provider, { project: 'example', scope });
      expect(scopedSetup.setupMethod, provider).toBeTruthy();
      expect(scopedSetup.credentialExample, provider).not.toMatch(/action="connect".*credentialsRef=/);
      const instruction = commandError('MISSING_CONNECTION', 'Missing', { details: { connectionSetup: scopedSetup } }).agentInstruction?.message;
      const needsForm = record.setupMethod === 'manual' || record.setupMethod === 'prefilled';
      expect(instruction, provider).toContain('Never use browser automation');
      expect(instruction?.includes('recommendedSetupUrl'), provider).toBe(needsForm);
      expect(Boolean(scopedSetup.setupDocsUrl), provider).toBe(needsForm);
      for (const role of connectionRoles(provider)) {
        const form = role.credentialKey ? connectionSetupDetails(provider, { project: 'example', requiredCredentialKeys: [role.credentialKey] }) : setup;
        expect(form.recommendedSetupUrl, role.sourceVariable).toMatch(/^https:\/\//);
        expect(form.setupDocsUrl, role.sourceVariable).toMatch(/^https:\/\//);
        expect(form.recommendedSetupUrl, role.sourceVariable).toBe(form.roles?.find(r => r.sourceVariable === role.sourceVariable)?.creationUrl);
      }
      expect(record.displayName.trim().length, provider).toBeGreaterThan(0);
      expect(record.tokenType.trim().length, provider).toBeGreaterThan(0);
      expect(record.permissions.length, provider).toBeGreaterThan(0);
      expect(record.credentialExample, provider).toContain('hv_connections provider=');
      expect(
        record.credentialExample.includes('credentialsRef=')
        || record.credentialExample.includes('credentials=')
        || record.credentialExample.includes('action="connect"')
        || providerRegistry.get(provider)?.metadata.credentials?.supportsNativeCliAuth === true
        || secretManagerRegistry.get(provider)?.metadata.credentials?.supportsNativeCliAuth === true,
        provider
      ).toBe(true);
      expect(formatted).toContain('Token/credential type:');
      expect(formatted).toContain('Required permissions:');
      expect(formatted).toContain('Connect with:');
      expect(setup.requiredPermissions).toEqual(record.permissions);
      expect(setup.credentialExample).toBe(record.credentialExample);
      expect(scopedSetup.credentialExample, provider).toContain('project="example"');
      expect(scopedSetup.credentialExample, provider).toContain(`scope="${scope}"`);

      if (!noSetupUrlExpected.has(provider)) {
        expect(record.setupUrl, provider).toMatch(/^https?:\/\//);
        expect(formatted, provider).toContain(needsForm ? 'Create or review it here:' : 'Setup information:');
        expect(setup.recommendedSetupUrl, provider).toMatch(/^https?:\/\//);
        expect(setup.setupUrls.length, provider).toBeGreaterThan(0);
      }

      for (const setupUrl of record.setupUrls ?? []) {
        expect(new URL(setupUrl.url).protocol, provider).toBe('https:');
      }

      for (const permission of record.permissions) {
        expect(permission.trim().length, `${provider}: ${permission}`).toBeGreaterThan(20);
        expect(permission, provider).not.toMatch(/^(read|write|admin|full access|valid token)\.?$/i);
      }
    }
  });

  it('connects reCAPTCHA by the declared environment when only the repository scope is known', () => {
    const context = { project: 'example', environment: 'preview', scope: 'owner/example' };
    const example = connectionSetupDetails('google-recaptcha', context).credentialExample;
    expect(example).toBe('hv_connections provider="google-recaptcha" action="add" project="example" environment="preview"');
    expect(formatConnectionGuidance('google-recaptcha', context)).toContain(example);
  });

  it('documents the AWS Secrets Manager default credential chain honestly', () => {
    const guidance = formatConnectionGuidance('aws-secrets');
    const metadata = secretManagerRegistry.getMetadata('aws-secrets');

    expect(metadata?.credentials?.supportsNativeCliAuth).toBe(true);
    expect(guidance).toContain('AWS SDK default credential chain');
    expect(guidance).toContain('shared profiles and SSO');
    expect(guidance).toContain('web identity');
    expect(guidance).toContain('ECS task credentials');
    expect(guidance).toContain('EC2 instance role');
    expect(guidance).not.toContain('profiles, SSO, and instance roles are not read');
  });

  it('tells users the Cloudflare token type, URL, permissions, and scoped connect command', () => {
    const guidance = formatConnectionGuidance('cloudflare', { scope: 'invoiceperfect.com' });

    expect(guidance).toContain('Cloudflare Account API Token');
    expect(guidance).toContain('Cloudflare User API Token');
    expect(guidance).toContain('single User API Token');
    expect(guidance).toContain('no second token is needed');
    expect(guidance).toContain('registrarApiToken');
    expect(guidance).toContain('CLOUDFLARE_REGISTRAR_API_TOKEN');
    expect(guidance).toContain('DNS, custom domains, and email routing');
    expect(guidance).toContain('Registrar/domain purchase');
    expect(guidance).toContain('Create pre-filled Account API Token');
    expect(guidance).toContain('https://dash.cloudflare.com/?to=%2F%3Aaccount%2Fapi-tokens');
    expect(guidance).toContain('permissionGroupKeys=');
    expect(guidance).toContain('Create pre-filled User API Token');
    expect(guidance).toContain('https://dash.cloudflare.com/profile/api-tokens');
    expect(guidance).toContain('cfat_');
    expect(guidance).toContain('cfut_');
    expect(guidance).toContain('Zone -> Zone -> Read');
    expect(guidance).toContain('Zone -> Zone Settings -> Read or Edit');
    expect(guidance).toContain('Zone -> DNS -> Edit.');
    expect(guidance).toContain('Zone Resources must be Include -> Specific zone -> the target domain');
    expect(guidance).toContain('Email Routing Rules');
    expect(guidance).toContain('Email Routing Addresses');
    expect(guidance).toContain('Registrar write permissions');
    expect(guidance).toContain('Account API Tokens cannot be used for Registrar');
    expect(guidance).toContain('narrow both selectors before creating the token');
    expect(guidance).toContain('scope="invoiceperfect.com"');
    expect(guidance).not.toContain('scope="example.com"');
    expect(guidance).toContain('accountId');
    expect(guidance).toContain('Do not use the legacy Global API Key');
  });

  it('pre-fills Cloudflare base DNS permissions for user and account tokens', () => {
    const expectedPermissions = [
      { key: 'zone', type: 'read' },
      { key: 'zone_settings', type: 'read' },
      { key: 'dns', type: 'edit' },
      { key: 'account_settings', type: 'read' },
      { key: 'workers_routes', type: 'edit' },
      { key: 'workers_scripts', type: 'edit' },
      { key: 'dynamic_redirect', type: 'edit' },
    ];

    for (const [kind, value] of Object.entries(CLOUDFLARE_TOKEN_URLS)) {
      const url = new URL(value);
      expect(JSON.parse(url.searchParams.get('permissionGroupKeys') ?? 'null'), kind).toEqual(expectedPermissions);
      expect(url.searchParams.get('name'), kind).toBe('Hypervibe DNS and domains');
    }

    const user = new URL(CLOUDFLARE_TOKEN_URLS.user);
    expect(user.searchParams.get('accountId')).toBe('*');
    expect(user.searchParams.get('zoneId')).toBe('all');

    const account = new URL(CLOUDFLARE_TOKEN_URLS.account);
    expect(account.searchParams.get('to')).toBe('/:account/api-tokens');
    expect(account.searchParams.has('accountId')).toBe(false);
    expect(account.searchParams.has('zoneId')).toBe(false);
  });

  it('sends a missing GitHub connection to the browser sign-in, with no key to create', () => {
    const setup = connectionSetupDetails('github', { project: 'livetrainer', scope: 'davejohnson/livetrainer' });
    const hint = formatConnectionGuidance('github', { project: 'livetrainer', scope: 'davejohnson/livetrainer' });

    expect(setup.credentialExample).toBe('hv_connections project="livetrainer" provider="github" scope="davejohnson/livetrainer" action="connect"');
    expect(setup.recommendedSetupUrl).toBeUndefined();
    expect(setup.setupUrls).toEqual([]);
    expect(setup.roles).toBeUndefined();
    expect(hint).toContain('Connect with: hv_connections project="livetrainer" provider="github" scope="davejohnson/livetrainer" action="connect".');
    // The package key belongs to hosts that pull a private image; nobody else is told about it.
    for (const text of [JSON.stringify(setup), hint]) {
      expect(text).not.toContain('github.com/settings/');
      expect(text).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|HYPERVIBE_GITHUB_PACKAGES_TOKEN|read:packages|packageReadToken|classic|personal access/i);
    }
  });

  it('adds the Railway image key to the sign-in only when the host needs it', () => {
    const both = connectionSetupDetails('github', {
      project: 'livetrainer',
      scope: 'davejohnson/livetrainer',
      requiredCredentialKeys: ['apiToken', 'packageReadToken'],
    });
    const keyUrl = both.roles![0]!.creationUrl;

    expect(both.credentialExample).toBe('hv_connections project="livetrainer" provider="github" scope="davejohnson/livetrainer" action="connect"');
    expect(both.roles!.map(role => role.credentialKey)).toEqual(['packageReadToken']);
    expect(new URL(keyUrl).searchParams.get('scopes')).toBe('read:packages');
    expect(new URL(keyUrl).searchParams.get('description')).toBe('livetrainer: HYPERVIBE_GITHUB_PACKAGES_TOKEN (read:packages)');
    expect(both.setupUrls).toEqual([`Create the Railway image key: ${keyUrl}`]);
    expect(both.notes!.at(-1)).toContain('Railway also needs one pasted key to pull the app\'s private image');
    expect(both.notes!.at(-1)).toContain('hv_connections project="livetrainer" provider="github" action="connect" role="packageReadToken"');
    expect(JSON.stringify(both)).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|scopes=repo/);
  });

  it('asks only for the Railway image key once GitHub is connected, naming the connection that receives it', () => {
    const signIn = connectionSetupDetails('github', { project: 'livetrainer', requiredCredentialKeys: ['packageReadToken'] });
    const savedForRepository = connectionSetupDetails('github', {
      project: 'livetrainer', scope: 'davejohnson/livetrainer', requiredCredentialKeys: ['packageReadToken'],
    });

    expect(signIn.credentialExample).toBe(
      'hv_connections project="livetrainer" provider="github" action="connect" role="packageReadToken"'
    );
    expect(savedForRepository.credentialExample).toBe(
      'hv_connections project="livetrainer" provider="github" scope="davejohnson/livetrainer" action="connect" role="packageReadToken"'
    );
    expect(signIn.recommendedSetupUrl).toBe(signIn.roles![0]!.creationUrl);
    expect(new URL(signIn.recommendedSetupUrl!).searchParams.get('scopes')).toBe('read:packages');
    expect(signIn.setupUrls).toEqual([signIn.recommendedSetupUrl]);
    expect(signIn.requiredPermissions).toEqual(['read:packages']);
    expect(signIn.tokenType).toContain('Railway');
    expect(signIn.notes).toEqual([expect.stringContaining('Needed only for apps hosted on Railway')]);
  });

  it('explains the fast scoped Stripe sandbox workflow and restricted-key permissions', () => {
    const guidance = formatConnectionGuidance('stripe', { scope: 'development-personas' });

    expect(guidance).toContain('Switch to sandbox -> Create sandbox');
    expect(guidance).toContain('rk_test_');
    expect(guidance).toContain('Products, Prices, and Webhook Endpoints: Write');
    expect(guidance).toContain('Customers and Subscriptions: Write');
    expect(guidance).toContain('database.seedCommand');
    expect(guidance).toContain('scope="development-personas"');
    expect(guidance).not.toContain('scope="development"');
    expect(guidance).toContain('.env.stripe.development');
  });

  it('keeps provider-specific token guidance actionable', () => {
    const expectations: Record<string, string[]> = {
      railway: [
        'https://railway.com/account/tokens',
        'No workspace',
        'create projects, services, environments, variables, databases, domains, and deployments',
      ],
      sendgrid: [
        'https://app.sendgrid.com/settings/api_keys',
        'mail.send',
        'whitelabel.read',
        'Full Access',
      ],
      cloudrun: [
        'https://console.cloud.google.com/iam-admin/serviceaccounts',
        'roles/run.admin',
        'roles/iam.serviceAccountUser',
        'roles/artifactregistry.admin',
        'gcsAccess="inspect"',
        'roles/storage.viewer',
        'gcsAccess="lifecycle"',
        'preserves reviewed exclusions',
        'roles/storage.admin',
        'memorystoreAccess="inspect"',
        'roles/redis.viewer',
        'roles/compute.networkViewer',
        'queueAccess="lifecycle"',
        'roles/pubsub.editor',
        'adminAuth="default"',
        'domain-mapping API',
        'multi-value A/AAAA/CNAME',
      ],
      cloudsql: [
        'https://console.cloud.google.com/iam-admin/serviceaccounts',
        'roles/cloudsql.viewer',
        'roles/cloudsql.admin',
        'roles/cloudsql.client',
      ],
      memorystore: [
        'https://console.cloud.google.com/iam-admin/serviceaccounts',
        'roles/redis.viewer',
        'roles/redis.admin',
        'roles/compute.networkViewer',
        'roles/compute.networkUser',
        'roles/serviceusage.serviceUsageConsumer',
        'redis.googleapis.com',
        'Direct VPC egress',
        'cloudrun',
        'memorystoreAccess="inspect"',
        'credentialsRef="file:/absolute/path/memorystore.json"',
      ],
      rds: [
        'https://console.aws.amazon.com/iam/home#/security_credentials',
        'AWS IAM access key',
        'rds:DescribeDBInstances',
        'ec2:AuthorizeSecurityGroupIngress',
        'ec2:RevokeSecurityGroupIngress',
        'exact default-VPC workload network',
        'credentialsRef="file:/absolute/path/rds.json"',
      ],
      stripe: [
        'https://dashboard.stripe.com/apikeys',
        'sk_test_',
        'sk_live_',
        'rk_test_',
        'rk_live_',
        'Webhook Endpoints',
      ],
      'aws-secrets': [
        'https://docs.aws.amazon.com/secretsmanager/',
        'secretsmanager:GetSecretValue',
        'secretsmanager:ListSecrets',
      ],
      'azure-postgres': [
        'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
        'Microsoft Entra application service principal',
        'Microsoft.DBforPostgreSQL/flexibleServers/read',
        'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules/read',
        'start/end are 0.0.0.0',
        'credentialsRef="file:/absolute/path/azure-postgres.json"',
      ],
      s3: [
        'https://console.aws.amazon.com/iam/home#/security_credentials',
        's3:CreateBucket',
        's3:PutBucketPublicAccessBlock',
        'AWS_PROFILE',
        'hv_connections provider="s3"',
      ],
      gcs: [
        'https://console.cloud.google.com/iam-admin/serviceaccounts',
        'roles/storage.admin',
        'gcloud auth application-default login',
        'hv_connections provider="gcs"',
      ],
      azureblob: [
        'Microsoft Entra service principal',
        'Storage Account Contributor',
        'listKeys',
        'several are accessible',
        'hv_connections provider="azureblob"',
      ],
    };

    for (const [provider, expectedSnippets] of Object.entries(expectations)) {
      const guidance = formatConnectionGuidance(provider);
      for (const snippet of expectedSnippets) {
        expect(guidance, `${provider}: ${snippet}`).toContain(snippet);
      }
    }
  });

});

describe('credentialFieldsFromSchema', () => {
  it('keeps hosting geography out of connection forms', () => {
    const expected = {
      cloudrun: ['projectId', 'credentials'],
      s3: ['authMode', 'accessKeyId', 'secretAccessKey'],
      gcs: ['authMode', 'credentials'],
      azureblob: ['authMode', 'tenantId', 'subscriptionId', 'clientId', 'clientSecret'],
    };

    for (const [provider, fields] of Object.entries(expected)) {
      const metadata = providerRegistry.get(provider)!.metadata;
      expect(credentialFieldsFromSchema(metadata.credentialsSchema, {
        exclude: metadata.credentials?.agentManagedKeys,
      })?.map(({ name }) => name), provider).toEqual(fields);
    }
  });

  it('lets storage adapters reuse the matching primary cloud connection', () => {
    expect(providerRegistry.connectionProviders('s3')).toEqual(['s3']);
    expect(providerRegistry.connectionProviders('gcs')).toEqual(['gcs', 'cloudrun']);
    expect(providerRegistry.connectionProviders('azureblob')).toEqual(['azureblob']);
  });

  it('describes required, optional, secret, multiline, and choice fields', () => {
    const schema = z.object({
      apiToken: z.string().min(1),
      workspaceId: z.string().optional(),
      credentials: z.string().describe('Service account JSON'),
      authMode: z.enum(['account', 'user']).default('account'),
    });

    expect(credentialFieldsFromSchema(schema)).toEqual([
      { name: 'apiToken', label: 'API Token', required: true, sensitive: true, inputKind: 'secret' },
      { name: 'workspaceId', label: 'Workspace ID', required: false, sensitive: false, inputKind: 'text' },
      {
        name: 'credentials',
        label: 'Credentials',
        required: true,
        sensitive: true,
        inputKind: 'multilineSecret',
        description: 'Service account JSON',
      },
      {
        name: 'authMode',
        label: 'Auth Mode',
        required: false,
        sensitive: false,
        inputKind: 'choice',
        options: ['account', 'user'],
      },
    ]);
  });

  it('unwraps a refined object schema', () => {
    const schema = z.object({ token: z.string() }).refine((value) => value.token.length > 0);
    expect(credentialFieldsFromSchema(schema)?.[0]).toMatchObject({
      name: 'token',
      required: true,
      sensitive: true,
    });
  });

  it('returns an empty descriptor list for providers that need no credentials', () => {
    expect(credentialFieldsFromSchema(z.object({}))).toEqual([]);
  });

  it('omits form metadata for schemas that cannot be represented safely', () => {
    expect(credentialFieldsFromSchema(z.union([z.string(), z.object({ token: z.string() })]))).toBeUndefined();
  });
});
