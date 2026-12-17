import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { configurationDigest } from '../../engine/opentofu/workspace.js';
import { changedPaths } from '../../engine/opentofu/plan-mapping.js';
import type { EngineConfiguration } from '../../../domain/ports/infrastructure-engine.port.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import { GcpBootstrapClient, type GcpIamBinding } from './gcp-bootstrap.client.js';
import { CI_RELEASE_ACCOUNT_ID, CI_RELEASE_PROJECT_ROLES, CI_SCHEDULE_START_PERMISSIONS, CI_SCHEDULE_START_ROLE_ID, ciReleaseIdentity,
  ciTrustCondition, ciWorkloadIdentityProvider, type GcpCiReleaseScope } from './tofu/gcp-ci.backend.js';

export interface RecordedCiIdentity { repository: string; provider: string; releaseIdentity: string }
const poolAddress = 'google_iam_workload_identity_pool.ci_github';
const providerAddress = 'google_iam_workload_identity_pool_provider.ci_github';
const accountAddress = 'google_service_account.ci_release';
const roleAddress = 'google_project_iam_custom_role.ci_schedule_start';

export interface CiReleaseTransfer { before: string; after: string; provider: string }

/** Imports establish existing resource identities. The only permitted cloud
 * change is the exact provider condition verified against the GitHub transfer. */
export function verifyCiTransferPlan(raw: unknown, move: CiReleaseTransfer, imports: EngineConfiguration['imports']) {
  const row = z.object({ address: z.string(), type: z.string(), name: z.string(), index: z.unknown().optional(), module_address: z.unknown().optional(),
    mode: z.literal('managed'), previous_address: z.never().optional(),
    deposed: z.never().optional(), deposed_key: z.never().optional(), provider_name: z.string(),
    change: z.object({ actions: z.tuple([z.enum(['update', 'no-op'])]), importing: z.object({ id: z.string() }).optional(),
      before: z.record(z.string(), z.unknown()), after: z.record(z.string(), z.unknown()), after_unknown: z.unknown() }) });
  const parsed = z.object({ resource_changes: z.array(row) }).safeParse(raw);
  if (!parsed.success) return false;
  let found = false;
  for (const resource of parsed.data.resource_changes) {
    const { address, provider_name, change } = resource;
    if (change.importing && change.importing.id !== imports?.[address]) return false;
    if (address !== providerAddress) {
      if (change.actions[0] !== 'no-op') return false;
      continue;
    }
    const updating = move.before !== move.after;
    if (found || resource.type !== 'google_iam_workload_identity_pool_provider' || resource.name !== 'ci_github' ||
      'index' in resource || 'module_address' in resource || provider_name !== 'registry.opentofu.org/hashicorp/google' ||
      change.before.id !== move.provider || change.before.attribute_condition !== move.before ||
      !isDeepStrictEqual(change.after, { ...change.before, attribute_condition: move.after }) ||
      change.actions[0] !== (updating ? 'update' : 'no-op') ||
      !isDeepStrictEqual(changedPaths(change.before, change.after, change.after_unknown), updating ? [['attribute_condition']] : [])) return false;
    found = true;
  }
  return found;
}

const legacyMapping = { 'google.subject': 'assertion.sub', 'attribute.repository': 'assertion.repository', 'attribute.ref': 'assertion.ref' };
const numericMapping = { 'google.subject': 'assertion.sub', 'attribute.repository_id': 'assertion.repository_id' };
const nativeUnknown = 'Google could not verify the existing GitHub release identity. Review its project, repository and access before continuing.';
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(nativeUnknown);
  return result.data;
}
function hasGrant(policy: GcpIamBinding[], role: string, member: string) {
  return policy.some(binding => !binding.condition && binding.role === role && binding.members.includes(member));
}

/** Accept only the exact historical repository rule or a union of declared, generated release workflows. */
function matchesCurrentScopes(input: { repository: string; repositoryId: string; releases: GcpCiReleaseScope[] }, condition: string) {
  const prefix = "assertion.repository_id == '" + input.repositoryId + "' && assertion.repository == '" + input.repository + "' && (";
  if (!condition.startsWith(prefix) || !condition.endsWith(')')) return false;
  const remaining = new Set(input.releases.map(release => ciTrustCondition({ ...input, releases: [release] }).slice(prefix.length, -1)));
  let body = condition.slice(prefix.length, -1);
  while (body) {
    const clause = [...remaining].find(scope => body === scope || body.startsWith(scope + ' || '));
    if (!clause) return false;
    if (body === clause) return true;
    remaining.delete(clause);
    body = body.slice(clause.length + ' || '.length);
  }
  return false;
}

function workflowScopes(condition: string): GcpCiReleaseScope[] {
  return [...condition.matchAll(/\(assertion\.environment == '([A-Za-z0-9_-]+)' && assertion\.ref == 'refs\/heads\/([A-Za-z0-9_./-]+)'/g)]
    .flatMap(([, environmentName, branch]) => [false, true].map(autoDeploy => ({ environmentName: environmentName!, branch: branch!, autoDeploy })));
}

/** A new environment cannot be isolated while the old shared identity still trusts its workflow. */
export async function verifyScopedReleaseBoundary(input: {
  number: string; token: string; repository: string; repositoryId: string; environmentName: string;
}): Promise<void> {
  const name = ciWorkloadIdentityProvider(input.number);
  const response = await fetchWithRetry('https://iam.googleapis.com/v1/' + name, { headers: { Authorization: 'Bearer ' + input.token } });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(nativeUnknown + ' Google returned HTTP ' + response.status + '.');
  const provider = checked(z.object({ name: z.literal(name), state: z.string(), disabled: z.boolean().optional(),
    attributeCondition: z.string().optional(), attributeMapping: z.record(z.string(), z.string()).optional() }), await response.json());
  if (provider.disabled || provider.state === 'DELETED') return;
  const condition = provider.attributeCondition ?? '';
  const releases = workflowScopes(condition);
  if (provider.state !== 'ACTIVE' || !isDeepStrictEqual(provider.attributeMapping, numericMapping)
    || !matchesCurrentScopes({ ...input, releases }, condition)
    || releases.some(release => release.environmentName === input.environmentName)) {
    throw new Error('The existing Google deploy account can still accept this environment’s workflow. Run hv_launch for the live environment to update its GitHub access, then launch this environment again.');
  }
}

export async function reviewCiIdentityAdoption(input: {
  project: string; number: string; repository: string; repositoryId: string; releases: GcpCiReleaseScope[];
  runtimeServiceAccountEmail: string; token: string; configuration: EngineConfiguration;
  recordedIdentities: RecordedCiIdentity[]; previouslySubmitted: boolean; transferredFrom?: string;
}): Promise<{ existingResourceAddresses: string[]; allowImportAddresses?: string[]; allowReplaceAddresses?: string[];
  ciReleaseAdoptionDigest?: string; legacy?: true; ciReleaseTransfer?: CiReleaseTransfer }> {
  const { project, number, recordedIdentities, configuration, transferredFrom } = input;
  if (transferredFrom && (!recordedIdentities.length || recordedIdentities.length !== input.releases.length)) throw new Error(nativeUnknown);
  const headers = { Authorization: 'Bearer ' + input.token };
  async function read(url: string): Promise<unknown> {
    const response = await fetchWithRetry(url, { headers });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(nativeUnknown + ' Google returned HTTP ' + response.status + '.');
    return response.json();
  }
  const client = new GcpBootstrapClient({ accessToken: input.token, fetch, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
  const providerName = ciWorkloadIdentityProvider(number);
  const poolName = providerName.slice(0, providerName.lastIndexOf('/providers/'));
  const iam = 'https://iam.googleapis.com/v1/';
  const roleName = 'projects/' + project + '/roles/' + CI_SCHEDULE_START_ROLE_ID;
  const [account, pool, provider, role] = await Promise.all([client.getServiceAccount(project, CI_RELEASE_ACCOUNT_ID),
    read(iam + poolName), read(iam + providerName), read(iam + roleName)]);
  const present = [account && accountAddress, pool !== undefined && poolAddress, provider !== undefined && providerAddress, role !== undefined && roleAddress]
    .filter((address): address is string => typeof address === 'string');
  if (!recordedIdentities.length) {
    if (present.length && !input.previouslySubmitted) throw new Error('Google already has release resources with these names. Restore this app’s matching release binding to review their adoption.');
    // A first setup interrupted after some successful creates can resume its own native state.
    // Its retained intent alone never admits an import or a duplicate create.
    return { existingResourceAddresses: present };
  }
  const email = ciReleaseIdentity(project);
  if (!recordedIdentities.every(record => (record.repository === input.repository || (transferredFrom && record.repository === transferredFrom))
      && record.provider === providerName && record.releaseIdentity === email)
    || !account || account.disabled || account.displayName !== 'Hypervibe CI releases (image updates only)') throw new Error(nativeUnknown);
  const active = { state: z.literal('ACTIVE'), disabled: z.literal(false).optional() };
  checked(z.object({ name: z.literal(poolName), displayName: z.literal('Hypervibe GitHub Actions'),
    description: z.literal('Keyless CI releases managed by Hypervibe'), mode: z.literal('FEDERATION_ONLY').optional(), ...active }), pool);
  const trust = checked(z.object({ name: z.literal(providerName), displayName: z.literal('GitHub Actions'), ...active,
    oidc: z.object({ issuerUri: z.literal('https://token.actions.githubusercontent.com'), allowedAudiences: z.tuple([]).optional() }).strict(),
    attributeCondition: z.string(), attributeMapping: z.record(z.string(), z.string()) }), provider);
  const legacy = isDeepStrictEqual(trust.attributeMapping, legacyMapping) && trust.attributeCondition === "assertion.repository == '" + input.repository + "'";
  const numericPrefix = "assertion.repository_id == '" + input.repositoryId + "' && assertion.repository == '" + input.repository + "' && (";
  // After an interrupted apply Google may already have the new name. Neither
  // endpoint of the move admits a change to the workflow set or the principal.
  if (transferredFrom) {
    const before = ciTrustCondition({ ...input, repository: transferredFrom });
    if (!isDeepStrictEqual(trust.attributeMapping, numericMapping)
      || (trust.attributeCondition !== before && trust.attributeCondition !== ciTrustCondition(input))) throw new Error(nativeUnknown);
  } else if (!legacy && !(isDeepStrictEqual(trust.attributeMapping, numericMapping) && trust.attributeCondition.startsWith(numericPrefix))) throw new Error(nativeUnknown);
  // Native state can already own an older scope during a failed narrowing. Only
  // its normal in-place update is eligible; an unrecognized scope cannot be imported.
  const managedUpdateOnly = !transferredFrom && !legacy && !matchesCurrentScopes(input, trust.attributeCondition);
  if (managedUpdateOnly) {
    const priorScopes = workflowScopes(trust.attributeCondition);
    if (!input.previouslySubmitted || !matchesCurrentScopes({ ...input, releases: priorScopes }, trust.attributeCondition)) throw new Error(nativeUnknown);
  }
  if (role !== undefined) {
    const observed = checked(z.object({ name: z.literal(roleName), title: z.literal('Hypervibe: switch on a released job schedule'), stage: z.literal('GA'),
      deleted: z.literal(false).optional(), includedPermissions: z.array(z.string()) }), role);
    if (!isDeepStrictEqual(observed.includedPermissions.sort(), [...CI_SCHEDULE_START_PERMISSIONS].sort())) throw new Error(nativeUnknown);
  }

  const [providers, keys, projectPolicy, releasePolicy, runtime] = await Promise.all([
    read(iam + poolName + '/providers'), read(iam + account.name + '/keys?keyTypes=USER_MANAGED'),
    client.getProjectIamPolicy(project), client.getServiceAccountIamPolicy(project, account.uniqueId),
    client.getServiceAccount(project, input.runtimeServiceAccountEmail.split('@')[0]!),
  ]);
  // A pool-wide principal can authenticate through any provider in that pool.
  checked(z.object({ workloadIdentityPoolProviders: z.tuple([z.object({ name: z.literal(providerName) })]), nextPageToken: z.literal('').optional() }), providers);
  checked(z.object({ keys: z.tuple([]).optional() }), keys);
  if (!runtime || runtime.disabled || runtime.email !== input.runtimeServiceAccountEmail) throw new Error(nativeUnknown);
  const runtimePolicy = await client.getServiceAccountIamPolicy(project, runtime.uniqueId);
  const prefix = 'principalSet://iam.googleapis.com/' + poolName;
  const numericMember = prefix + '/attribute.repository_id/' + input.repositoryId;
  const oldMember = prefix + '/attribute.repository/' + input.repository;
  if (releasePolicy.bindings.some(binding => binding.role !== 'roles/iam.workloadIdentityUser' || binding.condition
    || binding.members.some(member => member !== numericMember && member !== oldMember))) throw new Error(nativeUnknown);

  // The pinned Google provider uses the project slug in OpenTofu identity fields even
  // when Google's IAM REST resource names use the permanent project number.
  const providerId = providerName.replace('projects/' + number + '/', 'projects/' + project + '/');
  const imports: Record<string, string> = { [accountAddress]: account.name, [poolAddress]: poolName.replace('projects/' + number + '/', 'projects/' + project + '/'),
    [providerAddress]: providerId };
  if (role !== undefined) imports[roleAddress] = roleName;
  const member = 'serviceAccount:' + email;
  const reviewedRoles = new Set<string>([...CI_RELEASE_PROJECT_ROLES, roleName]);
  const grantedToRelease = (binding: GcpIamBinding) => binding.members.some(value => value === member
    || value === 'principal://iam.googleapis.com/projects/-/serviceAccounts/' + account.uniqueId);
  if (projectPolicy.bindings.some(binding => grantedToRelease(binding) && (binding.condition || !reviewedRoles.has(binding.role)))
    || runtimePolicy.bindings.some(binding => grantedToRelease(binding) && (binding.condition || binding.role !== 'roles/iam.serviceAccountUser'))) {
    throw new Error('The existing release account has additional access to the Google project or runtime identity. Review those grants before allowing a GitHub workflow to use it.');
  }
  for (const file of ['project-setup.tf.json', 'ci-release.tf.json']) {
    const { resource } = configuration.files[file] as { resource: Record<string, Record<string, Record<string, string>>> };
    for (const [key, grant] of Object.entries(resource.google_project_iam_member ?? {})) {
      if (grant.project === project && grant.member === member && grant.role && hasGrant(projectPolicy.bindings, grant.role, member)) {
        imports['google_project_iam_member.' + key] = [project, grant.role, member].join(' ');
      }
    }
    for (const [key, grant] of Object.entries(resource.google_service_account_iam_member ?? {})) {
      const bindings = grant.service_account_id === account.name && grant.member === numericMember ? releasePolicy.bindings
        : grant.service_account_id === runtime.name && grant.member === member ? runtimePolicy.bindings : undefined;
      if (bindings && grant.role && grant.member && hasGrant(bindings, grant.role, grant.member)) {
        imports['google_service_account_iam_member.' + key] = [grant.service_account_id, grant.role, grant.member].join(' ');
      }
    }
    for (const [key, service] of Object.entries(resource.google_project_service ?? {})) {
      const name = 'projects/' + number + '/services/' + service.service;
      const observed = checked(z.object({ name: z.literal(name), state: z.enum(['ENABLED', 'DISABLED']) }),
        await read('https://serviceusage.googleapis.com/v1/' + name));
      if (observed.state === 'ENABLED') imports['google_project_service.' + key] = project + '/' + service.service;
    }
  }
  const legacyGrant = hasGrant(releasePolicy.bindings, 'roles/iam.workloadIdentityUser', oldMember);
  const numericGrant = hasGrant(releasePolicy.bindings, 'roles/iam.workloadIdentityUser', numericMember);
  if (transferredFrom && (legacyGrant || !numericGrant || Object.keys(configuration.resources).some(address => !imports[address])))
    throw new Error('The existing Google release resources or grants differ from the recorded setup. Review those changes separately before moving the repository.');
  const grantAddress = 'google_service_account_iam_member.ci_github';
  if (legacyGrant && !numericGrant) imports[grantAddress] = [account.name, 'roles/iam.workloadIdentityUser', oldMember].join(' ');
  const existingResourceAddresses = Object.keys(imports);
  if (managedUpdateOnly) delete imports[providerAddress];
  configuration.imports = imports;
  return { existingResourceAddresses, allowImportAddresses: Object.keys(imports),
    ...(transferredFrom && { ciReleaseTransfer: { before: trust.attributeCondition, after: ciTrustCondition(input), provider: providerId } }),
    ...(legacyGrant && !numericGrant && { allowReplaceAddresses: [grantAddress] }),
    ...(legacy && { legacy: true as const }),
    ciReleaseAdoptionDigest: configurationDigest({ resources: {}, files: { identity: { account: account.uniqueId, runtime: runtime.uniqueId,
      condition: trust.attributeCondition, mapping: trust.attributeMapping, legacyGrant: hasGrant(releasePolicy.bindings, 'roles/iam.workloadIdentityUser', oldMember) } } }) };
}
