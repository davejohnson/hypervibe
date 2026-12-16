import { AsyncLocalStorage } from 'node:async_hooks';

export type LoginProvider = 'cloudrun' | 'aws' | 'azure';
export interface OperatorLogin {
  project: string;
  key: string;
  identity?: string;
  isCurrent?: () => boolean;
  renewGoogleUser?: (email?: string) => Promise<string>;
  googleToken?: (interactive: boolean) => Promise<string>;
}

// A command can outlive another project's sign-in. Never switch process.env or a global active account.
export const operatorScope = new AsyncLocalStorage<(provider: LoginProvider) => OperatorLogin | undefined>();

/** Set while a read-only command runs. A status check is often unattended, so
 * it reports that a sign-in is needed and never opens a browser for one. */
export const readOnlyScope = new AsyncLocalStorage<true>();

export function signInNeeded(provider: LoginProvider): string | undefined {
  const cloud = { cloudrun: 'Google', aws: 'AWS', azure: 'Azure' }[provider];
  return readOnlyScope.getStore()
    && `Sign in to ${cloud} for this project with hv_connections action="login" provider="${provider}" first.`;
}

export function operatorLogin(provider: LoginProvider, project?: string): OperatorLogin | undefined {
  const login = operatorScope.getStore()?.(provider);
  if (login && project && login.project !== project) throw new Error('Open the project you want to sign in to and try again.');
  return login;
}

export function requireSameOperator(expected: string | undefined, actual: string, provider: LoginProvider) {
  if (!actual || (expected && expected !== actual)) {
    throw new Error('Use the account you chose for this project, or ask to switch accounts with hv_connections action="login" provider="' + provider + '".');
  }
}
