import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenTofuEngine, EnginePlanResult } from '../../../../engine/opentofu/engine.js';
import { setupDataDigest } from '../../../../storage/review-authorization.js';
import { configurationDigest, engineStatePaths, fileDigest } from '../../../../engine/opentofu/workspace.js';
import { configuredBootstrapProject } from '../project-state-recovery.js';
import { buildGcpBootstrapConfiguration, executeGcpProjectSetup, gcpSetupBackend, type GcpProjectSetupParams } from '../gcp-setup.backend.js';

import { composeGcpProjectConfiguration } from '../project-setup-executor.js';

const address = 'google_project.hypervibe';
const projectId = 'fixture-project';
const projectNumber = '112233445566';
const blocked = 'Resource instance google_project.hypervibe has prevent_destroy set, but the\nplan calls for it to be destroyed.';
let dataDir: string;
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-project-recovery-')); });
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

function bootstrap(billingAccount: string, displayName = 'Hypervibe') {
  return buildGcpBootstrapConfiguration({ projectId, displayName, billingAccountName: 'billingAccounts/' + billingAccount,
    deployServiceAccountEmail: `deploy@${projectId}.iam.gserviceaccount.com`, runtimeServiceAccountEmail: `runtime@${projectId}.iam.gserviceaccount.com` });
}

async function partialApply(generation: 'current' | 'november' = 'current') {
  const state = { provider: 'gcp', projectId: 'local-fixture', environmentId: projectId, partition: 'project-shared' } as const;
  const paths = engineStatePaths(state, dataDir);
  const config = bootstrap('ABC123-456789-DEF012');
  if (generation === 'november') {
    const project = configuredBootstrapProject(config);
    delete project.labels;
    delete (project.lifecycle as Record<string, unknown>).ignore_changes;
  }
  // Output digests from the actual November 19 and December 2 generators.
  expect(setupDataDigest(config)).toBe(generation === 'november' ? '9aeeb58e10864d2cdf11ee01fd0ca1fc9815690b67862632768df1cba6f600af'
    : '0f364d9ff0ae5bebfa8dc88bfe22be8b7fc8c40f866853f6c0381822a0cdaa26');
  const params: GcpProjectSetupParams = { projectId: state.projectId, gcpProjectId: projectId, dataDir,
    auth: { env: {}, redact: [] }, authorization: { mode: 'preview' }, contribution: { id: 'bootstrap', configuration: config } };
  let applied = false;
  let tainted = true;
  const resource = { address, mode: 'managed', type: 'google_project', name: 'hypervibe', provider_name: 'registry.opentofu.org/hashicorp/google',
    values: { id: `projects/${projectId}`, project_id: projectId, number: null as string | null, deletion_policy: 'PREVENT', billing_account: '' } };
  const resources: object[] = [];
  const snapshot = () => ({ format_version: '1.0', values: { root_module: { resources: [{ ...resource, ...(tainted ? { tainted: true } : {}) }, ...resources] } } });
  let nextAction: 'create' | 'update' | 'replace' | 'noop' = 'update';
  const projectValues = { ...resource.values, number: projectNumber };
  const rawChange = { actions: ['update'], before: { ...projectValues },
    after: { ...projectValues, billing_account: 'ABC123-456789-DEF012' }, after_unknown: {} as Record<string, boolean> };
  const plan = vi.fn<OpenTofuEngine['plan']>(async ({ configuration, planId, verifyPlannedChanges }) => {
    if (applied && tainted) return { ok: false, stage: 'plan', error: blocked };
    const change = applied ? { ...rawChange, actions: [nextAction === 'noop' ? 'no-op' : nextAction] } : { actions: ['create'], before: null, after: {} };
    const shown = { format_version: '1.2', resource_changes: [{ address, mode: 'managed', type: 'google_project', name: 'hypervibe', provider_name: resource.provider_name, change }] };
    if (verifyPlannedChanges && !verifyPlannedChanges(shown)) return { ok: false, stage: 'plan review', error: 'The saved engine plan does not match the reviewed change.' };
    const planFile = path.join(paths.plans, planId + '.tfplan');
    fs.writeFileSync(planFile, planId);
    fs.writeFileSync(path.join(paths.plans, planId + '.config.json'), JSON.stringify(configuration));
    const id = 'opentofu:' + planId;
    const segment = { id, engine: 'opentofu' as const, configurationDigest: configurationDigest(configuration), planDigest: fileDigest(planFile), engineVersion: '1.13.9', providerVersions: {} };
    const result: EnginePlanResult = { ok: true, segmentId: id, segment, blockers: [], unmanagedDeletes: [], planFile, actions: [
      { id: 'project-setup:' + address, verified: true, type: applied ? nextAction : 'create', reason: 'Project', resource: { kind: 'project', provider: 'gcp', name: 'Google project' },
        metadata: { engineSegment: { ...segment, addresses: [address] } }, ...(applied ? { diff: [{ field: 'google_project.billing_account' }] } : {}) },
    ] };
    return result;
  });
  const apply = vi.fn(async () => {
    if (applied) return { outcomes: { [address]: 'succeeded' as const }, diagnostics: [] };
    applied = true;
    fs.writeFileSync(paths.statePath, 'synthetic-encrypted-state');
    return { outcomes: { [address]: 'failed' as const }, diagnostics: ['Cloud billing quota exceeded'] };
  });
  const engine = { plan, apply,
    inspectState: async <T>({ project }: { project: (document: unknown) => T }) => ({ ok: true as const, present: true as const, value: project(snapshot()) }),
    recoverTaintedResource: vi.fn(async (input: { stateDigest: string; verifyResource: (document: unknown, expected: boolean) => boolean }) => {
      expect(input.stateDigest).toBe(fileDigest(paths.statePath));
      expect(input.verifyResource(snapshot(), true)).toBe(true);
      tainted = false;
      fs.appendFileSync(paths.statePath, '-recovered');
      expect(input.verifyResource(snapshot(), false)).toBe(true);
      return { ok: true as const };
    }),
  };
  const run = (overrides: Partial<GcpProjectSetupParams> = {}) => executeGcpProjectSetup(gcpSetupBackend, { ...params, ...overrides }, { engine });
  const previous = await run();
  expect(previous.success).toBe(true);
  expect((await run({ authorization: { mode: 'explicit_confirm' } })).success).toBe(false);
  const observedUnlinkedProject = { projectId, projectNumber, scope: 'fixture/scope' };
  return { previous, engine, resource, resources, paths, observedUnlinkedProject, rawChange,
    preview: (overrides: Partial<GcpProjectSetupParams> = {}) => run({ observedUnlinkedProject, ...overrides }),
    setNextAction: (action: typeof nextAction) => { nextAction = action; } };
}

describe('recovery after a protected Google project was created before billing was linked', () => {
  it.each(['current', 'november'] as const)('reviews a different payer for the same %s unbilled project and applies only its new billing plan', async generation => {
    const f = await partialApply(generation);
    const payer = '222222-333333-444444';
    const contribution = { id: 'bootstrap', configuration: bootstrap(payer) };
    const first = (await f.preview()).projectRecovery!;
    const replacement = (await f.preview({ contribution })).projectRecovery;
    expect(replacement).toMatchObject({ projectId, projectNumber, previousPlanId: f.previous.planId });
    expect(replacement!.token).not.toBe(first.token);
    expect((await f.preview({ contribution, recoverProjectState: first.token })).success).toBe(false);
    expect((await f.preview({ contribution: { ...contribution, configuration: bootstrap(payer, 'Unrelated change') } })).projectRecovery).toBeUndefined();
    const abandonedProject = bootstrap(payer);
    delete abandonedProject.resources[address];
    expect((await f.preview({ contribution: { ...contribution, configuration: abandonedProject } })).projectRecovery).toBeUndefined();
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
    f.rawChange.after.billing_account = payer;
    const plan = await f.preview({ contribution, recoverProjectState: replacement!.token });
    expect(plan).toMatchObject({ success: true, requiresPlanId: true, actions: [{ type: 'update', billable: true }] });
    const approved = configuredBootstrapProject(f.engine.plan.mock.lastCall![0].configuration);
    expect(approved).toEqual({ ...configuredBootstrapProject(f.engine.plan.mock.calls[0]![0].configuration), billing_account: payer });
    expect((await f.preview({ contribution, authorization: { mode: 'explicit_confirm', planId: f.previous.planId } })).success).toBe(false);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: plan.planId } })).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
    expect((await f.preview({ contribution, authorization: { mode: 'explicit_confirm', planId: plan.planId } })).success).toBe(true);
  });

  it.each(['current', 'november'] as const)('can choose a new payer after retrying the rejected one on a %s project', async generation => {
    const f = await partialApply(generation);
    const { token } = (await f.preview()).projectRecovery!;
    const retry = await f.preview({ recoverProjectState: token });
    expect(retry.success).toBe(true);
    f.engine.apply.mockResolvedValueOnce({ outcomes: { [address]: 'failed' }, diagnostics: ['Billing account refused'] });
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: retry.planId } })).success).toBe(false);
    // Early installations kept the recovery identity only in the saved preview.
    if (generation === 'november') fs.unlinkSync(path.join(f.paths.root, 'bootstrap-billing-recovery.json'));

    const payer = '222222-333333-444444';
    const contribution = { id: 'bootstrap', configuration: bootstrap(payer) };
    f.rawChange.after.billing_account = payer;
    const linked = { ...f.observedUnlinkedProject, billingAccountName: 'billingAccounts/' + payer };
    for (const override of [
      { observedUnlinkedProject: undefined }, { observedUnlinkedProject: undefined, observedLinkedProject: linked },
      { observedUnlinkedProject: { ...f.observedUnlinkedProject, projectNumber: '999' } },
      { contribution: { ...contribution, configuration: bootstrap(payer, 'Another project name') } },
      { recoverProjectState: token }, { authorization: { mode: 'explicit_confirm' as const, planId: retry.planId } },
    ]) {
      expect((await f.preview({ contribution, ...override })).success).toBe(false);
    }
    const next = await f.preview({ contribution });
    expect(next).toMatchObject({ success: true, requiresPlanId: true, actions: [{ type: 'update', billable: true }] });
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: retry.planId } })).success).toBe(false);
    expect((await f.preview({ contribution, authorization: { mode: 'explicit_confirm', planId: retry.planId } })).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(2);
    expect(f.engine.recoverTaintedResource).toHaveBeenCalledTimes(1);
    expect((await f.preview({ contribution, authorization: { mode: 'explicit_confirm', planId: next.planId } })).success).toBe(true);

    // A later ordinary setup must not rediscover the superseded payer.
    f.rawChange.before.billing_account = payer;
    f.setNextAction('noop');
    expect((await f.preview({ contribution, observedUnlinkedProject: undefined, observedLinkedProject: linked })).success).toBe(true);
  });

  it.each([
    'observer_0123456789abcdef', 'prepare-https-frontend', 'prepare-recaptcha-assessments', 'prepare-base-us-central1',
    'prepare-workers', 'prepare-secret-scope', 'ci-release', 'runtime-env1', 'bucket-backup-access-0123456789abcdef0123',
    'transfer-isolation-0123456789abcdef0123',
  ])('preserves the live payer and name for %s without changing the saved bootstrap configuration', (purpose) => {
    const original = bootstrap('222222-333333-444444');
    const saved = structuredClone(original);
    const setup = composeGcpProjectConfiguration({ bootstrap: original }, purpose);
    expect(configuredBootstrapProject(setup).lifecycle).toEqual({ prevent_destroy: true, ignore_changes: ['labels', 'billing_account', 'name'] });
    expect(original).toEqual(saved);
    expect(configuredBootstrapProject(composeGcpProjectConfiguration({ bootstrap: original }, 'bootstrap'))).toEqual(configuredBootstrapProject(saved));
  });

  it('leaves the original November project available for a separate billing review after monitoring', () => {
    const original = bootstrap('ABC123-456789-DEF012');
    const project = configuredBootstrapProject(original);
    delete project.labels;
    project.lifecycle = { prevent_destroy: true };
    expect(setupDataDigest(original)).toBe('9aeeb58e10864d2cdf11ee01fd0ca1fc9815690b67862632768df1cba6f600af');
    const setup = composeGcpProjectConfiguration({ bootstrap: original }, 'observer_0123456789abcdef');
    expect(configuredBootstrapProject(setup).lifecycle).toEqual({ prevent_destroy: true, ignore_changes: ['billing_account', 'name'] });
    expect(configuredBootstrapProject(composeGcpProjectConfiguration({ bootstrap: original }, 'bootstrap')).lifecycle).toEqual({ prevent_destroy: true });
    expect(setupDataDigest(original)).toBe('9aeeb58e10864d2cdf11ee01fd0ca1fc9815690b67862632768df1cba6f600af');
  });

  it('offers no payer replacement when a lost first response leaves billing linked or unreadable', async () => {
    const f = await partialApply();
    const contribution = { id: 'bootstrap', configuration: bootstrap('222222-333333-444444') };
    for (const billingAccountName of [undefined, 'billingAccounts/ABC123-456789-DEF012', 'billingAccounts/222222-333333-444444']) {
      const result = await f.preview({ contribution, observedUnlinkedProject: undefined,
        observedLinkedProject: billingAccountName ? { ...f.observedUnlinkedProject, billingAccountName } : undefined });
      expect(result.success).toBe(false);
      expect(result.projectRecovery).toBeUndefined();
    }
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
  });

  it('resumes an older project after the new payer was linked but its response was lost', async () => {
    const f = await partialApply('november');
    const payer = '222222-333333-444444';
    const contribution = { id: 'bootstrap', configuration: bootstrap(payer) };
    const { token } = (await f.preview({ contribution })).projectRecovery!;
    f.rawChange.after.billing_account = payer;
    const billing = await f.preview({ contribution, recoverProjectState: token });
    const observedLinkedProject = { ...f.observedUnlinkedProject, billingAccountName: 'billingAccounts/' + payer };
    const linked = { contribution, observedUnlinkedProject: undefined, observedLinkedProject };
    f.engine.apply.mockImplementationOnce(async () => {
      f.rawChange.before.billing_account = payer;
      f.setNextAction('noop');
      throw new Error('The billing update response was lost.');
    });
    expect((await f.preview({ contribution, authorization: { mode: 'explicit_confirm', planId: billing.planId } })).success).toBe(false);
    expect((await f.preview({ ...linked, authorization: { mode: 'explicit_confirm', planId: billing.planId } })).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(2);
    const remaining = await f.preview(linked);
    expect(remaining).toMatchObject({ success: true, requiresPlanId: true, actions: [{ type: 'noop' }] });
    expect((await f.preview({ ...linked, authorization: { mode: 'explicit_confirm', planId: remaining.planId } })).success).toBe(true);
  });

  it('previews a local repair, requires exact authorization, and produces a separate in-place billing preview', async () => {
    const f = await partialApply();
    const offer = await f.preview();
    expect(offer.projectRecovery).toEqual({ token: expect.stringMatching(/^[a-f0-9]{64}$/), projectId, projectNumber, previousPlanId: f.previous.planId });
    expect(offer.success).toBe(false);
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
    const recoverProjectState = offer.projectRecovery!.token;
    expect((await f.preview({ authorization: { mode: 'explicit_confirm' }, recoverProjectState })).success).toBe(false);
    expect((await f.preview({ recoverProjectState, observedUnlinkedProject: { ...f.observedUnlinkedProject, scope: 'changed' } })).success).toBe(false);
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
    const preview = await f.preview({ recoverProjectState });
    expect(preview).toMatchObject({ success: true, mode: 'preview', actions: [{ type: 'update' }] });
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
    expect((await f.preview({ recoverProjectState })).success).toBe(false);
    expect(f.engine.recoverTaintedResource).toHaveBeenCalledTimes(1);
  });

  it('rejects changed state bytes and conflicting or ambiguous native identities', async () => {
    const f = await partialApply();
    const original = (await f.preview()).projectRecovery!.token;
    fs.appendFileSync(f.paths.statePath, 'changed');
    expect((await f.preview({ recoverProjectState: original })).success).toBe(false);
    expect((await f.preview({ observedUnlinkedProject: { ...f.observedUnlinkedProject, projectNumber: '0' } })).projectRecovery).toBeUndefined();
    f.resource.values.number = '999';
    expect((await f.preview()).projectRecovery).toBeUndefined();
    f.resource.values.number = null;
    f.resource.values.deletion_policy = 'DELETE';
    expect((await f.preview()).projectRecovery).toBeUndefined();
    f.resource.values.deletion_policy = 'PREVENT';
    f.resource.values.billing_account = 'unrelated';
    expect((await f.preview()).projectRecovery).toBeUndefined();
    f.resource.values.billing_account = '';
    f.resource.values.id = 'projects/unrelated-project';
    expect((await f.preview()).projectRecovery).toBeUndefined();
    f.resource.values.id = 'projects/' + projectId;
    f.resources.push({ ...f.resource, deposed_key: '00000001' });
    expect((await f.preview()).projectRecovery).toBeUndefined();
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
  });

  it('requires the project-specific protection failure and a fresh unlinked observation', async () => {
    const f = await partialApply();
    f.engine.plan.mockResolvedValueOnce({ ok: false, stage: 'plan', error: 'Unknown billing status' });
    expect((await f.preview()).projectRecovery).toBeUndefined();
    expect((await f.preview({ observedUnlinkedProject: undefined })).projectRecovery).toBeUndefined();
    expect(f.engine.recoverTaintedResource).not.toHaveBeenCalled();
  });

  it('requires the separately reviewed saved plan ID and fresh identity, including after a re-preview', async () => {
    const f = await partialApply();
    const { token } = (await f.preview()).projectRecovery!;
    const billing = await f.preview({ recoverProjectState: token });
    expect((await f.preview({ authorization: { mode: 'explicit_confirm' } })).success).toBe(false);
    expect(billing).toMatchObject({ success: true, requiresPlanId: true, actions: [{ type: 'update', billable: true }] });
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: f.previous.planId } })).success).toBe(false);
    const again = await f.preview();
    expect(again.requiresPlanId).toBe(true);
    expect(again.planId).not.toBe(billing.planId);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: billing.planId } })).success).toBe(false);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: again.planId }, observedUnlinkedProject: undefined })).success).toBe(false);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: again.planId },
      observedUnlinkedProject: { ...f.observedUnlinkedProject, projectNumber: '999' } })).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: again.planId } })).success).toBe(true);
    expect(f.engine.apply).toHaveBeenCalledTimes(2);
  });

  it.each(['already-linked', 'wrong-destination', 'unknown-destination', 'wrong-native-id'] as const)(
    'checks raw provider billing evidence when the field name looks right but the change is %s', async scenario => {
      const f = await partialApply();
      const { token } = (await f.preview()).projectRecovery!;
      if (scenario === 'already-linked') f.rawChange.before.billing_account = 'OTHER';
      if (scenario === 'wrong-destination') f.rawChange.after.billing_account = 'OTHER';
      if (scenario === 'unknown-destination') f.rawChange.after_unknown.billing_account = true;
      if (scenario === 'wrong-native-id') f.rawChange.before.id = 'projects/someone-else';
      expect((await f.preview({ recoverProjectState: token })).success).toBe(false);
      expect(f.engine.apply).toHaveBeenCalledTimes(1);
    });

  it('requires a freshly proved and plan-bound retry after repair completes before a usable billing preview', async () => {
    const f = await partialApply();
    const { token } = (await f.preview()).projectRecovery!;
    f.rawChange.after_unknown.billing_account = true;
    expect((await f.preview({ recoverProjectState: token })).success).toBe(false);
    f.rawChange.after_unknown = {};
    expect((await f.preview({ observedUnlinkedProject: undefined })).success).toBe(false);
    const current = await f.preview();
    expect(current).toMatchObject({ success: true, requiresPlanId: true });
    expect((await f.preview({ authorization: { mode: 'explicit_confirm' } })).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
  });

  it.each(['published', 'interrupted'])('retains the approval boundary when an external account link follows a %s preview', async previous => {
    const f = await partialApply();
    const selected = f.rawChange.after.billing_account;
    const linked = { ...f.observedUnlinkedProject, billingAccountName: 'billingAccounts/' + selected };
    const { token } = (await f.preview()).projectRecovery!;
    if (previous === 'interrupted') f.rawChange.after_unknown.billing_account = true;
    expect((await f.preview({ recoverProjectState: token })).success).toBe(previous === 'published');
    f.rawChange.after_unknown = {};
    f.rawChange.before.billing_account = 'OTHER';
    expect((await f.preview({ observedUnlinkedProject: undefined, observedLinkedProject: { ...linked, billingAccountName: 'billingAccounts/OTHER' } })).success).toBe(false);
    f.rawChange.before.billing_account = selected;
    f.setNextAction('noop');
    expect((await f.preview({ observedUnlinkedProject: undefined })).success).toBe(false);
    const onlyDownstream = { observedUnlinkedProject: undefined, observedLinkedProject: linked };
    const remaining = await f.preview(onlyDownstream);
    expect(remaining).toMatchObject({ success: true, requiresPlanId: true });
    expect((await f.preview({ ...onlyDownstream, authorization: { mode: 'explicit_confirm' } })).success).toBe(false);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: remaining.planId } })).success).toBe(false);
    expect((await f.preview({ ...onlyDownstream, authorization: { mode: 'explicit_confirm', planId: remaining.planId } })).success).toBe(true);
  });

  it('blocks a legacy manifest-only confirmation and resumes the first plan-bound preview format', async () => {
    const f = await partialApply();
    const { token } = (await f.preview()).projectRecovery!;
    const review = await f.preview({ recoverProjectState: token });
    expect(review.success).toBe(true);
    const file = path.join(f.paths.plans, fs.readdirSync(f.paths.plans).find(name => /^setup-[a-f0-9]{64}\.json$/.test(name))!);
    const preview = JSON.parse(fs.readFileSync(file, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(f.paths.root, 'setup-manifest.json'), 'utf8'));
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
    const legacyBaseline = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
    expect(preview.baseline).not.toBe(legacyBaseline);
    // First-generation previews predate the dedicated recovery marker and used the manifest digest.
    fs.unlinkSync(path.join(f.paths.root, 'bootstrap-billing-recovery.json'));
    fs.writeFileSync(file, JSON.stringify({ ...preview, baseline: legacyBaseline }));
    expect((await f.preview({ authorization: { mode: 'explicit_confirm' } })).success).toBe(false);
    expect((await f.preview({ authorization: { mode: 'explicit_confirm', planId: review.planId } })).success).toBe(true);
  });

  it('blocks an unreadable recovery binding if normalization outran preview publication', async () => {
    const f = await partialApply();
    const { token } = (await f.preview()).projectRecovery!;
    f.rawChange.after_unknown.billing_account = true;
    expect((await f.preview({ recoverProjectState: token })).success).toBe(false);
    fs.writeFileSync(path.join(f.paths.root, 'bootstrap-billing-recovery.json'), 'null');
    f.rawChange.after_unknown = {};
    f.rawChange.before.billing_account = 'OTHER';
    expect((await f.preview({ observedUnlinkedProject: undefined })).success).toBe(false);
  });

  it('refuses a changed prior create plan or missing bootstrap manifest', async () => {
    const f = await partialApply();
    const previousFile = path.join(f.paths.plans, f.previous.planId + '.tfplan');
    const bytes = fs.readFileSync(previousFile);
    fs.appendFileSync(previousFile, 'altered');
    expect((await f.preview()).projectRecovery).toBeUndefined();
    fs.writeFileSync(previousFile, bytes);
    fs.unlinkSync(path.join(f.paths.root, 'setup-manifest.json'));
    expect((await f.preview()).projectRecovery).toBeUndefined();
  });

  it.each(['replace','create','noop'] as const)('refuses a %s project in the plan after repair', async (action) => {
    const f = await partialApply();
    const { token } = (await f.preview()).projectRecovery!;
    f.setNextAction(action);
    expect((await f.preview({ recoverProjectState: token })).success).toBe(false);
    expect((await f.preview()).success).toBe(false);
    expect(f.engine.apply).toHaveBeenCalledTimes(1);
  });
});
