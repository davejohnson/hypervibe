/** Reviewed issuer pages shared by provider connections and app keys. */
export const CREDENTIAL_PAGES = {
  appstoreconnect: 'https://appstoreconnect.apple.com/access/integrations/api',
  railway: 'https://railway.com/account/tokens',
  sendgrid: 'https://app.sendgrid.com/settings/api_keys',
  stripe: 'https://dashboard.stripe.com/apikeys',
  openaiAdmin: 'https://platform.openai.com/settings/organization/admin-keys',
} as const;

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

/** GitHub's form for the one key still pasted: read:packages, so Railway can pull the app's private image. */
const GITHUB_PACKAGE_KEY_URL = 'https://github.com/settings/tokens/new?scopes=read:packages';

export type PastedKeyRole = CredentialRole & { credentialKey: string; page: { purpose: string; hint?: string } };
type RegisteredRole = PastedKeyRole | (CredentialRole & { credentialKey?: never; page?: never });

const roles: Record<string, RegisteredRole[]> = {
  github: [
    // Repository access comes from the browser sign-in. This is the one key still pasted.
    { issuer: 'GitHub', sourceVariable: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', credentialKey: 'packageReadToken', destinationRole: 'package-read',
      page: { purpose: "let Railway pull your app's private image from GitHub" },
      description: 'Key that lets Railway pull the app\'s private image from GitHub. Needed only for apps hosted on Railway: the GitHub sign-in cannot read GitHub Packages',
      permissions: ['read:packages'], creationUrl: GITHUB_PACKAGE_KEY_URL },
  ],
  sendgrid: [
    { issuer: 'SendGrid', sourceVariable: 'HYPERVIBE_SENDGRID_API_KEY', credentialKey: 'apiKey', destinationRole: 'provider-management',
      page: { purpose: 'set up email sending for your app in SendGrid',
        hint: 'Give it the permissions your agent listed for this setup. This is not the key your app sends email with.' },
      description: 'Manage the selected sender, domain or webhook through the Hypervibe connection. Select the permissions for that operation.',
      permissions: [], creationUrl: CREDENTIAL_PAGES.sendgrid },
    { issuer: 'SendGrid', sourceVariable: 'SENDGRID_API_KEY', destinationRole: 'application-runtime',
      description: 'Send email from the declared application runtime.', permissions: ['mail.send'], creationUrl: CREDENTIAL_PAGES.sendgrid },
  ],
  railway: [
    { issuer: 'Railway', sourceVariable: 'HYPERVIBE_RAILWAY_TOKEN', credentialKey: 'apiToken', destinationRole: 'provider-management',
      page: { purpose: 'deploy and manage your app on Railway', hint: 'Select "No workspace" so it is an account token.' },
      description: 'Manage deployments with a Railway account token. Select "No workspace".', permissions: ['your account access across workspaces'],
      creationUrl: CREDENTIAL_PAGES.railway },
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
