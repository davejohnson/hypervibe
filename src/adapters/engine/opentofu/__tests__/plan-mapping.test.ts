import { describe, expect, it } from 'vitest';
import { actionCreates, interpretApplyEvents, parseEnginePlan, translateEnginePlan } from '../plan-mapping.js';
import { buildCloudRunConfiguration, gcpEngineAuthentication } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { redactEngineOutput } from '../runner.js';

const IMAGE = `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`;
const configuration = buildCloudRunConfiguration({
  projectId: 'demo-project',
  region: 'us-central1',
  services: [{
    logicalName: 'web', resourceName: 'web-staging', workload: 'web', initialImage: IMAGE,
    runtimeServiceAccountEmail: 'web-runtime@demo-project.iam.gserviceaccount.com', public: true,
    env: { NODE_ENV: 'production' }, secretEnv: { API_KEY: { secretId: 'web-api-key', version: '3' } },
    healthCheckPath: '/health',
  }],
});
const segment = { id: 'opentofu:p1', engine: 'opentofu' as const, planDigest: 'd', configurationDigest: 'c', engineVersion: '1.13.9', providerVersions: {} };

function plan(changes: Array<{ address: string; type: string; actions: string[]; before?: unknown; after?: unknown }>): string {
  return JSON.stringify({
    resource_changes: changes.map((c) => ({ address: c.address, type: c.type, mode: 'managed', change: { actions: c.actions, before: c.before ?? null, after: c.after ?? null } })),
  });
}

describe('Cloud Run engine configuration', () => {
  it.each([
    ['aws_s3_bucket_public_access_block', { block_public_policy: true }, { block_public_policy: false }, 'bucket safeguard enabled', 'bucket safeguard disabled'],
    ['google_sql_database_instance', { settings: [{ ip_configuration: [{ ipv4_enabled: false }] }] },
      { settings: [{ ip_configuration: [{ ipv4_enabled: true }] }] }, 'public IPv4 address disabled', 'public database address enabled'],
  ] as const)('reports the exact observed and proposed setting for %s', (type, before, after, from, to) => {
    const raw = { address: type + '.resource', type, actions: ['update'], before, after };
    expect(parseEnginePlan(plan([raw])).changes[0]?.access).toEqual([expect.objectContaining({ from, to })]);
    const masked = JSON.parse(plan([raw]));
    masked.resource_changes[0].change.after_sensitive = true;
    expect(parseEnginePlan(JSON.stringify(masked)).changes[0]?.access?.[0]?.to).toBe('unknown');
  });

  it('explains a change in anonymous container reads without leaking other attributes', () => {
    const address = 'azurerm_storage_container.uploads';
    const parsed = parseEnginePlan(plan([{ address, type: 'azurerm_storage_container', actions: ['update'],
      before: { container_access_type: 'private' }, after: { container_access_type: 'blob', unrelated: 'sensitive-value' } }]));
    const { actions } = translateEnginePlan({ provider: 'azure', segment, parsed,
      configuration: { files: {}, resources: { [address]: { actionId: 'storage:uploads', name: 'uploads', kind: 'storage' } } } });
    expect(actions[0]?.diff).toContainEqual(expect.objectContaining({ from: 'anonymous reads disabled', to: 'anonymous blob reads permitted at container level' }));
    expect(actions[0]?.requiresConfirm).toBe(true);
    expect(JSON.stringify(actions)).not.toContain('sensitive-value');
  });
  it('wires secrets by reference, keeps image ownership narrow and never embeds values', () => {
    const service = (configuration.files['cloudrun.tf.json'] as any).resource.google_cloud_run_v2_service.web;
    const env = service.template[0].containers[0].env;
    expect(env).toContainEqual({ name: 'API_KEY', value_source: [{ secret_key_ref: [{ secret: 'web-api-key', version: '3' }] }] });
    // The release owns the image and the command that starts it; nothing else.
    expect(service.lifecycle[0].ignore_changes).toEqual(['template[0].containers[0].image', 'template[0].containers[0].command', 'template[0].containers[0].args', 'client', 'client_version']);
    expect(configuration.resources).toHaveProperty('google_cloud_run_v2_service_iam_member.web_public');
  });

  it('rejects mutable image tags', () => {
    expect(() => buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      services: [{ logicalName: 'web', resourceName: 'web', workload: 'web', initialImage: 'nginx:latest', runtimeServiceAccountEmail: 'r@demo-project.iam.gserviceaccount.com', public: false }],
    })).toThrow(/digest/);
  });

  it('carries the connection credential only in the process environment and redacts it', () => {
    const credentials = JSON.stringify({ type: 'service_account', client_email: 'd@demo-project.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabcdef\n-----END PRIVATE KEY-----\n' });
    const auth = gcpEngineAuthentication({ projectId: 'demo-project', credentials });
    expect(JSON.stringify(configuration.files)).not.toContain('private_key');
    expect(redactEngineOutput(`Error: bad key ${JSON.stringify(credentials)}`, auth.redact)).not.toContain('abcdef');
  });
});

describe('engine plan translation', () => {
  // #552: growing a cache in place changes the bill, so it needs the same exact confirmation as creating one.
  it('treats an in-place cache size change as billable and confirmation-gated, but not an unrelated update', () => {
    const cached = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [], cache: { instanceName: 'cache-staging', memorySizeGb: 2, tier: 'BASIC', network: 'default', subnetwork: 'default' } } as never);
    expect(cached.resources['google_redis_instance.cache']).toMatchObject({ actionId: 'cache:redis', costAttributes: expect.arrayContaining(['memory_size_gb']) });
    const translate = (before: unknown, after: unknown) => translateEnginePlan({ provider: 'gcp', configuration: cached, segment, parsed: parseEnginePlan(plan([
      { address: 'google_redis_instance.cache', type: 'google_redis_instance', actions: ['update'], before, after },
    ])) }).actions.find((action) => action.id === 'cache:redis')!;
    expect(translate({ memory_size_gb: 1, labels: {} }, { memory_size_gb: 2, labels: {} })).toMatchObject({ type: 'update', billable: true, requiresConfirm: true });
    const relabel = translate({ memory_size_gb: 1, labels: { a: '1' } }, { memory_size_gb: 1, labels: { a: '2' } });
    expect(relabel.billable).toBeUndefined(); expect(relabel.requiresConfirm).toBeUndefined();
  });

  it('requires confirmation when an existing service gains its first public grant', () => {
    const address = 'google_cloud_run_v2_service_iam_member.web_public';
    const parsed = parseEnginePlan(plan([{ address, type: 'google_cloud_run_v2_service_iam_member', actions: ['create'],
      after: { member: 'allUsers', role: 'roles/run.invoker' } }]));
    const { actions } = translateEnginePlan({ provider: 'gcp', parsed, configuration, segment });
    expect(actions).toMatchObject([{ id: 'service:web', requiresConfirm: true,
      diff: expect.arrayContaining([expect.objectContaining({ to: 'anyone on the internet' })]) }]);
  });

  it('maps service and IAM changes to one reviewed action', () => {
    const parsed = parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['create'], after: { name: 'web-staging' } },
      { address: 'google_cloud_run_v2_service_iam_member.web_public', type: 'google_cloud_run_v2_service_iam_member', actions: ['create'], after: { role: 'roles/run.invoker' } },
    ]));
    const { actions, blockers } = translateEnginePlan({ provider: 'gcp', parsed, configuration, segment });
    expect(blockers).toEqual([]);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ id: 'service:web', type: 'create', billable: true, requiresConfirm: true });
    expect((actions[0]!.metadata!.engineSegment as any).addresses).toHaveLength(2);
  });

  it('names the changed setting inside a block, not only the block, and never its value', () => {
    const container = (image: string) => ({ template: [{ template: [{ containers: [{ image, args: ['migrate'] }] }] }] });
    const { actions } = translateEnginePlan({ provider: 'gcp', configuration, segment, parsed: parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['update'],
        before: container('registry/app:one'), after: container('registry/app:two') },
    ])) });
    expect(actions[0]!.diff).toEqual([{ field: 'google_cloud_run_v2_service.template.0.template.0.containers.0.image' }]);
    expect(JSON.stringify(actions[0]!.diff)).not.toContain('registry');
  });

  it('tells a resource that would be created from one that is updated, replaced or unchanged', () => {
    const web = 'google_cloud_run_v2_service.web';
    const planned = (actions: string[]) => translateEnginePlan({ provider: 'gcp', configuration, segment, parsed: parseEnginePlan(plan([
      { address: web, type: 'google_cloud_run_v2_service', actions, before: actions[0] === 'create' ? null : { name: 'a' }, after: { name: 'b' } },
    ])) }).actions[0];
    expect(actionCreates(planned(['create']), web)).toBe(true);
    expect(actionCreates(planned(['update']), web)).toBe(false);
    expect(actionCreates(planned(['delete', 'create']), web)).toBe(false);
    expect(actionCreates(planned(['no-op']), web)).toBe(false);
    expect(actionCreates(planned(['create']), 'google_cloud_run_v2_service.we')).toBe(false);
    expect(actionCreates({ reason: 'OpenTofu will update a.b, create c.d. This removes the existing database copy x.' }, 'c.d')).toBe(true);
    expect(actionCreates(undefined, web)).toBe(false);
  });

  it('requires confirmation for replacement and reports no-ops as noop without a segment', () => {
    const replace = translateEnginePlan({ provider: 'gcp', configuration, segment, parsed: parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['delete', 'create'], before: { name: 'a' }, after: { name: 'b' } },
    ])) });
    expect(replace.actions[0]).toMatchObject({ type: 'replace', requiresConfirm: true, diff: [{ field: 'google_cloud_run_v2_service.name' }] });
    const noop = translateEnginePlan({ provider: 'gcp', configuration, segment, parsed: parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['no-op'] },
    ])) });
    expect(noop.actions[0]).toMatchObject({ type: 'noop' });
    expect(noop.actions[0]!.metadata).toBeUndefined();
  });

  it('blocks unmanaged addresses and unsupported actions', () => {
    const { blockers } = translateEnginePlan({ provider: 'gcp', configuration, segment, parsed: parseEnginePlan(plan([
      { address: 'google_sql_database_instance.db', type: 'google_sql_database_instance', actions: ['delete'] },
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['forget'] },
    ])) });
    expect(blockers).toHaveLength(2);
  });
});

describe('apply event interpretation', () => {
  it('only treats explicit completion as success', () => {
    const events = [
      { type: 'apply_start', hook: { resource: { addr: 'a.one' } } },
      { type: 'apply_complete', hook: { resource: { addr: 'a.one' } } },
      { type: 'apply_start', hook: { resource: { addr: 'a.two' } } },
      { type: 'apply_errored', hook: { resource: { addr: 'a.two' } } },
      { type: 'apply_start', hook: { resource: { addr: 'a.three' } } },
    ].map((e) => JSON.stringify(e)).join('\n');
    expect(interpretApplyEvents(events, ['a.one', 'a.two', 'a.three', 'a.four'])).toEqual({
      'a.one': 'succeeded', 'a.two': 'failed', 'a.three': 'unknown', 'a.four': 'not_started',
    });
  });
});

describe('engine output redaction', () => {
  it('keeps machine-readable JSON parseable when a URL precedes an email address', async () => {
    const { redactExactEngineValues } = await import('../runner.js');
    const json = JSON.stringify({ uri: 'https://web-x.a.run.app', sa: 'runtime@demo-project.iam.gserviceaccount.com' });
    expect(() => JSON.parse(redactExactEngineValues(json, ['unrelated-secret']))).not.toThrow();
    // Pattern redaction silently swallows structure here, which is why JSON output never uses it.
    expect(JSON.parse(redactEngineOutput(json, [])).sa).toBeUndefined();
  });
});

describe('teardown mapping', () => {
  it('maps deletion of a previously created service to a confirm-gated action', () => {
    const retired = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [], retiredServices: ['web'] });
    const { actions, blockers } = translateEnginePlan({ provider: 'gcp', configuration: retired, segment, parsed: parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', actions: ['delete'], before: { name: 'web' } },
      { address: 'google_cloud_run_v2_service_iam_member.web_public', type: 'google_cloud_run_v2_service_iam_member', actions: ['delete'] },
    ])) });
    expect(blockers).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ id: 'service:web', type: 'destroy', requiresConfirm: true })]);
    expect(retired.files['cloudrun.tf.json']).toEqual({});
  });

  it('shows a worker moving from a service to a worker pool as one confirm-gated replacement', () => {
    const moved = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [{
      logicalName: 'worker', resourceName: 'worker', workload: 'worker', initialImage: IMAGE,
      runtimeServiceAccountEmail: 'r@demo-project.iam.gserviceaccount.com', public: false }] });
    const { actions, blockers } = translateEnginePlan({ provider: 'gcp', configuration: moved, segment, parsed: parseEnginePlan(plan([
      { address: 'google_cloud_run_v2_service.worker', type: 'google_cloud_run_v2_service', actions: ['delete'], before: { name: 'worker' } },
      { address: 'google_cloud_run_v2_worker_pool.worker', type: 'google_cloud_run_v2_worker_pool', actions: ['create'] },
    ])) });
    expect(blockers).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ id: 'service:worker', type: 'replace', requiresConfirm: true })]);
  });
});

describe('Cloud SQL wiring', () => {
  const base = {
    projectId: 'demo-project', region: 'us-central1',
    services: [{ logicalName: 'web', resourceName: 'web', workload: 'web' as const, initialImage: IMAGE,
      runtimeServiceAccountEmail: 'r@demo-project.iam.gserviceaccount.com', public: false }],
  };
  const web = (wireServices: boolean) => (buildCloudRunConfiguration({ ...base, database: { instanceName: 'hv-pilot-db-a1', databaseName: 'app', wireServices } })
    .files['cloudrun.tf.json'] as any).resource.google_cloud_run_v2_service.web.template[0];

  it('connects services only once Hypervibe has created the login', () => {
    expect(web(false).volumes).toBeUndefined();
    expect(web(true).volumes[0].cloud_sql_instance[0].instances).toEqual(['${google_sql_database_instance.db.connection_name}']);
    expect(web(true).containers[0].volume_mounts).toEqual([{ name: 'cloudsql', mount_path: '/cloudsql' }]);
  });

  it('never puts a database password in engine configuration and marks the instance data-bearing', () => {
    const configuration = buildCloudRunConfiguration({ ...base, database: { instanceName: 'hv-pilot-db-a1', databaseName: 'app', wireServices: true } });
    expect(JSON.stringify(configuration.files)).not.toMatch(/password|root_password/i);
    expect(configuration.resources['google_sql_database_instance.db']).toMatchObject({ dataBearing: true, billable: true });
  });
});

describe('adopting interrupted creates', () => {
  it.each([
    { provider: 'aws', type: 'aws_iam_role_policy_attachment', grant: { role: 'app', policy_arn: 'arn:aws:iam::123456789012:policy/read' } },
    { provider: 'azure', type: 'azurerm_role_assignment', grant: { role_definition_name: 'Key Vault Secrets User', principal_id: 'existing-principal' } },
  ] as const)('asks to adopt an existing $provider grant without reporting new access', ({ provider, type, grant }) => {
    const address = type + '.existing';
    const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{ address, type,
      change: { actions: ['no-op'], before: grant, after: grant, importing: { id: 'existing-grant' } } }] }));
    const { actions } = translateEnginePlan({ provider, parsed, segment,
      configuration: { files: {}, resources: { [address]: { actionId: 'grant', name: 'existing grant', kind: 'project' } } } });
    expect(actions[0]).toMatchObject({ requiresConfirm: true, metadata: { engineAdopt: true } });
    expect(actions[0]?.diff ?? []).toEqual([]);
  });
  it.each(['no-op', 'update'])('distinguishes ownership from an additional Google IAM update during import (%s)', operation => {
    const type = 'google_project_iam_member', address = type + '.deployer';
    const before = { role: 'roles/run.admin', member: 'serviceAccount:deployer@demo-project.iam.gserviceaccount.com' };
    const after = operation === 'no-op' ? before : { ...before, member: 'serviceAccount:replacement@demo-project.iam.gserviceaccount.com' };
    const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{ address, type,
      change: { actions: [operation], before, after, importing: { id: 'demo-project roles/run.admin ' + before.member } } }] }));
    const { actions } = translateEnginePlan({ provider: 'gcp', parsed, segment,
      configuration: { files: {}, resources: { [address]: { actionId: 'grant', name: 'deployment account', kind: 'project' } } } });
    expect(actions[0]).toMatchObject({ requiresConfirm: true, metadata: { engineAdopt: true } });
    if (operation === 'no-op') expect(actions[0]?.diff ?? []).toEqual([]);
    else {
      expect(actions[0]?.reason).toContain('update');
      expect(actions[0]?.diff).toContainEqual({ field: type + '.member' });
    }
  });
  it.each(['create', 'delete', 'create,delete', 'delete,create'])('blocks an import combined with %s at the same address', (order) => {
    const address = 'google_cloud_run_v2_service.web';
    const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{
      address, type: 'google_cloud_run_v2_service', mode: 'managed',
      change: { actions: order.split(','), importing: { id: 'private-import-id' } },
    }] }));
    expect(parsed).toEqual({ changes: [], unsupported: [address] });
    const result = translateEnginePlan({ provider: 'gcp', parsed, configuration, segment });
    expect(result.actions).toEqual([]);
    expect(result.blockers).toHaveLength(1);
  });

  it.each([false, {}, { id: ' ' }, { id: 42 }])('rejects an import without an explicit ID (%j)', (importing) => {
    const address = 'google_cloud_run_v2_service.web';
    const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{
      address, type: 'google_cloud_run_v2_service', mode: 'managed', change: { actions: ['no-op'], importing },
    }] }));
    expect(parsed).toEqual({ changes: [], unsupported: [address] });
  });

  it('turns an engine import into a confirm-gated adoption action', () => {
    const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [{
      address: 'google_sql_database_instance.db', type: 'google_sql_database_instance', mode: 'managed',
      change: { actions: ['no-op'], importing: { id: 'projects/p/instances/db' }, before: {}, after: {} },
    }] }));
    expect(parsed.changes[0]?.action).toBe('import');
    const withDb = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [],
      database: { instanceName: 'hv-launch-db-1', databaseName: 'app', wireServices: false }, adopt: { databaseInstance: 'hv-launch-db-1' } });
    expect((withDb.files['imports.tf.json'] as any).import).toEqual([{ to: 'google_sql_database_instance.db', id: 'projects/demo-project/instances/hv-launch-db-1' }]);
    const { actions } = translateEnginePlan({ provider: 'gcp', parsed, configuration: withDb, segment });
    expect(actions[0]).toMatchObject({ id: 'database:postgres', type: 'update', requiresConfirm: true, metadata: { engineAdopt: true } });
  });
});

describe('network interruptions', () => {
  it('distinguishes a dropped connection from a provider rejection', async () => {
    const { networkInterruptedAddresses } = await import('../engine.js');
    const line = (address: string, summary: string) => JSON.stringify({ type: 'diagnostic', diagnostic: { severity: 'error', address, summary } });
    const stdout = [
      line('google_sql_database_instance.db', 'Error waiting for Update Instance: read tcp 1.2.3.4:5->6.7.8.9:443: read: can\'t assign requested address'),
      line('google_storage_bucket.b', 'googleapi: Error 403: does not have storage.buckets.create access'),
    ].join('\n');
    expect([...networkInterruptedAddresses(stdout)]).toEqual(['google_sql_database_instance.db']);
  });

  // Event shapes captured from OpenTofu 1.13.9 deleting a resource that had left the configuration: the error carries no address.
  const errored = (addr: string) => JSON.stringify({ type: 'apply_errored', hook: { resource: { addr }, action: 'delete', elapsed_seconds: 0 } });
  const unaddressed = (summary: string) => JSON.stringify({ type: 'diagnostic', diagnostic: { severity: 'error', summary, detail: '' } });

  it('recognises a dropped connection while deleting, where OpenTofu names no resource in the error', async () => {
    const { networkInterruptedAddresses } = await import('../engine.js');
    const stdout = [
      errored('google_sql_database_instance.db'),
      unaddressed('Error, failed to delete instance db: Error waiting for Delete Instance: error while retrieving operation: Get "https://sqladmin.googleapis.com/sql/v1beta4/projects/p/operations/1": http2: client connection lost'),
    ].join('\n');
    expect([...networkInterruptedAddresses(stdout)]).toEqual(['google_sql_database_instance.db']);
    expect([...networkInterruptedAddresses([errored('google_sql_user.u'), unaddressed('Delete "https://sqladmin.googleapis.com/x": http2: client connection lost')].join('\n'))]).toEqual(['google_sql_user.u']);
  });

  it('keeps a failed delete failed when any unnamed error is a provider refusal', async () => {
    const { networkInterruptedAddresses } = await import('../engine.js');
    const stdout = [
      errored('google_sql_user.u'), errored('google_sql_database_instance.db'),
      unaddressed('Error, failed to deleteuser u: dial tcp 127.0.0.1:9: connect: connection refused'),
      unaddressed('googleapi: Error 400: role cannot be dropped because some objects depend on it'),
    ].join('\n');
    expect([...networkInterruptedAddresses(stdout)]).toEqual([]);
  });

  it('keeps a refused delete that has its own error, and a delete that timed out, failed', async () => {
    const { networkInterruptedAddresses } = await import('../engine.js');
    const named = JSON.stringify({ type: 'diagnostic', diagnostic: { severity: 'error', address: 'aws_security_group.x', summary: 'DependencyViolation: resource has a dependent object' } });
    expect([...networkInterruptedAddresses([errored('aws_security_group.x'), errored('aws_subnet.y'), named, unaddressed('read tcp 1.2.3.4:5: connection reset by peer')].join('\n'))]).toEqual(['aws_subnet.y']);
    expect([...networkInterruptedAddresses([errored('aws_security_group.x'), unaddressed('deleting Security Group: waiting for delete: context deadline exceeded')].join('\n'))]).toEqual([]);
  });
});

describe('database major-version changes', () => {
  it('require their own approval even as an in-place update', () => {
    const withDb = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [],
      database: { instanceName: 'hv-db-1', databaseName: 'app', wireServices: false, majorVersion: 18 } });
    const { actions } = translateEnginePlan({ provider: 'gcp', configuration: withDb, segment, parsed: parseEnginePlan(plan([
      { address: 'google_sql_database_instance.db', type: 'google_sql_database_instance', actions: ['update'], before: { database_version: 'POSTGRES_16' }, after: { database_version: 'POSTGRES_18' } },
    ])) });
    expect(actions[0]).toMatchObject({ type: 'update', requiresConfirm: true, metadata: { engineMajorUpgrade: true } });
  });
});

describe('explicit CI identity approval survives native plan translation', () => {
  const ciConfig = { files: {}, resources: {
    'aws_iam_role.ci': { actionId: 'identity:ci-release', kind: 'service' as const, name: 'ci-release', requiresConfirm: true },
    'aws_iam_role_policy.ci': { actionId: 'identity:ci-release', kind: 'service' as const, name: 'ci-release', requiresConfirm: true },
  } };
  it.each(['create', 'update'])('requires confirmation for %s even when it is neither billable nor destructive', (action) => {
    const mapped = translateEnginePlan({ provider: 'aws', configuration: ciConfig, segment, parsed: parseEnginePlan(plan([
      { address: 'aws_iam_role.ci', type: 'aws_iam_role', actions: ['no-op'], after: { name: 'existing-ci' } },
      { address: 'aws_iam_role_policy.ci', type: 'aws_iam_role_policy', actions: [action], after: { policy: '{}' } },
    ])) });
    expect(mapped.blockers).toEqual([]);
    expect(mapped.actions).toEqual([expect.objectContaining({ id: 'identity:ci-release', type: action, requiresConfirm: true })]);
  });
  it('does not request approval or expose a mutation segment for an unchanged identity', () => {
    const mapped = translateEnginePlan({ provider: 'aws', configuration: ciConfig, segment, parsed: parseEnginePlan(plan([
      { address: 'aws_iam_role.ci', type: 'aws_iam_role', actions: ['no-op'], after: { name: 'existing-ci' } },
    ])) });
    expect(mapped.actions[0]).toMatchObject({ type: 'noop' });
    expect(mapped.actions[0]).not.toHaveProperty('requiresConfirm');
    expect(mapped.actions[0]).not.toHaveProperty('metadata');
  });
});
