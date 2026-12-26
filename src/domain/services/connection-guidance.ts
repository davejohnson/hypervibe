import { CREDENTIAL_PAGES, connectionRoles, isCredentialForm, type CredentialPage, type CredentialRole } from './connection-roles.js';
import { z } from 'zod';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';
import { recaptchaProvider, scopedRecaptchaProject } from '../spec/recaptcha.js';

const connectRecaptcha = `hv_connections provider="${recaptchaProvider}" action="add"`;

const CLOUDFLARE_DNS_TOKEN_PERMISSIONS = [
  { key: 'zone', type: 'read' },
  { key: 'zone_settings', type: 'read' },
  { key: 'dns', type: 'edit' },
  { key: 'account_settings', type: 'read' },
  // Maintenance pages and migration cutovers run as a Cloudflare Worker on the app's hostname.
  { key: 'workers_routes', type: 'edit' },
  { key: 'workers_scripts', type: 'edit' },
  // Canonical hostname redirects (e.g. www -> apex) use Cloudflare Single Redirects.
  { key: 'dynamic_redirect', type: 'edit' },
];
const CLOUDFLARE_DNS_PERMISSION_QUERY = encodeURIComponent(JSON.stringify(CLOUDFLARE_DNS_TOKEN_PERMISSIONS));

const CLOUDFLARE_TOKEN_GUIDE = 'https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/';

/** Official Cloudflare template URLs with Hypervibe's base DNS permissions pre-selected. */
export const CLOUDFLARE_TOKEN_URLS = {
  user: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${CLOUDFLARE_DNS_PERMISSION_QUERY}&accountId=%2A&zoneId=all&name=Hypervibe%20DNS%20and%20domains`,
  account: `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${CLOUDFLARE_DNS_PERMISSION_QUERY}&name=Hypervibe%20DNS%20and%20domains`,
} as const;

const GITHUB_SIGN_IN_COMMAND = 'hv_connections provider="github" action="connect"';

function onlyGitHubPackageKey(keys?: string[]): boolean {
  return keys?.length === 1 && keys[0] === 'packageReadToken';
}

function githubPackageKeyCommand(scope?: string): string {
  return `hv_connections provider="github"${scope ? ` scope="${scope}"` : ''} action="connect" role="packageReadToken"`;
}

/** A documentation or login link alone does not mean a person needs a key. */
export type ConnectionGuidance = {
  provider: string;
  displayName: string;
  tokenType: string;
  setupUrls?: Array<{ label: string; url: string }>;
  permissions: string[];
  credentialExample: string;
  notes?: string[];
} & (
  | ({ setupMethod: 'manual' | 'prefilled' } & CredentialPage)
  | { setupMethod: 'sign-in' | 'bootstrap' | 'native' | 'reference'; setupUrl?: string; setupDocsUrl?: never }
);

/** Non-secret context only; repository identity is a label, not an access grant. */
export interface ConnectionGuidanceContext {
  environment?: string;
  scope?: string;
  project?: string;
  repositoryUrl?: string;
  /** Provider-native non-secret identities, when independently known. */
  accountId?: string;
  zoneId?: string;
}

export interface ConnectionSetupDetails {
  setupMethod: ConnectionGuidance['setupMethod'];
  roles?: Array<CredentialRole & { tokenLabel: string }>;
  provider: string;
  project?: string;
  scope?: string;
  displayName?: string;
  tokenType?: string;
  recommendedSetupUrl?: string;
  setupDocsUrl?: string;
  setupUrls: string[];
  requiredPermissions: string[];
  credentialExample: string;
  notes?: string[];
}

export type CredentialInputKind = 'text' | 'secret' | 'multilineSecret' | 'choice';

/**
 * A provider-neutral description of one credential field. Clients use this to
 * render connection forms without importing provider knowledge or schemas.
 */
export interface CredentialFieldDescriptor {
  name: string;
  label: string;
  required: boolean;
  sensitive: boolean;
  inputKind: CredentialInputKind;
  options?: string[];
  description?: string;
}

function unwrapSchema(schema: z.core.$ZodType): z.core.$ZodType {
  let current = schema;
  while (true) {
    if (current instanceof z.ZodPipe) {
      // Refinements and brands retain their schema in v4; transforms use pipes.
      current = current.in instanceof z.ZodTransform ? current.out : current.in;
      continue;
    }
    if (
      current instanceof z.ZodOptional
      || current instanceof z.ZodNullable
      || current instanceof z.ZodDefault
      || current instanceof z.ZodCatch
      || current instanceof z.ZodPrefault
      || current instanceof z.ZodReadonly
    ) {
      current = current.unwrap();
      continue;
    }
    return current;
  }
}

function credentialFieldLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/);
  const acronyms: Record<string, string> = {
    api: 'API',
    aws: 'AWS',
    gcp: 'GCP',
    id: 'ID',
    json: 'JSON',
    oauth: 'OAuth',
    url: 'URL',
  };
  return words
    .map((word) => acronyms[word.toLowerCase()] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}

function isSensitiveCredentialField(name: string): boolean {
  if (/(?:kind|mode|type)$/i.test(name)) {
    return false;
  }
  return /(token|key|secret|password|credential|private|connection(?:url|string))/i.test(name);
}

function enumOptions(schema: z.core.$ZodType): string[] | undefined {
  if (schema instanceof z.ZodEnum) {
    return [...new Set(schema.options.filter((value): value is string => typeof value === 'string'))];
  }
  return undefined;
}

/**
 * Derive a safe form contract from a provider-owned Zod credential schema.
 * Schemas which cannot be represented as an object are intentionally omitted;
 * clients can fall back to credentialsRef for those providers.
 */
export function credentialFieldsFromSchema(
  schema: z.ZodTypeAny,
  options: { exclude?: readonly string[] } = {}
): CredentialFieldDescriptor[] | undefined {
  const objectSchema = unwrapSchema(schema);
  if (!(objectSchema instanceof z.ZodObject)) {
    return undefined;
  }

  const excluded = new Set(options.exclude ?? []);
  return Object.entries(objectSchema.shape).filter(([name]) => !excluded.has(name)).map(([name, rawField]) => {
    const field = rawField as z.core.$ZodType;
    const unwrapped = unwrapSchema(field);
    const options = enumOptions(unwrapped);
    const sensitive = isSensitiveCredentialField(name);
    const inputKind: CredentialInputKind = options
      ? 'choice'
      : sensitive && /(credentials|private.*key)/i.test(name)
        ? 'multilineSecret'
        : sensitive
          ? 'secret'
          : 'text';
    const description = z.globalRegistry.get(field)?.description ?? z.globalRegistry.get(unwrapped)?.description;

    return {
      name,
      label: credentialFieldLabel(name),
      required: !z.safeParse(field, undefined).success,
      sensitive,
      inputKind,
      ...(options ? { options } : {}),
      ...(description ? { description } : {}),
    };
  });
}

const GUIDANCE: Record<string, ConnectionGuidance> = {
  [recaptchaProvider]: {
    setupMethod: 'native',
    provider: recaptchaProvider, displayName: 'Google reCAPTCHA',
    tokenType: 'The app’s Google sign-in, Google Application Default Credentials when no account is selected, or a private reference to a service account in the selected Google project',
    setupUrl: 'https://docs.cloud.google.com/recaptcha/docs/access-control',
    permissions: [
      'Connection verification reads the Google project (resourcemanager.projects.get) and lists its keys (recaptchaenterprise.keys.list).',
      'Allow recaptchaenterprise.keys.get to inspect a key, recaptchaenterprise.keys.create to create one, and recaptchaenterprise.keys.update to change its domains. Only installations that declare a legacy secret need recaptchaenterprise.keys.retrievelegacysecretkey.',
    ],
    credentialExample: `${connectRecaptcha} scope="owner/repository#gcp:google-project-id"`,
    notes: ['Enable the reCAPTCHA Enterprise API in the Google project that owns the keys.'],
  },
  'gcp-dns': {
    setupMethod: 'native',
    provider: 'gcp-dns', displayName: 'Google Cloud DNS', tokenType: 'A verified Google connection or application default credentials for the exact DNS project',
    setupUrl: 'https://docs.cloud.google.com/dns/docs/access-control',
    permissions: ['Read the selected managed zone and its record sets; create and read DNS changes; create, update and delete record sets only in the selected zone. Connection verification also lists managed zones.'],
    credentialExample: 'hv_connections provider="gcp-dns" action="add"',
    notes: ['Prefer an existing verified scoped Google connection. Hypervibe resolves available default credentials privately; no separate OpenTofu or cloud CLI operation is required.',
      'Select the exact DNS project and managed-zone name in environment.dns. DNS changes require a saved approved OpenTofu plan. Zone creation and DNSSEC changes are unavailable.'],
  },
  route53: {
    setupMethod: 'native',
    provider: 'route53', displayName: 'Amazon Route 53', tokenType: 'An AWS default credential chain or scoped IAM access credentials, including a session token when required',
    setupUrl: 'https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/access-control-managing-permissions.html',
    permissions: ['Verify the account with sts:GetCallerIdentity. Allow route53:GetHostedZone, ListResourceRecordSets, GetDNSSEC and ChangeResourceRecordSets for the exact hosted zone, plus GetChange for its changes.'],
    credentialExample: 'hv_connections provider="route53" action="add"',
    notes: ['An existing compatible verified AWS connection can be reused after its native account matches. Hosting can use another provider.',
      'Select the exact hosted-zone ID and account in environment.dns; Hypervibe manages the pinned OpenTofu runtime.'],
  },
  'azure-dns': {
    setupMethod: 'reference',
    provider: 'azure-dns', displayName: 'Azure DNS', tokenType: 'A saved service principal with subscriptionId, tenantId, clientId and clientSecret',
    setupUrl: 'https://learn.microsoft.com/en-us/azure/dns/dns-protect-zones-recordsets',
    permissions: ['Read the subscription identity and exact public DNS zone; grant record management permissions scoped to that zone, for example the DNS Zone Contributor role.'],
    credentialExample: 'hv_connections provider="azure-dns" action="add" credentialsRef="file:/absolute/path/azure-dns.json"',
    notes: ['Azure DNS currently requires a service principal that works with both observation and the engine. Generic default-chain authentication is unavailable.',
      'Select the full zone ARM ID, subscription and resource group in environment.dns. Hypervibe does not automatically register resource providers or create zones.'],
  },
  appstoreconnect: {
    setupMethod: 'manual',
    provider: 'appstoreconnect',
    displayName: 'App Store Connect',
    tokenType: 'App Store Connect team API key (keyId + issuerId + .p8 private key)',
    ...CREDENTIAL_PAGES.appstoreconnect,
    permissions: [
      'Create a Team Key under Users and Access -> Integrations (only Account Holder or Admin can generate one).',
      'App Manager role covers TestFlight groups/testers, builds, metadata, and App Store submissions.',
      'Use Admin role if Hypervibe should register bundle IDs and enable capabilities declared in the ios spec — Certificates, Identifiers & Profiles access requires it.',
    ],
    credentialExample: 'hv_connections provider="appstoreconnect" credentialsRef="file:/absolute/path/appstoreconnect.json"',
    notes: [
      'The JSON must include keyId, issuerId, and privateKey. The .p8 private key can only be downloaded once.',
      'Individual (per-user) keys do not work for provisioning operations; use a Team Key.',
    ],
  },
  'aws-secrets': {
    setupMethod: 'native',
    provider: 'aws-secrets',
    displayName: 'AWS Secrets Manager',
    tokenType: 'AWS SDK default credential chain or explicit IAM access key (accessKeyId/secretAccessKey, plus sessionToken for temporary STS credentials)',
    setupUrl: CREDENTIAL_PAGES.aws.setupUrl,
    setupUrls: [
      {
        label: 'Open IAM security credentials to create or rotate an access key',
        url: CREDENTIAL_PAGES.aws.setupUrl,
      },
      {
        label: 'Review the AWS access-key security guidance',
        url: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html',
      },
      {
        label: 'Review Secrets Manager authentication and permissions',
        url: 'https://docs.aws.amazon.com/secretsmanager/',
      },
    ],
    permissions: [
      'secretsmanager:GetSecretValue and secretsmanager:ListSecrets for read-only resolution (ListSecrets is required for connection verification and hv_secrets).',
    ],
    credentialExample: 'hv_connections provider="aws-secrets"',
    notes: [
      'Prefer temporary STS credentials when your organization can issue them. Never create or use root-user access keys.',
      'With credentials omitted, Hypervibe uses the AWS SDK default provider chain: environment variables, shared profiles and SSO, web identity, ECS task credentials, or an EC2 instance role.',
      'For unattended automation, pass an explicit credentialsRef JSON containing accessKeyId and secretAccessKey, plus sessionToken when using temporary STS credentials.',
      'The secret access key is shown only when it is created. Save it outside the repository.',
    ],
  },
  'azure-postgres': {
    setupMethod: 'manual',
    provider: 'azure-postgres',
    displayName: 'Azure Database for PostgreSQL',
    tokenType: 'Microsoft Entra application service principal (tenantId, clientId, and clientSecret) for one Azure subscription',
    ...CREDENTIAL_PAGES.azure,
    setupUrls: [
      {
        label: 'Create or review the Microsoft Entra application',
        url: CREDENTIAL_PAGES.azure.setupUrl,
      },
      {
        label: 'Microsoft Entra service-principal setup guide',
        url: 'https://learn.microsoft.com/en-us/entra/identity-platform/howto-create-service-principal-portal',
      },
      {
        label: 'PostgreSQL Flexible Server ARM operations',
        url: 'https://learn.microsoft.com/en-us/rest/api/postgresql/',
      },
      {
        label: 'PostgreSQL Flexible Server firewall behavior',
        url: 'https://learn.microsoft.com/en-us/azure/postgresql/security/security-firewall-rules',
      },
    ],
    permissions: [
      'At the exact resource-group scope, grant Microsoft.Resources/subscriptions/resourceGroups/read.',
      'Grant Microsoft.DBforPostgreSQL/flexibleServers/read, write, and delete plus Microsoft.DBforPostgreSQL/flexibleServers/databases/read and write.',
      'Grant Microsoft.DBforPostgreSQL/flexibleServers/firewallRules/read and write so Hypervibe can install the reviewed Azure-services access rule required by Azure-hosted workloads.',
      'Resource-group Contributor is a broader fallback. Prefer a custom role containing only the operations above when your organization supports custom roles.',
    ],
    credentialExample: 'hv_connections provider="azure-postgres" credentialsRef="file:/absolute/path/azure-postgres.json"',
    notes: [
      'The JSON file contains only tenantId, subscriptionId, clientId, and clientSecret. Resource-group identity, location, and server shape are lifecycle state, never credentials.',
      'Hypervibe places PostgreSQL in the exact resource group owned by the same Azure Container Apps environment. This lifecycle intentionally rejects non-Azure hosting until a different network contract is implemented.',
      'Hypervibe creates one Flexible Server, one logical app database, and a firewall rule whose start/end are 0.0.0.0. Microsoft defines that rule as access from Azure services; it includes other customers’ Azure resources, so strong generated database credentials remain essential.',
      'The generated administrator credential and connection URL are encrypted in local component state and never returned in plans, receipts, logs, or repo bindings.',
      'Client secrets expire. Store this JSON outside the repository, rotate before expiry, and reconnect with the replacement value.',
    ],
  },
  azureblob: {
    setupMethod: 'native',
    provider: 'azureblob',
    displayName: 'Azure Blob Storage',
    tokenType: 'Azure default credential chain (including Azure CLI login), or a Microsoft Entra service principal for unattended automation',
    setupUrl: CREDENTIAL_PAGES.azure.setupUrl,
    setupUrls: [
      {
        label: 'Create or review the Microsoft Entra application',
        url: CREDENTIAL_PAGES.azure.setupUrl,
      },
      {
        label: 'Microsoft Entra service-principal setup guide',
        url: 'https://learn.microsoft.com/en-us/entra/identity-platform/howto-create-service-principal-portal',
      },
      {
        label: 'Azure Storage Account Contributor role',
        url: 'https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/storage',
      },
    ],
    permissions: [
      'Reuse the Azure Container Apps service principal when available; its reviewed subscription-level Contributor setup already covers the deterministic environment resource group and storage accounts.',
      'For a storage-only principal, grant Microsoft.Resources/subscriptions/resourceGroups/read and write, Microsoft.Storage/register/action, and the Storage Account Contributor actions required to create, tag, inspect, and delete accounts in Hypervibe-named resource groups. Subscription Contributor is the broader built-in fallback.',
      'Allow Microsoft.Storage/storageAccounts/listKeys/action so Hypervibe can stream migrations and wire the private container into selected workloads.',
    ],
    credentialExample: 'hv_connections provider="azureblob"',
    notes: [
      'For local use, authenticate through the Azure default credential chain (for example az login), then add the connection without credentials. Hypervibe discovers a sole enabled subscription; when several are accessible, select one with credentials={"authMode":"default","subscriptionId":"<id>"}.',
      'For unattended automation, a standalone connection JSON may contain tenantId, subscriptionId, clientId, and clientSecret. Storage location comes from the spec, and Hypervibe deterministically reuses or creates the environment resource group.',
      'Hypervibe creates a dedicated storage account per declared bucket, disables public blob access, requires HTTPS/TLS 1.2, and creates one private container. The boundary keeps each generated account key scoped to one Hypervibe storage resource.',
      'The account key and generated connection string are runtime secrets. They never enter specs, bindings, plans, receipts, or logs.',
    ],
  },
  cloudflare: {
    setupMethod: 'prefilled',
    provider: 'cloudflare',
    displayName: 'Cloudflare',
    tokenType: 'Cloudflare User API Token as apiToken for simple DNS, custom domains, email routing, and Registrar/domain purchase; or Cloudflare Account API Token as apiToken for durable DNS, custom domains, and email routing automation, with a separate User API Token only when that account-token setup also buys domains',
    setupUrl: CLOUDFLARE_TOKEN_URLS.user,
    setupDocsUrl: CLOUDFLARE_TOKEN_GUIDE,
    setupUrls: [
      {
        label: 'Create pre-filled User API Token for DNS/custom domains; add optional Registrar or email permissions below',
        url: CLOUDFLARE_TOKEN_URLS.user,
      },
      {
        label: 'Create pre-filled Account API Token for durable DNS/custom-domain automation; add optional email permissions below',
        url: CLOUDFLARE_TOKEN_URLS.account,
      },
    ],
    permissions: [
      `For the simplest setup, create a Cloudflare User API Token from the pre-filled Hypervibe template at ${CLOUDFLARE_TOKEN_URLS.user} and map it as apiToken/CLOUDFLARE_API_TOKEN. That one token can manage DNS and custom domains; add the optional permissions below for email routing or Registrar.`,
      `For durable team/service automation that should not be tied to one user, create a Cloudflare Account API Token from the pre-filled Hypervibe template at ${CLOUDFLARE_TOKEN_URLS.account} and map it as apiToken/CLOUDFLARE_API_TOKEN plus accountId/CLOUDFLARE_ACCOUNT_ID.`,
      'For DNS/custom domains with either token type: grant Zone -> Zone -> Read.',
      'For DNS/custom domains with either token type: grant Zone -> DNS -> Edit.',
      'For maintenance pages and traffic changes during migrations, the template includes Zone -> Workers Routes -> Edit and Account -> Workers Scripts -> Edit.',
      'For canonical hostname redirects (such as www to apex): grant Zone -> Single Redirect -> Edit (included in the pre-filled Hypervibe token template).',
      'For Railway/custom-domain verification and some zone lookups: grant Zone -> Zone Settings -> Read or Edit.',
      'For DNS/custom domains with either token type: Zone Resources must be Include -> Specific zone -> the target domain, for example hlspropertycare.com.',
      'For account-scoped permissions: Account Resources must be Include -> Specific account -> the target account. If the template selects all accounts or zones, narrow both selectors before creating the token.',
      'For email routing only: grant Zone -> Zone Settings -> Edit (to enable Email Routing DNS), Zone -> Email Routing Rules -> Edit, and Account -> Email Routing Addresses -> Edit.',
      'For Turnstile widgets only: grant Account -> Turnstile -> Edit, with Account Resources including the account declared in the environment\'s turnstile settings.',
      'For accountId auto-resolution: grant Account -> Account Settings -> Read; otherwise pass accountId/CLOUDFLARE_ACCOUNT_ID explicitly.',
      'For Registrar/domain purchase: grant Registrar write permissions on a Cloudflare User API Token. If apiToken is already that User API Token, no second token is needed. If apiToken is an Account API Token, add a User API Token as registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN because Account API Tokens cannot be used for Registrar.',
    ],
    credentialExample: 'single User API Token: hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID"}; account-token setup that also buys domains: hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID","registrarApiToken":"CLOUDFLARE_REGISTRAR_API_TOKEN"}',
    notes: [
      `Create user tokens with ${CLOUDFLARE_TOKEN_URLS.user} or account tokens with ${CLOUDFLARE_TOKEN_URLS.account}. Both links pre-fill the token name, Zone Read, Zone Settings Read, DNS Edit, Workers Routes Edit, Workers Scripts Edit, Single Redirect Edit and Account Settings Read.`,
      'User API Tokens are fine for DNS, custom domains, and email routing, and are the simplest path when Hypervibe may also register domains. New user tokens use the documented cfut_ prefix.',
      'Account API Tokens are for durable service-principal style automation that should survive an individual user leaving the account. New account tokens use the documented cfat_ prefix (older tokens are unprefixed and still work). Cloudflare lists Registrar as NOT supported by Account API Tokens, so account-token setups need a User API Token only for Registrar/domain purchase.',
      'If the spec does not purchase/register domains, omit registrarApiToken. If apiToken is a User API Token with Registrar permissions, omit registrarApiToken even when registering domains.',
      'For either token type, review the pre-filled permissions and narrow resources to the intended account and zone before creating it. Cloudflare does not document template keys for Hypervibe\'s optional Email Routing, Load Balancing, or Registrar permissions, so add those manually only when the spec needs them. Cloudflare token verification only proves the token is active, not that it has these permissions — missing permissions surface at plan/apply time.',
      'Use the token secret itself as apiToken/CLOUDFLARE_API_TOKEN; do not use the token name or token id. Do not use the legacy Global API Key.',
    ],
  },
  cloudrun: {
    setupMethod: 'bootstrap',
    provider: 'cloudrun',
    displayName: 'Google Cloud Run',
    tokenType: 'Google Cloud service account JSON key',
    setupUrl: CREDENTIAL_PAGES.gcp.setupUrl,
    permissions: [
      'Grant roles/run.admin on the target Google Cloud project so Hypervibe can create/update Cloud Run services and jobs.',
      'Grant roles/iam.serviceAccountUser on the runtime service account.',
      'Grant roles/cloudbuild.builds.editor so Hypervibe can run Cloud Build builds.',
      'Grant roles/artifactregistry.admin when Hypervibe should create the Docker repository; roles/artifactregistry.writer is enough if the repository already exists.',
      'Grant roles/serviceusage.serviceUsageAdmin so Hypervibe can auto-enable required APIs.',
      'Grant roles/cloudsql.client when using Cloud SQL, plus roles/cloudsql.admin if Hypervibe provisions the instance.',
      'Grant roles/cloudscheduler.admin when using cron jobs.',
      'Grant roles/pubsub.editor when using queues.',
      'For read-only GCS inventory, explicitly prepare gcsAccess="inspect" to enable storage.googleapis.com and grant roles/storage.viewer.',
      'For GCS create, object transfer, or teardown, explicitly prepare gcsAccess="lifecycle" to grant roles/storage.admin to the deploy identity and, when configured, roles/storage.objectUser to the distinct runtime identity. These grants apply across the project. Hypervibe preserves reviewed exclusions for temporary database exports.',
      'For read-only Memorystore inventory, explicitly prepare memorystoreAccess="inspect" to enable Redis/Compute APIs and grant roles/redis.viewer plus roles/compute.networkViewer.',
      'For Memorystore create or teardown, explicitly prepare memorystoreAccess="lifecycle" to grant roles/redis.admin, roles/compute.networkViewer, and roles/compute.networkUser after reviewing that broader project-scoped access.',
      'For Pub/Sub queue lifecycle, explicitly prepare queueAccess="lifecycle" to enable pubsub.googleapis.com and grant roles/pubsub.editor. Other preparation modes never add that role.',
      'Grant roles/logging.viewer and roles/logging.viewAccessor for logs.',
      'Native custom domains use the Cloud Run domain-mapping API covered by roles/run.admin. The connected identity must also be authorized for the verified base domain before apply.',
    ],
    credentialExample: 'hv_connections provider="cloudrun" credentialsRef="file:/absolute/path/cloudrun.json"',
    notes: [
      'Run hv_connections action="prepare" when Hypervibe should enable APIs and grant these roles. After the credential-free preview, prefer confirm=true with adminAuth="default" to use existing Google Application Default Credentials; explicit one-time admin credential references remain available. GCS, Memorystore, and Pub/Sub access are staged independently and never added by another capability.',
      'The connection JSON contains only projectId and credentials. Hypervibe uses us-central1 when environments.<name>.hosting.region is omitted; an agent may declare another supported region in the spec.',
      'Cloud Run native domain mappings are available only in Google-supported regions. Hypervibe blocks before DNS mutation in other regions; use a separately declared external HTTPS load balancer there.',
      'Cloud Run returns a multi-value A/AAAA/CNAME record set for the mapping. Hypervibe keeps those traffic records DNS-only while Google validates ownership and manages TLS.',
      'Google recommends short-lived credentials over long-lived service account JSON keys; if you use a JSON key, rotate it and grant only the roles above.',
    ],
  },
  cloudsql: {
    setupMethod: 'manual',
    provider: 'cloudsql',
    displayName: 'Google Cloud SQL',
    tokenType: 'Google Cloud service account JSON key',
    ...CREDENTIAL_PAGES.gcp,
    permissions: [
      'Grant roles/cloudsql.viewer to the connected service account so connection verification can list and inspect Cloud SQL instances.',
      'Grant roles/cloudsql.client to the connected service account so hv_db_query can open its operation-scoped authenticated connector.',
      'Also grant roles/cloudsql.admin when Hypervibe should create or delete Cloud SQL instances and logical databases through hv_plan/hv_apply.',
      'The Cloud Run runtime service account separately needs roles/cloudsql.client when deployed services connect through /cloudsql.',
      'The sqladmin.googleapis.com API must already be enabled — hv_connections provider="cloudrun" action="prepare" enables it.',
    ],
    credentialExample: 'hv_connections provider="cloudsql" credentialsRef="file:/absolute/path/cloudsql.json"',
  },
  memorystore: {
    setupMethod: 'manual',
    provider: 'memorystore',
    displayName: 'Google Cloud Memorystore',
    tokenType: 'Compatible verified Cloud Run Google identity, or a standalone Google Cloud service account JSON key',
    ...CREDENTIAL_PAGES.gcp,
    permissions: [
      'Grant roles/redis.viewer for connection verification and live observation of Memorystore instances.',
      'Grant roles/redis.admin when Hypervibe should create and delete Memorystore instances through hv_plan/hv_apply.',
      'Grant roles/compute.networkViewer so plan/apply can prove the selected existing VPC and subnet, and roles/compute.networkUser so Cloud Run can attach Direct VPC egress.',
      'Grant serviceusage.services.use on the target project (roles/serviceusage.serviceUsageConsumer is the standard role) and enable redis.googleapis.com before connecting.',
      'When reusing Cloud Run credentials, preview hv_connections provider="cloudrun" action="prepare" memorystoreAccess="inspect" for inventory or memorystoreAccess="lifecycle" for create/delete, then explicitly confirm the reviewed preparation.',
      'Declare cache.region/network/subnetwork/tier/size in hv_spec. Hypervibe verifies the existing network and configures Cloud Run Direct VPC egress; it never creates a VPC or subnet implicitly.',
    ],
    credentialExample: 'hv_connections provider="memorystore" credentialsRef="file:/absolute/path/memorystore.json"',
    notes: [
      'If the project already has a verified cloudrun connection, Hypervibe reuses it; no second Google service-account key is required.',
      'The connection JSON contains authentication only: projectId and credentials (the service-account JSON as a string). Placement belongs under environments.<name>.cache in hv_spec; omitted placement defaults new caches to us-central1 and the existing default VPC/default regional subnet.',
      'Hypervibe creates private-IP Redis with AUTH enabled and transit encryption disabled. Access is limited by the selected VPC, so never treat the resulting REDIS_URL as internet reachable.',
      'Google recommends short-lived credentials over service-account JSON keys. If a key is required, rotate it and grant only the project roles above.',
    ],
  },
  database: {
    setupMethod: 'reference',
    provider: 'database',
    displayName: 'External database',
    tokenType: 'database connection URL',
    permissions: ['Use a database user with the least privileges required for the intended hv_db query or migration operation.'],
    credentialExample: 'hv_connections provider="database" credentialsRef="dotenv:/absolute/path/.env#DATABASE_URL"',
  },
  aws: {
    setupMethod: 'sign-in',
    provider: 'aws',
    displayName: 'Amazon Web Services',
    tokenType: 'One browser sign-in to AWS (any administrator, including the root user); Hypervibe then creates and stores its own limited deploy access',
    setupUrl: 'https://signin.aws.amazon.com/',
    setupUrls: [{ label: 'AWS sign-in (Hypervibe opens it for you with hv_connections provider="aws" action="connect")', url: 'https://signin.aws.amazon.com/' }],
    permissions: [
      'One-time setup, approved on Hypervibe\'s page right after sign-in: a hypervibe-deploy policy and hypervibe-deploy-<project> role, a hypervibe-app-boundary policy capping every app role, GitHub OIDC for keyless CI, and a hypervibe-local user that can only assume deploy roles.',
      'The deploy role manages ECS/Fargate, Aurora/RDS, S3, EventBridge Scheduler, Step Functions, CodeBuild and Parameter Store under /hypervibe/*; it creates IAM roles only under /hypervibe/app/ with the boundary and cannot change the boundary.',
    ],
    credentialExample: 'hv_connections provider="aws" action="connect"',
    notes: [
      'No AWS CLI or access keys to create: the sign-in session stays in memory and is used once. The local key is created by setup, stored encrypted and never shown.',
      'If AWS shows "400 Bad Request" after "Continue with an active session", the browser holds an expired AWS session: click "Sign out of AWS" on Hypervibe\'s page, then sign in again.',
      'Hypervibe chooses the region from the app\'s other environments (us-east-1 otherwise) and states it.',
    ],
  },
  azure: {
    setupMethod: 'sign-in',
    provider: 'azure',
    displayName: 'Microsoft Azure',
    tokenType: 'One browser sign-in to Azure (an Owner of the subscription); Hypervibe then creates and stores its own limited deploy access',
    setupUrl: 'https://login.microsoftonline.com/',
    setupUrls: [{ label: 'Microsoft sign-in (Hypervibe opens it for you with hv_connections provider="azure" action="connect")', url: 'https://login.microsoftonline.com/' }],
    permissions: [
      'One-time setup, approved on Hypervibe\'s page right after sign-in: registers the Azure services the app uses, creates resource group hv-<project> with the project Key Vault, and app hypervibe-deploy-<project> with GitHub sign-in for keyless CI and a client secret for this computer.',
      'The deploy identity gets roles on hv-<project> only, never the subscription: Contributor, Key Vault Secrets Officer, Storage Blob Data Contributor, and Role Based Access Control Administrator limited to AcrPull, Key Vault Secrets User and Storage Blob Data Contributor for service principals.',
    ],
    credentialExample: 'hv_connections provider="azure" action="connect"',
    notes: [
      'No Azure CLI to install: Microsoft\'s page names the sign-in "Microsoft Azure CLI" because Hypervibe uses that public sign-in. The session stays in memory and is used once.',
      'With several subscriptions, Hypervibe asks which one the app runs in (and is billed to); with one, it uses it.',
      'Hypervibe chooses the region from the app\'s other environments (East US 2 otherwise) and states it. The client secret lasts a year; running connect again renews it.',
    ],
  },
  gcs: {
    setupMethod: 'native',
    provider: 'gcs',
    displayName: 'Google Cloud Storage',
    tokenType: 'Google Application Default Credentials, or service-account JSON for unattended automation',
    setupUrl: CREDENTIAL_PAGES.gcp.setupUrl,
    setupUrls: [
      {
        label: 'Create or review a dedicated Google Cloud service account',
        url: CREDENTIAL_PAGES.gcp.setupUrl,
      },
      {
        label: 'Cloud Storage IAM roles',
        url: 'https://cloud.google.com/storage/docs/access-control/iam-roles',
      },
    ],
    permissions: [
      'Grant roles/storage.admin to the dedicated service account on the target project so Hypervibe can create, label, inspect, empty, and delete its buckets.',
      'Enable storage.googleapis.com in the target project before connecting.',
    ],
    credentialExample: 'hv_connections provider="gcs"',
    notes: [
      'If the project already has a verified cloudrun connection, Hypervibe reuses it; no separate Cloud Storage connection or HMAC key is required.',
      'For local use, run gcloud auth application-default login and gcloud config set project <project-id>, then add the connection without credentials.',
      'For unattended automation, pass the service-account JSON key file directly; Hypervibe derives the project id from that signed credential. Storage location comes from the spec.',
      'Hypervibe enforces uniform bucket-level access and public-access prevention. The service-account JSON is supplied only to selected workloads as a runtime secret and never enters repo bindings or output.',
      'Application Default Credentials can manage and migrate data, but a local gcloud user session is never copied into a workload. Runtime access uses a matching Cloud Run identity or an explicit service account for cross-cloud hosting.',
    ],
  },
  github: {
    setupMethod: 'sign-in',
    provider: 'github',
    displayName: 'GitHub',
    tokenType: 'One browser sign-in to GitHub; nothing to create or paste',
    permissions: [
      'On GitHub\'s page, choose the repositories Hypervibe may use. Hypervibe manages those repositories\' workflows, settings and secrets.',
    ],
    credentialExample: GITHUB_SIGN_IN_COMMAND,
    notes: [
      'Hypervibe shows a short code and opens GitHub; enter the code and approve. Run the command again to finish.',
      'One sign-in per computer covers every project. Run the command again any time to add repositories.',
      'A key saved earlier for one repository keeps working for that repository until it is removed.',
    ],
  },
  local: {
    setupMethod: 'reference',
    provider: 'local',
    displayName: 'Local Docker',
    tokenType: 'local Docker socket path',
    permissions: ['The local user must be able to access the Docker socket.'],
    credentialExample: 'hv_connections provider="local" credentials={"dockerSocket":"/var/run/docker.sock"}',
  },
  rds: {
    setupMethod: 'manual',
    provider: 'rds',
    displayName: 'Amazon RDS',
    tokenType: 'AWS IAM access key (accessKeyId/secretAccessKey, plus sessionToken for temporary STS credentials)',
    ...CREDENTIAL_PAGES.aws,
    permissions: [
      'For verification and observation: rds:DescribeDBInstances, rds:DescribeDBSubnetGroups, ec2:DescribeVpcs, ec2:DescribeSubnets, ec2:DescribeSecurityGroups, and ec2:DescribeSecurityGroupRules.',
      'For operation-scoped hv_db_query access: ec2:AuthorizeSecurityGroupIngress and ec2:RevokeSecurityGroupIngress on the database security group.',
      'For lifecycle management through hv_plan/hv_apply: rds:CreateDBInstance, rds:DeleteDBInstance, rds:AddTagsToResource, ec2:CreateSecurityGroup, ec2:DeleteSecurityGroup, and ec2:CreateTags.',
    ],
    credentialExample: 'hv_connections provider="rds" credentialsRef="file:/absolute/path/rds.json"',
    notes: [
      'RDS desired state is accepted only for ECS-hosted environments. Hypervibe derives region and the exact default-VPC workload network from the persisted ECS binding; it never creates or guesses that hosting network from a database action.',
      'A standalone RDS JSON includes accessKeyId and secretAccessKey, with sessionToken for temporary STS credentials. Legacy region/vpcId/dbSubnetGroupName values must match the bound ECS account, region, and default VPC.',
      'Scope RDS mutation permissions to the intended DB instance ARNs and EC2 mutation permissions to security groups in the intended account, region, and VPC. AWS describe actions generally require Resource="*".',
      'Hypervibe-created RDS instances have one durable PostgreSQL rule from the exact ECS workload security group. hv_db_query may add only the current caller IPv4 /32 under a separate operation-scoped label and removes it after the query.',
      'Prefer temporary STS credentials. IAM user secret access keys are shown only once when created and should be rotated regularly.',
    ],
  },
  s3: {
    setupMethod: 'native',
    provider: 's3',
    displayName: 'Amazon S3',
    tokenType: 'AWS default credential chain (AWS CLI profile, SSO, environment, or instance identity), or an explicit access-key pair for automation',
    setupUrl: CREDENTIAL_PAGES.aws.setupUrl,
    setupUrls: [
      {
        label: 'Create or rotate an IAM access key',
        url: CREDENTIAL_PAGES.aws.setupUrl,
      },
      {
        label: 'Amazon S3 API permissions reference',
        url: 'https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html',
      },
    ],
    permissions: [
      'Grant sts:GetCallerIdentity and s3:ListAllMyBuckets for connection verification and managed-bucket discovery.',
      'Grant s3:CreateBucket, s3:GetBucketLocation, s3:GetBucketTagging, s3:PutBucketTagging, s3:PutBucketPublicAccessBlock, s3:PutEncryptionConfiguration, and s3:DeleteBucket for lifecycle management.',
      'On Hypervibe-created hv-* buckets, grant s3:ListBucket, s3:ListBucketVersions, s3:GetObject, s3:GetObjectVersion, s3:PutObject, s3:DeleteObject, and s3:DeleteObjectVersion for usage observation, migration, and confirmed teardown.',
    ],
    credentialExample: 'hv_connections provider="s3"',
    notes: [
      'If the project already has a verified ecs connection, Hypervibe reuses it; no separate S3 connection or bucket access key is required.',
      'For local use, authenticate normally with the AWS CLI and select a profile through AWS_PROFILE when needed; then add the connection without credentials. Hypervibe uses the AWS SDK default credential chain.',
      'For unattended automation, a standalone connection JSON may contain accessKeyId and secretAccessKey. Storage region comes from the spec. Never use root-user access keys.',
      'Hypervibe creates a private, public-access-blocked, AES-256-encrypted bucket and refuses to adopt an untagged name collision.',
      'Temporary CLI/SSO credentials can manage and migrate data but are never copied into a deployed service. Runtime access uses workload identity or an explicit durable credential.',
    ],
  },
  railway: {
    setupMethod: 'manual',
    provider: 'railway',
    displayName: 'Railway',
    tokenType: 'Railway Account API token (create with "No workspace" selected)',
    ...CREDENTIAL_PAGES.railway,
    permissions: [
      'Account tokens act with your access across workspaces; Hypervibe needs one that can create projects, services, environments, variables, databases, domains, and deployments in the target workspace.',
    ],
    credentialExample: 'hv_connections provider="railway" action="connect"',
    notes: [
      'action="connect" opens a local page that takes the token and stores it encrypted; it is never pasted in chat or kept in the app\'s .env. A token already kept in a private file still works: credentialsRef="dotenv:/absolute/path/.env#HYPERVIBE_RAILWAY_TOKEN".',
      `Create the token at ${CREDENTIAL_PAGES.railway.setupUrl} and select "No workspace" so it is an account token. Hypervibe verifies with the GraphQL me query, which Railway documents as unusable with workspace or project tokens — workspace-scoped tokens fail verification.`,
      'Do NOT use a Project token (from a project\'s settings page): project tokens are scoped to one environment, use a different auth header, and cannot call the account-level API Hypervibe needs.',
      'If multiple workspaces are visible, keep the token in a private file instead and include workspaceId: credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"HYPERVIBE_RAILWAY_TOKEN","workspaceId":"RAILWAY_WORKSPACE_ID"} so projects are created in the right workspace.',
    ],
  },
  sendgrid: {
    setupMethod: 'manual',
    provider: 'sendgrid',
    displayName: 'SendGrid',
    tokenType: 'SendGrid management API key (Restricted Access for domain authentication; separate from the application sending key)',
    ...CREDENTIAL_PAGES.sendgrid,
    permissions: [
      'For domain authentication: whitelabel.read, whitelabel.create, whitelabel.update (SendGrid still names these scopes "whitelabel" even though the UI says Sender Authentication).',
      'For single-sender verification: SendGrid publishes no restricted scope for the /verified_senders API — use a Full Access key for this path; hypervibe checks user.email.* as a best-effort signal.',
      'For event webhook setup: user.webhooks.event.settings.read and user.webhooks.event.settings.update.',
      'For SendGrid Inbound Parse: user.webhooks.parse.settings read/create/delete.',
    ],
    credentialExample: 'hv_connections provider="sendgrid" action="connect"',
    notes: [
      'action="connect" opens a local page that takes the management key and stores it encrypted; it is never pasted in chat or kept in the app\'s .env. A key already kept in a private file still works: credentialsRef="dotenv:/absolute/path/.env#HYPERVIBE_SENDGRID_API_KEY". Setup needs either domain authentication or sender verification; it does not need Mail Send.',
      'Save a separate application key as SENDGRID_API_KEY and declare it as a delegated runtime secret. Use Restricted/Custom Access, Mail Send > Mail Send > Full Access (mail.send), and every other permission No Access. Use separate keys per project/environment.',
      'Never install the management credential into application runtime or widen the sending key for setup or readiness checks. Note some restricted keys cannot call GET /v3/scopes, which fails connection verification even for usable keys.',
    ],
  },
  testmail: {
    setupMethod: 'manual',
    provider: 'testmail',
    displayName: 'Testmail.app',
    tokenType: 'Testmail.app API key and namespace for temporary non-production email testing ({namespace}.{tag}@inbox.testmail.app)',
    ...CREDENTIAL_PAGES.testmail,
    permissions: [
      'Read received test messages in your Testmail.app namespace via https://api.testmail.app/api/json (no DNS or MX record changes required).',
    ],
    credentialExample: 'hv_connections provider="testmail" action="connect"',
    notes: [
      'action="connect" opens a local page where you paste your Testmail.app namespace and API key directly; Hypervibe verifies them live and stores them encrypted, never in chat or the app\'s .env.',
      'A key already stored in a private dotenv file also works: credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiKey":"HYPERVIBE_TESTMAIL_API_KEY","namespace":"HYPERVIBE_TESTMAIL_NAMESPACE"}. Keep management variables under HYPERVIBE_* so deploy env loading does not inject them into deployed apps.',
      'Testmail.app Free Forever includes 100 emails/month, 1-day retention, and unlimited catch-all addresses ({namespace}.{tag}@inbox.testmail.app) with zero DNS changes.',
      'Once connected, read received test emails (with extracted verification links) using hv_logs source="test-inbox" tag="<tag>" waitSeconds=30. Never use a test inbox for production.',
    ],
  },
  stripe: {
    setupMethod: 'manual',
    provider: 'stripe',
    displayName: 'Stripe',
    tokenType: 'Stripe server API key for one environment: a restricted key (rk_test_... for a named sandbox or rk_live_... for production) is preferred; unrestricted sk_test_.../sk_live_... keys also work. Pass it in secretKey with the optional matching publishableKey (pk_test_.../pk_live_...). Legacy global sandboxSecretKey/liveSecretKey fields remain supported',
    ...CREDENTIAL_PAGES.stripe,
    setupUrls: [
      { label: 'Create or replace a named development sandbox', url: 'https://dashboard.stripe.com/' },
      { label: 'Create the selected sandbox API key', url: CREDENTIAL_PAGES.stripe.setupUrl },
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
  'stripe-projects': {
    setupMethod: 'native',
    provider: 'stripe-projects',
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
};

function formLabel(value?: string): string | undefined {
  if (!value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)
    || redactSensitiveString(value) !== value) return undefined;
  return value.trim() || undefined;
}

function limitLabel(value: string, length: number): string {
  return Array.from(value).slice(0, length).join('');
}

/** Resolve only our reviewed form templates; never add guessed provider fields. */
export function connectionSetupUrl(
  template: string,
  options: ConnectionGuidanceContext = {}
): string {
  const project = formLabel(options.project);
  if ((Object.values(CLOUDFLARE_TOKEN_URLS) as string[]).includes(template)) {
    const scope = formLabel(options.scope);
    const context = scope && /^[A-Za-z0-9*.-]{1,253}$/.test(scope) ? scope : project;
    const accountId = options.accountId && /^[a-f0-9]{32}$/i.test(options.accountId) ? options.accountId : undefined;
    const zoneId = options.zoneId && /^[a-f0-9]{32}$/i.test(options.zoneId) ? options.zoneId : undefined;
    if (!context && !accountId && !zoneId) return template;
    const url = new URL(template);
    if (context) url.searchParams.set('name', limitLabel(`Hypervibe DNS and domains: ${context}`, 120));
    if (template === CLOUDFLARE_TOKEN_URLS.user) {
      if (accountId) url.searchParams.set('accountId', accountId);
      if (zoneId) url.searchParams.set('zoneId', zoneId);
    }
    return url.href;
  }
  return template;
}

export function cloudflareTokenForm(kind: 'user' | 'account', context: ConnectionGuidanceContext, permissions?: string): string {
  const url = `${connectionSetupUrl(CLOUDFLARE_TOKEN_URLS[kind], context)} (provider guide: ${CLOUDFLARE_TOKEN_GUIDE})`;
  if (permissions) return `Create a replacement token using this pre-filled form (${permissions}): ${url}`;
  return kind === 'account'
    ? `Create or review Account API Tokens in Cloudflare at Manage Account > Account API Tokens: ${url}`
    : `Create a User API Token in Cloudflare at My Profile > API Tokens: ${url}`;
}

export function getConnectionGuidance(
  provider: string,
  options: ConnectionGuidanceContext = {}
): ConnectionGuidance | undefined {
  const guidance = GUIDANCE[provider];
  if (!guidance || !options.scope && !options.project && !options.repositoryUrl && !options.accountId && !options.zoneId) return guidance;
  const templates = provider === 'cloudflare' ? Object.values(CLOUDFLARE_TOKEN_URLS) : [];
  const replacements = templates.map(template => [template, connectionSetupUrl(template, options)] as const);
  const resolve = (text: string) => replacements.reduce((result, [template, url]) => result.replaceAll(template, url), text);
  return {
    ...guidance,
    ...(guidance.setupUrl ? { setupUrl: resolve(guidance.setupUrl) } : {}),
    ...(guidance.setupUrls ? { setupUrls: guidance.setupUrls.map(entry => ({ ...entry, url: resolve(entry.url) })) } : {}),
    permissions: guidance.permissions.map(resolve),
    ...(guidance.notes ? { notes: guidance.notes.map(resolve) } : {}),
  };
}

function credentialExample(
  guidance: ConnectionGuidance,
  options: ConnectionGuidanceContext & { requiredCredentialKeys?: string[] } = {}
): string {
  let example = guidance.credentialExample;
  switch (guidance.provider) {
    case recaptchaProvider: {
      const project = options.project ? ` project="${options.project}"` : '';
      if (scopedRecaptchaProject(options.scope)) return `${connectRecaptcha}${project} scope="${options.scope}"`;
      if (project) return `${connectRecaptcha}${project} environment="${options.environment ?? '<environment>'}"`;
      return example;
    }
    case 'cloudflare': {
      const required = new Set(options.requiredCredentialKeys ?? []);
      if (options.requiredCredentialKeys && required.has('registrarApiToken')) {
        const credentialsMap = {
          apiToken: 'CLOUDFLARE_API_TOKEN',
          ...(required.has('accountId') ? { accountId: 'CLOUDFLARE_ACCOUNT_ID' } : {}),
          registrarApiToken: 'CLOUDFLARE_REGISTRAR_API_TOKEN',
        };
        example = `hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap=${JSON.stringify(credentialsMap)}`;
      } else if (options.requiredCredentialKeys && required.has('accountId')) {
        example = 'hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID"}';
      } else if (options.requiredCredentialKeys) {
        // Only the token is missing: the local page takes it.
        example = 'hv_connections provider="cloudflare" scope="example.com" action="connect"';
      }
      if (options.scope) example = example.replaceAll('scope="example.com"', `scope="${options.scope}"`);
      break;
    }
    case 'github':
      // With only the key missing, scope names the saved connection that receives it; none means the sign-in.
      if (onlyGitHubPackageKey(options.requiredCredentialKeys)) example = githubPackageKeyCommand(options.scope);
      break;
    case 'database':
      if (options.scope) example = example.replace('provider="database"', `provider="database" scope="${options.scope}"`);
      break;
    case 'appstoreconnect':
      if (options.scope) example = example.replace('provider="appstoreconnect"', `provider="appstoreconnect" scope="${options.scope}"`);
      break;
    case 'stripe':
      if (options.scope) example = example.replace('scope="development"', `scope="${options.scope}"`);
      break;
  }
  if (options.scope && !example.includes(`scope="${options.scope}"`)) {
    example = example.replace(
      `provider="${guidance.provider}"`,
      `provider="${guidance.provider}" scope="${options.scope}"`
    );
  }
  return options.project
    ? example.replace('hv_connections ', `hv_connections project="${options.project}" `)
    : example;
}

export function connectionSetupDetails(
  provider: string,
  options: ConnectionGuidanceContext & { requiredCredentialKeys?: string[] } = {}
): ConnectionSetupDetails {
  const guidance = getConnectionGuidance(provider, options);
  if (!guidance) {
    return {
      provider,
      setupMethod: 'reference',
      ...(options.project ? { project: options.project } : {}),
      ...(options.scope ? { scope: options.scope } : {}),
      setupUrls: [],
      requiredPermissions: [],
      credentialExample: `hv_connections ${options.project ? `project="${options.project}" ` : ''}provider="${provider}" credentialsRef="env:NAME"`,
      notes: [
        'Run hv_connections to see the provider schema and credential fields.',
        'Prefer credentialsRef="env:NAME", credentialsRef="dotenv:/absolute/path/.env#KEY", or credentialsRef="file:/absolute/path" so secrets do not enter chat.',
      ],
    };
  }

  const setupUrls = guidance.setupUrls?.length
    ? guidance.setupUrls.map((entry) => `${entry.label}: ${entry.url}`)
    : guidance.setupUrl ? [guidance.setupUrl] : [];

  const project = formLabel(options.project);
  const environment = formLabel(options.environment);
  const prefix = project ? `${project}${environment ? ` / ${environment}` : ''}: ` : '';
  // GitHub's only pasted key is offered when the caller asks for it (a host that pulls the app's private image).
  const githubKey = provider === 'github' && options.requiredCredentialKeys?.includes('packageReadToken') === true;
  const onlyPackage = githubKey && onlyGitHubPackageKey(options.requiredCredentialKeys);
  const roles = provider === 'github' && !githubKey ? [] : connectionRoles(provider, options.requiredCredentialKeys).map(role => {
    const permissions = [...new Set(role.permissions)].sort();
    const tokenLabel = `${prefix}${role.sourceVariable}${permissions.length ? ` (${permissions.join(', ')})` : ''}`;
    const url = new URL(role.creationUrl);
    if (url.hostname === 'github.com' && url.pathname === '/settings/tokens/new') {
      url.searchParams.set('description', limitLabel(tokenLabel, 255));
    }
    return { ...role, tokenLabel, creationUrl: url.href };
  });
  const keyUrl = githubKey ? roles[0]?.creationUrl : undefined;
  const recommendedSetupUrl = onlyPackage ? keyUrl : guidance.setupUrl ?? guidance.setupUrls?.[0]?.url;
  const setupDocsUrl = githubKey ? CREDENTIAL_PAGES.githubPackages.setupDocsUrl : guidance.setupDocsUrl;
  const notes = onlyPackage ? [`${roles[0]!.description}.`]
    : [...guidance.notes ?? [], ...(keyUrl ? [`Railway also needs one pasted key to pull the app's private image. After signing in, run this command so the person can enter it privately. ${credentialExample(guidance, { ...options, scope: undefined, requiredCredentialKeys: ['packageReadToken'] })}`] : [])];

  return {
    provider,
    ...(options.project ? { project: options.project } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    ...(roles.length ? { roles } : {}),
    displayName: guidance.displayName,
    setupMethod: onlyPackage ? 'prefilled' : guidance.setupMethod,
    tokenType: onlyPackage ? 'GitHub classic key with read:packages, pasted once so Railway can pull the app\'s private image' : guidance.tokenType,
    ...(setupDocsUrl ? { setupDocsUrl } : {}),
    ...(recommendedSetupUrl
      ? { recommendedSetupUrl }
      : {}),
    setupUrls: onlyPackage ? [keyUrl!] : keyUrl ? [...setupUrls, `Create the Railway image key: ${keyUrl}`] : setupUrls,
    requiredPermissions: onlyPackage ? ['read:packages'] : guidance.permissions,
    credentialExample: credentialExample(guidance, options),
    ...(notes.length ? { notes } : {}),
  };
}

/**
 * A GitHub key pasted before the browser sign-in existed lacks access; the sign-in replaces it.
 * `connectionScope` is where that key is saved (null: no scope). A key saved for a repository or owner is used
 * ahead of the sign-in, so the hint names that exact connection and what removing it affects.
 */
export function savedGitHubKeyTooNarrowHint(missingScopes: string[], task: string, connectionScope: string | null): string {
  const affected = connectionScope?.endsWith('/*')
    ? `every ${connectionScope.slice(0, -2)} repository that has no key of its own`
    : connectionScope;
  return [
    `The GitHub key saved earlier cannot ${task} (it lacks ${missingScopes.join(', ')}).`,
    `Sign in instead with ${GITHUB_SIGN_IN_COMMAND}.`,
    connectionScope
      ? `That key is saved for ${connectionScope} and is used ahead of the sign-in until it is removed: hv_connections provider="github" scope="${connectionScope}" action="remove". Removing it moves ${affected} to the sign-in.`
      : 'Signing in replaces it.',
  ].join(' ');
}

export function connectionVerificationMessage(connection: { provider: string; status: string; scope: string | null }) {
  const scope = connection.scope ? ` scope=${JSON.stringify(connection.scope)}` : '';
  return `The saved ${connection.provider} connection is ${connection.status}. Check it with hv_connections provider="${connection.provider}" action="verify"${scope}.`;
}

/** Only confirmed absence calls for setup. See docs/connection-form-links.md#agent-handoff-contract. */
export function connectionFailureOptions(
  failure: { connectionMissing?: boolean },
  provider: string,
  options: ConnectionGuidanceContext = {}
): Partial<ReturnType<typeof connectionSetupOptions>> {
  return failure.connectionMissing ? connectionSetupOptions(provider, options) : { next: ['hv_connections'] };
}

/** Shared application-boundary payload for one missing provider connection. */
export function connectionSetupOptions(
  provider: string,
  options: ConnectionGuidanceContext = {}
) {
  return {
    details: { connectionSetup: connectionSetupDetails(provider, options) },
    hint: formatConnectionGuidance(provider, options),
    next: ['hv_connections'],
  };
}

export function formatConnectionGuidance(
  provider: string,
  options: ConnectionGuidanceContext & { intro?: string } = {}
): string {
  const guidance = getConnectionGuidance(provider, options);
  const scopeText = options.scope ? ` for ${options.scope}` : '';
  if (!guidance) {
    return [
      options.intro ?? `Confirm the ${provider} credential type and permissions${scopeText}.`,
      'Use hv_connections to see the provider schema and use credentialsRef="env:NAME" or credentialsRef="dotenv:/absolute/path/.env#KEY" where possible.',
    ].join(' ');
  }

  const pageLabel = isCredentialForm(guidance.setupMethod) ? 'Create or review it here' : 'Setup information';
  const parts = [
    options.intro ?? `Confirm the ${guidance.displayName} credential type and permissions${scopeText}.`,
    `Token/credential type: ${guidance.tokenType}.`,
    guidance.setupUrls?.length
      ? `${pageLabel}: ${guidance.setupUrls.map((entry) => `${entry.label}: ${entry.url}`).join('; ')}.`
      : guidance.setupUrl ? `${pageLabel}: ${guidance.setupUrl}.` : undefined,
    guidance.setupDocsUrl ? `Public provider guide (setupDocsUrl): ${guidance.setupDocsUrl}.` : undefined,
    `Required permissions: ${guidance.permissions.join(' ')}`,
    guidance.notes?.length ? `Notes: ${guidance.notes.join(' ')}` : undefined,
    `Connect with: ${credentialExample(guidance, options)}.`,
  ].filter(Boolean);
  return parts.join(' ');
}
