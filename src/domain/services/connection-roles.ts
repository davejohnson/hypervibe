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

const roles: Record<string, CredentialRole[]> = {
  github: [
    // Repository access comes from the browser sign-in. This is the one key still pasted.
    { issuer: 'GitHub', sourceVariable: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', credentialKey: 'packageReadToken', destinationRole: 'package-read',
      description: 'Key that lets Railway pull the app\'s private image from GitHub. Needed only for apps hosted on Railway: the GitHub sign-in cannot read GitHub Packages',
      permissions: ['read:packages'], creationUrl: GITHUB_PACKAGE_KEY_URL },
  ],
  sendgrid: [
    { issuer: 'SendGrid', sourceVariable: 'HYPERVIBE_SENDGRID_API_KEY', credentialKey: 'apiKey', destinationRole: 'provider-management',
      description: 'Manage the selected sender, domain or webhook through the Hypervibe connection. Select the permissions for that operation.',
      permissions: [], creationUrl: 'https://app.sendgrid.com/settings/api_keys' },
    { issuer: 'SendGrid', sourceVariable: 'SENDGRID_API_KEY', destinationRole: 'application-runtime',
      description: 'Send email from the declared application runtime.', permissions: ['mail.send'], creationUrl: 'https://app.sendgrid.com/settings/api_keys' },
  ],
  railway: [
    { issuer: 'Railway', sourceVariable: 'HYPERVIBE_RAILWAY_TOKEN', credentialKey: 'apiToken', destinationRole: 'provider-management',
      description: 'Manage deployments with a Railway account token. Select "No workspace".', permissions: ['your account access across workspaces'],
      creationUrl: 'https://railway.com/account/tokens' },
  ],
};

export function connectionRoles(provider: string, selected?: readonly string[]): CredentialRole[] {
  return (roles[provider] ?? []).filter(role => !selected || (role.credentialKey && selected.includes(role.credentialKey)));
}

/** Each of these keys is pasted on Hypervibe's local page; the name stays valid for an existing file reference. */
export function localConnectionRoleInputs(provider: string) {
  return connectionRoles(provider).flatMap(role => role.credentialKey ? [{
    envKey: role.sourceVariable, credentialKeys: [role.credentialKey], comment: role.description, connectPage: true,
  }] : []);
}
