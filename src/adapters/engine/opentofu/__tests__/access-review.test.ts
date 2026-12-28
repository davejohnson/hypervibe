import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accessClasses, notResourceTypes, reviewedAccess, storedAccess } from '../access-review.js';
import { parseEnginePlan, translateEnginePlan } from '../plan-mapping.js';

const segment = { id: 'opentofu:p1', engine: 'opentofu' as const, planDigest: 'd', configurationDigest: 'c', engineVersion: '1.13.9', providerVersions: {} };
type Raw = { address?: string; type: string; actions: string[]; before?: unknown; after?: unknown };

function review(raw: Raw) {
  const address = raw.address ?? raw.type + '.item';
  const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{ address, type: raw.type, mode: 'managed',
    change: { actions: raw.actions, before: raw.before ?? null, after: raw.after ?? null } }] }));
  const { actions } = translateEnginePlan({ provider: 'gcp', segment, parsed,
    configuration: { files: {}, resources: { [address]: { actionId: 'service:item', name: 'item', kind: 'service' } } } });
  return { confirm: actions[0]?.requiresConfirm === true, diff: actions[0]?.diff ?? [], action: actions[0]! };
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.name === '__tests__' ? []
    : entry.isDirectory() ? sourceFiles(join(directory, entry.name)) : entry.name.endsWith('.ts') ? [join(directory, entry.name)] : []);
}

describe('access review covers every resource type Hypervibe can generate', () => {
  it('requires an access class for each provider resource type named in the source', () => {
    const named = new Set(sourceFiles(join(process.cwd(), 'src')).flatMap(file =>
      readFileSync(file, 'utf8').match(/\b(?:google|aws|azurerm|azuread|azapi|cloudflare)_[a-z0-9]+(?:_[a-z0-9]+)*\b/g) ?? []));
    const unclassified = [...named].filter(type => !Object.hasOwn(accessClasses, type) && !notResourceTypes.includes(type)).sort();
    expect(unclassified, 'Give each new resource type an access class in access-review.ts, or list it in notResourceTypes').toEqual([]);
  });

  it('keeps the two lists apart', () => {
    expect(notResourceTypes.filter(name => Object.hasOwn(accessClasses, name))).toEqual([]);
  });
});

describe('the first time something is opened counts as an access change', () => {
  it('keeps the sign-in direction and service identity in the review without exposing account identifiers', () => {
    const member = 'serviceAccount:service-123456789@gcp-sa-iap.iam.gserviceaccount.com';
    const type = 'google_cloud_run_v2_service_iam_member';
    const grant = review({ type, actions: ['create'], after: { member, role: 'roles/run.invoker' } });
    expect(grant.confirm).toBe(true);
    expect(storedAccess(grant.diff)).toContainEqual({ field: type + '.item.member', from: 'resource absent', to: 'Google sign-in service' });
    expect(JSON.stringify(grant.diff)).not.toContain('123456789');
    for (const extra of [{ after_unknown: { member: true } }, { after_sensitive: true }, { after_sensitive: { member: true } },
      { after: { member: member + '.other' } }]) {
      expect(reviewedAccess(type, { before: null, after: { member }, ...extra }, 'create').facts[0]?.to).toBe('unknown');
    }
    for (const key of ['after_sensitive', 'after_unknown']) {
      const change = { before: { iap_enabled: false }, after: { iap_enabled: true }, [key]: { iap_enabled: true } };
      expect(reviewedAccess('google_cloud_run_v2_service', change, 'update', [['iap_enabled']])).toEqual({
        approve: true, facts: [{ field: 'iap_enabled', from: 'existing access rule', to: 'access rule changed, details not reviewed' }],
      });
    }
  });

  it('requires a review to toggle Google browser authentication or grant service access', () => {
    for (const enabled of [true, false]) {
      const result = review({ type: 'google_cloud_run_v2_service', actions: ['update'],
        before: { iap_enabled: !enabled }, after: { iap_enabled: enabled } });
      expect(result.confirm).toBe(true);
      expect(storedAccess(result.diff)).toContainEqual({ field: 'google_cloud_run_v2_service.item.iap_enabled',
        from: 'existing access rule', to: enabled ? 'Google sign-in required' : 'Google sign-in turned off' });
    }
    const grant = review({ type: 'google_iap_web_cloud_run_service_iam_member', actions: ['create'],
      after: { member: 'user:private@example.org', role: 'roles/iap.httpsResourceAccessor' } });
    expect(grant.confirm).toBe(true);
    expect(JSON.stringify(grant.diff)).not.toContain('private@example.org');
  });
  it.each([
    ['azurerm_container_app', { ingress: [{ external_enabled: true }] }, 'internet ingress enabled'],
    ['google_storage_bucket_iam_member', { member: 'allUsers', role: 'roles/storage.objectViewer' }, 'anyone on the internet'],
    ['aws_rds_cluster_instance', { publicly_accessible: true }, 'public database address enabled'],
    ['aws_lambda_function_url', { authorization_type: 'NONE' }, 'anyone on the internet may call this address'],
  ] as const)('asks before creating %s in its open form', (type, after, label) => {
    const result = review({ type, actions: ['create'], after });
    expect(result.diff).toContainEqual(expect.objectContaining({ from: 'resource absent', to: label }));
    expect(result.confirm).toBe(true);
  });

  it.each([
    ['azurerm_container_app', { ingress: [{ external_enabled: false }] }],
    ['aws_rds_cluster_instance', { publicly_accessible: false }],
    ['aws_s3_bucket_public_access_block', { block_public_acls: true, ignore_public_acls: true, block_public_policy: true, restrict_public_buckets: true }],
    ['google_secret_manager_secret_iam_member', { role: 'roles/secretmanager.secretAccessor' }],
  ] as const)('does not ask before creating %s in its closed or routine form', (type, after) => {
    expect(review({ type, actions: ['create'], after }).confirm).toBe(false);
  });

  it('asks when a new grant names a recipient the review cannot read', () => {
    const result = review({ type: 'google_storage_bucket_iam_member', actions: ['create'],
      after: { member: 'group:everyone@example.com', role: 'roles/storage.objectViewer' } });
    expect(result.confirm).toBe(true);
  });
});

describe('changes the review cannot read are still changes', () => {
  it('reports a move between two unlisted roles and asks', () => {
    const result = review({ type: 'azurerm_role_assignment', actions: ['update'],
      before: { role_definition_name: 'Reader' }, after: { role_definition_name: 'Owner' } });
    expect(result.diff).toContainEqual({ field: 'azurerm_role_assignment.item.role_definition_name', from: 'unknown', to: 'changed to a value the review cannot read' });
    expect(result.confirm).toBe(true);
    expect(JSON.stringify(result.action)).not.toContain('Owner');
  });

  it('stays quiet when an unlisted role is unchanged', () => {
    const result = review({ type: 'azurerm_role_assignment', actions: ['update'],
      before: { role_definition_name: 'Reader', description: 'a' }, after: { role_definition_name: 'Reader', description: 'b' } });
    expect(result.diff.filter(item => item.from !== undefined)).toEqual([]);
    expect(result.confirm).toBe(false);
  });
});

describe('resource types that state access without a field the review can read', () => {
  it.each([
    'azurerm_postgresql_flexible_server_firewall_rule', 'aws_s3_bucket_policy', 'aws_lambda_permission', 'google_iam_deny_policy',
    'google_iam_workload_identity_pool_provider', 'azurerm_federated_identity_credential', 'google_recaptcha_enterprise_key',
  ])('asks before creating or changing %s', (type) => {
    const created = review({ type, actions: ['create'], after: { name: 'x' } });
    expect(created.diff).toContainEqual({ field: type + '.item.access', from: 'resource absent', to: 'access rule added, details not reviewed' });
    expect(created.confirm).toBe(true);
    const changed = review({ type, actions: ['update'], before: { name: 'x', value: 'a' }, after: { name: 'x', value: 'b' } });
    expect(changed.diff).toContainEqual({ field: type + '.item.access', from: 'existing access rule', to: 'access rule changed, details not reviewed' });
    expect(changed.confirm).toBe(true);
  });

  it.each(['google_project_iam_member', 'aws_iam_role_policy', 'google_service_account_iam_member'])(
    'shows a routine grant from %s without asking', (type) => {
      const created = review({ type, actions: ['create'], after: { role: 'x' } });
      expect(created.diff).toContainEqual({ field: type + '.item.access', from: 'resource absent', to: 'access rule added, details not reviewed' });
      expect(created.confirm).toBe(false);
    });

  it('asks about a resource type it has never been told about', () => {
    const created = review({ type: 'google_future_iam_binding', actions: ['create'], after: { role: 'x' } });
    expect(created.diff).toContainEqual(expect.objectContaining({ to: 'access rule added, details not reviewed' }));
    expect(created.confirm).toBe(true);
  });

  it('asks when the listed attributes of a network resource change, and only then', () => {
    const type = 'aws_security_group';
    const opened = review({ type, actions: ['update'], before: { ingress: [{ from_port: 443 }], tags: {} }, after: { ingress: [{ from_port: 0 }], tags: {} } });
    expect(opened.diff).toContainEqual({ field: type + '.item.ingress', from: 'existing access rule', to: 'access rule changed, details not reviewed' });
    expect(opened.confirm).toBe(true);
    const tagged = review({ type, actions: ['update'], before: { ingress: [{ from_port: 443 }], tags: {} }, after: { ingress: [{ from_port: 443 }], tags: { a: 'b' } } });
    expect(tagged.confirm).toBe(false);
    expect(review({ type, actions: ['create'], after: { ingress: [{ from_port: 443 }] } }).confirm).toBe(false);
  });

  it('adds nothing to a resource with no access meaning', () => {
    const result = review({ type: 'aws_cloudwatch_log_group', actions: ['create'], after: { name: 'x' } });
    expect(result.diff).toEqual([]);
    expect(result.confirm).toBe(false);
  });
});

describe('saved plans', () => {
  it('replays the new facts and still drops anything it does not recognise', () => {
    const facts = [
      { field: 'aws_s3_bucket_policy.item.access', from: 'resource absent', to: 'access rule added, details not reviewed' },
      { field: 'azurerm_role_assignment.item.role_definition_name', from: 'unknown', to: 'changed to a value the review cannot read' },
      { field: 'aws_security_group.item.ingress', from: 'existing access rule', to: 'access rule changed, details not reviewed' },
    ];
    expect(storedAccess([...facts, { field: 'aws_s3_bucket_policy.item.access', from: 'resource absent', to: 'arn:aws:iam::1:root' },
      { field: 'aws_cloudwatch_log_group.item.access', from: 'resource absent', to: 'access rule added, details not reviewed' }])).toEqual(facts);
  });
});
