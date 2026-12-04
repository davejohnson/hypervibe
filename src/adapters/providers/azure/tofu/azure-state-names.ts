import { canonicalJsonSha256 } from '../../../../lib/canonical-json.js';

export const azureStateGroup = (account: string) => 'hv-state-' + account.slice(4);

export function azureProjectStateNames(repository: string, project: string, subscription: string, tenant: string, appGroup: string) {
  const suffix = canonicalJsonSha256([repository.toLowerCase(), project, subscription, tenant, appGroup]);
  const account = 'hvst' + suffix.slice(0, 20);
  return { account, group: azureStateGroup(account), vault: 'hv-st-' + suffix.slice(0, 18) };
}

/** Pre-multi-host plans use the exact unsuffixed domain partition. */
export function isAzureDomainStateId(environment: string, id: string) {
  const prefix = environment + '-domain';
  return id === prefix || id.startsWith(prefix + '-') && /^[a-f0-9]{20}$/.test(id.slice(prefix.length + 1));
}
