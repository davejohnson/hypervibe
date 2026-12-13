import { canonicalJsonSha256 } from '../../../../lib/canonical-json.js';
import { describe, expect, it } from 'vitest';
import {
  AZURE_APP_ROLES, AZURE_RESOURCE_PROVIDERS, AZURE_ROLES, appRoleAssignmentCondition, applyAzureSetup, azureCiSetupReady, azureMonitoringSetupReady, deployRoleGrants, githubSubjects, planAzureSetup,
  roleAssignmentName, type AzureSetupPlan,
} from '../azure-setup.client.js';
import type { AzureSignInSession } from '../azure-entra.client.js';
import { azureCiRoleDefinitions } from '../azure-ci-roles.js';

const SUB = '11111111-2222-3333-4444-555555555555';
const TENANT = '99999999-8888-7777-6666-555555555555';
const session = (): AzureSignInSession => ({ accessToken: 'arm-home', refreshToken: 'rt', tenantId: TENANT, userObjectId: 'u', username: 'owner@example.com', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
const json = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });

type Route = [method: string, pattern: RegExp, respond: (body: unknown, url: string, headers: Headers) => Response];
/** A fake Entra + Resource Manager + Graph: routes answer by method and URL; every call is recorded. */
function fakeAzure(routes: Route[]) {
  const calls: Array<{ method: string; url: string; body?: unknown; headers: Headers }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init?.body;
    const headers = new Headers(init?.headers);
    calls.push({ method, url, body, headers });
    if (url.startsWith('https://login.microsoftonline.com/')) return json(200, { access_token: url.includes(TENANT) && String(init?.body).includes('graph') ? 'graph' : 'arm' });
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    if (!route) throw new Error(`unexpected ${method} ${url}`);
    return route[2](body, url, headers);
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

const target = { subscription: { subscriptionId: SUB, displayName: 'Pay-As-You-Go', tenantId: TENANT }, project: 'sample-app', location: 'eastus2', repository: 'acme/sample-app', environments: ['test'] };

describe('Azure setup access', () => {
  it('accepts only the exact fixed CI roles and conditional assignment authority', async () => {
    const connection = { tenantId: TENANT, subscriptionId: SUB, clientId: TENANT, deployPrincipalId: TENANT, clientSecret: 'local-secret-only', resourceGroup: 'hv-sample-app', location: 'eastus2', clientSecretExpiresAt: '2027-01-01T00:00:00Z' };
    const roles = Object.values(azureCiRoleDefinitions(SUB, 'hv-sample-app')); let widened = false; let incomplete = false;
    const azure = fakeAzure([
      ['GET', /\/roleDefinitions\//, (_body, url) => {
        const role = roles.find((r) => url.includes(r.guid))!;
        return json(200, { properties: widened ? { ...role.properties, permissions: [{ actions: ['*'] }] } : role.properties });
      }],
      ['GET', /\/roleAssignments\?/, () => json(200, { value: [{ properties: { principalId: TENANT, scope: `/subscriptions/${SUB}/resourceGroups/hv-sample-app`,
        roleDefinitionId: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${AZURE_ROLES.roleBasedAccessControlAdministrator}`,
        condition: appRoleAssignmentCondition(roles.map((r) => r.guid)), conditionVersion: '2.0' } }], ...(incomplete ? { nextLink: 'unread-page' } : {}) })],
    ]);
    expect(await azureCiSetupReady(connection, azure.fetchImpl)).toBe(true);
    widened = true; expect(await azureCiSetupReady(connection, azure.fetchImpl)).toBe(false);
    widened = false; incomplete = true; expect(await azureCiSetupReady(connection, azure.fetchImpl)).toBe(false);
    expect(azure.calls.filter((c) => !c.url.startsWith('https://login.')).every((c) => c.method === 'GET')).toBe(true);
  });
  it('checks both native monitoring registrations with the group-scoped deploy identity', async () => {
    const connection = { tenantId: TENANT, subscriptionId: SUB, clientId: TENANT, deployPrincipalId: TENANT, clientSecret: 'local-secret-only', resourceGroup: 'hv-sample-app', location: 'eastus2', clientSecretExpiresAt: '2027-01-01T00:00:00Z' };
    let code = 200, registrationState = 'Registered';
    const azure = fakeAzure([['GET', /\/providers\/Microsoft\.(Portal|Insights)\?/, () => json(code, { registrationState })]]);
    expect(await azureMonitoringSetupReady(connection, azure.fetchImpl)).toBe(true);
    registrationState = 'NotRegistered';
    expect(await azureMonitoringSetupReady({ ...connection, monitoringResourceProviders: true }, azure.fetchImpl)).toBe(false);
    code = 403;
    expect(await azureMonitoringSetupReady(connection, azure.fetchImpl)).toBe(false);
    expect(await azureMonitoringSetupReady({ ...connection, monitoringResourceProviders: true }, azure.fetchImpl)).toBe(true);
  });
  it('grants roles on the project resource group only, and lets the deploy identity assign nothing but the app data roles to service principals', () => {
    const roles = deployRoleGrants().map((grant) => grant.role);
    expect(roles).not.toContain('8e3af657-a8ff-443c-a75c-2fe8c4bcb635'); // Owner
    expect(roles).not.toContain('18d7d88d-d35e-4fb5-a5c3-7773c20a72d9'); // User Access Administrator
    const admin = deployRoleGrants().find((grant) => grant.role === AZURE_ROLES.roleBasedAccessControlAdministrator)!;
    expect(admin.condition).toBe(appRoleAssignmentCondition());
    for (const role of AZURE_APP_ROLES) expect(admin.condition).toContain(role);
    expect(admin.condition).not.toContain(AZURE_ROLES.contributor);
    expect(admin.condition!.match(/StringEqualsIgnoreCase \{'ServicePrincipal'\}/g)).toHaveLength(2);
    expect(admin.condition).toContain("ActionMatches{'Microsoft.Authorization/roleAssignments/write'}");
    expect(admin.condition).toContain("ActionMatches{'Microsoft.Authorization/roleAssignments/delete'}");
  });

  it('names role assignments stably and trusts GitHub per environment', () => {
    const name = roleAssignmentName('/subscriptions/x/resourceGroups/hv-a', 'p', 'r');
    expect(name).toBe(roleAssignmentName('/SUBSCRIPTIONS/x/resourceGroups/hv-a', 'p', 'r'));
    expect(name).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(githubSubjects('acme/app', ['test', 'pr-1', 'test'])).toEqual([
      { name: 'github-pr-1', subject: 'repo:acme/app:environment:pr-1' }, { name: 'github-test', subject: 'repo:acme/app:environment:test' },
    ]);
  });
});

describe('Azure setup plan', () => {
  it.each([true, false])('keeps the verified setup location on reconnect (existing vault %s)', async existing => {
    const location = 'northeurope';
    const tags = { 'managed-by': 'hypervibe' };
    const azure = fakeAzure([
      ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'Registered' })],
      ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(200, { id: `/subscriptions/${SUB}/resourceGroups/hv-sample-app`, name: 'hv-sample-app', location, tags })],
      ['GET', /\/vaults\/hv-sample-app-/, (_body, url) => existing ? json(200, { id: new URL(url).pathname, location: location.toUpperCase(), tags }) : json(404, { error: { code: 'ResourceNotFound' } })],
      ['GET', /applications\(uniqueName=/, () => json(404)],
    ]);
    const plan = await planAzureSetup(session(), { ...target, repository: undefined, location: 'swedencentral' }, azure.fetchImpl);
    expect(plan.location).toBe(location);
    expect(plan.changes.find(change => change.id === 'key-vault')?.state).toBe(existing ? 'ok' : 'create');
    expect(azure.calls.filter(call => call.method !== 'GET' && !call.url.startsWith('https://login.'))).toEqual([]);
  });

  it('lists every change for a fresh subscription without writing anything', async () => {
    const azure = fakeAzure([
      ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'NotRegistered' })],
      ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
      ['GET', /applications\(uniqueName='hypervibe-deploy-sample-app'\)/, () => json(404)],
    ]);
    const plan = await planAzureSetup(session(), target, azure.fetchImpl);
    expect(plan.changes.map((change) => [change.id, change.state])).toEqual([
      ['resource-providers', 'create'], ['resource-group', 'create'], ['key-vault', 'create'], ['deploy-identity', 'create'], ['github-oidc', 'create'], ['ci-roles', 'create'], ['roles', 'create'], ['local-secret', 'create'],
    ]);
    expect(plan.changes[0]!.change).toContain('Microsoft.App');
    expect(azure.calls.filter((call) => call.method !== 'GET' && !call.url.startsWith('https://login.'))).toEqual([]);
  });

  it('distinguishes replacement deployment principals in ordinary setup even when the displayed permissions are identical', async () => {
    const clientId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let principalId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const azure = fakeAzure([
      ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'Registered' })],
      ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
      ['GET', /applications\(uniqueName=/, () => json(200, { id: TENANT, appId: clientId })],
      ['GET', /servicePrincipals\(appId=/, () => json(200, { id: principalId })],
    ]);
    const preview = () => planAzureSetup(session(), { subscription: target.subscription, project: target.project, location: target.location, environments: [] }, azure.fetchImpl);
    const first = await preview();
    principalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const second = await preview();
    expect(second.changes).toEqual(first.changes);
    expect(second).not.toEqual(first);
    expect(second.workloadIdentity).toEqual({ clientId, principalId });
  });

  it('reviews dashboard and alert namespaces only for an environment requesting monitoring', async () => {
    for (const mode of ['disabled', 'resources', 'workloads']) {
      const azure = fakeAzure([
        ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'NotRegistered' })],
        ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
        ['GET', /applications\(uniqueName='hypervibe-deploy-sample-app'\)/, () => json(404)],
      ]);
      const result = await planAzureSetup(session(), { ...target, ...(mode === 'resources' ? { monitoringResourceProviders: true as const } : {}), ...(mode === 'workloads' ? { runtimeObservation: true as const } : {}) }, azure.fetchImpl);
      expect(Boolean(result.monitoringResourceProviders)).toBe(mode !== 'disabled');
      expect(Boolean(result.runtimeObservation)).toBe(mode === 'workloads');
      for (const namespace of ['Microsoft.Portal', 'Microsoft.Insights']) {
        expect(result.changes.find(c => c.id === 'resource-providers')?.change.includes(namespace)).toBe(mode !== 'disabled');
      }
    }
  });

  it('never treats an unreadable answer as absent, and refuses a resource group Hypervibe did not create', async () => {
    const providers: Route = ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'Registered' })];
    await expect(planAzureSetup(session(), target, fakeAzure([providers, ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(500)]]).fetchImpl))
      .rejects.toThrow(/Reading resource group hv-sample-app failed \(HTTP 500\)/);
    await expect(planAzureSetup(session(), target, fakeAzure([providers, ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(200, { tags: {} })]]).fetchImpl))
      .rejects.toThrow(/already exists and was not created by Hypervibe/);
  });
});

describe('Azure setup apply', () => {
  const plan: AzureSetupPlan = {
    tenantId: TENANT, subscriptionId: SUB, subscriptionName: 'Pay-As-You-Go', location: 'eastus2', signedInAs: 'owner@example.com',
    resourceGroup: 'hv-sample-app', appName: 'hypervibe-deploy-sample-app', vaultName: 'hv-sample-app-abc123', repository: 'acme/sample-app', environments: ['test'], changes: [], ready: false,
  };

  it.each([false, true])('applies exactly the reviewed provider registrations, scopes roles to the group and returns the secret once (monitoring %s)', async (enabled) => {
    let principalNotFound = 1;
    let registering = true;
    const azure = fakeAzure([
      ['GET', /\/providers\/Microsoft\.(Portal|Insights)\?/, () => { const initial = registering; registering = false; return json(200, { registrationState: initial ? 'Registering' : 'Registered' }); }],
      ['POST', /\/providers\/Microsoft\.[A-Za-z]+\/register\?/, () => json(200)],
      ['PUT', /\/resourceGroups\/hv-sample-app\?/, () => json(201)],
      ['PUT', /\/vaults\/hv-sample-app-abc123\?/, () => json(201)],
      ['PATCH', /applications\(uniqueName='hypervibe-deploy-sample-app'\)$/, () => json(201)],
      ['GET', /applications\(uniqueName='hypervibe-deploy-sample-app'\)\?/, () => json(200, { id: 'app-object', appId: 'client-id' })],
      ['GET', /servicePrincipals\(appId='client-id'\)/, () => json(404)],
      ['POST', /\/servicePrincipals$/, () => json(201, { id: 'sp-object' })],
      ['GET', /applications\/app-object\/federatedIdentityCredentials$/, () => json(200, { value: [] })],
      ['POST', /applications\/app-object\/federatedIdentityCredentials$/, () => json(201)],
      ['PUT', /\/roleAssignments\//, () => principalNotFound-- > 0 ? json(400, { error: { code: 'PrincipalNotFound' } }) : json(201)],
      ['GET', /\/roleAssignments\//, (_body, url) => json(200, { ...azure.calls.filter((call) => call.method === 'PUT' && call.url === url).at(-1)?.body as object, properties: { ...(azure.calls.filter((call) => call.method === 'PUT' && call.url === url).at(-1)?.body as { properties: object }).properties, scope: `/subscriptions/${SUB}/resourceGroups/hv-sample-app` }, id: url.replace('https://management.azure.com', '').split('?')[0] })],
      ['GET', /\/roleDefinitions\//, (_body, url) => { const put = azure.calls.find((call) => call.method === 'PUT' && call.url.split('/roleDefinitions/')[1] === url.split('/roleDefinitions/')[1]); return put ? json(200, put.body) : json(404); }],
      ['PUT', /\/roleDefinitions\//, () => json(201)],
      ['POST', /applications\/app-object\/addPassword$/, () => json(200, { secretText: 'the-secret', endDateTime: '2027-11-12T00:00:00Z' })],
    ]);
    const applied = await applyAzureSetup(session(), { ...plan, ...(enabled ? { monitoringResourceProviders: true, runtimeObservation: true } : {}) }, { createSecret: true, fetchImpl: azure.fetchImpl, retryDelayMs: 1 });
    expect(applied).toEqual({ clientId: 'client-id', servicePrincipalId: 'sp-object', resourceGroup: 'hv-sample-app', secret: { value: 'the-secret', expiresAt: '2027-11-12T00:00:00Z' } });
    const registrations = azure.calls.filter(call => call.url.includes('/register?')).map(call => call.url.split('/providers/')[1]?.split('/')[0]);
    expect(registrations).toEqual([...AZURE_RESOURCE_PROVIDERS, ...(enabled ? ['Microsoft.Portal', 'Microsoft.Insights'] : [])]);
    // The deploy identity cannot create custom roles: reviewed owner setup must install them first.
    const definitions = azure.calls.filter((call) => call.method === 'PUT' && call.url.includes('/roleDefinitions/'));
    expect(definitions).toHaveLength(2);
    for (const definition of definitions) {
      expect(definition.body).toMatchObject({ properties: { type: 'CustomRole', assignableScopes: [`/subscriptions/${SUB}/resourceGroups/hv-sample-app`] } });
      expect(JSON.stringify(definition.body)).not.toContain('Microsoft.Authorization/roleDefinitions/write');
    }
    const assignments = azure.calls.filter((call) => call.method === 'PUT' && call.url.includes('/roleAssignments/'));
    expect(assignments).toHaveLength(deployRoleGrants().length + 1);
    for (const call of assignments) {
      expect(call.url).toMatch(new RegExp(`^https://management\\.azure\\.com/subscriptions/${SUB}/resourceGroups/hv-sample-app/providers/Microsoft\\.Authorization/roleAssignments/`));
      expect(call.body).toMatchObject({ properties: { principalId: 'sp-object', principalType: 'ServicePrincipal' } });
    }
    expect(azure.calls.find((call) => call.url.endsWith('/federatedIdentityCredentials') && call.method === 'POST')?.body).toMatchObject({
      issuer: 'https://token.actions.githubusercontent.com', subject: 'repo:acme/sample-app:environment:test', audiences: ['api://AzureADTokenExchange'],
    });
  });

  it.each(['matching', 'condition', 'principalId', 'scope', 'body'])('reports the field that conflicts with the reviewed role assignment (%s)', async (field) => {
    const azure = fakeAzure([
      ['POST', /\/register\?/, () => json(200)], ['PUT', /\/resourceGroups\/hv-sample-app\?/, () => json(200)], ['PUT', /\/vaults\//, () => json(200)],
      ['PATCH', /applications\(uniqueName=/, () => json(204)], ['GET', /applications\(uniqueName=/, () => json(200, { id: 'app-object', appId: 'client-id' })],
      ['GET', /servicePrincipals\(appId=/, () => json(200, { id: 'sp-object' })], ['GET', /federatedIdentityCredentials$/, () => json(200, { value: [{ subject: 'repo:acme/sample-app:environment:test' }] })],
      ['GET', /\/roleDefinitions\//, (_body, url) => { const put = azure.calls.find((call) => call.method === 'PUT' && call.url.split('/roleDefinitions/')[1] === url.split('/roleDefinitions/')[1]); return put ? json(200, put.body) : json(404); }], ['PUT', /\/roleDefinitions\//, () => json(201)],
      ['PUT', /\/roleAssignments\//, () => json(409, { error: { code: 'RoleAssignmentExists' } })],
      ['GET', /\/roleAssignments\//, (_body, url) => {
        const requested = azure.calls.filter((call) => call.method === 'PUT' && call.url === url).at(-1)?.body as { properties: Record<string, unknown> };
        if (field === 'body') return json(200, null);
        return json(200, { id: url.replace('https://management.azure.com', '').split('?')[0], properties: { ...requested.properties, scope: `/subscriptions/${SUB}/resourceGroups/hv-sample-app`,
          ...(field === 'condition' && requested.properties.condition ? { condition: appRoleAssignmentCondition() } : {}),
          ...(field === 'principalId' ? { principalId: 42 } : {}), ...(field === 'scope' ? { scope: undefined } : {}) } });
      }],
    ]);
    const applying = applyAzureSetup(session(), plan, { createSecret: false, fetchImpl: azure.fetchImpl, retryDelayMs: 1 });
    if (field !== 'matching') {
      const message = String(await applying.catch(error => error));
      expect(message).toContain(field === 'body' ? 'response body' : `properties.${field}`);
      expect(message).toContain(field === 'body' ? 'object' : field === 'scope' ? 'missing' : field === 'principalId' ? 'text' : 'match');
      expect(message).not.toContain(SUB);
      expect(message).not.toContain('sp-object');
    }
    else expect((await applying).secret).toBeUndefined();
    expect(azure.calls.some((call) => call.url.endsWith('/addPassword') || (call.method === 'POST' && call.url.endsWith('/federatedIdentityCredentials')))).toBe(false);
  });
});

describe('Azure project state operator connection', () => {
  const group = 'hv-state-' + canonicalJsonSha256([target.repository, target.project, SUB, TENANT, 'hv-sample-app']).slice(0, 20);
  const app = 'hypervibe-state-' + group.slice('hv-state-'.length);
  const objectId = '489b9bec-a56a-4aca-bba4-5c494b7ae1ba';
  const clientId = '489b9bec-a56a-4aca-bba4-5c494b7ae1bc';
  const principal = '489b9bec-a56a-4aca-bba4-5c494b7ae1bd';
  const ordinary: Route[] = [
    ['GET', /\/providers\/Microsoft\.[A-Za-z]+\?/, () => json(200, { registrationState: 'Registered' })],
    ['GET', /\/resourceGroups\/hv-sample-app\?/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
    ['GET', /applications\(uniqueName='hypervibe-deploy-sample-app'\)/, () => json(404)],
  ];
  it('reviews separate state group, operator, exact group roles and private local credential with the existing app setup', async () => {
    const azure = fakeAzure([...ordinary,
      ['GET', /\/resourceGroups\/hv-state-/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
      ['GET', /applications\(uniqueName='hypervibe-state-/, () => json(404, { error: { code: 'Request_ResourceNotFound' } })],
    ]);
    const plan = await planAzureSetup(session(), { ...target, projectState: true } as typeof target, azure.fetchImpl);
    expect(plan.changes.filter(c => c.id.startsWith('state-')).map(c => c.id)).toEqual(['state-resource-group', 'state-operator', 'state-roles', 'state-local-secret']);
    expect(JSON.stringify(plan.changes)).toContain(group);
    expect(JSON.stringify(plan.changes)).toContain(app);
    expect(azure.calls.some(c => c.url.includes(group) && c.url.includes('vaults'))).toBe(false);
  });

  it('refuses a federated operator or an unreadable federation list before making changes', async () => {
    for (const evidence of [{ value: [{ issuer: 'https://token.actions.githubusercontent.com' }] }, { value: [], '@odata.nextLink': 'https://graph.microsoft.com/more' }, {}]) {
      const azure = fakeAzure([...ordinary,
        ['GET', /\/resourceGroups\/hv-state-/, () => json(404, { error: { code: 'ResourceGroupNotFound' } })],
        ['GET', /applications\(uniqueName='hypervibe-state-/, () => json(200, { id: objectId, appId: clientId, uniqueName: app, displayName: app, signInAudience: 'AzureADMyOrg',
          tags: ['hypervibe', 'project-engine-state', group], requiredResourceAccess: [] })],
        ['GET', /federatedIdentityCredentials/, () => json(200, evidence)],
        ['GET', /servicePrincipals\(/, () => json(200, { id: principal, appId: clientId, appOwnerOrganizationId: TENANT, servicePrincipalType: 'Application' })],
      ]);
      await expect(planAzureSetup(session(), { ...target, projectState: true } as typeof target, azure.fetchImpl)).rejects.toThrow(/federated/i);
      expect(azure.calls.every(c => c.method === 'GET' || c.url.includes('login.microsoftonline.com/'))).toBe(true);
    }
  });
  it('applies the reviewed scopes and gives separate computers separately revocable operator passwords', async () => {
    const ordinaryClient = '3c24fb01-f68d-4059-9108-5482f92d8a25', ordinaryObject = '62812f6b-9d63-4a6b-94d9-709a950e38af', ordinaryPrincipal = '2f9b75d5-528a-4536-ba8c-ea27ac09d8f7';
    let prepared = false;
    let groupLocation = 'eastus2';
    const stateScope = '/subscriptions/' + SUB + '/resourceGroups/' + group;
    let groupBody: Record<string, unknown> | undefined;
    let application: Record<string, unknown> | undefined;
    let servicePrincipal: Record<string, unknown> | undefined;
    const grants = new Map<string, { id: string; properties: Record<string, unknown> }>();
    const secrets: string[] = [];
    let losePasswordResponse = false;
    const receipts: Record<string, unknown>[] = [];
    const revoked: string[] = [];
    const releasePasswords: string[] = [];
    const graphMissing = () => json(404, { error: { code: 'Request_ResourceNotFound' } });
    const ordinaryScope = '/subscriptions/' + SUB + '/resourceGroups/hv-sample-app';
    const routes: Route[] = [
      ['GET', /resourceGroups\/hv-state-[a-f0-9]+\?/, () => groupBody ? json(200, groupBody) : json(404, { error: { code: 'ResourceGroupNotFound' } })],
      ['PUT', /resourceGroups\/hv-state-[a-f0-9]+\?/, body => {
        groupBody = { ...body as object, id: stateScope, name: group }; return json(201, groupBody);
      }],
      ['GET', /applications\(uniqueName='hypervibe-state-/, () => application ? json(200, application) : graphMissing()],
      ['PATCH', /applications\(uniqueName='hypervibe-state-/, (body, _url, headers) => {
        if (headers.has('if-none-match')) {
          return json(400, { error: { code: 'Headers_HeaderNotSupported', message: 'Header If-None-Match is not currently supported.' } });
        }
        if (headers.get('prefer') !== 'create-if-missing') {
          return json(404, { error: { code: 'Request_ResourceNotFound', message: 'Resource does not exist.' } });
        }
        application = { ...body as object, id: objectId, appId: clientId, uniqueName: app, requiredResourceAccess: [] };
        return json(201, application);
      }],
      ['GET', new RegExp(objectId + '/federatedIdentityCredentials'), () => json(200, { value: [] })],
      ['GET', new RegExp(clientId), () => servicePrincipal ? json(200, servicePrincipal) : graphMissing()],
      ['POST', /\/servicePrincipals$/, body => {
        expect(body).toMatchObject({ appId: clientId });
        servicePrincipal = { id: principal, appId: clientId, appOwnerOrganizationId: TENANT, servicePrincipalType: 'Application' };
        return json(201, servicePrincipal);
      }],
      ['GET', /\/roleAssignments\?/, (_body, url) => {
        const targetScope = new URL(url).pathname.split('/providers/')[0];
        return json(200, { value: [...grants.values()].filter(g => (!targetScope!.includes('resourceGroups') || g.properties.scope === targetScope) &&
          decodeURIComponent(url).includes(String(g.properties.principalId))) });
      }],
      ['PUT', /\/roleAssignments\//, (body, url) => {
        const id = new URL(url).pathname, scope = id.split('/providers/')[0];
        const assignment = { id, properties: { ...(body as { properties: object }).properties, scope } };
        grants.set(id, assignment); return json(201, assignment);
      }],
      ['GET', /\/roleAssignments\//, (_body, url) => json(200, grants.get(new URL(url).pathname))],
      ['POST', new RegExp(objectId + '/addPassword'), body => {
        const secret = 'generated-only-for-this-installation-' + secrets.length;
        const keyId = '12345678-1234-4234-8234-12345678900' + secrets.length;
        const receipt = { ...(body as { passwordCredential: object }).passwordCredential, keyId };
        receipts.push(receipt); secrets.push(secret);
        return losePasswordResponse ? json(503, { error: { message: secret } }) : json(200, { ...receipt, secretText: secret });
      }],
      ['POST', new RegExp(ordinaryObject + '/addPassword'), body => {
        const secret = 'separate-release-credential-' + releasePasswords.length;
        releasePasswords.push(secret); return json(200, { ...(body as { passwordCredential: object }).passwordCredential, keyId: SUB, secretText: secret });
      }],
      ['POST', new RegExp(ordinaryObject + '/removePassword'), () => json(204)],
      ['GET', new RegExp(objectId + '\\?'), () => json(200, { id: objectId, passwordCredentials: receipts })],
      ['POST', new RegExp(objectId + '/removePassword'), body => { revoked.push((body as { keyId: string }).keyId); return json(204); }],
      ['POST', /\/providers\/Microsoft\.[A-Za-z]+\/register\?/, () => json(200)],
      ['PUT', /\/resourceGroups\/hv-sample-app\?/, () => json(201)],
      ['PUT', /\/vaults\/hv-sample-app-/, () => json(201)],
      ['PATCH', /applications\(uniqueName='hypervibe-deploy-/, () => json(204)],
      ['GET', /resourceGroups\/hv-sample-app\?/, () => prepared ? json(200, { id: ordinaryScope, name: 'hv-sample-app', location: groupLocation, tags: { 'managed-by': 'hypervibe' } }) : json(404, { error: { code: 'ResourceGroupNotFound' } })],
      ['GET', /\/vaults\/hv-sample-app-/, (_body, url) => json(200, { id: new URL(url).pathname, location: 'eastus2', tags: { 'managed-by': 'hypervibe' } })],
      ['GET', /applications\(uniqueName='hypervibe-deploy-/, () => json(200, { id: ordinaryObject, appId: ordinaryClient, uniqueName: 'hypervibe-deploy-sample-app',
        displayName: 'hypervibe-deploy-sample-app', signInAudience: 'AzureADMyOrg', tags: ['hypervibe'] })],
      ['GET', new RegExp(ordinaryClient), () => json(200, { id: ordinaryPrincipal, appId: ordinaryClient, appOwnerOrganizationId: TENANT, servicePrincipalType: 'Application' })],
      ['GET', new RegExp(ordinaryObject + '/federatedIdentityCredentials'), () => json(200, { value: [{ subject: 'repo:acme/sample-app:environment:test', issuer: 'https://token.actions.githubusercontent.com', audiences: ['api://AzureADTokenExchange'] }] })],
      ['GET', /\/roleDefinitions\//, (_body, url) => {
        const role = Object.values(azureCiRoleDefinitions(SUB, 'hv-sample-app')).find(r => url.includes(r.guid))!;
        return json(200, role);
      }],
      ...ordinary,
    ];
    const cloud = fakeAzure(routes);
    const run = async (storedOperator?: NonNullable<Awaited<ReturnType<typeof applyAzureSetup>>['projectStateAccess']>) => {
      const fetchImpl: typeof fetch = async (url, init) => {
        if (prepared && String(url).includes('management.azure.com')) {
          if (init?.method !== 'GET' || !new URL(String(url)).pathname.includes('/resourceGroups/')) throw new Error('Teammate has Reader only on the two groups.');
        }
        return cloud.fetchImpl(url, init);
      };
      const plan = await planAzureSetup(session(), { ...target, projectState: true }, fetchImpl);
      if (!prepared) expect(plan.workloadIdentity).toEqual({ clientId: ordinaryClient, principalId: ordinaryPrincipal });
      return applyAzureSetup(session(), plan, { createSecret: !storedOperator, storedOperator, fetchImpl, retryDelayMs: 0 });
    };
    const first = await run();
    prepared = true;
    const reviewed = await planAzureSetup(session(), { ...target, projectState: true }, cloud.fetchImpl);
    groupLocation = 'westus2';
    await expect(applyAzureSetup(session(), reviewed, { createSecret: true, fetchImpl: cloud.fetchImpl })).rejects.toThrow(/changed after review/);
    groupLocation = 'eastus2';
    const start = cloud.calls.length;
    const second = await run();
    const additions = cloud.calls.slice(start).filter(call => call.method !== 'GET' && !call.url.includes('login.microsoftonline.com/'));
    expect(additions.map(c => c.url)).toEqual([objectId, ordinaryObject].map(id => 'https://graph.microsoft.com/v1.0/applications/' + id + '/addPassword'));
    expect(releasePasswords).toHaveLength(2);
    expect(first.secret!.value).not.toBe(second.secret!.value);
    // Every credential issued for this computer lasts 90 days, not a year: a leaked one is useful for that long at most.
    for (const expiresAt of [first.secret!.expiresAt, second.secret!.expiresAt, ...receipts.map(receipt => (receipt as { endDateTime: string }).endDateTime)]) {
      const days = (Date.parse(expiresAt) - Date.now()) / (24 * 3600_000);
      expect(days).toBeGreaterThan(89); expect(days).toBeLessThanOrEqual(90);
    }
    expect(cloud.calls.slice(start).some(c => /subscriptions\/[^/]+\/providers\/Microsoft/.test(c.url))).toBe(false);
    expect(first.projectStateAccess).toMatchObject({ resourceGroup: group, clientId, principalId: principal, clientSecret: secrets[0] });
    expect(second.projectStateAccess?.clientSecret).toBe(secrets[1]);
    expect(secrets[0]).not.toEqual(secrets[1]);
    expect((await run(first.projectStateAccess)).projectStateAccess).toEqual(first.projectStateAccess);
    expect(secrets).toHaveLength(2);
    expect([...grants.values()].filter(g => g.properties.scope === stateScope).map(g => [g.properties.principalId, String(g.properties.roleDefinitionId).split('/').at(-1)]))
      .toEqual([[principal, AZURE_ROLES.contributor], [principal, AZURE_ROLES.storageBlobDataContributor]]);
    expect([...grants.values()].filter(g => g.properties.scope === ordinaryScope).every(g => g.properties.principalId === ordinaryPrincipal)).toBe(true);
    expect(cloud.calls.some(c => c.method === 'POST' && c.url.endsWith('/federatedIdentityCredentials'))).toBe(false);
    expect(cloud.calls.some(c => c.url.includes(group + '/providers/Microsoft.KeyVault'))).toBe(false);
    await second.cleanup!();
    expect(revoked).toEqual(['12345678-1234-4234-8234-123456789001']);
    await expect(run({ ...first.projectStateAccess!, principalId: SUB })).rejects.toThrow(/different Azure operator/);
    losePasswordResponse = true;
    await expect(run()).rejects.toThrow('Microsoft did not return a complete receipt for the reviewed credential.');
    expect(revoked).toEqual(['12345678-1234-4234-8234-123456789001','12345678-1234-4234-8234-123456789002']);
    expect(releasePasswords).toHaveLength(2);
  });
});
