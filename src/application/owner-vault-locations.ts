import { createHash } from 'node:crypto';
import type { OwnerVault } from '../domain/plan/owner-state.contract.js';
import type { AwsVaultSetup } from '../adapters/providers/aws/tofu/aws-owner-vault.js';
import type { GoogleVaultSetup } from '../adapters/providers/gcp/tofu/gcp-owner-vault.js';

export function ownerVaultMarker(repositoryId: string, project: string): string {
  return createHash('sha256').update(repositoryId + '/' + project).digest('hex').slice(0, 24);
}

export function awsOwnerVaultLocation(account: string, region: string, marker: string, principal: string): AwsVaultSetup {
  return { marker, account, region, bucket: 'hv-owner-' + account + '-' + marker, alias: 'alias/hv-owner-' + marker, principal };
}

export function googleOwnerVaultLocation(project: string, number: string, region: string, marker: string, ownerEmail: string): GoogleVaultSetup {
  return { marker, number, project, region, ownerEmail, bucket: 'hv-owner-' + number + '-' + marker, ring: 'hv-owner-' + marker };
}

export function azureOwnerVaultLocation(subscription: string, tenant: string, marker: string): Extract<OwnerVault, { provider: 'azure' }> {
  const suffix = createHash('sha256').update(subscription + '/' + marker).digest('hex');
  return { provider: 'azure', subscription, tenant, resourceGroup: 'hv-owner-' + marker, storageAccount: 'hvowner' + suffix.slice(0, 17),
    container: 'owner-state', vault: 'hv-owner-' + suffix.slice(0, 15), key: 'owner-state' };
}
