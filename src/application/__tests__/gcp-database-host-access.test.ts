import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import { observeDatabaseHostAccess } from '../../adapters/providers/gcp/gcp-database-host-access.js';
import { desiredDatabaseHostGrants, reviewDatabaseHostGrantPlan, type DatabaseHostAccessTarget, type DatabaseHostGrants } from '../../adapters/providers/gcp/tofu/gcp-database-host-access.js';
import { applyDatabaseHostAccess, planDatabaseHostAccess, verifyDatabaseHostAccess } from '../gcp-database-host-access.js';

const email = 'hypervibe-runtime@child-project.iam.gserviceaccount.com';
const host = { id: 'owner', name: 'production', gcpProjectId: 'owner-project', region: 'us-west1', instanceName: 'app-server', createdAt: '2026-01-01T00:00:00Z' };
const target: DatabaseHostAccessTarget = { projectId: 'app', environmentId: 'child', consumerProjectId: 'child-project', region: host.region, hostEnvironment: host,
  runtimeServiceAccountEmail: email, clientAccounts: [email], onDemand: true };
const tokens = { consumerToken: 'child-test-identity', hostToken: 'owner-test-identity' };
const adminToken = 'test-project-admin';
const admin = async () => adminToken;
const generated = desiredDatabaseHostGrants(target, false);
const accountId = '1000024';
const provider_name = 'registry.opentofu.org/hashicorp/google';
function rows(owned: DatabaseHostGrants, desired: DatabaseHostGrants) {
  return { resource_changes: Object.keys({ ...owned, ...desired }).map(address => ({ address, type: 'google_project_iam_member', mode: 'managed', provider_name,
    change: { actions: [owned[address] && desired[address] ? 'no-op' : desired[address] ? 'create' : 'delete'],
      before: owned[address] ?? null, after: desired[address] ?? null, after_unknown: { id: true, etag: true } } })) };
}
const bind = (grants: DatabaseHostGrants) => Object.values(grants).map(grant => ({ members: [grant.member], role: grant.role, condition: grant.condition[0] }));

function google(options: { enabled?: boolean; dataApi?: boolean; binding?: ReturnType<typeof bind>; unknown?: boolean; recreated?: boolean } = {}) {
  const enabled = options.enabled ?? true;
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url)), isChild = u.pathname.includes('child-project'), project = isChild ? 'child-project' : 'owner-project';
    const headers = new Headers(init?.headers);
    const parent = 'projects/' + (isChild ? '1234' : '5678');
    const api = 'sqladmin.googleapis.com';
    const authorization = 'Bearer ' + (u.pathname.endsWith(':getIamPolicy') ? adminToken : isChild ? tokens.consumerToken : tokens.hostToken);
    if (u.pathname.endsWith(':getIamPolicy') && headers.get('authorization') === 'Bearer ' + tokens.hostToken) return new Response(null, { status: 403 });
    expect(headers.get('authorization')).toBe(authorization);
    if (u.hostname === 'serviceusage.googleapis.com') return Response.json({ parent, name: parent + '/services/' + api,
      config: { name: api }, state: enabled || isChild ? 'ENABLED' : 'DISABLED' });
    if (u.hostname === 'iam.googleapis.com') return Response.json({ projectId: project, name: 'projects/' + project + '/serviceAccounts/' + email, email, uniqueId: accountId });
    if (u.hostname === 'sqladmin.googleapis.com') return Response.json({ name: host.instanceName, project, region: host.region, databaseVersion: 'POSTGRES_16',
      connectionName: project + ':' + host.region + ':' + host.instanceName, createTime: options.recreated ? '2026-11-03T00:00:00Z' : host.createdAt,
      state: 'RUNNABLE', instanceType: 'CLOUD_SQL_INSTANCE', settings: { dataApiAccess: options.dataApi === false ? 'DISALLOW_DATA_API' : 'ALLOW_DATA_API',
        userLabels: { 'managed-by': 'hypervibe', 'hv-environment': host.id }, databaseFlags: [{ name: 'cloudsql.iam_authentication', value: 'on' }] } });
    if (u.pathname.endsWith(':getIamPolicy')) {
      expect(JSON.parse(String(init?.body))).toEqual({ options: { requestedPolicyVersion: 3 } });
      return options.unknown ? new Response(null, { status: 403 }) : Response.json({ version: 3, etag: 'synthetic', bindings: options.binding ?? [] });
    }
    expect(u.hostname).toBe('cloudresourcemanager.googleapis.com');
    return Response.json({ projectId: project, name: parent, state: 'ACTIVE' });
  });
}

describe('cross-project Cloud SQL connection grants', () => {
  it('gives connection and worker login only on the exact instance, without secret access or a login for the deployment account', async () => {
    const grants = Object.values(generated);
    expect(grants.map(g => g.role).sort()).toEqual(['roles/cloudsql.client', 'roles/cloudsql.instanceUser']);
    expect(grants.every(g => g.project === host.gcpProjectId && g.member === 'serviceAccount:' + email && g.condition[0].expression ===
      'resource.type == "sqladmin.googleapis.com/Instance" && resource.name == "projects/owner-project/instances/app-server"')).toBe(true);
    expect(Object.values(desiredDatabaseHostGrants({ ...target, onDemand: false }, false)).map(g => g.role)).toEqual(['roles/cloudsql.client']);
    await expect(observeDatabaseHostAccess(target, tokens, admin, {}, generated, false, google())).resolves.toEqual([[email, accountId]]);
    const deploy = 'hypervibe-deploy@child-project.iam.gserviceaccount.com';
    expect(() => desiredDatabaseHostGrants({ ...target, clientAccounts: [deploy] }, false)).toThrow();
    expect(() => desiredDatabaseHostGrants({ ...target, runtimeServiceAccountEmail: deploy, clientAccounts: [deploy] }, false)).toThrow();
  });

  it('blocks missing APIs, worker features, a replaced host, unreadable policy and a foreign exact or broader grant', async () => {
    for (const options of [{ enabled: false }, { dataApi: false }, { recreated: true }, { unknown: true }, { binding: bind(generated) },
      { binding: bind(generated).map(g => ({ ...g, condition: { ...g.condition, expression: 'true' } })) }]) {
      await expect(observeDatabaseHostAccess(target, tokens, admin, {}, generated, false, google(options))).rejects.toThrow();
    }
    await expect(observeDatabaseHostAccess(target, tokens, admin, generated, generated, false, google({ binding: bind(generated) }))).resolves.toEqual([[email, accountId]]);
    // State is now empty after teardown. A surviving live member with our condition must still be detected.
    await expect(observeDatabaseHostAccess(target, tokens, admin, {}, {}, true, google({ binding: bind(generated) }))).rejects.toThrow(/unrecorded/);
  });

  it('rejects widened, unknown, imported and extra changes in the saved native plan', () => {
    expect(reviewDatabaseHostGrantPlan(rows({}, generated), {}, generated)).toBe(true);
    const drift = structuredClone(rows(generated, generated).resource_changes[0]);
    drift.change.actions = ['update'];
    Object.assign(drift.change.after!, { etag: 'changed' });
    expect(reviewDatabaseHostGrantPlan({ ...rows(generated, {}), resource_drift: [drift] }, generated, {})).toBe(true);
    for (const edit of ['wide', 'unknown', 'import', 'extra', 'wrong-project']) {
      const shown = structuredClone(rows({}, generated));
      const row = shown.resource_changes[0];
      if (edit === 'wide') row.change.after!.condition[0].expression = 'true';
      if (edit === 'unknown') Object.assign(row.change.after_unknown, { member: true });
      if (edit === 'import') Object.assign(row.change, { importing: { id: 'foreign' } });
      if (edit === 'extra') shown.resource_changes.push(row);
      if (edit === 'wrong-project') row.change.after!.project = target.consumerProjectId;
      expect(reviewDatabaseHostGrantPlan(shown, {}, generated)).toBe(false);
    }
  });

  it('rechecks identity at apply, records and verifies only reviewed grants, and plans no action when settled', async () => {
    let owned: DatabaseHostGrants = {}, live: DatabaseHostGrants = {}, desired = generated;
    let uid = accountId;
    const engine = {
      inspectState: vi.fn(async (request: { project: (raw: unknown) => DatabaseHostGrants }) => ({ ok: true, present: true,
        value: request.project({ values: { root_module: { resources: Object.entries(owned).map(([address, values]) =>
          ({ address, values, type: 'google_project_iam_member', mode: 'managed' })) } } }) })),
      plan: vi.fn(async (request: { planId: string; verifyPlannedChanges: (p: unknown) => boolean }) => {
        expect(request.verifyPlannedChanges(rows(owned, desired))).toBe(true);
        return { ok: true, blockers: [], unmanagedDeletes: [], segment: { id: 'opentofu:' + request.planId, engine: 'opentofu', planDigest: 'a'.repeat(64),
          configurationDigest: 'b'.repeat(64), engineVersion: '1', providerVersions: { google: '8.9.0' } } };
      }),
      apply: vi.fn(async (request: { approvedAddresses: string[]; verifySavedPlan: (p: unknown) => boolean }) => {
        expect(request.verifySavedPlan(rows(owned, desired))).toBe(true);
        owned = live = desired;
        return { diagnostics: [], outcomes: Object.fromEntries(request.approvedAddresses.map(address => [address, 'succeeded'])) };
      }),
    };
    const dependencies = { engine: async () => engine as unknown as OpenTofuEngine, adminToken: async () => adminToken,
      observe: async (scope: DatabaseHostAccessTarget, observedTokens: typeof tokens, adminAccess: typeof admin, original: DatabaseHostGrants,
        next: DatabaseHostGrants, removing: boolean) => {
        await observeDatabaseHostAccess(scope, observedTokens, adminAccess, original, next, removing, google({ binding: bind(live) }));
        return [[email, uid]];
      } };
    const first = await planDatabaseHostAccess(target, tokens, false, dependencies);
    if (!first || 'blocked' in first) throw new Error('Expected a reviewed IAM action: ' + JSON.stringify(first));
    expect(first.reason).toContain('owner-project:us-west1:app-server');
    uid = '1000099';
    expect((await applyDatabaseHostAccess(target, tokens, first, [first.id], false, dependencies)).success).toBe(false);
    expect(engine.apply).not.toHaveBeenCalled();
    uid = accountId;
    expect((await applyDatabaseHostAccess(target, tokens, first, [], false, dependencies)).success).toBe(false);
    expect((await applyDatabaseHostAccess(target, tokens, first, [first.id], false, dependencies)).success).toBe(true);
    await expect(verifyDatabaseHostAccess(target, tokens, dependencies)).resolves.toBeUndefined();
    expect(await planDatabaseHostAccess(target, tokens, false, dependencies)).toBeUndefined();
    desired = {};
    const release = await planDatabaseHostAccess(target, tokens, true, dependencies);
    if (!release || 'blocked' in release) throw new Error('Expected reviewed removal.');
    expect((await applyDatabaseHostAccess(target, tokens, release, [release.id], true, dependencies)).success).toBe(true);
    expect(owned).toEqual({});
  });
});
