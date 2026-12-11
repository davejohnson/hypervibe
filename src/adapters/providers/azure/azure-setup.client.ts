import { AzureTokens, AZURE_SCOPES, type AzureTokenProvider } from './azure-ops.client.js';
import { isDeepStrictEqual } from 'node:util';
import { azureProjectStateNames } from './tofu/azure-state-names.js';
// Legacy role GUIDs retained so existing Azure setups remain compatible during upgrades.
const OBSERVER_ARM_READER = 'acdd72a7-3385-48ef-bd42-f606fba81ae7';
const OBSERVER_LOG_READER = '3b03c2da-16b3-4a49-8834-0f8130efdd3b';
import { responseFields } from '../../../lib/provider-response-fields.js';
import { redactExactValues } from '../../../utils/redact-exact-values.js';
import { azureCiRoleDefinitions } from './azure-ci-roles.js';
import { inspectAzureCredential, type AzureEngineCredentials, type AzureProjectStateAccess } from './azure-engine.adapter.js';
import crypto from 'crypto';
import os from 'os';
import { azureProjectVaultName } from './tofu/azure-engine.config.js';
import { ARM_SCOPE, GRAPH_SCOPE, azureTokenFor, type AzureSignInSession } from './azure-entra.client.js';

/**
 * How long a client secret Hypervibe issues for this computer stays valid. A leaked secret is useful for at most this
 * long. hv_connections action="connect" issues a new one, after a browser sign-in, once less than a month is left.
 */
export const AZURE_LOCAL_SECRET_DAYS = 90;

/**
 * One-time Azure setup, mirroring AWS: the person signs in once (an Owner of
 * the subscription), approves this exact list, and Hypervibe creates its own
 * limited access. Afterwards the sign-in is not used again.
 *
 * - hv-<project> (resource group): everything Hypervibe builds for the project.
 * - hypervibe-deploy-<project> (app registration and service principal): what
 *   OpenTofu deploys with, from this computer (a client secret stored
 *   encrypted here) and from the repository's GitHub Actions (federated
 *   credentials, no stored secret).
 * - Roles on the resource group only, never on the subscription: Contributor,
 *   Key Vault Secrets Officer (to write the app's secrets), and Role Based
 *   Access Control Administrator limited by a condition to the three data
 *   roles an app's identity needs, for service principals only. It is the
 *   Azure equivalent of the AWS permissions boundary: the deploy identity
 *   cannot grant itself or anyone else Owner, Contributor or role administration.
 */
export const AZURE_SETUP_VERSION = 'azure-v2';
const ARM = 'https://management.azure.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
/** Resource providers the engine uses; registering them is free and needs the subscription Owner, so setup does it. */
export const AZURE_RESOURCE_PROVIDERS = ['Microsoft.App', 'Microsoft.ContainerRegistry', 'Microsoft.DBforPostgreSQL', 'Microsoft.KeyVault',
  'Microsoft.ManagedIdentity', 'Microsoft.Network', 'Microsoft.OperationalInsights', 'Microsoft.Storage'] as const;

const monitoringProviders = ['Microsoft.Portal', 'Microsoft.Insights'];
const requiredProviders = (monitoring?: boolean) => monitoring ? [...AZURE_RESOURCE_PROVIDERS, ...monitoringProviders] : AZURE_RESOURCE_PROVIDERS;

/** Built-in role ids (identical in every tenant). */
export const AZURE_ROLES = {
  contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c',
  keyVaultSecretsOfficer: 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7',
  roleBasedAccessControlAdministrator: 'f58310d9-a9f6-439a-9e8d-f62e7b41a168',
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d',
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6',
  storageBlobDataReader: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1',
  storageBlobDataContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe',
} as const;
/** The only roles the deploy identity may assign: what an app's managed identity needs. */
export const AZURE_APP_ROLES = [AZURE_ROLES.acrPull, AZURE_ROLES.keyVaultSecretsUser, AZURE_ROLES.storageBlobDataContributor];

const slug = (project: string, length: number) => project.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, length).replace(/-$/, '');
export const azureResourceGroupName = (project: string) => `hv-${slug(project, 60)}`;
export const azureDeployAppName = (project: string) => `hypervibe-deploy-${slug(project, 40)}`;

/**
 * ABAC condition on the deploy identity's role-administration assignment: it may
 * add or remove only the app roles, and only for service principals (managed
 * identities are service principals).
 */
export function appRoleAssignmentCondition(ciRoleIds: string[] = [], bucketBackupReader = false, runtimeObservation = false): string {
  const roles = [...AZURE_APP_ROLES, ...(bucketBackupReader ? [AZURE_ROLES.storageBlobDataReader] : []), ...ciRoleIds, ...(runtimeObservation ? [OBSERVER_ARM_READER, OBSERVER_LOG_READER] : [])].join(', ');
  const constrain = (source: 'Request' | 'Resource') =>
    `@${source}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles}} AND @${source}[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}`;
  return `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (${constrain('Request')})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (${constrain('Resource')}))`;
}

export interface AzureRoleGrant { role: string; label: string; condition?: string }

/** Every role the deploy identity holds, all on the project's resource group. */
export function deployRoleGrants(ciRoleIds: string[] = [], bucketBackupReader = false, runtimeObservation = false): AzureRoleGrant[] {
  return [
    { role: AZURE_ROLES.contributor, label: 'Contributor' },
    { role: AZURE_ROLES.keyVaultSecretsOfficer, label: 'Key Vault Secrets Officer' },
    // Teardown empties storage before deleting it; accounts have no shared keys.
    { role: AZURE_ROLES.storageBlobDataContributor, label: 'Storage Blob Data Contributor' },
    { role: AZURE_ROLES.roleBasedAccessControlAdministrator, label: `Role Based Access Control Administrator (only app data roles${bucketBackupReader ? ', including Storage Blob Data Reader for scheduled file backups' : ''}${ciRoleIds.length ? ' and the two fixed CI roles' : ''}${runtimeObservation ? ', Reader and Log Analytics Data Reader for the observer' : ''}, only for service principals)`, condition: appRoleAssignmentCondition(ciRoleIds, bucketBackupReader, runtimeObservation) },
  ];
}

/** GitHub Actions subjects for the repository's environments (`environment:` in a workflow job). */
export function githubSubjects(repository: string, environments: string[]): Array<{ name: string; subject: string }> {
  return [...new Set(environments)].sort().slice(0, 20).map((environment) => ({
    name: `github-${slug(environment, 100) || 'env'}`, subject: `repo:${repository}:environment:${environment}`,
  }));
}

/** A stable role assignment name, so applying twice never duplicates an assignment. */
export function roleAssignmentName(scope: string, principalId: string, role: string): string {
  const hex = crypto.createHash('sha256').update(`${scope.toLowerCase()}|${principalId}|${role}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Fetch = typeof fetch;
interface RestResult { status: number; body: Record<string, unknown> }

async function rest(fetchImpl: Fetch, token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<RestResult> {
  const response = await fetchImpl(url, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* non-JSON error pages carry no detail */ }
  return { status: response.status, body: parsed };
}

function errorOf(result: RestResult): string {
  const error = (result.body.error ?? {}) as { code?: string; message?: string };
  return `HTTP ${result.status}${error.code ? ` ${error.code}` : ''}${error.message ? `: ${String(error.message).slice(0, 240)}` : ''}`;
}

/** Throws on anything but the expected statuses: an unreadable answer is never treated as "absent". */
function ensure(result: RestResult, what: string, ok: number[]): RestResult {
  if (!ok.includes(result.status)) throw new Error(`${what} failed (${errorOf(result)}).`);
  return result;
}

export interface AzureSubscription { subscriptionId: string; displayName: string; tenantId: string }

/** Enabled subscriptions the signed-in person can reach, across their directories. */
export async function listAzureSubscriptions(session: AzureSignInSession, fetchImpl: Fetch = fetch): Promise<{ subscriptions: AzureSubscription[]; unreachable: string[] }> {
  const tenants = ensure(await rest(fetchImpl, session.accessToken, 'GET', `${ARM}/tenants?api-version=2022-12-01`), 'Listing your Azure directories', [200]);
  const tenantIds = ((tenants.body.value ?? []) as Array<{ tenantId?: string }>).map((tenant) => tenant.tenantId).filter((id): id is string => Boolean(id));
  const subscriptions: AzureSubscription[] = [];
  const unreachable: string[] = [];
  for (const tenantId of tenantIds.slice(0, 10)) {
    let token: string;
    try { token = tenantId === session.tenantId ? session.accessToken : await azureTokenFor(session, { tenantId, scope: ARM_SCOPE }, fetchImpl); } catch (error) {
      unreachable.push(error instanceof Error ? error.message : tenantId);
      continue;
    }
    const listed = ensure(await rest(fetchImpl, token, 'GET', `${ARM}/subscriptions?api-version=2022-12-01`), `Listing subscriptions in directory ${tenantId}`, [200]);
    for (const entry of (listed.body.value ?? []) as Array<{ subscriptionId?: string; displayName?: string; state?: string; tenantId?: string }>) {
      if (entry.subscriptionId && entry.state === 'Enabled') subscriptions.push({
        subscriptionId: entry.subscriptionId, tenantId: entry.tenantId ?? tenantId,
        displayName: redactExactValues(entry.displayName ?? entry.subscriptionId, [token]),
      });
    }
  }
  return { subscriptions, unreachable };
}

export interface AzureSetupChange { id: string; change: string; state: 'create' | 'update' | 'ok'; capability?: string }
export interface AzureSetupPlan {
  stateOperator?: StateOperatorPlan;
  workloadIdentity?: { clientId: string; principalId: string };
  operatorEnrollment?: { objectId: string; clientId: string; principalId: string };
  /** Register the monitoring namespaces only when this owner setup reviewed them. */
  monitoringResourceProviders?: true;
  bucketBackupReader?: true;
  runtimeObservation?: true;
  capabilityBreakdown?: string[];
  tenantId: string;
  subscriptionId: string;
  subscriptionName: string;
  location: string;
  signedInAs: string;
  resourceGroup: string;
  appName: string;
  vaultName: string;
  repository?: string;
  environments: string[];
  changes: AzureSetupChange[];
  /** True when every change is already in place. */
  ready: boolean;
}

export interface AzureSetupTarget {
  projectState?: true;
  monitoringResourceProviders?: true;
  bucketBackupReader?: true;
  runtimeObservation?: true;
  subscription: AzureSubscription;
  project: string;
  location: string;
  repository?: string;
  /** Environment names that get a GitHub Actions credential. */
  environments: string[];
}

interface Tokens { arm: string; graph: string }

async function tokensFor(session: AzureSignInSession, tenantId: string, fetchImpl: Fetch): Promise<Tokens> {
  return {
    arm: tenantId === session.tenantId ? session.accessToken : await azureTokenFor(session, { tenantId, scope: ARM_SCOPE }, fetchImpl),
    graph: await azureTokenFor(session, { tenantId, scope: GRAPH_SCOPE }, fetchImpl),
  };
}

const appUrl = (name: string) => `${GRAPH}/applications(uniqueName='${encodeURIComponent(name)}')`;
const groupScope = (subscriptionId: string, group: string) => `/subscriptions/${subscriptionId}/resourceGroups/${group}`;
const roleDefinition = (subscriptionId: string, role: string) => `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role}`;

function sameCiRole(observed: unknown, expected: ReturnType<typeof azureCiRoleDefinitions>['build']['properties']): boolean {
  const value = observed as typeof expected | undefined;
  const normalized = (properties: typeof expected) => JSON.stringify({ ...properties,
    assignableScopes: [...properties.assignableScopes].map((scope) => scope.toLowerCase()).sort(),
    permissions: properties.permissions.map((p) => ({ actions: [...p.actions].sort(), notActions: [...(p.notActions ?? [])].sort(), dataActions: [...(p.dataActions ?? [])].sort(), notDataActions: [...(p.notDataActions ?? [])].sort() })) });
  try { return !!value && normalized({ roleName: value.roleName, description: value.description, type: value.type, permissions: value.permissions, assignableScopes: value.assignableScopes }) === normalized(expected); } catch { return false; }
}

export async function azureMonitoringSetupReady(connection: AzureEngineCredentials, fetchImpl: Fetch = fetch, tokens: AzureTokenProvider = new AzureTokens(connection, fetchImpl)): Promise<boolean> {
  const token = await tokens.get(AZURE_SCOPES.arm);
  for (const namespace of monitoringProviders) {
    const response = await rest(fetchImpl, token, 'GET', `${ARM}/subscriptions/${connection.subscriptionId}/providers/${namespace}?api-version=2021-04-01`);
    // A group-scoped deploy principal may lack subscription-wide read access. Owner setup recorded registration.
    if (response.status === 403 && connection.monitoringResourceProviders) continue;
    if (response.status !== 200 || response.body.registrationState !== 'Registered') return false;
  }
  return true;
}

/** Read-only upgrade detection; a missing or unverifiable grant cannot authorize branch releases. */
export async function azureCiSetupReady(connection: AzureEngineCredentials, fetchImpl: Fetch = fetch, runtimeObservation = false, tokens: AzureTokenProvider = new AzureTokens(connection, fetchImpl)): Promise<boolean> {
  const token = await tokens.get(AZURE_SCOPES.arm);
  const roles = Object.values(azureCiRoleDefinitions(connection.subscriptionId, connection.resourceGroup));
  for (const role of roles) {
    const response = await rest(fetchImpl, token, 'GET', `${ARM}${role.id}?api-version=2022-04-01`);
    if (response.status !== 200 || !sameCiRole(response.body.properties, role.properties)) return false;
  }
  const scope = groupScope(connection.subscriptionId, connection.resourceGroup);
  const response = await rest(fetchImpl, token, 'GET', `${ARM}${scope}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=${encodeURIComponent(`principalId eq '${connection.deployPrincipalId}'`)}`);
  if (response.status !== 200 || !Array.isArray(response.body.value) || response.body.nextLink) return false;
  return response.body.value.some((entry: { properties?: { principalId?: string; scope?: string; roleDefinitionId?: string; condition?: string; conditionVersion?: string } }) => {
    const p = entry.properties;
    return p?.principalId?.toLowerCase() === connection.deployPrincipalId.toLowerCase() && p.scope?.toLowerCase() === scope.toLowerCase()
      && p.roleDefinitionId?.toLowerCase().endsWith(AZURE_ROLES.roleBasedAccessControlAdministrator)
      && [false, true].some(reader => [true, runtimeObservation].some(observer => p.condition === appRoleAssignmentCondition(roles.map(role => role.guid), reader, observer))) && p.conditionVersion === '2.0';
  });
}

export async function azureBucketBackupAccessReady(connection: AzureEngineCredentials, fetchImpl: Fetch = fetch, tokens: AzureTokenProvider = new AzureTokens(connection, fetchImpl)): Promise<boolean> {
  const scope = groupScope(connection.subscriptionId, connection.resourceGroup);
  const token = await tokens.get(AZURE_SCOPES.arm);
  const assignment = roleAssignmentName(scope, connection.deployPrincipalId, AZURE_ROLES.roleBasedAccessControlAdministrator);
  const response = await rest(fetchImpl, token, 'GET', ARM + scope + '/providers/Microsoft.Authorization/roleAssignments/' + assignment + '?api-version=2022-04-01');
  const p = response.body.properties as Record<string, unknown> | undefined;
  const ci = Object.values(azureCiRoleDefinitions(connection.subscriptionId, connection.resourceGroup)).map(role => role.guid);
  return response.status === 200 && String(p?.principalId).toLowerCase() === connection.deployPrincipalId.toLowerCase() && String(p?.scope).toLowerCase() === scope.toLowerCase() &&
    String(p?.roleDefinitionId).toLowerCase() === roleDefinition(connection.subscriptionId, AZURE_ROLES.roleBasedAccessControlAdministrator).toLowerCase() &&
    p?.conditionVersion === '2.0' && [[], ci].some(ids => [true, false].some(observer => p.condition === appRoleAssignmentCondition(ids, true, observer)));
}

/** Read-only: what setup would create or update in this subscription. */
export async function planAzureSetup(session: AzureSignInSession, target: AzureSetupTarget, fetchImpl: Fetch = fetch): Promise<AzureSetupPlan> {
  const { subscriptionId, tenantId } = target.subscription;
  const tokens = await tokensFor(session, tenantId, fetchImpl);
  const group = azureResourceGroupName(target.project);
  const appName = azureDeployAppName(target.project);
  const changes: AzureSetupChange[] = [];

  const base = { tenantId, subscriptionId, subscriptionName: target.subscription.displayName, signedInAs: session.username,
    location: target.location, resourceGroup: group, appName, vaultName: azureProjectVaultName(subscriptionId, target.project),
    environments: target.environments, ...(target.repository && { repository: target.repository }),
    ...(target.bucketBackupReader && { bucketBackupReader: true as const }), ...(target.runtimeObservation && { runtimeObservation: true as const }),
    ...(target.monitoringResourceProviders && { monitoringResourceProviders: true as const }), changes, ready: false };
  if (target.projectState && target.repository) {
    const stateGroup = azureProjectStateNames(target.repository, target.project, subscriptionId, tenantId, group).group;
    const existing = await existingEnrollment(fetchImpl, tokens, base, stateGroup);
    if (existing) return { ...base, ...existing, changes: [
      { id: 'local-secret', state: 'update', change: `Verify or issue this computer's private credential for ${appName} in ${group}.` },
      { id: 'state-local-secret', state: 'update', change: `Verify or issue this computer's private credential for ${existing.stateOperator.appName} in ${stateGroup}. Newly issued credentials last ${AZURE_LOCAL_SECRET_DAYS} days and are stored encrypted here.` },
    ] };
  }

  const unregistered: string[] = [];
  for (const namespace of requiredProviders(target.monitoringResourceProviders || target.runtimeObservation)) {
    const provider = ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}/subscriptions/${subscriptionId}/providers/${namespace}?api-version=2021-04-01`), `Reading ${namespace}`, [200]);
    if (provider.body.registrationState !== 'Registered') unregistered.push(namespace);
  }
  const providerAddons = [
    ...(target.monitoringResourceProviders ? ['monitoring'] : []),
    ...(target.runtimeObservation ? ['runtime-observation'] : []),
  ];
  changes.push({ id: 'resource-providers', state: unregistered.length ? 'create' : 'ok',
    capability: providerAddons.length ? `base + ${providerAddons.join(', ')}` : 'base',
    change: `Turn on the Azure services your app uses${unregistered.length ? ` (${unregistered.join(', ')})` : ''}` });

  const existingGroup = ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${groupScope(subscriptionId, group)}?api-version=2021-04-01`), `Reading resource group ${group}`, [200, 404]);
  if (existingGroup.status === 200 && (existingGroup.body.tags as Record<string, string> | undefined)?.['managed-by'] !== 'hypervibe') {
    throw new Error(`A resource group named ${group} already exists and was not created by Hypervibe. Rename or remove it, then run setup again.`);
  }
  changes.push({ id: 'resource-group', state: existingGroup.status === 200 ? 'ok' : 'create', capability: 'base',
    change: `Resource group ${group} in ${target.location}: holds everything Hypervibe builds for ${target.project}` });

  // The project's Key Vault exists before any plan, so outside keys can be collected first (like Parameter Store on AWS).
  const vaultName = azureProjectVaultName(subscriptionId, target.project);
  const vault = existingGroup.status === 200
    ? ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${groupScope(subscriptionId, group)}/providers/Microsoft.KeyVault/vaults/${vaultName}?api-version=2023-07-01`), `Reading Key Vault ${vaultName}`, [200, 404])
    : undefined;
  changes.push({ id: 'key-vault', state: vault?.status === 200 ? 'ok' : 'create', capability: 'base',
    change: `Key Vault ${vaultName}: your app's secrets, one name prefix per environment (free; a few cents per 10,000 reads)` });

  const app = ensure(await rest(fetchImpl, tokens.graph, 'GET', `${appUrl(appName)}?$select=id,appId`), `Reading app ${appName}`, [200, 404]);
  const appId = app.status === 200 ? String(app.body.appId) : undefined;
  const principal = appId ? ensure(await rest(fetchImpl, tokens.graph, 'GET', `${GRAPH}/servicePrincipals(appId='${appId}')?$select=id`), 'Reading the deploy identity', [200, 404]) : undefined;
  changes.push({ id: 'deploy-identity', state: principal?.status === 200 ? 'ok' : 'create', capability: 'base',
    change: `App ${appName}: what Hypervibe deploys with, from this computer${target.repository ? ` and ${target.repository}'s GitHub Actions` : ''}` });

  if (target.repository && target.environments.length) {
    const wanted = githubSubjects(target.repository, target.environments);
    const existing = app.status === 200
      ? ((ensure(await rest(fetchImpl, tokens.graph, 'GET', `${GRAPH}/applications/${String(app.body.id)}/federatedIdentityCredentials`), 'Reading GitHub sign-in', [200]).body.value ?? []) as Array<{ subject?: string }>).map((entry) => entry.subject)
      : [];
    const missing = wanted.filter((entry) => !existing.includes(entry.subject));
    changes.push({ id: 'github-oidc', state: missing.length ? 'create' : 'ok', capability: 'github-ci',
      change: `GitHub sign-in for ${wanted.map((entry) => entry.subject.split(':environment:')[1]).join(', ')}, so CI deploys without stored keys` });
  }

  const scope = groupScope(subscriptionId, group);
  const ciRoles = target.repository ? Object.values(azureCiRoleDefinitions(subscriptionId, group)) : [];
  let ciRolesState: AzureSetupChange['state'] = 'ok';
  for (const role of ciRoles) {
    const observed = existingGroup.status === 200 ? ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${role.id}?api-version=2022-04-01`), 'Reading fixed CI role', [200, 404]) : undefined;
    if (!observed || observed.status === 404) ciRolesState = 'create';
    else if (!sameCiRole(observed.body.properties, role.properties)) throw new Error('A fixed CI role has unexpected permissions or ownership. Preserve it and review Azure setup before continuing.');
  }
  if (ciRoles.length) changes.push({ id: 'ci-roles', state: ciRolesState, capability: 'github-ci',
    change: 'Two fixed CI roles: read and update existing apps/jobs; upload and run builds in the assigned registry. The deploy identity may assign these roles but cannot change their permissions.' });
  const ciRoleIds = ciRoles.map(role => role.guid);
  let withReader = target.bucketBackupReader === true;
  let withObserver = target.runtimeObservation === true;
  let grants = deployRoleGrants(ciRoleIds, withReader, withObserver);
  let rolesState: AzureSetupChange['state'] = 'create';
  if (principal?.status === 200 && existingGroup.status === 200) {
    const listed = ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${scope}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=${encodeURIComponent(`principalId eq '${String(principal.body.id)}'`)}`), 'Reading role assignments', [200]);
    const held = ((listed.body.value ?? []) as Array<{ properties?: { roleDefinitionId?: string; scope?: string; condition?: string } }>)
      .filter((entry) => entry.properties?.scope?.toLowerCase() === scope.toLowerCase());
    // Retain a previously approved ceiling when an unrelated setup request omits backup intent.
    for (const entry of held) {
      if (!entry.properties?.roleDefinitionId?.toLowerCase().endsWith(AZURE_ROLES.roleBasedAccessControlAdministrator)) continue;
      for (const ids of [[], ciRoleIds]) {
        for (const reader of [false, true]) for (const observer of [false, true]) {
          if (entry.properties.condition === appRoleAssignmentCondition(ids, reader, observer)) {
            withReader ||= reader; withObserver ||= observer;
          }
        }
      }
    }
    grants = deployRoleGrants(ciRoleIds, withReader, withObserver);
    const matches = grants.every((grant) => held.some((entry) => entry.properties?.roleDefinitionId?.toLowerCase().endsWith(grant.role)
      && (entry.properties.condition ?? undefined) === grant.condition));
    rolesState = matches ? 'ok' : 'update';
  }
  const roleAddons = [
    ...(ciRoleIds.length ? ['github-ci'] : []),
    ...(withReader ? ['bucket-backups'] : []),
    ...(withObserver ? ['runtime-observation'] : []),
  ];
  changes.push({ id: 'roles', state: rolesState,
    capability: roleAddons.length ? `base + ${roleAddons.join(', ')}` : 'base',
    change: `Roles on ${group} only (none on the subscription): ${grants.map((grant) => grant.label).join('; ')}` });
  changes.push({ id: 'local-secret', state: 'create', capability: 'base',
    change: `A client secret for ${appName}, valid ${AZURE_LOCAL_SECRET_DAYS} days: lets this computer deploy; stored encrypted here and never shown` });
  const stateOperator = target.projectState && target.repository ? await readStateOperator(fetchImpl, tokens, {
    subscriptionId, tenantId, location: target.location,
    group: azureProjectStateNames(target.repository, target.project, subscriptionId, tenantId, group).group,
  }) : undefined;
  const recordMonitoring = stateOperator?.groupExists && base.monitoringResourceProviders && !stateOperator.monitoringVerified;
  if (stateOperator) changes.push(
    { id: 'state-resource-group', state: recordMonitoring ? 'update' : stateOperator.groupExists ? 'ok' : 'create', capability: 'project-state', change: `Resource group ${stateOperator.group} in ${target.location} for private infrastructure state.${base.monitoringResourceProviders ? ' Record the verified Azure monitoring provider registrations here.' : ''}` },
    { id: 'state-operator', state: stateOperator.principalId ? 'ok' : 'create', capability: 'project-state', change: `Operator application ${stateOperator.appName} for this project's infrastructure records. GitHub workflows cannot sign in as this application.` },
    { id: 'state-roles', state: stateOperator.missingRoles.length ? 'create' : 'ok', capability: 'project-state', change: `Contributor and Storage Blob Data Contributor for the operator on ${stateOperator.group} only.` },
    { id: 'state-local-secret', state: 'update', capability: 'project-state', change: `Verify this computer's private operator credential or issue a ${AZURE_LOCAL_SECRET_DAYS}-day credential for ${stateOperator.appName}. Store it encrypted on this computer.` },
  );
  const capabilityBreakdown = [
    'Base setup: resource group, Key Vault, deploy app identity, and resource-group-scoped data/deployment roles',
    ...(target.monitoringResourceProviders ? ['Declared capability — Monitoring & spend warnings: Microsoft.Portal and Microsoft.Insights resource providers'] : []),
    ...(withReader ? [`${target.bucketBackupReader ? 'Declared' : 'Retained'} capability — Scheduled bucket backups: Storage Blob Data Reader in ABAC role condition`] : []),
    ...(ciRoleIds.length ? ['Repository CI — GitHub Actions: federated OIDC credentials and two fixed CI roles'] : []),
    ...(stateOperator ? ['Declared capability — Shared project state: private state resource group and operator identity'] : []),
    ...(withObserver ? [`${target.runtimeObservation ? 'Declared' : 'Retained'} capability — Runtime observation: Reader and Log Analytics Data Reader in ABAC condition`] : []),
  ];
  return {
    ...(stateOperator && { stateOperator }),
    ...(guid(appId) && guid(principal?.body.id) && { workloadIdentity: { clientId: appId, principalId: principal.body.id } }),
    tenantId, subscriptionId, subscriptionName: target.subscription.displayName, location: target.location, signedInAs: session.username,
    resourceGroup: group, appName, vaultName, ...(target.monitoringResourceProviders || target.runtimeObservation ? { monitoringResourceProviders: true as const } : {}), ...(withReader ? { bucketBackupReader: true as const } : {}), ...(withObserver ? { runtimeObservation: true as const } : {}), ...(target.repository ? { repository: target.repository } : {}), environments: target.environments,
    capabilityBreakdown, changes, ready: changes.every((change) => change.state === 'ok'),
  };
}

export interface AzureSetupApplied {
  projectStateAccess?: AzureProjectStateAccess;
  /** Revoke newly issued credentials if verification/persistence of the combined connection failed. */
  cleanup?: () => Promise<void>;
  clientId: string;
  servicePrincipalId: string;
  resourceGroup: string;
  /** Present only when a new secret was created; the caller stores it encrypted and never prints it. */
  secret?: { value: string; expiresAt: string };
}

/**
 * Applies an approved plan. Every step is idempotent: names are fixed, existing
 * pieces are reused and role assignments have stable ids.
 */
export async function applyAzureSetup(session: AzureSignInSession, plan: AzureSetupPlan, options: { createSecret: boolean; storedOperator?: AzureProjectStateAccess; fetchImpl?: Fetch; retryDelayMs?: number }): Promise<AzureSetupApplied> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const delay = options.retryDelayMs ?? 5000;
  const tokens = await tokensFor(session, plan.tenantId, fetchImpl);
  const { subscriptionId } = plan;
  if (plan.operatorEnrollment && plan.stateOperator) {
    const checked = await existingEnrollment(fetchImpl, tokens, plan, plan.stateOperator.group);
    if (!checked || !isDeepStrictEqual(checked.operatorEnrollment, plan.operatorEnrollment) || !isDeepStrictEqual(checked.stateOperator, plan.stateOperator)) {
      throw new Error('The existing Azure project access changed after review. Preview the connection again.');
    }
    const { objectId, clientId, principalId } = checked.operatorEnrollment;
    return issueOperatorConnection(fetchImpl, tokens, plan, { appObjectId: objectId, clientId, servicePrincipalId: principalId }, options.createSecret, options.storedOperator, delay);
  }
  if (plan.stateOperator) {
    const fresh = await readStateOperator(fetchImpl, tokens, { ...plan, group: plan.stateOperator.group });
    if (!isDeepStrictEqual(plan.stateOperator, fresh)) throw new Error('The reviewed Azure operator identity, group or permissions changed. Preview the connection again.');
    if (options.storedOperator && (fresh.group !== options.storedOperator.resourceGroup || fresh.clientId !== options.storedOperator.clientId || fresh.principalId !== options.storedOperator.principalId))
      throw new Error('This computer previously connected a different Azure operator. Check the project connection before issuing access.');
  }
  for (const namespace of requiredProviders(plan.monitoringResourceProviders)) {
    // Registration finishes in the background within minutes; plans check it before building.
    ensure(await rest(fetchImpl, tokens.arm, 'POST', `${ARM}/subscriptions/${subscriptionId}/providers/${namespace}/register?api-version=2021-04-01`), `Turning on ${namespace}`, [200, 202]);
  }
  if (plan.monitoringResourceProviders) {
    for (const namespace of monitoringProviders) {
      const url = `${ARM}/subscriptions/${subscriptionId}/providers/${namespace}?api-version=2021-04-01`;
      for (let attempt = 0; ; attempt++) {
        const response = ensure(await rest(fetchImpl, tokens.arm, 'GET', url), `Verifying ${namespace} registration`, [200]);
        if (response.body.registrationState === 'Registered') break;
        if (attempt >= 23) throw new Error(`Azure is still registering ${namespace}. Retry the same setup after registration completes.`);
        await new Promise(done => setTimeout(done, delay));
      }
    }
  }
  const scope = groupScope(subscriptionId, plan.resourceGroup);
  ensure(await rest(fetchImpl, tokens.arm, 'PUT', `${ARM}${scope}?api-version=2021-04-01`, { location: plan.location, tags: { 'managed-by': 'hypervibe' } }),
    `Creating resource group ${plan.resourceGroup}`, [200, 201]);
  ensure(await rest(fetchImpl, tokens.arm, 'PUT', `${ARM}${scope}/providers/Microsoft.KeyVault/vaults/${plan.vaultName}?api-version=2023-07-01`, {
    location: plan.location, tags: { 'managed-by': 'hypervibe' },
    properties: { tenantId: plan.tenantId, sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true, softDeleteRetentionInDays: 7, publicNetworkAccess: 'Enabled' },
  }), `Creating Key Vault ${plan.vaultName}`, [200, 201]);

  ensure(await rest(fetchImpl, tokens.graph, 'PATCH', appUrl(plan.appName), {
    displayName: plan.appName, signInAudience: 'AzureADMyOrg', tags: ['hypervibe'],
    notes: `Hypervibe deploys ${plan.resourceGroup} with this identity. Created by Hypervibe setup (${AZURE_SETUP_VERSION}).`,
  }, { Prefer: 'create-if-missing' }), `Creating app ${plan.appName}`, [200, 201, 204]);
  const app = ensure(await rest(fetchImpl, tokens.graph, 'GET', `${appUrl(plan.appName)}?$select=id,appId`), `Reading app ${plan.appName}`, [200]);
  const appObjectId = String(app.body.id);
  const clientId = String(app.body.appId);
  let principal = await rest(fetchImpl, tokens.graph, 'GET', `${GRAPH}/servicePrincipals(appId='${clientId}')?$select=id`);
  if (principal.status === 404) {
    principal = ensure(await rest(fetchImpl, tokens.graph, 'POST', `${GRAPH}/servicePrincipals`, { appId: clientId, tags: ['hypervibe'] }), 'Creating the deploy identity', [201]);
  }
  ensure(principal, 'Reading the deploy identity', [200, 201]);
  const servicePrincipalId = String(principal.body.id);
  if (plan.workloadIdentity && (clientId !== plan.workloadIdentity.clientId || servicePrincipalId !== plan.workloadIdentity.principalId)) {
    throw new Error('The reviewed Azure deployment identity changed. Preview the connection again.');
  }

  if (plan.repository && plan.environments.length) {
    const existing = ((ensure(await rest(fetchImpl, tokens.graph, 'GET', `${GRAPH}/applications/${appObjectId}/federatedIdentityCredentials`), 'Reading GitHub sign-in', [200]).body.value ?? []) as Array<{ subject?: string }>).map((entry) => entry.subject);
    for (const entry of githubSubjects(plan.repository, plan.environments).filter((wanted) => !existing.includes(wanted.subject))) {
      ensure(await rest(fetchImpl, tokens.graph, 'POST', `${GRAPH}/applications/${appObjectId}/federatedIdentityCredentials`, {
        name: entry.name, issuer: GITHUB_ISSUER, subject: entry.subject, audiences: ['api://AzureADTokenExchange'], description: 'Hypervibe: GitHub Actions deploys',
      }), `Adding GitHub sign-in for ${entry.subject}`, [201]);
    }
  }

  const ciRoles = plan.repository ? Object.values(azureCiRoleDefinitions(subscriptionId, plan.resourceGroup)) : [];
  for (const role of ciRoles) {
    const observed = ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${role.id}?api-version=2022-04-01`), 'Reading fixed CI role', [200, 404]);
    if (observed.status === 200) {
      if (!sameCiRole(observed.body.properties, role.properties)) throw new Error('The reviewed fixed CI role changed; no role assignment was granted. Review Azure setup again.');
    } else {
      ensure(await rest(fetchImpl, tokens.arm, 'PUT', `${ARM}${scope}/providers/Microsoft.Authorization/roleDefinitions/${role.guid}?api-version=2022-04-01`, { properties: role.properties }), 'Creating the reviewed fixed CI role', [200, 201]);
      const verified = ensure(await rest(fetchImpl, tokens.arm, 'GET', `${ARM}${role.id}?api-version=2022-04-01`), 'Verifying the fixed CI role', [200]);
      if (!sameCiRole(verified.body.properties, role.properties)) throw new Error('The new CI role permissions could not be verified; no dependent assignment was granted.');
    }
  }
  await assignGrants(fetchImpl, tokens.arm, subscriptionId, scope, servicePrincipalId, deployRoleGrants(ciRoles.map(role => role.guid), plan.bucketBackupReader, plan.runtimeObservation), 'Hypervibe deploy access', delay);
  if (plan.stateOperator) {
    return issueOperatorConnection(fetchImpl, tokens, plan, { clientId, servicePrincipalId, appObjectId }, options.createSecret, options.storedOperator, delay);
  }
  if (!options.createSecret) return { clientId, servicePrincipalId, resourceGroup: plan.resourceGroup };
  const endDateTime = new Date(Date.now() + AZURE_LOCAL_SECRET_DAYS * 24 * 3600 * 1000).toISOString();
  const created = ensure(await rest(fetchImpl, tokens.graph, 'POST', `${GRAPH}/applications/${appObjectId}/addPassword`, {
    passwordCredential: { displayName: `hypervibe-local ${os.hostname()}`.slice(0, 100), endDateTime },
  }), 'Creating the local client secret', [200]);
  const value = String(created.body.secretText ?? '');
  if (!value) throw new Error('Microsoft did not return the new client secret.');
  return { clientId, servicePrincipalId, resourceGroup: plan.resourceGroup, secret: { value, expiresAt: String(created.body.endDateTime ?? endDateTime) } };
}

async function assignGrants(fetchImpl: Fetch, token: string, subscriptionId: string, scope: string, servicePrincipalId: string,
  grants: AzureRoleGrant[], description: string, delay: number) {
  for (const grant of grants) {
    const url = `${ARM}${scope}/providers/Microsoft.Authorization/roleAssignments/${roleAssignmentName(scope, servicePrincipalId, grant.role)}?api-version=2022-04-01`;
    const body = { properties: {
      roleDefinitionId: roleDefinition(subscriptionId, grant.role), principalId: servicePrincipalId, principalType: 'ServicePrincipal',
      description, ...(grant.condition ? { condition: grant.condition, conditionVersion: '2.0' } : {}),
    } };
    // A new service principal can take a minute to reach Resource Manager.
    for (let attempt = 0; ; attempt++) {
      const result = await rest(fetchImpl, token, 'PUT', url, body);
      if ([200, 201].includes(result.status) || (result.body.error as { code?: string } | undefined)?.code === 'RoleAssignmentExists') break;
      if (attempt < 11 && (result.body.error as { code?: string } | undefined)?.code === 'PrincipalNotFound') { await new Promise((done) => setTimeout(done, delay)); continue; }
      ensure(result, `Granting ${grant.label.split(' (')[0]}`, [200, 201]);
    }
    // A successful PUT or conflict does not prove the exact requested grant.
    const verified = ensure(await rest(fetchImpl, token, 'GET', url), 'Verifying the exact role assignment', [200]);
    const fields = responseFields('Azure role assignment verification');
    if (!verified.body || typeof verified.body !== 'object' || Array.isArray(verified.body)) {
      fields.reject('response body', 'must be an object');
    }
    fields.exact('id', verified.body.id, url.slice(ARM.length).split('?')[0]!, true);
    const properties = verified.body.properties as Record<string, unknown> | undefined;
    fields.exact('properties.principalId', properties?.principalId, servicePrincipalId, true);
    fields.oneOf('properties.principalType', properties?.principalType, ['ServicePrincipal']);
    fields.exact('properties.scope', properties?.scope, scope, true);
    fields.exact('properties.roleDefinitionId', properties?.roleDefinitionId, roleDefinition(subscriptionId, grant.role), true);
    if (grant.condition) {
      fields.exact('properties.condition', properties?.condition, grant.condition);
      fields.oneOf('properties.conditionVersion', properties?.conditionVersion, ['2.0']);
    } else if (properties?.condition != null) {
      fields.reject('properties.condition', 'must be absent for this assignment');
    }
  }
}

interface StateOperatorPlan {
  group: string;
  appName: string;
  groupExists: boolean;
  monitoringVerified?: true;
  objectId?: string;
  clientId?: string;
  principalId?: string;
  missingRoles: string[];
}
type StateTarget = Pick<AzureSetupPlan, 'tenantId' | 'subscriptionId' | 'location'> & { group: string; appGroup?: string };
const stateRoles = (): AzureRoleGrant[] => [
  { role: AZURE_ROLES.contributor, label: 'Contributor' },
  { role: AZURE_ROLES.storageBlobDataContributor, label: 'Storage Blob Data Contributor' },
];
const stateGroupTags = (group: string) => ({ 'managed-by': 'hypervibe', purpose: 'project-engine-state', 'hypervibe-state-group': group });
const monitoringTag = 'hypervibe-monitoring-providers';
const stateAppTags = (group: string) => ['hypervibe', 'project-engine-state', group];
const guid = (id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);

async function readOptional(fetchImpl: Fetch, token: string, url: string, absent: string[]) {
  const response = await rest(fetchImpl, token, 'GET', url);
  if (response.status === 200) return response.body;
  if (response.status === 404 && absent.includes(String((response.body.error as { code?: string } | undefined)?.code))) return undefined;
  throw new Error('Azure could not confirm whether the private operator resource exists.');
}

function checkStateGroup(group: Record<string, unknown>, target: StateTarget) {
  const tags = group.tags as Record<string, string> | undefined;
  const id = groupScope(target.subscriptionId, target.group);
  if (String(group.id).toLowerCase() !== id.toLowerCase() || group.name !== target.group || group.location !== target.location ||
    !Object.entries(stateGroupTags(target.group)).every(([name, value]) => tags?.[name] === value)) {
    throw new Error('The existing state resource group does not match this project and its ownership labels.');
  }
}

async function readStateOperator(fetchImpl: Fetch, tokens: Tokens, target: StateTarget): Promise<StateOperatorPlan> {
  const scope = groupScope(target.subscriptionId, target.group);
  const group = await readOptional(fetchImpl, tokens.arm, ARM + scope + '?api-version=2021-04-01', ['ResourceGroupNotFound']);
  if (group) checkStateGroup(group, target);
  const appName = 'hypervibe-state-' + target.group.slice('hv-state-'.length);
  const missingRoles = new Set(stateRoles().map(role => role.role));
  const plan = { group: target.group, groupExists: Boolean(group), appName,
    ...((group?.tags as Record<string, string> | undefined)?.[monitoringTag] === 'registered' && { monitoringVerified: true as const }) };
  const app = await readOptional(fetchImpl, tokens.graph, appUrl(appName) + '?$select=id,appId,uniqueName,displayName,signInAudience,tags,requiredResourceAccess', ['Request_ResourceNotFound', 'ResourceNotFound']);
  if (!app) return { ...plan, missingRoles: [...missingRoles] };
  if (!guid(app.id) || !guid(app.appId) || app.uniqueName !== appName || app.displayName !== appName || app.signInAudience !== 'AzureADMyOrg' ||
    !Array.isArray(app.tags) || !stateAppTags(target.group).every(tag => (app.tags as unknown[]).includes(tag)) ||
    !Array.isArray(app.requiredResourceAccess) || app.requiredResourceAccess.length) throw new Error('The existing operator app does not match the project identity and ownership labels.');
  const fed = await rest(fetchImpl, tokens.graph, 'GET', GRAPH + '/applications/' + app.id + '/federatedIdentityCredentials');
  if (fed.status !== 200 || !Array.isArray(fed.body.value) || fed.body.value.length || fed.body['@odata.nextLink']) throw new Error('The Azure state operator must have no federated credentials. Azure must confirm the complete list.');
  const identity = { ...plan, objectId: app.id, clientId: app.appId };
  const sp = await readOptional(fetchImpl, tokens.graph, GRAPH + "/servicePrincipals(appId='" + app.appId + "')?$select=id,appId,appOwnerOrganizationId,servicePrincipalType", ['Request_ResourceNotFound','ResourceNotFound']);
  if (!sp) return { ...identity, missingRoles: [...missingRoles] };
  if (!guid(sp.id) || sp.appId !== app.appId || sp.appOwnerOrganizationId !== target.tenantId || sp.servicePrincipalType !== 'Application') {
    throw new Error('The Azure state operator service principal does not match the reviewed application and tenant.');
  }
  const view = target.appGroup ? scope : '/subscriptions/' + target.subscriptionId;
  const assignments = await principalAssignments(fetchImpl, tokens.arm, view, sp.id);
  if (target.appGroup && (await principalAssignments(fetchImpl, tokens.arm, groupScope(target.subscriptionId, target.appGroup), sp.id)).length) {
    throw new Error('The state operator has access to the application resource group.');
  }
  for (const assignment of assignments) {
    const fields = assignment?.properties;
    const role = stateRoles().find(allowed => roleDefinition(target.subscriptionId, allowed.role).toLowerCase() === String(fields?.roleDefinitionId).toLowerCase());
    if (!role || !group || String(fields?.scope).toLowerCase() !== scope.toLowerCase() || fields?.principalId !== sp.id ||
      fields.principalType !== 'ServicePrincipal' || fields.condition != null ||
      String(assignment.id).toLowerCase() !== (scope + '/providers/Microsoft.Authorization/roleAssignments/' + roleAssignmentName(scope, sp.id, role.role)).toLowerCase() ||
      !missingRoles.delete(role.role)) throw new Error('The Azure state operator has a role assignment outside its reviewed project permissions.');
  }
  return { ...identity, principalId: sp.id, missingRoles: [...missingRoles] };
}

async function issueSetupPassword(fetchImpl: Fetch, token: string, objectId: string, label: string, undo: Array<() => Promise<void>>) {
  // A unique receipt label also lets us identify only this password if the
  // write succeeded but Microsoft lost the response containing its secret.
  const displayName = label.slice(0, 60) + ' ' + crypto.randomUUID();
  const endDateTime = new Date(Date.now() + AZURE_LOCAL_SECRET_DAYS * 24 * 3600 * 1000).toISOString();
  const resource = GRAPH + '/applications/' + objectId;
  const expiresAsReviewed = (value: unknown) => typeof value === 'string' && Math.abs(Date.parse(value) - Date.parse(endDateTime)) < 1000;
  const remember = (keyId: string) => undo.push(async () => { await rest(fetchImpl, token, 'POST', resource + '/removePassword', { keyId }); });
  const response = await rest(fetchImpl, token, 'POST', resource + '/addPassword', { passwordCredential: { displayName, endDateTime } }).catch(() => undefined);
  const receipt = response?.body;
  if (response?.status === 200 && receipt?.displayName === displayName && guid(receipt.keyId) && expiresAsReviewed(receipt.endDateTime)) {
    remember(receipt.keyId);
    if (typeof receipt.secretText === 'string' && receipt.secretText.length >= 16) return { value: receipt.secretText, expiresAt: receipt.endDateTime as string };
  } else {
    const observed = await rest(fetchImpl, token, 'GET', resource + '?$select=id,passwordCredentials').catch(() => undefined);
    if (observed?.status === 200 && observed.body.id === objectId && Array.isArray(observed.body.passwordCredentials)) {
      const issued = observed.body.passwordCredentials.filter(password => password?.displayName === displayName && guid(password.keyId) && expiresAsReviewed(password.endDateTime));
      if (issued.length === 1) remember(issued[0].keyId);
    }
  }
  throw new Error('Microsoft did not return a complete receipt for the reviewed credential.');

}

async function applyStateOperator(fetchImpl: Fetch, tokens: Tokens, plan: AzureSetupPlan, stored: AzureProjectStateAccess | undefined,
  delay: number, undo: Array<() => Promise<void>>): Promise<AzureProjectStateAccess> {
  const reviewed = plan.stateOperator!;
  const target = { ...plan, group: reviewed.group, ...(plan.operatorEnrollment && { appGroup: plan.resourceGroup }) };
  const scope = groupScope(plan.subscriptionId, reviewed.group);
  // Check again at the point of writing. Only create objects Azure confirmed absent.
  const before = await readStateOperator(fetchImpl, tokens, target);
  if (stored && (before.group !== stored.resourceGroup || before.clientId !== stored.clientId || before.principalId !== stored.principalId)) {
    throw new Error('This computer previously connected a different Azure operator. Check the project connection before issuing access.');
  }
  if (!isDeepStrictEqual(before, reviewed)) throw new Error('The reviewed state operator changed. Preview the Azure setup again.');
  if (!before.groupExists) {
    const created = ensure(await rest(fetchImpl, tokens.arm, 'PUT', ARM + scope + '?api-version=2021-04-01',
      { location: plan.location, tags: { ...stateGroupTags(reviewed.group), ...(plan.monitoringResourceProviders && { [monitoringTag]: 'registered' }) } }, { 'If-None-Match': '*' }), 'Creating the state resource group', [201]);
    checkStateGroup(created.body, target);
  } else if (!plan.operatorEnrollment && plan.monitoringResourceProviders && !before.monitoringVerified) {
    // The owner just verified the namespace registrations. Merge this receipt
    // into the state group's tags, preserving all unrelated tag values.
    const recorded = ensure(await rest(fetchImpl, tokens.arm, 'PATCH', ARM + scope + '/providers/Microsoft.Resources/tags/default?api-version=2021-04-01',
      { operation: 'Merge', properties: { tags: { [monitoringTag]: 'registered' } } }), 'Recording the verified monitoring registrations', [200]);
    if ((recorded.body.properties as {tags?: Record<string,string>} | undefined)?.tags?.[monitoringTag] !== 'registered') throw new Error('Azure did not confirm the monitoring receipt on the state group.');
  }
  if (!before.objectId) ensure(await rest(fetchImpl, tokens.graph, 'PATCH', appUrl(reviewed.appName), {
    displayName: reviewed.appName, signInAudience: 'AzureADMyOrg', tags: stateAppTags(reviewed.group),
  }, { Prefer: 'create-if-missing' }), 'Creating the operator application', [201]);
  let identity = await readStateOperator(fetchImpl, tokens, target);
  if (!identity.clientId || !identity.objectId || before.objectId && (identity.objectId !== before.objectId || identity.clientId !== before.clientId)) throw new Error('Azure did not confirm the reviewed operator application.');
  if (!identity.principalId) {
    const added = ensure(await rest(fetchImpl, tokens.graph, 'POST', GRAPH + '/servicePrincipals', { appId: identity.clientId, tags: stateAppTags(reviewed.group) }), 'Creating the operator service principal', [201]);
    const observed = await readStateOperator(fetchImpl, tokens, target);
    if (!guid(added.body.id) || added.body.id !== observed.principalId || observed.objectId !== identity.objectId || observed.clientId !== identity.clientId) throw new Error('Azure did not confirm the new operator service principal.');
    identity = observed;
  }
  const { clientId, principalId, objectId } = identity;
  if (!clientId || !principalId || !objectId || before.principalId && before.principalId !== principalId) throw new Error('The state operator principal changed.');
  await assignGrants(fetchImpl, tokens.arm, plan.subscriptionId, scope, principalId, stateRoles().filter(role => identity.missingRoles.includes(role.role)), 'Hypervibe private project state', delay);
  const after = await readStateOperator(fetchImpl, tokens, target);
  if (after.clientId !== clientId || after.principalId !== principalId || after.objectId !== objectId || after.missingRoles.length || plan.monitoringResourceProviders && !after.monitoringVerified) throw new Error('Azure did not verify the exact state operator and its two group roles.');
  let password = stored && Date.parse(stored.clientSecretExpiresAt) > Date.now() + 30 * 24 * 3600_000
    ? { value: stored.clientSecret, expiresAt: stored.clientSecretExpiresAt } : undefined;
  const usable = (clientSecret: string) => inspectAzureCredential({
    tenantId: plan.tenantId, subscriptionId: plan.subscriptionId, resourceGroup: reviewed.group, clientId, clientSecret,
  }, fetchImpl, group => checkStateGroup(group, target));
  if (password) {
    const check = await usable(password.value);
    if (check === 'unknown') throw new Error('Azure could not verify the stored state operator credential. Check the cloud connection and retry.');
    if (check === 'invalid') password = undefined;
  }
  if (!password) {
    password = await issueSetupPassword(fetchImpl, tokens.graph, objectId, 'hypervibe-state ' + os.hostname(), undo);
    for (let attempt = 0; await usable(password.value) !== 'verified'; attempt++) {
      if (attempt >= 11) throw new Error('The newly issued Azure operator credential could not verify the state resource group.');
      await new Promise(done => setTimeout(done, delay));
    }
  }
  return { resourceGroup: reviewed.group, clientId, principalId, clientSecret: password.value, clientSecretExpiresAt: password.expiresAt };
}

async function issueOperatorConnection(fetchImpl: Fetch, tokens: Tokens, plan: AzureSetupPlan,
  ordinary: { appObjectId: string; clientId: string; servicePrincipalId: string },
  createSecret: boolean, storedOperator: AzureProjectStateAccess | undefined, delay: number): Promise<AzureSetupApplied> {
  const { appObjectId, clientId, servicePrincipalId } = ordinary;
  const undo: Array<() => Promise<void>> = [];
  const cleanup = async () => { for (const remove of undo.splice(0).reverse()) await remove().catch(() => undefined); };
  try {
    const projectStateAccess = await applyStateOperator(fetchImpl, tokens, plan, storedOperator, delay, undo);
    const secret = createSecret ? await issueSetupPassword(fetchImpl, tokens.graph, appObjectId, `hypervibe-local ${os.hostname()}`, undo) : undefined;
    return { clientId, servicePrincipalId, resourceGroup: plan.resourceGroup, secret, projectStateAccess, cleanup };
  } catch (error) { await cleanup(); throw error; }
}

interface NativeAssignment { id?: string; properties?: { scope?: string; principalId?: string; principalType?: string; roleDefinitionId?: string; condition?: string; conditionVersion?: string } }
async function principalAssignments(fetchImpl: Fetch, token: string, scope: string, principalId: string): Promise<NativeAssignment[]> {
  const url = ARM + scope + '/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=' + encodeURIComponent("principalId eq '" + principalId + "'");
  const answer = await rest(fetchImpl, token, 'GET', url);
  if (answer.status !== 200 || !Array.isArray(answer.body.value) || answer.body.nextLink ||
    answer.body.value.some(row => row?.properties?.principalId !== principalId)) throw new Error('Azure could not verify the complete role assignments for this principal.');
  return answer.body.value;
}

/** Once both groups and identities are established, an application owner can
 * obtain an independent credential without subscription-level setup authority. */
async function existingEnrollment(fetchImpl: Fetch, tokens: Tokens, plan: AzureSetupPlan, stateGroup: string) {
  const scope = groupScope(plan.subscriptionId, plan.resourceGroup);
  const group = await readOptional(fetchImpl, tokens.arm, ARM + scope + '?api-version=2021-04-01', ['ResourceGroupNotFound']);
  if (!group) return;
  if (String(group.id).toLowerCase() !== scope.toLowerCase() || group.name !== plan.resourceGroup ||
    (group.tags as Record<string, string> | undefined)?.['managed-by'] !== 'hypervibe') throw new Error('Azure did not confirm the existing Hypervibe application group.');
  const stateOperator = await readStateOperator(fetchImpl, tokens, { ...plan, group: stateGroup, appGroup: plan.resourceGroup });
  if (!stateOperator.groupExists || !stateOperator.principalId || stateOperator.missingRoles.length || plan.monitoringResourceProviders && !stateOperator.monitoringVerified) return;
  const app = await readOptional(fetchImpl, tokens.graph, appUrl(plan.appName) + '?$select=id,appId,uniqueName,displayName,signInAudience,tags', ['Request_ResourceNotFound','ResourceNotFound']);
  if (!app) return;
  if (!guid(app.id) || !guid(app.appId) || app.uniqueName !== plan.appName || app.displayName !== plan.appName ||
    app.signInAudience !== 'AzureADMyOrg' || !Array.isArray(app.tags) || !app.tags.includes('hypervibe') || stateOperator.clientId === app.appId) throw new Error('The existing deployment application could not be verified.');
  const principal = await readOptional(fetchImpl, tokens.graph, GRAPH + "/servicePrincipals(appId='" + app.appId + "')?$select=id,appId,appOwnerOrganizationId,servicePrincipalType", ['Request_ResourceNotFound','ResourceNotFound']);
  if (!principal) return;
  if (!guid(principal.id) || principal.appId !== app.appId || principal.appOwnerOrganizationId !== plan.tenantId || principal.servicePrincipalType !== 'Application') throw new Error('The deployment principal does not match the existing application.');
  if ((await principalAssignments(fetchImpl, tokens.arm, groupScope(plan.subscriptionId, stateGroup), principal.id)).length) throw new Error('The release identity has access to the private state group.');
  const held = await principalAssignments(fetchImpl, tokens.arm, scope, principal.id);
  const ci = Object.values(azureCiRoleDefinitions(plan.subscriptionId, plan.resourceGroup)).map(r => r.guid);
  const ready = [false, true].some(reader => [false, true].some(observer => (!plan.bucketBackupReader || reader) && (!plan.runtimeObservation || observer) &&
    deployRoleGrants(ci, reader, observer).every(grant => held.some(({ properties: p }) =>
      p?.scope?.toLowerCase() === scope.toLowerCase() && p.principalType === 'ServicePrincipal' &&
      p.roleDefinitionId?.toLowerCase() === roleDefinition(plan.subscriptionId, grant.role).toLowerCase() &&
      (p.condition ?? undefined) === grant.condition && (!grant.condition || p.conditionVersion === '2.0')))));
  if (!ready) return;
  if (plan.repository && plan.environments.length) {
    const federation = await rest(fetchImpl, tokens.graph, 'GET', GRAPH + '/applications/' + app.id + '/federatedIdentityCredentials');
    if (federation.status !== 200 || !Array.isArray(federation.body.value) || federation.body['@odata.nextLink']) throw new Error('Azure could not verify the deployment application federation.');
    const subjects = new Set(federation.body.value.filter(f => f?.issuer === GITHUB_ISSUER && Array.isArray(f.audiences) && f.audiences.includes('api://AzureADTokenExchange')).map(f => f.subject));
    if (githubSubjects(plan.repository, plan.environments).some(f => !subjects.has(f.subject))) return;
  }
  return { stateOperator, operatorEnrollment: { objectId: app.id, clientId: app.appId, principalId: principal.id } };
}
