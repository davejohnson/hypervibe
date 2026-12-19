export interface CredentialPage {
  setupUrl: string;
  setupDocsUrl: string;
}

/** Pair the suggested form with its public source. Only the guide is for agents to read. */
export const CREDENTIAL_PAGES = {
  appstoreconnect: {
    setupUrl: 'https://appstoreconnect.apple.com/access/integrations/api',
    setupDocsUrl: 'https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api',
  },
  aws: {
    setupUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials',
    setupDocsUrl: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/access-key-self-managed.html',
  },
  azure: {
    setupUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    setupDocsUrl: 'https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials',
  },
  gcp: {
    setupUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    setupDocsUrl: 'https://docs.cloud.google.com/iam/docs/keys-create-delete',
  },
  githubPackages: {
    setupUrl: 'https://github.com/settings/tokens/new?scopes=read:packages',
    setupDocsUrl: 'https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry',
  },
  railway: {
    setupUrl: 'https://railway.com/account/tokens',
    setupDocsUrl: 'https://docs.railway.com/integrations/api',
  },
  sendgrid: {
    setupUrl: 'https://app.sendgrid.com/settings/api_keys',
    setupDocsUrl: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
  },
  testmail: {
    setupUrl: 'https://testmail.app/console',
    setupDocsUrl: 'https://testmail.app/docs',
  },
  stripe: {
    setupUrl: 'https://dashboard.stripe.com/apikeys',
    setupDocsUrl: 'https://docs.stripe.com/keys',
  },
  openaiAdmin: {
    setupUrl: 'https://platform.openai.com/settings/organization/admin-keys',
    setupDocsUrl: 'https://developers.openai.com/api/reference/administration/overview',
  },
} satisfies Record<string, CredentialPage>;

export function keySetupFor(key: string, { setupUrl, setupDocsUrl }: CredentialPage) {
  return { key, recommendedSetupUrl: setupUrl, setupDocsUrl };
}

export function isCredentialForm(method: unknown): method is 'manual' | 'prefilled' {
  return method === 'manual' || method === 'prefilled';
}

export interface CredentialRole {
  issuer: string;
  sourceVariable: string;
  credentialKey?: string;
  destinationRole: 'provider-management' | 'package-read' | 'application-runtime';
  description: string;
  permissions: string[];
  creationUrl: string;
}

export type PastedKeyRole = CredentialRole & { credentialKey: string; page: { purpose: string; hint?: string } };
type RegisteredRole = PastedKeyRole | (CredentialRole & { credentialKey?: never; page?: never });

const roles: Record<string, RegisteredRole[]> = {
  github: [
    // Repository access comes from the browser sign-in. This is the one key still pasted.
    { issuer: 'GitHub', sourceVariable: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', credentialKey: 'packageReadToken', destinationRole: 'package-read',
      page: { purpose: "let Railway pull your app's private image from GitHub" },
      description: 'Key that lets Railway pull the app\'s private image from GitHub. Needed only for apps hosted on Railway: the GitHub sign-in cannot read GitHub Packages',
      permissions: ['read:packages'], creationUrl: CREDENTIAL_PAGES.githubPackages.setupUrl },
  ],
  sendgrid: [
    { issuer: 'SendGrid', sourceVariable: 'HYPERVIBE_SENDGRID_API_KEY', credentialKey: 'apiKey', destinationRole: 'provider-management',
      page: { purpose: 'set up email sending for your app in SendGrid',
        hint: 'Give it the permissions your agent listed for this setup. This is not the key your app sends email with.' },
      description: 'Manage the selected sender, domain or webhook through the Hypervibe connection. Select the permissions for that operation.',
      permissions: [], creationUrl: CREDENTIAL_PAGES.sendgrid.setupUrl },
    { issuer: 'SendGrid', sourceVariable: 'SENDGRID_API_KEY', destinationRole: 'application-runtime',
      description: 'Send email from the declared application runtime.', permissions: ['mail.send'], creationUrl: CREDENTIAL_PAGES.sendgrid.setupUrl },
  ],
  railway: [
    { issuer: 'Railway', sourceVariable: 'HYPERVIBE_RAILWAY_TOKEN', credentialKey: 'apiToken', destinationRole: 'provider-management',
      page: { purpose: 'deploy and manage your app on Railway', hint: 'Select "No workspace" so it is an account token.' },
      description: 'Manage deployments with a Railway account token. Select "No workspace".', permissions: ['your account access across workspaces'],
      creationUrl: CREDENTIAL_PAGES.railway.setupUrl },
  ],
  testmail: [
    { issuer: 'Testmail.app', sourceVariable: 'HYPERVIBE_TESTMAIL_API_KEY', credentialKey: 'apiKey', destinationRole: 'provider-management',
      page: { purpose: 'read temporary test emails for signup, password-reset, and notification checks',
        hint: 'Copy both your Namespace and API Key from the Testmail.app console. Free Forever includes 100 emails/month and unlimited addresses with zero DNS changes.' },
      description: 'Read received test emails for non-production signup, password-reset, and notification checks.',
      permissions: ['read messages in your Testmail namespace'], creationUrl: CREDENTIAL_PAGES.testmail.setupUrl },
    { issuer: 'Testmail.app', sourceVariable: 'TESTMAIL_API_KEY', destinationRole: 'application-runtime',
      description: 'Query received test emails from automated CI smoke tests (for example staging GitHub Actions workflows).',
      permissions: ['read messages in your Testmail namespace'], creationUrl: CREDENTIAL_PAGES.testmail.setupUrl },
  ],
};

export function connectionRoles(provider: string, selected?: readonly string[]): CredentialRole[] {
  return (roles[provider] ?? []).filter(role => !selected || (role.credentialKey && selected.includes(role.credentialKey)))
    .map(({ page, ...role }) => role);
}

/** Only a management key may be implicit. Package access must be requested separately. */
export function pastedKeyRole(provider: string, key?: string) {
  return roles[provider]?.find((role): role is PastedKeyRole =>
    !!role.page && (key ? role.credentialKey === key : role.destinationRole === 'provider-management'));
}

export function keyPageProviders() {
  return Object.keys(roles).flatMap(provider => {
    const role = pastedKeyRole(provider);
    return role ? [{ provider, issuer: role.issuer }] : [];
  });
}

/** Each of these keys is pasted on Hypervibe's local page; the name stays valid for an existing file reference. */
export function localConnectionRoleInputs(provider: string) {
  return connectionRoles(provider).flatMap(role => role.credentialKey ? [{
    envKey: role.sourceVariable, credentialKeys: [role.credentialKey], comment: role.description, connectPage: true,
  }] : []);
}
