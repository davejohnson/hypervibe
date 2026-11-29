import { AsyncLocalStorage } from 'node:async_hooks';
import { configuredGoogleOAuthClient, signInWithGoogle } from '../adapters/providers/gcp/google-browser-signin.js';
import { ownerVaultMarker } from './owner-vault-locations.js';
import { awsOwnerIdentity, azureOwnerIdentity, googleOwnerIdentity, type OwnerAuthority } from '../adapters/providers/owner-vault-identity.js';
export { awsOwnerAccess, type OwnerAuthority } from '../adapters/providers/owner-vault-identity.js';
import { signInToAzure } from './azure-sign-in.js';
import { getExistingAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { ownerVaultSchema, type OwnerScope, type OwnerVault, type OwnerTarget } from '../domain/plan/owner-state.contract.js';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { AwsEngineCredentialsSchema } from '../adapters/providers/aws/aws-engine.adapter.js';
import type { CommandContext } from './context.js';
import { inspectAwsOwnerVault, inspectAzureOwnerVault, inspectGoogleOwnerVault } from '../adapters/providers/owner-vault-observation.js';

export type { OwnerTarget } from '../domain/plan/owner-state.contract.js';
type Target = OwnerTarget | OwnerVault | {provider:'gcp'; project:string} | {provider:'azure';subscription:string;tenant:string;resourceGroup:string};
type Blocked = { blocked: string };

const ownerSessions = new AsyncLocalStorage<Map<string,Promise<OwnerAuthority>>>();
export function withOwnerSession<T>(operation: () => T): T { return ownerSessions.run(new Map(), operation); }

async function googleOwner(scope: OwnerScope): Promise<OwnerAuthority> {
  const key = JSON.stringify(scope);
  const cached = ownerSessions.getStore()?.get(key);
  if (cached) return cached;
  const signIn = async () => {
    try { return await googleOwnerIdentity(scope, await getExistingAdminAccessToken()); }
    catch {
      const client = configuredGoogleOAuthClient();
      if (!client) throw new Error('Connect a Google user account with verified email for this owner vault.');
      return googleOwnerIdentity(scope, await signInWithGoogle({client}));
    }
  };
  const verified = signIn();
  ownerSessions.getStore()?.set(key, verified);
  return verified;
}

export async function resolveOwnerAuthority(ctx: CommandContext, input: { project: string; repository: string; target: Target }): Promise<OwnerAuthority | Blocked> {
  try {
    const repository = input.repository;
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error();
    const github = getGitHubAdapter(repository);
    if ('error' in github) return { blocked: 'Connect GitHub on this device to verify the repository. Use hv_connections action="describe" provider="github" scope="' +
      repository + '" for the setup link, then add the repository-management credential at that scope.' };
    const [owner, name] = repository.split('/');
    const live = await github.adapter.getRepository(owner!, name!);
    if (live.full_name?.toLowerCase() !== repository.toLowerCase() || !Number.isSafeInteger(live.id) || live.id! <= 0) throw new Error();
    const { target } = input;
    const account = target.provider === 'aws' ? target.account : target.provider === 'azure' ? target.subscription : target.project;
    const scope: OwnerScope = { project: input.project, repository: repository.toLowerCase(), repositoryId: String(live.id), account, cloud: target.provider };
    if (target.provider === 'gcp') {
      return await googleOwner(scope);
    }
    if (target.provider === 'aws') {
      const stored = ctx.repos.connections.findBestVerifiedMatch('aws', repository);
      if (!stored) return { blocked: 'Connect this device with hv_connections provider="aws" action="connect" project="' + input.project +
        '" scope="' + repository + '" awsOwnerAccount="' + target.account + '". Review the account access and any new key before confirming.' };
      const connection = AwsEngineCredentialsSchema.parse(ctx.secretStore.decryptObject(stored.credentialsEncrypted));
      return await awsOwnerIdentity(scope, target.region, connection);
    }
    const signed = await signInToAzure({ context: { purpose: 'open the private owner vault for ' + input.project } });
    if (signed.status !== 'signed_in') return { blocked: signed.message };
    return await azureOwnerIdentity(scope, target.tenant, signed.session);
  } catch { return { blocked: 'Hypervibe could not verify the repository, cloud account and local owner identity for this owner vault.' }; }
}

export async function verifyOwnerVault(ctx: CommandContext, input: {project: string; repository: string; vault: OwnerVault; requireRecord?: boolean}): Promise<(OwnerAuthority & {nativeId: string}) | Blocked> {
  const parsed = ownerVaultSchema.safeParse(input.vault);
  if (!parsed.success) return { blocked: 'The owner vault locator is invalid.' };
  const vault = parsed.data;
  const owner = await resolveOwnerAuthority(ctx, { ...input, target: vault });
  if ('blocked' in owner) return owner;
  const marker = ownerVaultMarker(owner.scope.repositoryId, input.project);
  try {
    let nativeId: string;
    if (vault.provider === 'gcp') nativeId = await inspectGoogleOwnerVault(vault, owner, marker, input.requireRecord === true);
    else if (vault.provider === 'aws') nativeId = await inspectAwsOwnerVault(vault, owner, marker, input.requireRecord === true);
    else nativeId = await inspectAzureOwnerVault(vault, owner, marker, input.requireRecord === true);
    return { ...owner, nativeId };
  } catch { return { blocked: 'The cloud did not verify the owner vault’s native identity, private storage, encryption-key access and write protection. Preserve the existing journal.' }; }
}
