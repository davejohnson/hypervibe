import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import fs from 'node:fs';
import { GoogleAuth } from 'google-auth-library';
import { createCommandContext } from '../context.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import * as googleIdentity from '../../adapters/providers/gcp/gcp-ai-identity.js';
import * as localSetup from '../local-paste-page.js';
import { connectAiOidcForProject } from '../ai-oidc-setup.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import * as imageRepository from '../../adapters/providers/gcp/gcp-image-repository.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../domain/entities/project.entity.js';
import { projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import { engineEnvironmentProblems } from '../../domain/services/infrastructure-engine-selection.js';
import { gcpSecretScopeDescriptor, gcpServiceIdentityEmail, gcpUnlockedSecrets, type GcpAppliedWorkload } from '../../domain/services/gcp-secret-scope.js';
import { composeGcpProjectConfiguration, runGcpProjectSetup } from '../../domain/services/gcp-project-setup.service.js';
import { buildGcpPreparationConfiguration, defaultGcpPreparationInput, projectIamAddress } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { buildSecretScopeConfiguration, readSecretScopeInput, secretExclusionCondition, secretScopeDirectGrantProblems, secretScopePolicyProblems, type SecretScopeSetupInput } from '../../adapters/providers/gcp/tofu/secret-scope-setup.js';
import { observeSecretScope, readVerifiedSecretScope, recordAppliedWorkloads, recordVerifiedSecretScope } from '../../adapters/providers/gcp/secret-scope-state.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import type { EnginePlanResult } from '../../adapters/engine/opentofu/engine.js';
import { engineStatePaths, ensureEngineStateDirectories } from '../../adapters/engine/opentofu/workspace.js';
import { engineWorkerStatus, planInfrastructureEngine, buildEngineInput, plannedScopeWorkloads, scopeRecordsAfterApply, scopeRecordsAtPlan } from '../infrastructure-engine.js';
import * as googleAccess from '../../domain/services/cloud-prepare.execute.js';
import { verifySecretScopeRestriction } from '../../domain/services/cloud-prepare.execute.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { expectedSecretScopeInput, gcpSecretScopeGate, gcpSecretScopeNotes, prepareGcpSecretScope, RELEASE_WORKLOAD } from '../gcp-secret-scope.js';
import { delegated, generated, projectId, runtime, scopeConfiguration, scopeSpec } from './secret-scope-gcp.helpers.js';

// Contract (docs/opentofu-engine.md, "Limiting a secret to named services"): on Google Cloud a
// service that a limited secret does not name cannot read it, in its environment or through
// Secret Manager with its runtime identity. Where that cannot be made true, nothing is planned.
const deploy = `hypervibe-deploy@${projectId}.iam.gserviceaccount.com`;
const catchup = gcpServiceIdentityEmail(projectId, 'staging', 'catchup');
const reports = gcpServiceIdentityEmail(projectId, 'staging', 'reports');
const web = gcpServiceIdentityEmail(projectId, 'staging', 'web');
const SOURCE = 'hv-staging-source-key';
const SIGNING = 'hv-staging-signing-key';
const unscoped = () => scopeSpec({ SOURCE_KEY: delegated, SIGNING_KEY: generated });
const limited = (services = ['catchup']) => scopeSpec({ SOURCE_KEY: { ...delegated, services }, SIGNING_KEY: generated });

const project = { id: 'local-project', name: 'clone', policies: { cloudPreparation: { cloudrun: {
  provider: 'cloudrun', version: 'gcp-cloudrun-v2', preparedAt: '2026-01-01T00:00:00.000Z', gcpProjectId: projectId,
  deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime, requiredApis: [], requiredRoles: [],
  runtimeRequiredRoles: ['roles/cloudsql.client', 'roles/secretmanager.secretAccessor', 'roles/storage.objectUser', 'roles/pubsub.publisher', 'roles/pubsub.subscriber'],
} } } } as unknown as Project;
const bound = ['web', 'worker', 'catchup', 'reports'];
const environment = { id: 'env-123', projectId: project.id, name: 'staging',
  platformBindings: { services: Object.fromEntries(bound.map(name => [name, { serviceId: name }])), engine: { releaseJob: 'release-command' } as { releaseJob: string; secrets?: string[] } } };
const ctx = { repos: { environments: { findByProjectAndName: (_: string, name: string) => name === 'staging' ? environment : null } } } as unknown as Parameters<typeof gcpSecretScopeGate>[0];
const gate = (spec: ProjectSpec, origins?: Record<string, unknown>) => gcpSecretScopeGate(ctx, project, spec, 'staging',
  { gcpProjectId: projectId, runtimeServiceAccountEmail: runtime, accessToken: async () => 'fixture', runtimeSecretGrantOrigins: origins });

/** Writes the project setup manifest the way a confirmed setup does. */
function saveContribution(configuration: EngineConfiguration, extra: Record<string, EngineConfiguration> = {}, localProjectId = project.id): void {
  const paths = engineStatePaths({ provider: 'gcp', projectId: localProjectId, environmentId: projectId, partition: 'project-shared' });
  ensureEngineStateDirectories(paths);
  fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { 'prepare-secret-scope': configuration, ...extra } }), { mode: 0o600 });
}

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-secret-scope-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubGlobal('fetch', async () => { throw new Error('Unexpected request outside the Google fixture'); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); delete environment.platformBindings.engine.secrets; fs.rmSync(directory, { recursive: true, force: true }); });

type Files = Record<string, { resource?: Record<string, Record<string, any>> }>;
const files = (configuration: EngineConfiguration) => configuration.files as Files;

/** What each workload runs as, and the scheduler and invoker identities of scheduled jobs. */
function identities(configuration: EngineConfiguration) {
  const generatedFiles = files(configuration);
  const jobs = generatedFiles['jobs.tf.json']!.resource!;
  const job = (name: string) => jobs.google_cloud_run_v2_job![name].template[0].template[0];
  const names = (container: { env?: Array<{ name: string }> }) => (container.env ?? []).map(entry => entry.name);
  return {
    runsAs: {
      web: generatedFiles['cloudrun.tf.json']!.resource!.google_cloud_run_v2_service!.web.template[0].service_account,
      worker: generatedFiles['workerpools.tf.json']!.resource!.google_cloud_run_v2_worker_pool!.worker.template[0].service_account,
      catchup: job('catchup').service_account, reports: job('reports').service_account, release: job('release_command').service_account,
    },
    env: {
      web: names(generatedFiles['cloudrun.tf.json']!.resource!.google_cloud_run_v2_service!.web.template[0].containers[0]),
      worker: names(generatedFiles['workerpools.tf.json']!.resource!.google_cloud_run_v2_worker_pool!.worker.template[0].containers[0]),
      catchup: names(job('catchup').containers[0]), reports: names(job('reports').containers[0]), release: names(job('release_command').containers[0]),
    },
    scheduler: (name: string) => jobs.google_cloud_scheduler_job![`${name}_schedule`].http_target[0].oauth_token[0].service_account_email,
    invoker: (name: string) => jobs.google_cloud_run_v2_job_iam_member![`${name}_invoker`].member,
    bucketMembers: Object.fromEntries(Object.entries(generatedFiles['storage.tf.json']!.resource!.google_storage_bucket_iam_member!).map(([key, value]) => [key, value.member])),
  };
}

/** The reviewed setup, as the planner and the setup command compute it from the spec and recorded workloads. */
function setupInput(spec: ProjectSpec, applied: Record<string, GcpAppliedWorkload> = {}, more: { trackedSecretIds?: string[]; previous?: SecretScopeSetupInput } = {}): SecretScopeSetupInput {
  return {
    ...gcpSecretScopeDescriptor({ spec, gcpProjectId: projectId, runtimeServiceAccountEmail: runtime,
      environments: [{ name: 'staging', boundWorkloads: [...bound, RELEASE_WORKLOAD], applied, ...(more.trackedSecretIds ? { trackedSecretIds: more.trackedSecretIds } : {}) }],
      retained: more.previous?.identities, previous: more.previous }),
    projectNumber: '123456789', deployServiceAccountEmail: deploy,
    runtimeProjectRoles: ['roles/cloudsql.client', 'roles/pubsub.publisher', 'roles/pubsub.subscriber'],
  };
}

/** Workload records after the plan for this spec was applied with the given identities. */
function appliedFor(spec: ProjectSpec, serviceIdentities: Record<string, string> = {}): Record<string, GcpAppliedWorkload> {
  return plannedScopeWorkloads(buildEngineInput(spec, 'staging', { gcpProjectId: projectId, region: 'us-west1', runtimeServiceAccountEmail: runtime,
    resourceNameFor: name => name, databaseWired: true, importedSecrets: ['SOURCE_KEY'], secretVersions: { SOURCE_KEY: '1', SIGNING_KEY: '1', DATABASE_URL: '1' }, serviceIdentities }));
}

/**
 * Every project-level grant in the composed project setup that lets a member read a Secret Manager
 * resource: base setup's grants overlaid with the service identity setup.
 */
function projectReaders(scope: EngineConfiguration) {
  const composed = composeGcpProjectConfiguration({
    'prepare-base-us-central1': buildGcpPreparationConfiguration(defaultGcpPreparationInput(projectId, deploy, runtime)),
    'prepare-secret-scope': scope,
  });
  const members = Object.values((composed.files['project-setup.tf.json'] as { resource: Record<string, Record<string, any>> }).resource.google_project_iam_member!)
    .filter(grant => ['roles/secretmanager.secretAccessor', 'roles/secretmanager.admin', 'roles/owner'].includes(grant.role));
  // The generated CEL uses only operators JavaScript shares, so it can be evaluated as written.
  const allows = (grant: { condition?: Array<{ expression: string }> }, type: string, name: string) => !grant.condition?.length
    || (new Function('resource', `return ${grant.condition[0]!.expression}`) as (resource: unknown) => boolean)({ type, name });
  return (secretId: string) => {
    const version = `projects/123456789/secrets/${secretId}/versions/3`;
    return members.filter(grant => allows(grant, 'secretmanager.googleapis.com/SecretVersion', version)
      || allows(grant, 'secretmanager.googleapis.com/Secret', `projects/123456789/secrets/${secretId}`)).map(grant => grant.member as string).sort();
  };
}

describe('a spec with no secret limited to named services', () => {
  it('generates exactly the configuration it generated before service identities existed', () => {
    const expected = JSON.parse(fs.readFileSync(new URL('./fixtures/gcp-unscoped-configuration.json', import.meta.url), 'utf8'));
    expect(JSON.parse(JSON.stringify(scopeConfiguration(unscoped())))).toEqual(expected);
  });

  it('plans without service identity setup and records nothing', async () => {
    expect(await gate(unscoped())).toEqual({ active: false, identities: {}, warnings: [] });
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});

describe('workloads of an environment with a limited secret', () => {
  it('runs only the named service as its own identity, with its scheduler and bucket access', () => {
    const generatedConfig = identities(scopeConfiguration(limited(), { catchup }));
    expect(generatedConfig.runsAs).toEqual({ web: runtime, worker: runtime, catchup, reports: runtime, release: runtime });
    expect(generatedConfig.env.catchup).toContain('SOURCE_KEY');
    for (const workload of ['web', 'worker', 'reports', 'release'] as const) expect(generatedConfig.env[workload]).not.toContain('SOURCE_KEY');
    // The scheduler starts the job as the job's own identity, which alone may invoke it.
    expect(generatedConfig.scheduler('catchup')).toBe(catchup);
    expect(generatedConfig.invoker('catchup')).toBe(`serviceAccount:${catchup}`);
    expect(generatedConfig.scheduler('reports')).toBe(runtime);
    // The bucket is wired into web and catchup: the shared identity keeps its grant, catchup gets its own.
    expect(generatedConfig.bucketMembers).toEqual({ storage_media_runtime: `serviceAccount:${runtime}`, storage_media_service_catchup: `serviceAccount:${catchup}` });
  });

  it('gives a service identity no bucket it is not wired to', () => {
    const spec = scopeSpec({ SOURCE_KEY: { ...delegated, services: ['catchup'] }, SIGNING_KEY: { ...generated, services: ['reports'] } });
    const generatedConfig = identities(scopeConfiguration(spec, { catchup, reports }));
    expect(generatedConfig.runsAs.reports).toBe(reports);
    expect(Object.values(generatedConfig.bucketMembers)).not.toContain(`serviceAccount:${reports}`);
  });

  it('runs the release command as the web service it borrows from, and only then with its limited secrets', () => {
    const borrowed = identities(scopeConfiguration(scopeSpec({ SOURCE_KEY: delegated, SIGNING_KEY: { ...generated, services: ['web'] } }), { web }));
    expect(borrowed.runsAs.release).toBe(web);
    expect(borrowed.env.release).toContain('SIGNING_KEY');
    const other = identities(scopeConfiguration(limited(), { catchup }));
    expect(other.runsAs.release).toBe(runtime);
    expect(other.env.release).not.toContain('SOURCE_KEY');
  });

  it('changes no data-bearing resource when an existing secret is narrowed', () => {
    const before = scopeConfiguration(unscoped());
    const after = scopeConfiguration(limited(), { catchup });
    const changed = (file: string, type: string) => Object.keys(files(after)[file]!.resource![type]!)
      .filter(key => JSON.stringify(files(after)[file]!.resource![type]![key]) !== JSON.stringify(files(before)[file]?.resource?.[type]?.[key])).sort();
    expect(files(after)['secrets.tf.json']).toEqual(files(before)['secrets.tf.json']);
    expect(files(after)['cloudsql.tf.json']).toEqual(files(before)['cloudsql.tf.json']);
    expect(files(after)['pubsub.tf.json']).toEqual(files(before)['pubsub.tf.json']);
    expect(changed('storage.tf.json', 'google_storage_bucket')).toEqual([]);
    expect(changed('storage.tf.json', 'google_storage_bucket_iam_member')).toEqual(['storage_media_service_catchup']);
    // Every workload that held the secret is updated in place; nothing else is.
    expect(changed('cloudrun.tf.json', 'google_cloud_run_v2_service')).toEqual(['web']);
    expect(changed('workerpools.tf.json', 'google_cloud_run_v2_worker_pool')).toEqual(['worker']);
    expect(changed('jobs.tf.json', 'google_cloud_run_v2_job')).toEqual(['catchup', 'release_command', 'reports']);
    expect(changed('jobs.tf.json', 'google_cloud_scheduler_job')).toEqual(['catchup_schedule']);
    expect(changed('jobs.tf.json', 'google_cloud_run_v2_job_iam_member')).toEqual(['catchup_invoker']);
    expect(Object.keys(after.resources).filter(address => !(address in before.resources))).toEqual(['google_storage_bucket_iam_member.storage_media_service_catchup']);
  });

  it('refuses shapes whose boundary cannot be enforced', async () => {
    const refused = (secrets: Record<string, unknown>, hosting = {}) => projectSpecSchema.safeParse({ ...JSON.parse(JSON.stringify(unscoped())), secrets,
      environments: { staging: { ...JSON.parse(JSON.stringify(unscoped().environments.staging)), hosting: { provider: 'cloudrun', ...hosting } } } }).error?.issues.map(issue => issue.message) ?? [];
    expect(refused({ SOURCE_KEY: { ...delegated, services: ['worker'] } })).toEqual([expect.stringContaining('an on-demand worker')]);
    expect(refused({ SOURCE_KEY: { ...delegated, services: ['catchup'] } }, { gcpRuntimeSecretGrants: 'per-secret' })).toEqual([expect.stringContaining('cannot be combined with gcpRuntimeSecretGrants')]);
    expect(refused({ SOURCE_KEY: { ...delegated, services: ['catchup'] } })).toEqual([]);
    // Planning checks again, so a later schema change cannot quietly accept them.
    const spec = limited();
    const onDemand = { ...spec, secrets: { ...spec.secrets, SOURCE_KEY: { ...spec.secrets.SOURCE_KEY!, services: ['worker'] } } } as ProjectSpec;
    expect(engineEnvironmentProblems(onDemand, 'staging')).toEqual([expect.stringContaining('an on-demand worker')]);
    expect((await gate(onDemand)).blocked).toContain('an on-demand worker');
    // The engine itself will not build a waker for a worker that left the shared identity.
    expect(() => scopeConfiguration(unscoped(), { worker: catchup })).toThrow('must run as the shared runtime identity');
  });
});

describe('who can read a limited secret through Secret Manager', () => {
  it('leaves the shared identity able to read it while services that run as it still hold it', () => {
    // An environment that predates this record: any workload may hold the secret as the shared identity.
    const first = setupInput(limited());
    expect(first.identities.map(identity => identity.email)).toEqual([catchup]);
    expect(first.runtimeExcludedSecretIds).toEqual([]);
    expect(gcpUnlockedSecrets(limited(), 'staging', first)).toEqual(['SOURCE_KEY']);
    // Still held by web under the previous, unlimited plan.
    expect(setupInput(limited(), appliedFor(unscoped())).runtimeExcludedSecretIds).toEqual([]);
  });

  it('closes a secret the environment never created at the first setup, before any value can exist', async () => {
    // Workloads have no record, but the engine never created this secret here, so nothing can hold it.
    const fresh = setupInput(limited(), {}, { trackedSecretIds: ['hv-staging-database-url', SIGNING] });
    expect(fresh.runtimeExcludedSecretIds).toEqual([SOURCE]);
    expect(gcpUnlockedSecrets(limited(), 'staging', fresh)).toEqual([]);
    // Once the engine created (or tried to create) it, an unrecorded workload may hold it.
    expect(setupInput(limited(), {}, { trackedSecretIds: [SOURCE] }).runtimeExcludedSecretIds).toEqual([]);
    // Through the planner's own reading of the environment record.
    environment.platformBindings.engine.secrets = ['hv-staging-database-url'];
    recordVerifiedSecretScope(project.id, fresh);
    vi.stubGlobal('fetch', google(fresh).fetchImpl);
    saveContribution(buildSecretScopeConfiguration(fresh));
    expect(await gate(limited())).toMatchObject({ identities: { catchup }, warnings: [expect.stringContaining('enforced in Google Cloud')] });
  });

  it('never reopens a secret the saved setup already closed because workload records are missing', async () => {
    const closed = setupInput(limited(), appliedFor(limited(), { catchup }));
    expect(closed.runtimeExcludedSecretIds).toEqual([SOURCE]);
    // The records are gone (deleted file, another machine): every workload is unknown again.
    expect(setupInput(limited(), {}).runtimeExcludedSecretIds).toEqual([]);
    expect(setupInput(limited(), {}, { previous: closed }).runtimeExcludedSecretIds).toEqual([SOURCE]);
    // A record that says a shared workload holds it is evidence, not absence: it still wins.
    expect(setupInput(limited(), appliedFor(unscoped()), { previous: closed }).runtimeExcludedSecretIds).toEqual([]);
    // The planner: closed setup verified and saved, no workload records on disk.
    recordVerifiedSecretScope(project.id, closed);
    vi.stubGlobal('fetch', google(closed).fetchImpl);
    saveContribution(buildSecretScopeConfiguration(closed));
    expect(await gate(limited())).toMatchObject({ identities: { catchup }, warnings: [expect.stringContaining('enforced in Google Cloud')] });
  });

  it('closes it to every identity but the named service once no other workload holds it', () => {
    const spec = scopeSpec({ SOURCE_KEY: { ...delegated, services: ['catchup'] }, SIGNING_KEY: { ...generated, services: ['reports'] } });
    const input = setupInput(spec, appliedFor(spec, { catchup, reports }));
    expect(input.runtimeExcludedSecretIds).toEqual([SIGNING, SOURCE]);
    expect(Object.fromEntries(input.identities.map(identity => [identity.service, identity.excludedSecretIds]))).toEqual({ catchup: [SIGNING], reports: [SOURCE] });
    expect(gcpUnlockedSecrets(spec, 'staging', input)).toEqual([]);

    const readers = projectReaders(buildSecretScopeConfiguration(input));
    // Deployment tooling keeps Secret Manager admin; no workload identity but the named one remains.
    expect(readers(SOURCE)).toEqual([`serviceAccount:${catchup}`, `serviceAccount:${deploy}`].sort());
    expect(readers(SIGNING)).toEqual([`serviceAccount:${deploy}`, `serviceAccount:${reports}`].sort());
    // Secrets that name no services stay readable by every workload identity, as before.
    expect(readers('hv-staging-database-url')).toEqual([catchup, deploy, runtime, reports].map(email => `serviceAccount:${email}`).sort());
  });

  it('replaces the shared identity\'s project-wide grant instead of adding a second one', () => {
    const scope = buildSecretScopeConfiguration(setupInput(limited(), appliedFor(limited(), { catchup })));
    const address = projectIamAddress(`serviceAccount:${runtime}`, 'roles/secretmanager.secretAccessor');
    const base = buildGcpPreparationConfiguration(defaultGcpPreparationInput(projectId, deploy, runtime));
    expect(base.resources[address]).toBeDefined();
    const composed = composeGcpProjectConfiguration({ base, scope });
    const grants = Object.entries((composed.files['project-setup.tf.json'] as { resource: Record<string, Record<string, any>> }).resource.google_project_iam_member!)
      .filter(([, grant]) => grant.member === `serviceAccount:${runtime}` && grant.role === 'roles/secretmanager.secretAccessor');
    expect(grants).toHaveLength(1);
    expect(`google_project_iam_member.${grants[0]![0]}`).toBe(address);
    expect(grants[0]![1].condition).toEqual([secretExclusionCondition('123456789', [SOURCE])]);
    expect(grants[0]![1].lifecycle).toEqual({ create_before_destroy: true });
  });

  it('creates each identity with deploy access and the shared identity\'s database and queue roles, not project-wide storage', () => {
    const input = setupInput(limited());
    const configuration = buildSecretScopeConfiguration({ ...input, ciReleaseServiceAccountEmail: `hypervibe-ci@${projectId}.iam.gserviceaccount.com` });
    const resource = (configuration.files['project-setup.tf.json'] as { resource: Record<string, Record<string, any>> }).resource;
    expect(Object.values(resource.google_service_account!).map(account => account.account_id)).toEqual([catchup.split('@')[0]]);
    expect(Object.values(resource.google_service_account_iam_member!).map(grant => `${grant.member} ${grant.role}`).sort()).toEqual([
      `serviceAccount:hypervibe-ci@${projectId}.iam.gserviceaccount.com roles/iam.serviceAccountUser`, `serviceAccount:${deploy} roles/iam.serviceAccountUser`]);
    expect(Object.values(resource.google_project_iam_member!).filter(grant => grant.member === `serviceAccount:${catchup}`).map(grant => grant.role).sort())
      .toEqual(['roles/cloudsql.client', 'roles/pubsub.publisher', 'roles/pubsub.subscriber', 'roles/secretmanager.secretAccessor']);
    // The saved contribution is accepted only when it is exactly what its recorded input builds.
    expect(readSecretScopeInput(configuration)?.identities).toEqual(input.identities);
    const tampered = JSON.parse(JSON.stringify(configuration)) as EngineConfiguration;
    delete Object.values((tampered.files['project-setup.tf.json'] as { resource: Record<string, Record<string, any>> }).resource.google_project_iam_member!)
      .find(grant => grant.member === `serviceAccount:${runtime}`)!.lifecycle;
    expect(readSecretScopeInput(tampered)).toBeUndefined();
  });

  it('rejects a live policy that still lets the shared identity read the secret', () => {
    const input = setupInput(limited(), appliedFor(limited(), { catchup }));
    const accessor = 'roles/secretmanager.secretAccessor';
    const reviewed = { version: 3, bindings: [
      { role: accessor, members: [`serviceAccount:${runtime}`], condition: secretExclusionCondition('123456789', [SOURCE]) },
      { role: accessor, members: [`serviceAccount:${catchup}`] },
    ] };
    expect(secretScopePolicyProblems(reviewed, input)).toEqual([]);
    const unconditional = { role: accessor, members: [`serviceAccount:${runtime}`] };
    expect(secretScopePolicyProblems({ ...reviewed, bindings: [...reviewed.bindings, unconditional] }, input)).toEqual([expect.stringContaining(runtime)]);
    expect(secretScopePolicyProblems({ version: 3, bindings: [unconditional, reviewed.bindings[1]!] }, input)).toEqual([expect.stringContaining(runtime)]);
    expect(secretScopePolicyProblems({ ...reviewed, bindings: [...reviewed.bindings, { role: 'roles/secretmanager.admin', members: [`serviceAccount:${runtime}`] }] }, input))
      .toEqual([expect.stringContaining(`${runtime} holds roles/secretmanager.admin`)]);
  });
});

const accessor = 'roles/secretmanager.secretAccessor';
const projectPolicy = (value: SecretScopeSetupInput) => ({ etag: 'fixture', version: 3, bindings: [
  { role: accessor, members: [`serviceAccount:${runtime}`], ...(value.runtimeExcludedSecretIds.length ? { condition: secretExclusionCondition(value.projectNumber, value.runtimeExcludedSecretIds) } : {}) },
  ...value.identities.map(identity => ({ role: accessor, members: [`serviceAccount:${identity.email}`], ...(identity.excludedSecretIds.length ? { condition: secretExclusionCondition(value.projectNumber, identity.excludedSecretIds) } : {}) })),
] });
/** Google's answers, keyed by what the real client asks for. */
function google(value: SecretScopeSetupInput, overrides: { account?: (email: string) => unknown; projectPolicy?: unknown; secretStatus?: number; secretPolicy?: unknown; accountPolicy?: unknown } = {}) {
  const calls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (url: string | URL) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('cloudresourcemanager.googleapis.com')) return json(overrides.projectPolicy ?? projectPolicy(value));
    if (target.includes('secretmanager.googleapis.com')) return json(overrides.secretPolicy ?? { etag: 'e' }, overrides.secretStatus ?? 200);
    if (new URL(target).pathname.endsWith(':getIamPolicy')) return json(overrides.accountPolicy ?? { etag: 'e', bindings: [] });
    const email = decodeURIComponent(target.split('/serviceAccounts/')[1]!);
    return json(overrides.account ? overrides.account(email) : { name: `projects/${projectId}/serviceAccounts/${email}`, projectId, uniqueId: '1234567890', email });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('a dedicated runtime identity before and after AI federation', () => {
  const worker = gcpServiceIdentityEmail(projectId, 'staging', 'worker');
  const hosting = { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' };
  const service = { workloadKind: 'worker', gcpRuntimeIdentity: 'dedicated' };
  const configuration = (secrets: Record<string, unknown>, gcpRuntimeAppSecrets?: string[]) => projectSpecSchema.parse({
    version: 1, project: 'clone', secrets, environments: { staging: {
      hosting, services: { web: {}, worker: { ...service, gcpRuntimeAppSecrets } },
      migrations: { mode: 'releaseCommand', command: 'clone migrate' },
    } },
  });
  const targets = { ownership: 'federated', environments: ['staging'], services: ['worker'] };

  it('keeps federation on the worker after its last stored app secret is removed', () => {
    const secrets = {
      ANTHROPIC_API_KEY: { ...targets, provider: 'anthropic', federation: { federationRuleId: 'fdrl_1', organizationId: 'org_fixture' } },
    };
    expect(() => configuration(secrets, ['ANTHROPIC_API_KEY'])).toThrow(/stored runtime secret/);
    const spec = configuration(secrets, []);
    const input = buildEngineInput(spec, 'staging', { gcpProjectId: projectId, region: 'us-west1', serviceIdentities: { worker },
      runtimeServiceAccountEmail: runtime, resourceNameFor: name => name, importedSecrets: ['OLD_TOKEN'], secretVersions: { OLD_TOKEN: '1' } });
    expect(input.services.find(s => s.logicalName === 'worker')).toMatchObject({
      runtimeServiceAccountEmail: worker, env: { ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_1' },
    });
    expect(input.services.find(s => s.logicalName === 'worker')?.secretEnv).toEqual({});
    expect(input.releaseJob?.env).not.toHaveProperty('ANTHROPIC_FEDERATION_RULE_ID');
  });

  it.each([false, true])('keeps project IAM for secrets intact and verifies the account (migration restriction %s)', async migrated => {
    const spec = configuration({ SOURCE_KEY: delegated });
    const input = setupInput(spec);
    expect(input.identities.map(i => i.email)).toEqual([worker]);
    const setup = buildSecretScopeConfiguration(input);
    const address = projectIamAddress('serviceAccount:' + runtime, accessor);
    const condition = { title: 'hv-copy-secret-example', expression: '!resource.name.startsWith("projects/123456789/secrets/hv-transfer-example/")' };
    const prior = { project: projectId, member: 'serviceAccount:' + runtime, role: accessor, ...(migrated && { condition: [condition] }) };
    const original = { files: { 'project-setup.tf.json': { resource: { google_project_iam_member: { [address.split('.')[1]!]: prior } } } }, resources: {} };
    const composed = composeGcpProjectConfiguration({ original, setup });
    const members = files(composed)['project-setup.tf.json']!.resource!.google_project_iam_member!;
    expect(Object.values(members).filter(m => m.role === accessor)).toEqual([prior]);
    const projectPolicy = { version: 3, etag: 'old', bindings: [{ role: accessor, members: [prior.member], ...(migrated && { condition }) }] };
    saveContribution(setup);
    recordVerifiedSecretScope(project.id, { ...input, accountIds: { [worker]: '1234567890' } });
    vi.stubGlobal('fetch', google(input, { projectPolicy }).fetchImpl);
    const origins = { [SOURCE]: { name: 'projects/123456789/secrets/' + SOURCE, createTime: 'original' } };
    expect(await gate(spec, origins)).toMatchObject({ identities: { worker }, dedicatedRuntimeAccounts: { [worker]: '1234567890' }, warnings: [] });
    const federated = configuration({
      OPENAI_API_KEY: { ...targets, provider: 'openai', federation: { identityProviderId: 'wip_1', serviceAccountId: 'sa_2' } },
      ANTHROPIC_API_KEY: { ...targets, provider: 'anthropic', federation: { federationRuleId: 'fdrl_1', organizationId: 'org_fixture' } },
    });
    expect(await gate(federated, origins)).toMatchObject({ identities: { worker }, warnings: [] });
    const workloads = buildEngineInput(federated, 'staging', { gcpProjectId: projectId, region: 'us-west1',
      runtimeServiceAccountEmail: runtime, resourceNameFor: name => name, serviceIdentities: { worker } });
    expect(workloads.services.find(s => s.logicalName === 'worker')).toMatchObject({ runtimeServiceAccountEmail: worker,
      env: { ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_1', OPENAI_IDENTITY_PROVIDER_ID: 'wip_1' } });
    for (const other of [workloads.services.find(s => s.logicalName === 'web'), workloads.releaseJob]) {
      expect(other?.runtimeServiceAccountEmail).toBe(runtime);
      expect(Object.keys(other?.env ?? {}).filter(key => /^(OPENAI|ANTHROPIC)_/.test(key))).toEqual([]);
    }
    projectPolicy.bindings.push({ role: accessor, members: ['serviceAccount:' + worker] });
    expect((await gate(spec, origins)).blocked).toContain(worker);
  });

  it('pins the Google subject through setup, rollback and repeated confirmation, even if the email is reused', async () => {
    const spec = configuration({});
    const input = setupInput(spec);
    const projectPolicy = { etag: 'e', bindings: [] };
    const prepare = () => prepareGcpSecretScope(ctx, {
      project, spec, environmentName: 'staging', gcpProjectId: projectId, adminToken: async () => 'test', authorization: { mode: 'explicit_confirm' },
      dependencies: { projectNumber: async () => input.projectNumber,
        setup: async params => { saveContribution(params.contribution.configuration); return { success: true, mode: 'confirm' }; } },
    });
    vi.stubGlobal('fetch', google(input, { projectPolicy }).fetchImpl);
    expect(await prepare()).toMatchObject({ success: true });
    const saved = readVerifiedSecretScope(project.id, projectId);
    expect(saved?.accountIds).toEqual({ [worker]: '1234567890' });
    const rollback = configuration({});
    delete rollback.environments.staging!.services.worker!.gcpRuntimeIdentity;
    expect(await gate(rollback)).toMatchObject({ identities: {}, dedicatedRuntimeAccounts: saved?.accountIds });
    vi.stubGlobal('fetch', google(input, { projectPolicy, account: email => ({
      name: `projects/${projectId}/serviceAccounts/${email}`, projectId, email, uniqueId: '9876543210',
    }) }).fetchImpl);
    for (const current of [spec, rollback]) expect((await gate(current)).blocked).toContain('different Google account');
    expect(await prepare()).toMatchObject({ success: false });
    expect(readVerifiedSecretScope(project.id, projectId)).toEqual(saved);
    recordVerifiedSecretScope(project.id, { ...saved!, accountIds: undefined });
    expect((await gate(spec)).blocked).toContain('no verified Google account ID');
  });

  it('refuses AI trust if the web account gains token creation while the setup form is open', async () => {
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'oidc.db')).migrate();
    try {
      const command = createCommandContext();
      const local = command.repos.projects.create({ name: 'clone', gitRemoteUrl: 'https://github.com/example/clone', policies: project.policies });
      command.repos.environments.create({ projectId: local.id, name: 'staging' });
      const credentials = command.repos.connections.create({ provider: 'cloudrun', scope: 'example/clone', credentialsEncrypted: command.secretStore.encryptObject({
        projectId, runtimeServiceAccountEmail: runtime, credentials: JSON.stringify({ type: 'service_account', client_email: deploy, private_key: 'fixture' }),
      }) });
      command.repos.connections.updateStatus(credentials.id, 'verified');
      const spec = configuration({});
      new ProjectSpecRepository().insert(local.id, 1, spec);
      const input = setupInput(spec);
      saveContribution(buildSecretScopeConfiguration(input), {}, local.id);
      recordVerifiedSecretScope(local.id, { ...input, accountIds: { [worker]: '1234567890' } });
      const bindings: { role: string; members: string[] }[] = [];
      const role = 'roles/iam.serviceAccountOpenIdTokenCreator';
      vi.stubGlobal('fetch', google(input, { projectPolicy: { etag: 'e', bindings } }).fetchImpl);
      vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('test-token');
      vi.spyOn(googleIdentity, 'verifiedGoogleAiAccount').mockResolvedValue({ gcpServiceAccountEmail: worker, subject: '1234567890' });
      const page = vi.spyOn(localSetup, 'servePastePage').mockImplementation(async ({ accept, provider, scope }) => {
        bindings.push({ role, members: ['serviceAccount:' + runtime] });
        expect(await accept('fixture')).toMatchObject({ ok: false, error: expect.stringContaining(role) });
        return { status: 'failed', provider, scope, message: 'Stopped before provisioning' };
      });
      const fetchImpl = vi.fn(async () => { throw new Error('Unexpected provider call'); });
      const connect = () => connectAiOidcForProject({ project: local, provider: 'anthropic', environment: 'staging', service: 'worker', fetchImpl });
      await connect();
      await expect(connect()).rejects.toThrow(role);
      expect(page).toHaveBeenCalledOnce();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      SqliteAdapter.resetInstance();
    }
  });

  it('refuses a borrowed release identity, an on-demand worker and a stored secret restricted to the worker', () => {
    const spec = configuration({});
    const env = spec.environments.staging!;
    for (const services of [{ worker: service }, { web: {}, worker: { ...service, mode: 'on-demand' } }]) {
      expect(projectSpecSchema.safeParse({ ...spec, environments: { staging: { ...env, services } } }).success).toBe(false);
    }
    expect(() => configuration({ SOURCE_KEY: { ...delegated, services: ['worker'] } })).toThrow(/cannot be combined/);
  });
});

describe('verifying the live project after setup', () => {
  const input = () => {
    const spec = scopeSpec({ SOURCE_KEY: { ...delegated, services: ['catchup'] }, SIGNING_KEY: { ...generated, services: ['reports'] } });
    return setupInput(spec, appliedFor(spec, { catchup, reports }));
  };
  const clean = (value: SecretScopeSetupInput) => Object.fromEntries(value.identities.map(identity => [identity.email, { bindings: [{ role: 'roles/iam.serviceAccountUser', members: [`serviceAccount:${deploy}`] }] }]));

  it('rejects a grant attached to the secret itself for an identity that must not read it', () => {
    const value = input();
    expect(secretScopeDirectGrantProblems(value, {}, clean(value))).toEqual([]);
    // The named service, and people, may hold direct grants.
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [{ role: accessor, members: [`serviceAccount:${catchup}`, 'user:owner@example.com'] }] } }, clean(value))).toEqual([]);
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [{ role: accessor, members: [`serviceAccount:${runtime}`] }] } }, clean(value)))
      .toEqual([expect.stringContaining(`directly on ${SOURCE}`)]);
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [{ role: 'roles/secretmanager.admin', members: [`serviceAccount:${reports}`] }] } }, clean(value))).toHaveLength(1);
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [{ role: accessor, members: ['allAuthenticatedUsers'] }] } }, clean(value))).toHaveLength(1);
  });

  it('rejects another workload identity that can act as a service identity', () => {
    const value = input();
    const withGrant = (member: string, role = 'roles/iam.serviceAccountTokenCreator') => ({ ...clean(value), [catchup]: { bindings: [{ role, members: [member] }] } });
    expect(secretScopeDirectGrantProblems(value, {}, withGrant(`serviceAccount:${runtime}`))).toEqual([expect.stringContaining('could act as it')]);
    expect(secretScopeDirectGrantProblems(value, {}, withGrant(`serviceAccount:${reports}`, 'roles/iam.serviceAccountUser'))).toHaveLength(1);
    expect(secretScopeDirectGrantProblems(value, {}, withGrant('allUsers'))).toHaveLength(1);
    expect(secretScopeDirectGrantProblems(value, {}, withGrant(`serviceAccount:${catchup}`))).toEqual([]);
    // A policy that was not read is unknown, never clean.
    const { [catchup]: _missing, ...unread } = clean(value);
    expect(secretScopeDirectGrantProblems(value, {}, unread)).toEqual([expect.stringContaining('was not read')]);
  });

  it.each(['roles/editor', 'roles/iam.serviceAccountUser', 'roles/iam.serviceAccountTokenCreator', 'roles/iam.serviceAccountOpenIdTokenCreator', 'roles/iam.serviceAccountKeyAdmin', 'roles/run.admin', 'roles/run.developer', 'roles/owner'])(
    'rejects %s on the project for a workload identity', (role) => {
      const value = input();
      const policy = projectPolicy(value);
      expect(secretScopePolicyProblems(policy, value)).toEqual([]);
      expect(secretScopePolicyProblems({ ...policy, bindings: [...policy.bindings, { role, members: [`serviceAccount:${runtime}`] }] }, value)).toEqual([expect.stringContaining(role)]);
      expect(secretScopePolicyProblems({ ...policy, bindings: [...policy.bindings, { role, members: [`serviceAccount:${catchup}`] }] }, value)).toHaveLength(1);
      // The deployment identity is not a workload.
      expect(secretScopePolicyProblems({ ...policy, bindings: [...policy.bindings, { role, members: [`serviceAccount:${deploy}`] }] }, value)).toEqual([]);
    });

  it.each(['projects/123456789', 'folders/789', 'organizations/456'])('refuses direct grants to a set that may include the app’s service accounts (%s)', (parent) => {
    const value = input();
    const grant = { role: accessor, members: [`principalSet://cloudresourcemanager.googleapis.com/${parent}/type/ServiceAccount`] };
    const policy = projectPolicy(value);
    expect(secretScopePolicyProblems({ ...policy, bindings: [...policy.bindings, grant] }, value)).toHaveLength(1);
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [grant] } }, clean(value))).toHaveLength(1);
    expect(secretScopeDirectGrantProblems(value, {}, { ...clean(value), [catchup]: { bindings: [{ ...grant, role: 'roles/iam.serviceAccountUser' }] } })).toHaveLength(1);
  });

  it('allows a grant to service accounts from a different project', () => {
    const value = input();
    const grant = { role: accessor, members: ['principalSet://cloudresourcemanager.googleapis.com/projects/999/type/ServiceAccount'] };
    const policy = projectPolicy(value);
    expect(secretScopePolicyProblems({ ...policy, bindings: [...policy.bindings, grant] }, value)).toEqual([]);
    expect(secretScopeDirectGrantProblems(value, { [SOURCE]: { bindings: [grant] } }, clean(value))).toEqual([]);
  });

  it('checks current Google IAM during ordinary planning and status after a verified setup', async () => {
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'planner.db')).migrate();
    try {
      const command = createCommandContext();
      const local = command.repos.projects.create({ name: 'scoped-app', gitRemoteUrl: 'https://github.com/example/scoped-app', policies: project.policies });
      const staging = command.repos.environments.create({ projectId: local.id, name: 'staging', platformBindings: { engine: { kind: 'opentofu', secrets: [SIGNING] } } });
      const credentials = command.repos.connections.create({ provider: 'cloudrun', scope: 'example/scoped-app', credentialsEncrypted: command.secretStore.encryptObject({
        projectId, runtimeServiceAccountEmail: runtime, credentials: JSON.stringify({ type: 'service_account', client_email: deploy, private_key: 'fixture' }),
      }) });
      command.repos.connections.updateStatus(credentials.id, 'verified');
      const spec = projectSpecSchema.parse({ version: 1, project: local.name, environments: { staging: {
        hosting: { provider: 'cloudrun' }, services: { web: {}, reports: {} },
      } }, secrets: { SIGNING_KEY: generated } });
      const plan = () => planInfrastructureEngine(command, { project: local, spec, specRevision: 1, environmentName: 'staging' });
      const status = () => engineWorkerStatus(command, local, spec, 'staging');
      vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('deployment-fixture');
      vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/not-executed' });
      vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
      vi.spyOn(imageRepository, 'observeImageRepository').mockResolvedValue({ state: 'present' });
      const engine = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockResolvedValue({ ok: true, actions: [], blockers: [], unmanagedDeletes: [],
        segmentId: 'fixture', planFile: '/not-executed', segment: { id: 'fixture', providerVersions: {}, engine: 'opentofu', engineVersion: '1', configurationDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64) } });
      const administrator = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('No local administrator'));
      const interactive = vi.spyOn(googleAccess, 'getDefaultAdminAccessToken').mockRejectedValue(new Error('Unexpected interactive sign-in'));
      let readPolicy = () => Response.json({});
      let secretPolicy: unknown = { etag: 'fixture' };
      const policyReads: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization');
        expect(authorization).toBe('Bearer deployment-fixture');
        if (new URL(url).pathname.endsWith(':getIamPolicy') && url.includes('cloudresourcemanager.googleapis.com')) {
          policyReads.push(url); return readPolicy();
        }
        if (url.includes(':getIamPolicy') || url.includes('/serviceAccounts/')) {
          policyReads.push(url);
          if (url.includes(':getIamPolicy')) return Response.json(url.includes('secretmanager.googleapis.com') ? secretPolicy : { etag: 'fixture' });
          const email = decodeURIComponent(url.split('/serviceAccounts/')[1]!);
          return Response.json({ name: `projects/${projectId}/serviceAccounts/${email}`, projectId, uniqueId: '1234567890', email });
        }
        expect(init?.method ?? 'GET').toBe('GET');
        const name = `projects/${projectId}/secrets/${SIGNING}`;
        const container = { name, labels: { 'managed-by': 'hypervibe', 'hv-environment': staging.id } };
        if (url.includes('/secrets?')) return Response.json({ secrets: [container] });
        if (url.endsWith('/' + name)) return Response.json(container);
        if (url.endsWith('/' + name + '/versions/latest')) return Response.json({ state: 'ENABLED', name: name + '/versions/1' });
        return new Response(null, { status: 404 });
      });
      expect(await plan()).toMatchObject({ actions: expect.any(Array) });
      expect(policyReads).toEqual([]);
      spec.secrets.SIGNING_KEY!.services = ['web'];
      const reviewed = expectedSecretScopeInput(command, local, spec, { gcpProjectId: projectId, projectNumber: '123456789',
        runtimeServiceAccountEmail: runtime, deployServiceAccountEmail: deploy, selectedEnvironment: 'staging' });
      saveContribution(buildSecretScopeConfiguration(reviewed), {}, local.id);
      recordVerifiedSecretScope(local.id, reviewed);
      readPolicy = () => Response.json(projectPolicy(reviewed));
      const allowed = await plan();
      expect(allowed).toMatchObject({ actions: [expect.objectContaining({ id: 'secret:SIGNING_KEY', type: 'noop' })],
        warnings: expect.arrayContaining([expect.stringContaining('enforced in Google Cloud')]) });
      expect(administrator).not.toHaveBeenCalled();
      engine.mockClear();
      const completeRead = globalThis.fetch;
      // Even a partial response that parses as a complete, apparently clean policy is unknown.
      for (const resource of new Set(policyReads)) {
        for (const partial of [{ status: 206 }, { status: 200, headers: { 'Content-Range': 'bytes 0-199/400' } }]) {
          vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            const response = await completeRead(url, init);
            return url === resource && response.status === 200 ? new Response(response.body, partial) : response;
          });
          const incomplete = await plan();
          expect(incomplete, resource).toMatchObject({ blocked: [expect.stringContaining('Google')] });
          expect(JSON.stringify(incomplete)).not.toContain('enforced in Google Cloud:');
        }
      }
      vi.stubGlobal('fetch', completeRead);
      const policy = projectPolicy(reviewed);
      readPolicy = () => Response.json({ ...policy, bindings: [...policy.bindings, { role: accessor, members: ['serviceAccount:' + runtime] }] });
      for (const scenario of ['changed', 'unreadable', 'malformed-secret', 'no-read-access'] as const) {
        if (scenario === 'unreadable') readPolicy = () => new Response(null, { status: 503 });
        if (scenario === 'malformed-secret') {
          readPolicy = () => Response.json(projectPolicy(reviewed));
          secretPolicy = { message: 'private-provider-diagnostic' };
        }
        if (scenario === 'no-read-access') {
          expect(administrator).not.toHaveBeenCalled();
          administrator.mockRejectedValue(new Error('private-credential-diagnostic'));
          readPolicy = () => new Response(null, { status: 403 });
        }
        const refused = await plan();
        expect(refused).toMatchObject({ blocked: [expect.stringContaining('Google')] });
        const current = await status();
        expect(current).toMatchObject({ warnings: [expect.stringContaining('Google')] });
        expect(JSON.stringify([refused, current])).not.toMatch(/enforced in Google Cloud:|private-credential-diagnostic|private-provider-diagnostic/);
      }
      expect(engine).not.toHaveBeenCalled();
      expect(interactive).not.toHaveBeenCalled();
      expect(administrator).not.toHaveBeenCalled();
      expect(policyReads.some(url => url.includes('secretmanager.googleapis.com'))).toBe(true);
      expect(policyReads.some(url => url.includes('/serviceAccounts/') && new URL(url).pathname.endsWith(':getIamPolicy'))).toBe(true);
    } finally {
      vi.unstubAllGlobals(); vi.restoreAllMocks(); SqliteAdapter.resetInstance();
    }
  });

  it('reads the project policy, every limited secret and every service identity, and accepts the reviewed state', async () => {
    const value = input();
    const { fetchImpl, calls } = google(value);
    expect(await observeSecretScope('token', value, fetchImpl)).toEqual([]);
    expect(calls.filter(url => url.includes('secretmanager.googleapis.com')).map(url => /secrets\/([^:]+):/.exec(url)![1]).sort()).toEqual([SIGNING, SOURCE]);
    expect(calls.filter(url => new URL(url).pathname.endsWith(':getIamPolicy') && url.includes('/serviceAccounts/'))).toHaveLength(2);
  });

  it('bounds each deployment policy read', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const seen: Array<AbortSignal | null | undefined> = [];
    const read: typeof fetch = async (_url, init) => {
      seen.push(init?.signal);
      deadline.abort(new Error('fixture deadline'));
      init?.signal?.throwIfAborted();
      return Response.json(projectPolicy(input()));
    };
    try {
      await expect(observeSecretScope('deployment', input(), read)).rejects.toThrow('fixture deadline');
      expect(seen).toEqual([deadline.signal]);
      expect(timeout.mock.calls).toEqual([[15_000]]);
    } finally { timeout.mockRestore(); }
  });

  it('does not call the setup enforced when an identity is missing or disabled, or a policy cannot be read', async () => {
    const value = input();
    const account = (email: string) => ({ name: `projects/${projectId}/serviceAccounts/${email}`, projectId, uniqueId: '1234567890', email, disabled: email === catchup });
    expect(await observeSecretScope('token', value, google(value, { account }).fetchImpl)).toEqual(expect.arrayContaining([`${catchup} is missing or disabled.`]));
    expect(await observeSecretScope('token', value, google(value, { secretStatus: 403 }).fetchImpl)).toEqual(expect.arrayContaining([expect.stringContaining(`secret ${SOURCE} could not be read`)]));
    // A secret that does not exist yet has no grants of its own.
    expect(await observeSecretScope('token', value, google(value, { secretStatus: 404 }).fetchImpl)).toEqual([]);
    expect(await observeSecretScope('token', value, google(value, { secretPolicy: { etag: 'e', bindings: [{ role: accessor, members: [`serviceAccount:${runtime}`] }] } }).fetchImpl))
      .toEqual(expect.arrayContaining([expect.stringContaining(`directly on ${SOURCE}`)]));
    expect(await observeSecretScope('token', value, google(value, { accountPolicy: { etag: 'e', bindings: [{ role: 'roles/iam.serviceAccountTokenCreator', members: [`serviceAccount:${runtime}`] }] } }).fetchImpl))
      .toEqual(expect.arrayContaining([expect.stringContaining('could act as it')]));
  });

  it('lets base setup accept the narrowed grant only when it is exactly the saved one', () => {
    const value = setupInput(limited(), appliedFor(limited(), { catchup }));
    const saved = buildSecretScopeConfiguration(value);
    const member = `serviceAccount:${runtime}`;
    const narrowedPolicy = { version: 3, bindings: [{ role: accessor, members: [member], condition: secretExclusionCondition('123456789', [SOURCE]) }] };
    expect(verifySecretScopeRestriction(narrowedPolicy, saved, member)).toBe(true);
    // No service identity setup, or one that narrows nothing: base setup expects its plain grant.
    expect(verifySecretScopeRestriction(narrowedPolicy, undefined, member)).toBe(false);
    expect(verifySecretScopeRestriction({ bindings: [{ role: accessor, members: [member] }] }, buildSecretScopeConfiguration(setupInput(limited())), member)).toBe(false);
    // The live grant is plain again, or a second plain grant sits beside the narrowed one.
    expect(() => verifySecretScopeRestriction({ etag: 'fixture', version: 3, bindings: [{ role: accessor, members: [member] }] }, saved, member)).toThrow('does not match the saved project setup');
    expect(() => verifySecretScopeRestriction({ ...narrowedPolicy, bindings: [...narrowedPolicy.bindings, { role: accessor, members: [member] }] }, saved, member)).toThrow('does not match the saved project setup');
    expect(() => verifySecretScopeRestriction(narrowedPolicy, { files: {}, resources: {} }, member)).toThrow('does not match what Hypervibe builds');
  });
});

describe('recording what each workload holds', () => {
  const workloads = appliedFor(limited(), { catchup });
  const action = (id: string, type: PlanAction['type'], addresses: string[]): PlanAction => ({ id, type, verified: true,
    resource: { kind: 'service', name: id.replace(/^service:/, ''), provider: 'gcp' }, reason: 'test',
    metadata: { engineSegment: { id: 'opentofu:plan', engine: 'opentofu', planDigest: 'd', configurationDigest: 'c', engineVersion: '1', providerVersions: {}, addresses } } }) as PlanAction;

  it('records at plan time only the workloads the refreshed plan leaves unchanged', () => {
    const recorded = scopeRecordsAtPlan(workloads, [action('service:web', 'update', ['google_cloud_run_v2_service.web']), action('service:worker', 'noop', []),
      action('release-job:migrations', 'noop', []), action('service:catchup', 'create', ['google_cloud_run_v2_job.catchup'])]);
    expect(Object.keys(recorded).sort()).toEqual([RELEASE_WORKLOAD, 'worker']);
    expect(recorded.worker).toEqual(workloads.worker);
  });

  it('records after an apply only the workloads whose every address succeeded', () => {
    const members = [action('service:web', 'update', ['google_cloud_run_v2_service.web', 'google_cloud_run_v2_service_iam_member.web_public']),
      action('service:catchup', 'update', ['google_cloud_run_v2_job.catchup', 'google_cloud_scheduler_job.catchup_schedule']),
      action('service:old', 'destroy', ['google_cloud_run_v2_service.old']), action('service:gone', 'destroy', ['google_cloud_run_v2_service.gone'])];
    const changes = scopeRecordsAfterApply(workloads, members, {
      'google_cloud_run_v2_service.web': 'succeeded', 'google_cloud_run_v2_service_iam_member.web_public': 'succeeded',
      'google_cloud_run_v2_job.catchup': 'succeeded', 'google_cloud_scheduler_job.catchup_schedule': 'failed',
      'google_cloud_run_v2_service.old': 'succeeded', 'google_cloud_run_v2_service.gone': 'not_started' });
    // catchup's job changed but its scheduler did not: it is not known to run as reviewed.
    expect(changes).toEqual({ web: workloads.web, old: undefined });
    expect(Object.keys(changes).sort()).toEqual(['old', 'web']);
  });
});

describe('planning an environment with a limited secret', async () => {
  /** Stands in for a confirmed setup whose live policy was verified. */
  const verify = (input: SecretScopeSetupInput) => {
    saveContribution(buildSecretScopeConfiguration(input));
    recordVerifiedSecretScope(project.id, input);
    vi.stubGlobal('fetch', google(input).fetchImpl);
  };

  it('stops until service identities exist and were verified', async () => {
    const result = await gate(limited());
    expect(result).toMatchObject({ active: true, identities: {} });
    expect(result.blocked).toContain('no verified setup exists yet');
    expect(result.blocked).toContain('secretScopeAccess="lifecycle"');
  });

  it('plans the move with a plain warning, then stops until the shared identity\'s access is removed', async () => {
    verify(setupInput(limited()));
    const moving = await gate(limited());
    expect(moving.blocked).toBeUndefined();
    expect(moving.identities).toEqual({ catchup });
    expect(moving.warnings).toEqual([expect.stringContaining('NOT YET ENFORCED: SOURCE_KEY (catchup)')]);

    // The plan was applied: no workload that runs as the shared identity holds the secret any more.
    recordAppliedWorkloads(project.id, environment.id, appliedFor(limited(), { catchup }));
    const pending = await gate(limited());
    expect(pending.blocked).toContain('the shared runtime identity can still read it through Secret Manager');
    expect(pending.identities).toEqual({});

    verify(setupInput(limited(), appliedFor(limited(), { catchup })));
    const enforced = await gate(limited());
    expect(enforced.blocked).toBeUndefined();
    expect(enforced.identities).toEqual({ catchup });
    expect(enforced.warnings).toEqual([expect.stringContaining('enforced in Google Cloud: SOURCE_KEY (catchup)')]);
  });

  it('stops when the saved setup is ahead of what was verified', async () => {
    verify(setupInput(limited()));
    saveContribution(buildSecretScopeConfiguration(setupInput(limited(), appliedFor(limited(), { catchup }))));
    expect((await gate(limited())).blocked).toContain('was not verified');
  });

  it('stops a plan that would give a locked secret to another service before access is widened', async () => {
    recordAppliedWorkloads(project.id, environment.id, appliedFor(limited(), { catchup }));
    verify(setupInput(limited(), appliedFor(limited(), { catchup })));
    expect((await gate(limited(['catchup', 'web']))).blocked).toContain('staging/web has no service identity yet');
  });

  it('stops while a per-secret grant to the shared identity is still recorded', async () => {
    verify(setupInput(limited()));
    expect((await gate(limited(), { [SOURCE]: { name: 'projects/1/secrets/x', createTime: 'now' } })).blocked).toContain('per-secret grants for the shared runtime identity');
  });

  it('says in status and in the apply result when a limited secret is still readable by other services', async () => {
    const notes = () => gcpSecretScopeNotes(ctx, project, limited(), 'staging', { gcpProjectId: projectId, runtimeServiceAccountEmail: runtime, accessToken: async () => 'fixture' });
    expect(await gcpSecretScopeNotes(ctx, project, unscoped(), 'staging', { gcpProjectId: projectId, runtimeServiceAccountEmail: runtime, accessToken: async () => 'fixture' })).toEqual([]);
    verify(setupInput(limited()));
    expect(await notes()).toEqual([expect.stringContaining('NOT YET ENFORCED: SOURCE_KEY (catchup)')]);
    // After the apply: the next action is the second setup step, and it is named.
    recordAppliedWorkloads(project.id, environment.id, appliedFor(limited(), { catchup }));
    expect(await notes()).toEqual([expect.stringMatching(/shared runtime identity can still read it.*secretScopeAccess="lifecycle"/)]);
    verify(setupInput(limited(), appliedFor(limited(), { catchup })));
    expect(await notes()).toEqual([expect.stringContaining('enforced in Google Cloud: SOURCE_KEY (catchup)')]);
  });

  it('keeps planning blocked after scoping is removed until the shared identity can read the secret again', async () => {
    recordAppliedWorkloads(project.id, environment.id, appliedFor(limited(), { catchup }));
    verify(setupInput(limited(), appliedFor(limited(), { catchup })));
    expect((await gate(unscoped())).blocked).toContain('no longer matches');
  });
});

describe('setting up service identities', () => {
  const engine = () => ({
    plan: vi.fn(async (input: { configuration: EngineConfiguration; planId: string }): Promise<EnginePlanResult> => {
      const segment = { id: input.planId, engine: 'opentofu' as const, planDigest: `digest-${input.planId}`, configurationDigest: 'configuration', engineVersion: '1.13.9', providerVersions: {} };
      const runtimeGrant = projectIamAddress(`serviceAccount:${runtime}`, 'roles/secretmanager.secretAccessor');
      return { ok: true, segmentId: input.planId, planFile: 'encrypted.tfplan', blockers: [], unmanagedDeletes: [], segment,
        actions: Object.entries(input.configuration.resources).map(([address, mapping]) => ({ id: mapping.actionId,
          // The base grant already exists: a condition replaces it.
          type: address === runtimeGrant ? 'replace' as const : 'create' as const, verified: true,
          resource: { kind: 'project' as const, provider: 'gcp', name: mapping.name }, reason: 'Reviewed change', metadata: { engineSegment: { ...segment, addresses: [address] } } })) };
    }),
    apply: vi.fn(async (input: { approvedAddresses: string[] }) => ({ outcomes: Object.fromEntries(input.approvedAddresses.map(address => [address, 'succeeded' as const])), diagnostics: [] })),
  });
  const prepare = (spec: ProjectSpec, confirm: boolean, observe: (token: string, input: SecretScopeSetupInput) => Promise<string[]> = async (_token, input) => { vi.stubGlobal('fetch', google(input).fetchImpl); return []; }, managed = engine()) => prepareGcpSecretScope(ctx, {
    project, spec, environmentName: 'staging', gcpProjectId: projectId, adminToken: async () => 'admin-token', authorization: confirm ? { mode: 'explicit_confirm' } : { mode: 'preview' },
    dependencies: { projectNumber: async () => '123456789', observe, setup: params => runGcpProjectSetup(params, { engine: managed }) },
  });

  it.each(['new', 'upgraded'])('uses the deployment connection alone for %s projects after approval of service-specific secrets', async (kind) => {
    const spec = limited();
    environment.platformBindings.engine.secrets = [SIGNING];
    const input = setupInput(spec, {}, { trackedSecretIds: [SIGNING] });
    const administrator = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('No local administrator'));
    try {
      if (kind === 'upgraded') {
        const previous = buildSecretScopeConfiguration(input);
        // Fingerprint of the released setup with no policy-reading grants.
        expect(canonicalJsonSha256(previous)).toBe('e56d1f9b9b0a5584400823e6d7aed600e6430e5fbdfc00e62a140d5e8c1ee03c');
        saveContribution(previous);
        recordVerifiedSecretScope(project.id, input);
        vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }));
        expect((await gate(spec)).blocked).toContain('secretScopeAccess="lifecycle"');
      }
      const managed = engine();
      expect(await prepare(spec, false, undefined, managed)).toMatchObject({ success: true, requiresConfirmation: true });
      const config = managed.plan.mock.calls[0]![0].configuration;
      const resources = files(config)['project-setup.tf.json']!.resource!;
      const deployMember = 'serviceAccount:' + deploy;
      const browsers = Object.values(resources.google_project_iam_member!).filter(grant => grant.role === 'roles/browser');
      const readers = Object.values(resources.google_service_account_iam_member!).filter(grant => grant.role === 'roles/iam.serviceAccountViewer');
      const account = Object.entries(resources.google_service_account!).find(([, value]) => value.account_id === catchup.split('@')[0])![0];
      expect(browsers).toEqual([expect.objectContaining({ project: projectId, member: deployMember,
        condition: [expect.objectContaining({ expression: 'resource.type == "cloudresourcemanager.googleapis.com/Project"' })] })]);
      expect(readers).toEqual([{ member: deployMember, role: 'roles/iam.serviceAccountViewer', service_account_id: '${google_service_account.' + account + '.name}' }]);
      expect(managed.apply).not.toHaveBeenCalled();
      expect(await prepare(spec, true, undefined, managed)).toMatchObject({ success: true });
      const cloud = google(input);
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture');
        return cloud.fetchImpl(url, init);
      });
      expect(await gate(spec)).toMatchObject({ identities: { catchup }, warnings: [expect.stringContaining('enforced in Google Cloud')] });
      expect(cloud.calls).toHaveLength(4);
      expect(administrator).not.toHaveBeenCalled();
    } finally { administrator.mockRestore(); }
  });

  it('does not record verified service-only access when Google reports a key administrator on the shared runtime identity', async () => {
    const spec = limited();
    expect((await prepare(spec, false)).success).toBe(true);
    const result = await prepare(spec, true, (token, input) => observeSecretScope(token, input, async (url) => {
      const target = String(url);
      if (target.includes('cloudresourcemanager.googleapis.com')) return Response.json({ etag: 'fixture', version: 3, bindings: [
        ...[runtime, catchup].map(email => ({ role: 'roles/secretmanager.secretAccessor', members: ['serviceAccount:' + email] })),
        { role: 'roles/iam.serviceAccountKeyAdmin', members: ['serviceAccount:' + runtime] },
      ] });
      if (new URL(target).pathname.endsWith(':getIamPolicy')) return Response.json({ etag: 'fixture', bindings: [] });
      return Response.json({ name: `projects/${projectId}/serviceAccounts/${catchup}`, projectId, uniqueId: '1234567890', email: catchup });
    }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('roles/iam.serviceAccountKeyAdmin') });
    expect(readVerifiedSecretScope(project.id, projectId)).toBeUndefined();
  });

  it('previews, then records the access as enforced only after the live policy was verified', async () => {
    const preview = await prepare(limited(), false);
    expect(preview).toMatchObject({ success: true, requiresConfirmation: true, summary: {
      serviceIdentities: [{ environment: 'staging', service: 'catchup', identity: catchup, cannotRead: [] }],
      sharedRuntimeIdentity: { identity: runtime, cannotRead: [] }, notYetEnforced: ['staging: SOURCE_KEY'] } });
    expect(readVerifiedSecretScope(project.id, projectId)).toBeUndefined();
    expect((await gate(limited())).blocked).toContain('no verified setup exists yet');

    // Applied, but the live policy does not show the reviewed grants: still not enforced, still blocked.
    const unverified = await prepare(limited(), true, async () => [`${runtime} does not hold exactly the reviewed Secret Accessor grant.`]);
    expect(unverified).toMatchObject({ success: false, error: expect.stringContaining('could not be verified') });
    expect((await gate(limited())).blocked).toContain('no verified setup exists yet');

    await prepare(limited(), false);
    expect(await prepare(limited(), true)).toMatchObject({ success: true, message: expect.stringMatching(/NOT YET ENFORCED: staging: SOURCE_KEY.*Do not store a new value yet/) });
    expect(await gate(limited())).toMatchObject({ identities: { catchup }, unlocked: ['SOURCE_KEY'], warnings: [expect.stringContaining('NOT YET ENFORCED')] });
  });

  it('narrows the shared identity\'s grant in a second reviewed step, as a replacement of that grant only', async () => {
    await prepare(limited(), false);
    await prepare(limited(), true);
    recordAppliedWorkloads(project.id, environment.id, appliedFor(limited(), { catchup }));
    const managed = engine();
    const preview = await prepare(limited(), false, undefined, managed);
    expect(preview).toMatchObject({ success: true, summary: { sharedRuntimeIdentity: { cannotRead: [SOURCE] }, notYetEnforced: [] } });
    expect((preview.actions as Array<{ type: string }>).filter(action => action.type === 'replace')).toHaveLength(1);
    // A second step that was applied but not verified must not leave plans running on the first verification.
    expect(await prepare(limited(), true, async () => ['policy changed'], managed)).toMatchObject({ success: false });
    expect((await gate(limited())).blocked).toContain('was not verified');
    await prepare(limited(), false, undefined, managed);
    expect(await prepare(limited(), true, undefined, managed)).toMatchObject({ success: true, message: expect.stringContaining('every limited secret is closed') });
    expect(await gate(limited())).toMatchObject({ identities: { catchup }, warnings: [expect.stringContaining('enforced in Google Cloud')] });
  });

  it('refuses a replacement of any grant the setup does not own', async () => {
    const managed = engine();
    const plan = managed.plan.getMockImplementation()!;
    managed.plan.mockImplementation(async input => {
      const planned = await plan(input);
      return { ...planned, actions: planned.actions.map(action => action.resource.name.startsWith('Identity for') ? { ...action, type: 'replace' as const } : action) };
    });
    expect(await prepare(limited(), false, undefined, managed)).toMatchObject({ success: false, error: expect.stringContaining('outside this approval') });
  });

  it('has nothing to set up when no secret names services', async () => {
    expect(await prepare(unscoped(), false)).toMatchObject({ success: false, error: expect.stringContaining('nothing to set up') });
  });
});
