export interface CredentialPage {
  setupUrl: string;
  setupDocsUrl: string;
}

/** Pair the suggested form with its public source. Only the guide is for agents to read. */
export const CREDENTIAL_PAGES = {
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
    // Repository access comes from the browser sign-in. This is the one key still pasted when private package access is needed.
    { issuer: 'GitHub', sourceVariable: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', credentialKey: 'packageReadToken', destinationRole: 'package-read',
      page: { purpose: 'read private GitHub Packages for your app' },
      description: 'Key that reads private GitHub Packages (read:packages): the GitHub sign-in cannot read GitHub Packages',
      permissions: ['read:packages'], creationUrl: CREDENTIAL_PAGES.githubPackages.setupUrl },
  ],
};

const pluginRoles = new Map<string, RegisteredRole[]>();

export function registerPluginCredentialRoles(provider: string, providerRoles: CredentialRole[]): void {
  pluginRoles.set(provider, providerRoles.map((role) => ({ ...role } as RegisteredRole)));
}

export function unregisterPluginCredentialRoles(provider: string): void {
  pluginRoles.delete(provider);
}

export function connectionRoles(provider: string, selected?: readonly string[]): CredentialRole[] {
  const registered = roles[provider] ?? pluginRoles.get(provider) ?? [];
  return registered.filter(role => !selected || (role.credentialKey && selected.includes(role.credentialKey)))
    .map(({ page, ...role }) => role);
}

/** Only a management key may be implicit. Package access must be requested separately. */
export function pastedKeyRole(provider: string, key?: string) {
  const registered = roles[provider] ?? pluginRoles.get(provider);
  return registered?.find((role): role is PastedKeyRole =>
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
