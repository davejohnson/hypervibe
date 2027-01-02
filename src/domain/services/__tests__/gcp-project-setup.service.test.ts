import * as reviewJournal from '../../../adapters/storage/review-authorization.js';
import { readReviewHistory, recordReviewApproval, reviewDigest } from '../../../adapters/storage/review-authorization.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeGcpProjectConfiguration, getGcpProjectSetupContribution, runGcpProjectSetup, type GcpProjectSetupDependencies, type GcpProjectSetupParams } from '../gcp-project-setup.service.js';
import { buildGcpBootstrapConfiguration, buildGcpPreparationConfiguration } from '../../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { buildCiReleaseConfiguration } from '../../../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import type { EngineConfiguration } from '../../ports/infrastructure-engine.port.js';
import { exactIntegerField, type EnginePlanResult } from '../../../adapters/engine/opentofu/engine.js';
import { armorAccess, armorGrantAddress } from '../../../adapters/providers/gcp/tofu/armor-access.js';
import { publicZone, zoneRecordAccess } from '../../../adapters/providers/gcp/tofu/public-zone.js';
import { parseEnginePlan, translateEnginePlan } from '../../../adapters/engine/opentofu/plan-mapping.js';
import { engineStatePaths, ensureEngineStateDirectories } from '../../../adapters/engine/opentofu/workspace.js';
import { findSavedSetupReport } from '../../../adapters/storage/gcp-setup-report.js';
import { browserTarget, iapMembership, iapPreparation } from '../../../adapters/providers/gcp/google-private-browser.js';

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-shared-setup-')); });
afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });
function contribution(name: string): EngineConfiguration {
  return { files: { 'access.tf.json': { resource: { google_project_iam_member: { [name]: { project: 'example-project', role: `roles/${name}`, member: 'serviceAccount:deploy@example-project.iam.gserviceaccount.com' } } } } },
    resources: { [`google_project_iam_member.${name}`]: { actionId: `access:${name}`, kind: 'project', name } } };
}
function parameters(name: string): GcpProjectSetupParams {
  return { projectId: 'local-project', gcpProjectId: 'example-project', dataDir: directory,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: 'secret' }, redact: ['secret'] },
    authorization: { mode: 'preview' },
    contribution: { id: name, configuration: contribution(name) } };
}
function engine() {
  const plan = vi.fn(async (input: { configuration: EngineConfiguration; planId: string }): Promise<EnginePlanResult> => {
    const segment = { id: input.planId, engine: 'opentofu' as const, planDigest: `digest-${input.planId}`, configurationDigest: 'configuration', engineVersion: '1.13.9', providerVersions: {} };
    return { ok: true, segmentId: input.planId, planFile: 'encrypted.tfplan', blockers: [], unmanagedDeletes: [], segment,
      actions: Object.entries(input.configuration.resources).map(([address, mapping]) => ({ id: mapping.actionId, type: 'create', verified: true,
        resource: { kind: 'project', provider: 'gcp', name: mapping.name }, reason: 'Create exact grant', metadata: { engineSegment: { ...segment, addresses: [address] } } })) };
  });
  const apply = vi.fn(async (input: { approvedAddresses: string[] }) => ({ outcomes: Object.fromEntries(input.approvedAddresses.map((address) => [address, 'succeeded' as const])), diagnostics: [] }));
  return { plan, apply };
}
describe('one saved project setup plan', () => {
  it('keeps partial IAP preparation out of service plans until Google confirms it', async () => {
    const managed = engine();
    const base = parameters('iap-api');
    const configuration = iapPreparation(base.gcpProjectId, 'deploy@example-project.iam.gserviceaccount.com');
    const read = () => getGcpProjectSetupContribution(base.projectId, base.gcpProjectId, 'iap-api', directory);
    for (const verified of [false, true]) {
      const params = { ...base, contribution: { id: 'iap-api', configuration }, verifyBrowserAccess: async () => verified };
      const preview = await runGcpProjectSetup(params, { engine: managed });
      if (!preview.success) throw new Error(preview.error);
      const result = await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm', planId: preview.planId } }, { engine: managed });
      expect(result.success).toBe(verified);
      expect(read()).toEqual(verified ? configuration : undefined);
    }
  });
  it('retains the approved browser grant until Google confirms its removal, including failed and ambiguous removals', async () => {
    const managed = engine();
    const base = parameters('access');
    const target = browserTarget({ projectId: base.gcpProjectId, provider: 'cloudrun', environmentId: 'us-west1',
      services: { web: { serviceId: 'web-test', resourceUid: 'original', environmentLabel: 'test' } } }, base.gcpProjectId, 'us-west1', 'web');
    const grant = iapMembership(target, 'person@example.org', false);
    const retained = () => getGcpProjectSetupContribution(base.projectId, base.gcpProjectId, grant.id, directory);
    const change = async (remove: boolean, verified: boolean) => {
      const { id, configuration } = iapMembership(target, 'person@example.org', remove);
      const params = { ...base, contribution: { id, configuration }, verifyBrowserAccess: async () => verified,
        ...(remove && { allowDestroyAddresses: [grant.address] }) };
      const plan = await runGcpProjectSetup(params, { engine: managed });
      if (!plan.success) throw new Error(plan.error);
      return runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm', planId: plan.planId } }, { engine: managed });
    };
    expect((await change(false, true)).success).toBe(true);
    const generate = managed.plan.getMockImplementation();
    if (!generate) throw new Error('Missing engine');
    managed.plan.mockImplementation(async input => {
      const plan = await generate(input);
      return { ...plan, actions: plan.actions.map(action => ({ ...action, type: 'destroy' as const })) };
    });
    managed.apply.mockResolvedValueOnce({ outcomes: {}, diagnostics: [] });
    expect((await change(true, false)).success).toBe(false);
    expect(retained()).toEqual(grant.configuration);
    expect((await change(true, false)).success).toBe(false);
    expect(retained()).toEqual(grant.configuration);
    expect((await change(true, true)).success).toBe(true);
    expect(retained()?.resources).toEqual({});
  });
  it('blocks a live setup owner without planning twice', async () => {
    const managed = engine();
    const original = managed.plan.getMockImplementation()!;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    managed.plan.mockImplementation(async (input) => { started(); await gate; return original(input); });
    const first = runGcpProjectSetup(parameters('storage'), { engine: managed });
    await ready;
    const second = await runGcpProjectSetup(parameters('queue'), { engine: managed });
    expect(second).toMatchObject({ success: false, error: expect.stringContaining('Another project setup') });
    release();
    expect((await first).success).toBe(true);
    expect(managed.plan).toHaveBeenCalledTimes(1);
  });
  it('recovers its OS lock after the owner exits and blocks unreadable lock storage', async () => {
    const paths = engineStatePaths({ provider: 'gcp', projectId: 'local-project', environmentId: 'example-project', partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    const lockFile = path.join(paths.root, 'setup-lock.sqlite');
    execFileSync(process.execPath, ['-e', "const DB=require('better-sqlite3');const db=new DB(process.argv[1]);db.exec('BEGIN EXCLUSIVE');db.exec('CREATE TABLE interrupted (id INTEGER)');process.exit(0)", lockFile]);
    expect((await runGcpProjectSetup(parameters('storage'), { engine: engine() })).success).toBe(true);
    fs.writeFileSync(lockFile, 'unrecognized-lock-content');
    const managed = engine();
    expect((await runGcpProjectSetup(parameters('queue'), { engine: managed })).success).toBe(false);
    expect(managed.plan).not.toHaveBeenCalled();
  });
  it('composes bootstrap, storage, workers and CI without duplicating project-wide ownership', () => {
    const projectId = 'example-project';
    const deployServiceAccountEmail = `hypervibe-deploy@${projectId}.iam.gserviceaccount.com`;
    const runtimeServiceAccountEmail = `hypervibe-runtime@${projectId}.iam.gserviceaccount.com`;
    const base = { gcpProjectId: projectId, deployServiceAccountEmail, runtimeServiceAccountEmail,
      runtimeServiceAccountGrantRoles: [] };
    const composed = composeGcpProjectConfiguration({
      bootstrap: buildGcpBootstrapConfiguration({ projectId, displayName: 'Hypervibe', billingAccountName: 'billingAccounts/123456-ABCDEF-789012', deployServiceAccountEmail, runtimeServiceAccountEmail }),
      storage: buildGcpPreparationConfiguration({ ...base, enableApis: ['storage.googleapis.com'], grantRoles: ['roles/storage.admin'], runtimeGrantRoles: ['roles/storage.objectUser'] }),
      workers: buildGcpPreparationConfiguration({ ...base, enableApis: ['run.googleapis.com', 'workflows.googleapis.com', 'cloudscheduler.googleapis.com'],
        grantRoles: ['roles/workflows.admin'], runtimeGrantRoles: ['roles/run.developer'], runtimeSelfGrantRoles: ['roles/iam.serviceAccountTokenCreator'] }),
      ci: buildCiReleaseConfiguration({ projectId, projectNumber: '123456', repository: 'owner/repository', repositoryId: '345', releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }], runtimeServiceAccountEmail }),
    });
    expect(composed.resources).toHaveProperty('google_project.hypervibe');
    expect(composed.resources).toHaveProperty('google_storage_bucket.build_source');
    expect(composed.resources).toHaveProperty('google_service_account.ci_release');
    expect(Object.keys(composed.resources).filter((address) => address === 'google_project_service.iam_googleapis_com')).toHaveLength(1);
    const generated = composed.files['project-setup.tf.json'] as { resource: { google_project_service: Record<string, { project: string; depends_on: string[] }> } };
    expect(generated.resource.google_project_service.iam_googleapis_com).toMatchObject({ project: projectId, depends_on: ['google_project.hypervibe'] });
  });
  it('checks the browser receipt and disclosed connection scope before applying a bootstrap plan', async () => {
    const managed = engine();
    const connection = { scope: 'owner/repository', deploymentAccount: 'deploy@example-project.iam.gserviceaccount.com' };
    const params = { ...parameters('bootstrap'), bootstrapConnection: connection };
    const preview = await runGcpProjectSetup(params, { engine: managed });
    const id = preview.planId!;
    const directoryOfPlan = path.dirname(preview.htmlPath!);
    const intent = fs.readdirSync(directoryOfPlan).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file))!;
    const native = JSON.parse(fs.readFileSync(path.join(directoryOfPlan, intent), 'utf8'));
    const confirm = { ...params, authorization: { mode: 'browser_approval' as const, planId: id } };
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
    const digest = reviewDigest('setup', params.projectId, params.gcpProjectId, id, native);
    recordReviewApproval(directory, id, digest, digest, () => true);
    expect(await runGcpProjectSetup({ ...confirm, bootstrapConnection: { ...connection, scope: 'owner/other' } }, { engine: managed })).toMatchObject({ success: false });
    expect(managed.apply).not.toHaveBeenCalled();
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: true, planId: id });
    expect(readReviewHistory(directory).setups).toEqual([expect.objectContaining({ planId: id, status: 'applied', digest })]);
  });
  it('verifies late Cloud DNS enablement on the approved review without a second apply', async () => {
    const managed = engine();
    let enabled = false;
    const base = parameters('dns-api');
    const configuration = buildGcpPreparationConfiguration({ gcpProjectId: base.gcpProjectId, deployServiceAccountEmail: 'deploy@example.org',
      enableApis: ['dns.googleapis.com'], grantRoles: [], runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
    const params = { ...base, contribution: { id: 'dns-api', configuration }, authenticationScope: 'original',
      authorizationPolicy: 'browser_only' as const, observeApiEnabled: async () => enabled };
    const preview = await runGcpProjectSetup(params, { engine: managed });
    if (!preview.planId || !preview.htmlPath) throw new Error(preview.error);
    const planId = preview.planId;
    const plans = path.dirname(preview.htmlPath);
    const intent = fs.readdirSync(plans).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file));
    if (!intent) throw new Error('Missing setup preview');
    const saved = JSON.parse(fs.readFileSync(path.join(plans, intent), 'utf8'));
    const digest = reviewDigest('setup', params.projectId, params.gcpProjectId, planId, saved);
    const confirm = { ...params, authorization: { mode: 'browser_approval' as const, planId } };
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
    recordReviewApproval(directory, planId, digest, digest, () => true);
    expect(await runGcpProjectSetup({ ...confirm, authenticationScope: 'other' }, { engine: managed })).toMatchObject({ success: false });
    expect(managed.apply).not.toHaveBeenCalled();
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
    expect(readReviewHistory(directory).setups).toMatchObject([{ planId, status: 'failed', digest }]);
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
    enabled = true;
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: true, planId });
    expect(readReviewHistory(directory).setups).toMatchObject([{ planId, status: 'applied', digest }]);
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });

  it('binds temporary policy access to one verified deployment account, expiry and browser decision', async () => {
    const base = parameters('access');
    const project = base.gcpProjectId;
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const previous = { 'prepare-https-frontend': { files: { 'project-setup.tf.json': { resource: {
      google_project_iam_member: { frontend: { project, role: 'roles/compute.loadBalancerAdmin',
        member: 'serviceAccount:hypervibe-deploy@example-project.iam.gserviceaccount.com', depends_on: [] } },
    } } }, resources: { 'google_project_iam_member.frontend': { actionId: 'project-setup:google_project_iam_member:frontend',
      kind: 'project', name: 'serviceAccount:hypervibe-deploy@example-project.iam.gserviceaccount.com roles/compute.loadBalancerAdmin' } } } };
    const location = engineStatePaths({ provider: 'gcp', projectId: base.projectId, environmentId: project, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(location);
    fs.writeFileSync(path.join(location.root, 'setup-manifest.json'), JSON.stringify({ contributions: previous }));
    const access = armorAccess(project, expiresAt);
    const verify = vi.fn(async () => {});
    const fake = engine();
    const params: GcpProjectSetupParams = { ...base, contribution: access, authenticationScope: 'operator-and-deployment',
      authorizationPolicy: 'browser_only', armorReview: { expiresAt, verify }, allowReplaceAddresses: [armorGrantAddress] };
    const run = (overrides: Partial<GcpProjectSetupParams> = {}) => runGcpProjectSetup({ ...params, ...overrides }, {
      engine: { ...fake, plan: input => fake.plan({ ...input, configuration: access.configuration }) },
    });
    expect((await run({ armorReview: undefined })).success).toBe(false);
    expect((await run({ authorizationPolicy: 'any_confirmed' })).success).toBe(false);
    expect((await run({ extraContributions: [base.contribution] })).success).toBe(false);
    const changed = structuredClone(access);
    const doc = changed.configuration.files['project-setup.tf.json'] as {
      resource: { google_project_iam_member: { armor_preview: { condition?: unknown } } };
    };
    delete doc.resource.google_project_iam_member.armor_preview.condition;
    expect((await run({ contribution: changed })).success).toBe(false);
    expect(fake.plan).not.toHaveBeenCalled();
    expect((await runGcpProjectSetup(params, { engine: fake })).success).toBe(false);
    const preview = await run();
    if (!preview.planId || !preview.htmlPath) throw new Error(preview.error);
    const { planId } = preview;
    const html = fs.readFileSync(preview.htmlPath, 'utf8');
    expect(html).toContain(expiresAt);
    expect(html).toContain('hypervibe-deploy@example-project.iam.gserviceaccount.com');
    const plans = path.dirname(preview.htmlPath);
    const intent = fs.readdirSync(plans).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file))!;
    const saved = JSON.parse(fs.readFileSync(path.join(plans, intent), 'utf8'));
    expect(saved.manifest.contributions['prepare-https-frontend']).toEqual(previous['prepare-https-frontend']);
    const digest = reviewDigest('setup', base.projectId, project, planId, saved);
    const authorization = { mode: 'browser_approval' as const, planId };
    expect((await run({ authorization })).success).toBe(false);
    recordReviewApproval(directory, planId, digest, digest, () => true);
    expect((await run({ authorization: { mode: 'explicit_confirm', planId } })).success).toBe(false);
    expect((await run({ authorization, authenticationScope: 'different-account' })).success).toBe(false);
    const later = new Date(Date.parse(expiresAt) + 1).toISOString();
    expect((await run({ authorization, contribution: armorAccess(project, later), armorReview: { expiresAt: later, verify } })).success).toBe(false);
    expect(fake.apply).not.toHaveBeenCalled();
    verify.mockClear();
    const result = await run({ authorization });
    expect(result.success, result.error).toBe(true);
    expect(verify.mock.calls).toEqual([[undefined, false], [undefined, true]]);
    expect(fake.apply.mock.calls[0][0].approvedAddresses.sort()).toEqual(Object.keys(access.configuration.resources).sort());
    expect((await run({ authorization })).success).toBe(false);
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('binds the record grant to the original zone even when the name of a replacement matches', async () => {
    const base = parameters('access');
    const domain = 'example.org';
    const zone = publicZone(base.gcpProjectId, domain);
    const role = zoneRecordAccess(base.gcpProjectId, domain);
    const paths = engineStatePaths({ provider: 'gcp', projectId: base.projectId, environmentId: base.gcpProjectId, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { [zone.id]: zone.configuration } }));
    const provider = { mode: 'managed', provider_name: 'registry.opentofu.org/hashicorp/google' };
    const nativeId = '9007199254740993';
    let live = nativeId;
    const fake = engine();
    const managed: GcpProjectSetupDependencies['engine'] = {
      ...fake,
      plan: input => fake.plan({ ...input, configuration: role.configuration }),
      async inspectState(input) {
        const resources = [
          { ...provider, address: 'google_project.hypervibe', type: 'google_project', values: { project_id: base.gcpProjectId, number: '123' } },
          { ...provider, address: zone.address, type: 'google_dns_managed_zone', name: zone.resource.name, values: {
            ...zone.resource, id: 'projects/example-project/managedZones/' + zone.resource.name, managed_zone_id: nativeId,
          } },
        ];
        return { ok: true, present: true, value: input.project({ values: { root_module: { resources } } }) };
      },
    };
    const run = (authorization = base.authorization) => runGcpProjectSetup({ ...base, contribution: role, authorization,
      authenticationScope: 'bound', authorizationPolicy: 'browser_only', dnsRecordAccess: { domain, nativeId, projectNumber: '123',
        observe: async () => ({ status: 'found', providerNativeId: live, zoneId: zone.resource.name }) } }, { engine: managed });
    const preview = await run();
    if (!preview.planId || !preview.htmlPath) throw new Error(preview.error);
    const planId = preview.planId;
    const plans = path.dirname(preview.htmlPath);
    const intent = fs.readdirSync(plans).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file))!;
    const saved = JSON.parse(fs.readFileSync(path.join(plans, intent), 'utf8'));
    const digest = reviewDigest('setup', base.projectId, base.gcpProjectId, planId, saved);
    const confirm = { mode: 'browser_approval' as const, planId };
    expect((await run(confirm)).success).toBe(false);
    recordReviewApproval(directory, planId, digest, digest, () => true);
    live = '9007199254740992';
    expect((await run(confirm)).success).toBe(false);
    expect(fake.apply).not.toHaveBeenCalled();
    live = nativeId;
    expect(await run(confirm)).toMatchObject({ success: true });
    expect(fake.apply.mock.calls[0][0].approvedAddresses.sort()).toEqual(Object.keys(role.configuration.resources).sort());
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('requires a fresh zone review after failure and verifies the exact provider ID without repeating a create', async () => {
    const base = parameters('zone');
    // Frozen API-only setup from before zone support. Enabling the API conveys no authority to create a zone.
    const paths = engineStatePaths({ provider: 'gcp', projectId: base.projectId, environmentId: base.gcpProjectId, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    const api = {
      files: { 'provider.tf.json': { provider: { google: [{ project: 'example-project' }], 'google-beta': [{ project: 'example-project' }] } },
        'project-setup.tf.json': { resource: { google_project_service: { dns_googleapis_com: {
          project: 'example-project', service: 'dns.googleapis.com', disable_on_destroy: false,
        } } } } },
      resources: { 'google_project_service.dns_googleapis_com': {
        actionId: 'project-setup:google_project_service:dns_googleapis_com', kind: 'project', name: 'Enable dns.googleapis.com',
      } },
    };
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { 'dns-api': api } }));
    const domain = 'example.org';
    const { id, resource, address, configuration } = publicZone(base.gcpProjectId, domain);
    const provider = { mode: 'managed', provider_name: 'registry.opentofu.org/hashicorp/google' };
    const root = { ...provider, address: 'google_project.hypervibe', type: 'google_project', values: { project_id: base.gcpProjectId, number: '123' } };
    const row = { ...provider, address, type: 'google_dns_managed_zone', name: resource.name };
    const create = { ...row, change: { before: null, after: resource, actions: ['create'] } };
    const native = { resource_changes: [create] };
    const fake = engine();
    let live: string | undefined;
    let savedId: string | undefined;
    const managed: GcpProjectSetupDependencies['engine'] = {
      async plan(input) {
        const plan = await fake.plan(input);
        for (const change of [{ actions: ['delete', 'create'] }, { importing: { id: 'other' } }, { after: { ...resource, project: 'other' } }]) {
          expect(input.verifyPlannedChanges?.({ resource_changes: [{ ...create, change: { ...create.change, ...change } }] })).toBe(false);
        }
        expect(input.verifyPlannedChanges?.(native)).toBe(true);
        return { ...plan, ...translateEnginePlan({ provider: 'gcp', configuration: input.configuration,
          parsed: parseEnginePlan(JSON.stringify(native)), segment: plan.segment }) };
      },
      async inspectState(input) {
        const values = { ...resource, id: 'projects/example-project/managedZones/' + resource.name, managed_zone_id: 'raw-id' };
        const resources = [root, ...(savedId ? [{ ...row, values }] : [])];
        const json = JSON.stringify({ values: { root_module: { resources } } }).replace('"raw-id"', savedId ?? '0');
        return { ok: true, present: true, value: input.project(JSON.parse(json, input.exactIntegerField ? exactIntegerField(input.exactIntegerField) : undefined)) };
      },
      async apply(input) {
        expect(input.verifySavedPlan?.({ resource_changes: [create, create] })).toBe(false);
        expect(input.verifySavedPlan?.(native)).toBe(true);
        if (fake.apply.mock.calls.length) savedId = live = '9007199254740993';
        return fake.apply(input);
      },
    };
    const params: GcpProjectSetupParams = { ...base, contribution: { id, configuration }, authenticationScope: 'bound',
      authorizationPolicy: 'browser_only', publicZoneReview: { domain, projectNumber: '123', observe: async () => live ?
        { status: 'found', providerNativeId: live, zoneId: resource.name } : { status: 'absent' } } };
    const run = (authorization = params.authorization) => runGcpProjectSetup({ ...params, authorization }, { engine: managed });
    for (const success of [false, true]) {
      const preview = await run();
      if (!preview.planId || !preview.htmlPath) throw new Error(preview.error);
      const planId = preview.planId;
      const plans = path.dirname(preview.htmlPath);
      const intent = fs.readdirSync(plans).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file));
      if (!intent) throw new Error('Missing zone preview');
      const saved = JSON.parse(fs.readFileSync(path.join(plans, intent), 'utf8'));
      const digest = reviewDigest('setup', params.projectId, params.gcpProjectId, planId, saved);
      const confirm = { mode: 'browser_approval' as const, planId };
      expect((await run(confirm)).success).toBe(false);
      recordReviewApproval(directory, planId, digest, digest, () => true);
      expect((await run({ mode: 'explicit_confirm', planId })).success).toBe(false);
      live = '123456';
      expect((await run(confirm)).success).toBe(false);
      live = undefined;
      expect((await run(confirm)).success).toBe(success);
      expect((await run(confirm)).success).toBe(success);
      expect(fake.apply).toHaveBeenCalledTimes(success ? 2 : 1);
    }
    expect(await run()).toMatchObject({ success: true, actions: [] });
    expect(getGcpProjectSetupContribution(base.projectId, base.gcpProjectId, 'dns-api', directory)).toEqual(api);
    live = '9007199254740992';
    expect((await run()).success).toBe(false);
    expect(fake.plan).toHaveBeenCalledTimes(2);
  });

  it('finishes an interrupted reCAPTCHA review from Google readback without another apply', async () => {
    const managed = engine();
    let enabled = false;
    const service = 'recaptchaenterprise.googleapis.com';
    const name = 'recaptchaenterprise_googleapis_com';
    managed.apply.mockImplementationOnce(async ({ approvedAddresses }) => {
      enabled = true;
      return { outcomes: { [approvedAddresses[0]!]: 'succeeded' }, diagnostics: [] };
    });
    const params = {
      ...parameters('recaptcha-api'),
      contribution: { id: 'recaptcha-api', configuration: {
        files: { 'recaptcha-api.tf.json': { resource: { google_project_service: {
          [name]: { project: 'example-project', service, disable_on_destroy: false },
        } } } },
        resources: { ['google_project_service.' + name]: { actionId: 'enable-recaptcha', kind: 'project' as const, name: 'Enable reCAPTCHA' } },
      } },
    };
    const paths = engineStatePaths({ provider: 'google-recaptcha', projectId: params.projectId,
      environmentId: params.gcpProjectId, partition: 'project-shared' }, directory);
    ensureEngineStateDirectories(paths);
    fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { 'recaptcha-api': params.contribution.configuration } }));
    const plan = await runGcpProjectSetup(params, { engine: managed });
    expect(plan.success).toBe(true);
    const id = plan.planId!;
    const plans = path.dirname(plan.htmlPath!);
    const intent = fs.readdirSync(plans).find(file => /^setup-[a-f0-9]{64}\.json$/.test(file))!;
    const saved = JSON.parse(fs.readFileSync(path.join(plans, intent), 'utf8'));
    const digest = reviewDigest('setup', params.projectId, params.gcpProjectId, id, saved);
    recordReviewApproval(directory, id, digest, digest, () => true);
    const confirm = { ...params, authorization: { mode: 'browser_approval' as const, planId: id },
      observeApiEnabled: async () => enabled };

    const write = reviewJournal.recordSetupReviewExecution;
    const interrupted = vi.spyOn(reviewJournal, 'recordSetupReviewExecution').mockImplementation((...args) => {
      if (args[5] !== 'running') throw new Error('Test interruption before saving the result');
      write(...args);
    });
    try {
      expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
      expect(readReviewHistory(directory).setups).toEqual([expect.objectContaining({ planId: id, status: 'running', digest })]);
    } finally { interrupted.mockRestore(); }

    expect(enabled).toBe(true);
    expect(await runGcpProjectSetup({ ...confirm, authorization: { mode: 'browser_approval', planId: 'setup-incorrect' } }, { engine: managed })).toMatchObject({ success: false });
    enabled = false;
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: false });
    expect(managed.apply).toHaveBeenCalledTimes(1);
    enabled = true;
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: true, planId: id });
    const history = readReviewHistory(directory).setups;
    expect(history).toEqual([expect.objectContaining({ planId: id, status: 'applied', digest })]);
    expect(await runGcpProjectSetup(confirm, { engine: managed })).toMatchObject({ success: true, planId: id });
    expect(readReviewHistory(directory).setups).toEqual(history);
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });
  it('confirms the saved artifact without planning again and consumes its approval', async () => {
    const managed = engine();
    const params = parameters('storage');
    const preview = await runGcpProjectSetup(params, { engine: managed });
    expect(preview, preview.error).toMatchObject({ success: true, htmlPath: expect.stringMatching(/setup-.*\.html$/) });
    const reportPath = preview.htmlPath!;
    const html = fs.readFileSync(reportPath, 'utf8');
    expect(html).toContain('access:storage');
    expect(html).not.toContain('GOOGLE_OAUTH_ACCESS_TOKEN');
    const confirmed = await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    expect(confirmed).toMatchObject({ success: true, planId: preview.planId, htmlPath: reportPath });
    expect(fs.readFileSync(reportPath, 'utf8')).toBe(html);
    expect(managed.plan).toHaveBeenCalledTimes(1);
    expect(managed.apply).toHaveBeenCalledWith(expect.objectContaining({ planId: preview.planId, approvedAddresses: ['google_project_iam_member.storage'] }));
    expect((await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed })).success).toBe(false);
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });
  it('rejects confirmation with changed scope before planning or applying', async () => {
    const managed = engine();
    const params = parameters('storage');
    await runGcpProjectSetup(params, { engine: managed });
    const result = await runGcpProjectSetup({ ...params, gcpProjectId: 'other-project', authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    expect(result.success).toBe(false);
    expect(managed.plan).toHaveBeenCalledTimes(1);
    expect(managed.apply).not.toHaveBeenCalled();
  });
  it('opens the exact report after supersession and consumption without another plan or approval', async () => {
    const managed = engine();
    const params = parameters('storage');
    const first = await runGcpProjectSetup(params, { engine: managed });
    const second = await runGcpProjectSetup(params, { engine: managed });
    expect(first.planId).not.toBe(second.planId);
    expect((await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed })).planId).toBe(second.planId);
    for (const preview of [first, second]) {
      fs.writeFileSync(preview.htmlPath!, 'damaged');
      const reopened = findSavedSetupReport(params.projectId, params.gcpProjectId, preview.planId!, 'renamed project', directory);
      expect(reopened?.htmlPath).toBe(preview.htmlPath);
      expect(fs.readFileSync(reopened!.htmlPath, 'utf8')).toContain(preview.planId);
    }
    expect(findSavedSetupReport('other', params.gcpProjectId, first.planId!, undefined, directory)).toBeUndefined();
    expect(findSavedSetupReport(params.projectId, 'other-project', first.planId!, undefined, directory)).toBeUndefined();
    expect(findSavedSetupReport(params.projectId, params.gcpProjectId, '../' + first.planId, undefined, directory)).toBeUndefined();
    expect((await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed })).success).toBe(false);
    expect(managed.plan).toHaveBeenCalledTimes(2);
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });
  it('keeps an unviewed pre-upgrade plan when the next preview supersedes its intent', async () => {
    const params = parameters('storage');
    const managed = engine();
    const first = await runGcpProjectSetup(params, { engine: managed });
    const plans = path.dirname(first.htmlPath!);
    const file = path.join(plans, fs.readdirSync(plans).find(name => /^setup-[0-9a-f]{64}\.json$/.test(name))!);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { intent, planId, baseline, planned, manifest, configuration } = saved;
    fs.writeFileSync(file, JSON.stringify({ planId, intent, baseline, planned, manifest, configuration }));
    fs.unlinkSync(first.htmlPath!);
    fs.unlinkSync(path.join(plans, `${planId}.report.json`));

    const next = await runGcpProjectSetup(params, { engine: managed });
    expect(next.success, next.error).toBe(true);
    expect(next.planId).not.toBe(planId);
    const prior = findSavedSetupReport(params.projectId, params.gcpProjectId, planId, undefined, directory);
    expect(prior?.htmlPath).toBe(first.htmlPath);
    expect(fs.readFileSync(prior!.htmlPath, 'utf8')).toContain(planId);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).planId).toBe(next.planId);
    expect(managed.plan).toHaveBeenCalledTimes(2);
    expect(managed.apply).not.toHaveBeenCalled();
  });
  it('reconstructs a legacy setup report using only saved actions, actual dependencies and the selected billing account', async () => {
    const params = parameters('bootstrap');
    const projectId = params.gcpProjectId;
    params.contribution.configuration = buildGcpBootstrapConfiguration({ projectId, displayName: 'Hypervibe', billingAccountName: 'billingAccounts/123456-ABCDEF-789012',
      deployServiceAccountEmail: 'deploy@example-project.iam.gserviceaccount.com', runtimeServiceAccountEmail: 'runtime@example-project.iam.gserviceaccount.com' });
    const preview = await runGcpProjectSetup(params, { engine: engine() });
    const plans = path.dirname(preview.htmlPath!);
    const file = path.join(plans, fs.readdirSync(plans).find(name => /^setup-[0-9a-f]{64}\.json$/.test(name))!);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const privateValue = 'sensitive-fixture-marker';
    saved.configuration.files['decoy.tf.json'] = { resource: { google_project: { other: { billing_account: 'FFFFFF-000000-000000' } } }, privateKey: privateValue };
    const action = saved.planned.actions.find((entry: { id: string }) => entry.id === 'project-setup:google_storage_bucket_iam_member:build_source');
    action.metadata.extra = privateValue;
    action.diff = [{ field: 'role', from: privateValue, to: privateValue }];
    delete saved.createdAt;
    fs.writeFileSync(file, JSON.stringify(saved));
    fs.unlinkSync(preview.htmlPath!);
    const snapshot = path.join(plans, `${preview.planId}.report.json`);
    fs.unlinkSync(snapshot);
    const opened = findSavedSetupReport(params.projectId, projectId, preview.planId!, 'The project', directory);
    const html = fs.readFileSync(opened!.htmlPath, 'utf8');
    expect(html).toContain('The project');
    expect(html).toContain('123456-ABCDEF-789012');
    expect(html).not.toContain('FFFFFF-000000-000000');
    const archived = fs.readFileSync(snapshot, 'utf8');
    expect(html).not.toContain(privateValue);
    expect(archived).not.toContain(privateValue);
    const { report } = JSON.parse(archived);
    expect(report.approval).toBe('whole-plan');
    const reportActions = report.actions as Array<{ id: string; dependsOn: string[] }>;
    const grant = reportActions.find(entry => entry.id === action.id);
    expect(grant?.dependsOn.sort()).toEqual(['project-setup:google_service_account.deploy', 'project-setup:google_service_account.runtime',
      'project-setup:google_storage_bucket:build_source'].sort());
    expect(reportActions.map(entry => entry.id)).toEqual(saved.planned.actions.map((entry: { id: string }) => entry.id));
  });
  it('stops before apply when report output is unsafe, preserving the reviewed plan for retry', async () => {
    const managed = engine();
    const params = parameters('storage');
    const preview = await runGcpProjectSetup(params, { engine: managed });
    const unrelated = path.join(directory, 'other-report');
    fs.writeFileSync(unrelated, 'original');
    fs.unlinkSync(preview.htmlPath!);
    fs.symlinkSync(unrelated, preview.htmlPath!);
    expect((await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed })).success).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('original');
    expect(managed.apply).not.toHaveBeenCalled();
    fs.unlinkSync(preview.htmlPath!);
    const retried = await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    expect(retried).toMatchObject({ success: true, planId: preview.planId });
    expect(managed.plan).toHaveBeenCalledTimes(1);
  });
  it('retains the prior approval when publishing a new preview fails', async () => {
    const params = parameters('storage');
    const managed = engine();
    const first = await runGcpProjectSetup(params, { engine: managed });
    const plans = path.dirname(first.htmlPath!);
    const plan = managed.plan.getMockImplementation()!;
    managed.plan.mockImplementationOnce(async input => {
      fs.mkdirSync(path.join(plans, `${input.planId}.html`));
      return plan(input);
    });
    expect((await runGcpProjectSetup(params, { engine: managed })).success).toBe(false);
    const confirmed = await runGcpProjectSetup({ ...params, authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    expect(confirmed).toMatchObject({ success: true, planId: first.planId });
    expect(managed.apply).toHaveBeenCalledOnce();
  });
  it('rejects historical lookup through an intervening symlink before opening another project', async () => {
    const params = parameters('storage');
    const preview = await runGcpProjectSetup(params, { engine: engine() });
    const parent = path.join(directory, 'engine', 'gcp');
    fs.symlinkSync(path.join(parent, params.projectId), path.join(parent, 'alternate-owner'));
    expect(() => findSavedSetupReport('alternate-owner', params.gcpProjectId, preview.planId!, undefined, directory)).toThrow(/directory/);
  });
  it('preserves previous add-ons and blocks unrelated drift in their resources', async () => {
    const managed = engine();
    const storage = parameters('storage');
    const grant = storage.contribution.configuration.resources['google_project_iam_member.storage'];
    if (!grant) throw new Error('Missing grant');
    grant.name = 'user:private@example.org roles/storage.admin';
    await runGcpProjectSetup(storage, { engine: managed });
    await runGcpProjectSetup({ ...storage, authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    const result = await runGcpProjectSetup(parameters('queue'), { engine: managed });
    expect(result.success).toBe(false);
    expect(result.error).toContain('create google_project_iam_member.storage');
    expect(result.error).toContain('roles/storage.admin');
    expect(result.error).not.toContain('private@example.org');
    expect(result.error).toContain('belongs to a different setup');
    expect(result.planId).toBeUndefined();
    expect(managed.plan.mock.lastCall?.[0].configuration.resources).toHaveProperty('google_project_iam_member.storage');
    expect(managed.plan.mock.lastCall?.[0].configuration.resources).toHaveProperty('google_project_iam_member.queue');
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });
  it.each(['delete', 'create'])('identifies the blocked project update grouped with a grant %s', async grantAction => {
    const managed = engine();
    const plan = managed.plan.getMockImplementation();
    if (!plan) throw new Error('Missing plan fixture');
    managed.plan.mockImplementation(async input => {
      const result = await plan(input);
      const parsed = parseEnginePlan(JSON.stringify({ resource_changes: [
        { address: 'google_project_iam_member.monitoring', type: 'google_project_iam_member', change: { actions: [grantAction] } },
        { address: 'google_project.hypervibe', type: 'google_project', change: { actions: ['update'],
          before: { billing_account: 'previous payer', labels: { private: 'old' } },
          after: { billing_account: 'new payer', labels: { private: 'new' } } } },
      ] }));
      const configuration: EngineConfiguration = { files: {}, resources: {
        ...input.configuration.resources,
        'google_project.hypervibe': { actionId: 'access:monitoring', kind: 'project', name: 'private' },
      } };
      return { ...result, ...translateEnginePlan({ provider: 'gcp', configuration, parsed, segment: result.segment }) };
    });
    const result = await runGcpProjectSetup(parameters('monitoring'), { engine: managed });
    expect(result.success).toBe(false);
    expect(result.error).toContain('update google_project.hypervibe');
    expect(result.error).toContain('billing_account');
    expect(result.error).not.toMatch(/private|payer|iam_member/);
    expect(managed.apply).not.toHaveBeenCalled();
  });
  it.each([
    ['replace', 'replacement'],
    ['destroy', 'removal'],
    ['import', 'adoption'],
    ['create', 'already exists'],
  ] as const)('explains why an in-scope %s is blocked', async (operation, why) => {
    const managed = engine();
    const plan = managed.plan.getMockImplementation();
    if (!plan) throw new Error('Missing plan fixture');
    managed.plan.mockImplementation(async input => {
      const result = await plan(input);
      return { ...result, actions: result.actions.map(action => ({ ...action,
        type: operation === 'import' ? 'update' as const : operation,
        metadata: { ...action.metadata, engineAdopt: operation === 'import' } })) };
    });
    const params = parameters('monitoring');
    if (operation === 'create') params.existingResourceAddresses = ['google_project_iam_member.monitoring'];
    const preview = await runGcpProjectSetup(params, { engine: managed });
    expect(preview.success).toBe(false);
    expect(preview.error).toContain(operation + ' google_project_iam_member.monitoring');
    expect(preview.error).toContain(why);
    expect(managed.apply).not.toHaveBeenCalled();
  });
  it('blocks a confirmation after another contribution changes shared state', async () => {
    const managed = engine();
    const first = parameters('storage');
    const second = parameters('queue');
    await runGcpProjectSetup(first, { engine: managed });
    await runGcpProjectSetup(second, { engine: managed });
    await runGcpProjectSetup({ ...second, authorization: { mode: 'explicit_confirm' } }, { engine: managed });
    expect((await runGcpProjectSetup({ ...first, authorization: { mode: 'explicit_confirm' } }, { engine: managed })).success).toBe(false);
    expect(managed.apply).toHaveBeenCalledTimes(1);
  });
});
