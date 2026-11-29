import { locateAwsOwnerVault } from '../adapters/providers/aws/tofu/aws-owner-vault.js';
import { googleVaultProjectNumber, locateGoogleOwnerVault } from '../adapters/providers/gcp/tofu/gcp-owner-vault.js';
import { ownerTargetSchema, type OwnerTarget, type OwnerVault } from '../domain/plan/owner-state.contract.js';
import { locateAzureOwnerVault } from '../adapters/providers/azure/tofu/azure-owner-vault.js';
import { AZURE_SCOPES } from '../adapters/providers/azure/azure-ops.client.js';
import type { CommandContext } from './context.js';
import { awsOwnerAccess, resolveOwnerAuthority } from './owner-vault-access.js';
import { awsOwnerVaultLocation, azureOwnerVaultLocation, googleOwnerVaultLocation, ownerVaultMarker } from './owner-vault-locations.js';

/** Resolve the normal setup location on a fresh device. Enrollment still verifies the native controls and the existing journal. */
export async function discoverOwnerVault(ctx: CommandContext, input: { project: string; repository: string; target: OwnerTarget }):
Promise<{ vault: OwnerVault } | { blocked: string }> {
  const parsed = ownerTargetSchema.safeParse(input.target);
  if (!parsed.success) return { blocked: 'Select the cloud account and placement of the existing owner vault.' };
  const target = parsed.data;
  const owner = await resolveOwnerAuthority(ctx, { project: input.project, repository: input.repository, target });
  if ('blocked' in owner) return owner;
  const marker = ownerVaultMarker(owner.scope.repositoryId, input.project);
  const unknown = { blocked: 'The cloud could not confirm the existing owner vault in this account and placement. Check access and the selected target, or select the existing custom vault explicitly.' };
  try {
    let result: OwnerVault | 'absent' | 'pending' | 'unknown';
    if (target.provider === 'aws') {
      const location = awsOwnerVaultLocation(target.account, target.region, marker, owner.principal);
      result = await locateAwsOwnerVault(location, awsOwnerAccess(owner.auth).credentials);
    } else if (target.provider === 'gcp') {
      if (!owner.googleToken) return unknown;
      const number = await googleVaultProjectNumber(target.project, owner.googleToken);
      if (!number) return unknown;
      const location = googleOwnerVaultLocation(target.project, number, target.region, marker, owner.principal);
      result = await locateGoogleOwnerVault(location, owner.googleToken);
    } else {
      const location = azureOwnerVaultLocation(target.subscription, target.tenant, marker);
      const access = await owner.azureCredential?.getToken(AZURE_SCOPES.arm);
      if (!access?.token) return unknown;
      result = await locateAzureOwnerVault(location, access.token);
    }
    if (result === 'absent') return { blocked: 'The cloud confirmed the standard owner vault is absent at this location. Check the selected account and placement, or select the existing custom vault explicitly.' };
    if (result === 'pending') return { blocked: 'The cloud is still setting up this owner vault. Retry recovery when its original setup has completed.' };
    return result === 'unknown' ? unknown : { vault: result };
  } catch { return unknown; }
}
