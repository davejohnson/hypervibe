import { AwsEngineCredentialsSchema } from '../adapters/providers/aws/aws-engine.adapter.js';
import { awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { buildAwsOwnerVault, locateAwsOwnerVault } from '../adapters/providers/aws/tofu/aws-owner-vault.js';
import type { EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { signInToAws } from './aws-sign-in.js';
import { awsOwnerAccess, resolveOwnerAuthority } from './owner-vault-access.js';
import { awsOwnerVaultLocation, ownerVaultMarker } from './owner-vault-locations.js';
import type { PrepareOwnerVault } from './owner-vault-setup.js';

export const prepareAwsOwnerVault: PrepareOwnerVault = async (ctx, params, repository, environment) => {
  const { project } = params;
  const saved = ctx.repos.connections.findBestVerifiedMatch('aws', repository);
  if (!saved) return { blocked: 'Connect the project to AWS before setting up owner recovery.' };
  const credentials = AwsEngineCredentialsSchema.safeParse(ctx.secretStore.decryptObject(saved.credentialsEncrypted));
  if (!credentials.success) return { blocked: 'Reconnect the project to AWS before setting up owner recovery.' };
  const account = credentials.data.accountId;
  const region = params.spec.environments[params.environmentName]?.hosting.region ?? credentials.data.region;
  const owner = await resolveOwnerAuthority(ctx, { project: project.name, repository, target: { provider: 'aws', account, region } });
  if ('blocked' in owner) return owner;
  const marker = ownerVaultMarker(owner.scope.repositoryId, project.name);
  const setup = awsOwnerVaultLocation(account, region, marker, owner.principal);
  const state: EngineStateIdentity = { provider: 'aws', projectId: project.id, environmentId: 'owner-' + marker, partition: 'project-shared' };
  const local = awsOwnerAccess(owner.auth).credentials;
  async function signIn() {
    const signed = await signInToAws({ region, waitMs: 1_000 });
    if (signed.status !== 'signed_in') return { blocked: signed.status === 'waiting' ? 'Finish AWS owner sign-in at ' + signed.url : signed.message } as const;
    if (signed.session.accountId !== account) return { blocked: 'The AWS owner signed in to a different account.' } as const;
    return signed.session;
  }
  let reader = local;
  if (await locateAwsOwnerVault(setup, reader) === 'unknown') {
    // The local owner has data access through the vault policy only after the vault exists.
    const signed = await signIn();
    if ('blocked' in signed) return { blocked: signed.blocked };
    reader = signed;
  }
  return { backend: awsEngineBackend, configuration: buildAwsOwnerVault(setup), environmentId: environment.id, state,
    ownerId: owner.principalId, label: setup.bucket + ' and ' + setup.alias + ' in AWS account ' + account + ' (' + region + '), accessible to ' + owner.principal,
    repository, inspect: () => locateAwsOwnerVault(setup, reader), administrator: async () => {
      const session = await signIn();
      if ('blocked' in session) return { blocked: session.blocked };
      return { env: { AWS_ACCESS_KEY_ID: session.accessKeyId, AWS_SECRET_ACCESS_KEY: session.secretAccessKey,
        AWS_SESSION_TOKEN: session.sessionToken, AWS_REGION: region }, redact: [session.accessKeyId, session.secretAccessKey, session.sessionToken] };
    } };
};
