import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { canonicalJsonSha256 } from './canonical-json.js';

// Explicit allowlists. In particular, an Azure session also has a refresh
// token that must never leave the process that completed the browser flow.
export const operatorAccess = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('cloudrun'), token: z.string().min(1), email: z.email(), expiresAt: z.number().positive() }),
  z.object({ provider: z.literal('aws'), accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1),
    sessionToken: z.string().min(1), accountId: z.string().regex(/^\d{12}$/), identityArn: z.string().min(1), expiresAt: z.iso.datetime() }),
  z.object({ provider: z.literal('azure'), accessToken: z.string().min(1), tenantId: z.string().min(1),
    username: z.string().min(1), expiresAt: z.iso.datetime() }),
]);
export type OperatorAccess = z.infer<typeof operatorAccess>;

export type LoginProvider = 'cloudrun' | 'aws' | 'azure';
export interface OperatorLogin {
  project: string;
  key: string;
  identity?: string;
  isCurrent?: () => boolean;
  readAccess?: () => OperatorAccess | undefined;
  saveAccess?: (session: unknown) => void;
  discardAccess?: () => void;
  renewGoogleUser?: (email?: string) => Promise<string>;
  googleToken?: (interactive: boolean) => Promise<string>;
}

// A command can outlive another project's sign-in. Never switch process.env or a global active account.
export const operatorScope = new AsyncLocalStorage<(provider: LoginProvider) => OperatorLogin | undefined>();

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
