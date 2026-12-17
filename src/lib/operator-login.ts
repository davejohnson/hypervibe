import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalJsonSha256 } from './canonical-json.js';

export type LoginProvider = 'cloudrun' | 'aws' | 'azure';
export interface OperatorLogin {
  project: string;
  repository?: string;
  key: string;
  identity?: string;
  /** Human-readable account label (e.g. email or AWS principal) stored encrypted beside identity. */
  account?: string;
  isCurrent?: () => boolean;
  renewGoogleUser?: (email?: string) => Promise<string>;
  signInGoogle?: () => Promise<string>;
  googleToken?: (interactive: boolean) => Promise<string>;
}

/**
 * Thrown when a command needs interactive browser sign-in under a coding agent
 * that shows links in chat instead of auto-opening browser tabs.
 */
export class SignInWaitingError extends Error {
  constructor(
    public readonly details: {
      provider: LoginProvider;
      url: string;
      project?: string;
      account?: string;
    },
    message: string,
  ) {
    super(message);
    this.name = 'SignInWaitingError';
  }
}

export function isSignInWaitingError(error: unknown): error is SignInWaitingError {
  return error instanceof SignInWaitingError;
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

/** A removal preview survives automatic token renewal, but never an explicit account switch. */
export function removalOperator(project: { id: string; name: string }, provider: LoginProvider) {
  const login = operatorLogin(provider, project.name);
  if (login?.isCurrent && !login.isCurrent()) throw new Error('The project sign-in changed. Preview the removal again.');
  return canonicalJsonSha256([project.id, provider, login?.key]);
}

export function requireSameOperator(expected: string | undefined, actual: string, provider: LoginProvider) {
  if (!actual || (expected && expected !== actual)) {
    throw new Error('Use the account you chose for this project, or ask to switch accounts with hv_connections action="login" provider="' + provider + '".');
  }
}
