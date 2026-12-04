import { describe, expect, it, vi } from 'vitest';
import '../../../application/providers.js';
import { applyProjectCareDefaults } from '../project-care.js';
import { projectSpecSchema } from '../spec.schema.js';

const projectCare = { runtimeObservation: true, backups: true };
const remote = 'https://github.com/shop/invoices.git';
const setup = (provider: string, storage: string, extra = {}) => projectSpecSchema.parse({
  version: 1, project: 'invoices', gitRemoteUrl: remote, projectCare,
  environments: { production: { hosting: { provider }, database: {},
    storage: { receipts: { provider: storage, type: 'bucket', region: 'us-west-2', injectInto: [] } }, ...extra } },
});

describe('project care', () => {
  it.each([['aws', 's3'], ['cloudrun', 'gcs'], ['azure', 'azureblob']])('proposes native protection for %s resources', async (host, store) => {
    const spec = setup(host, store);
    const lookup = vi.fn().mockResolvedValue('trunk');
    expect(await applyProjectCareDefaults(spec, null, lookup)).toEqual([]);
    const env = spec.environments.production;
    expect(env.runtimeObservation).toEqual({branch: 'trunk', intervalMinutes: 15});
    expect(lookup).toHaveBeenCalledWith('shop/invoices');
    expect(env.database!.automatedBackups).toBe(true);
    expect(env.storage!.receipts.automatedBackups).toBe(true);
    expect(env.backups).toBeUndefined();
    expect(projectSpecSchema.parse(spec)).toEqual(spec);
  });

  it.each([{ github: { repository:'shop/invoices' } }, { devops:{
    code:{provider:'github',scope:'shop/invoices'}, ci:{provider:'github-actions'} } }])('uses declared repository authority without a local clone', async authority => {
    const spec = projectSpecSchema.parse({ version:1, project:'invoices', projectCare, ...authority,
      environments:{production:{hosting:{provider:'aws'},database:{}}}});
    const branch = vi.fn().mockResolvedValue('release');
    expect(await applyProjectCareDefaults(spec, null, branch)).toEqual([]);
    expect(spec.gitRemoteUrl).toBe(remote);
    expect(spec.environments.production.runtimeObservation?.branch).toBe('release');
    expect(spec.environments.production.backups).toBeUndefined();
    expect(branch).toHaveBeenCalledWith('shop/invoices');
  });

  it.each([
    { github: { enabled: false } },
    { github: { repository: 'another/invoices' } },
    { devops: { code: { provider: 'github', scope: 'another/invoices' }, ci: { provider: 'github-actions' } } },
    { devops: { code: { provider: 'github', scope: 'shop/invoices' } } },
  ])('requires a matching release repository and GitHub Actions authority', async authority => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'invoices', gitRemoteUrl: remote, ...authority,
      environments: { preview: { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } } } });
    const lookup = vi.fn().mockResolvedValue('trunk');
    await applyProjectCareDefaults(spec, null, lookup);
    expect(lookup).not.toHaveBeenCalled();
    expect(spec.environments.preview.deploy).toBeUndefined();
  });

  it('completes delayed branch enrollment after connection, and respects a later removal', async () => {
    const initial = setup('aws', 's3');
    await applyProjectCareDefaults(initial, null, async () => undefined);
    expect(initial.projectCare!.pendingRuntimeObservation).toEqual(['production']);
    const connected = structuredClone(initial);
    await applyProjectCareDefaults(connected, initial, async () => 'trunk');
    expect(connected.environments.production.runtimeObservation?.branch).toBe('trunk');
    expect(connected.projectCare!.pendingRuntimeObservation).toBeUndefined();
    const optedOut = structuredClone(connected);
    delete optedOut.environments.production.runtimeObservation;
    await applyProjectCareDefaults(optedOut, connected, async () => { throw Error('Should preserve opt-out'); });
    expect(optedOut.environments.production.runtimeObservation).toBeUndefined();
  });

  it('preserves exclusions and observes new data without recreating removed monitoring', async () => {
    const spec = setup('aws', 's3', {backups: {mode: 'disabled', reason: 'Separate backup program.'}});
    await applyProjectCareDefaults(spec, null, async () => 'main');
    expect(spec.environments.production.database!.automatedBackups).toBeUndefined();
    const next = structuredClone(spec);
    delete next.environments.production.runtimeObservation;
    delete next.environments.production.backups;
    next.environments.production.storage!.invoices = {...next.environments.production.storage!.receipts};
    await applyProjectCareDefaults(next, spec, async () => { throw Error('Unexpected lookup'); });
    expect(next.environments.production.runtimeObservation).toBeUndefined();
    expect(next.environments.production.storage!.invoices.automatedBackups).toBe(true);
    expect(next.environments.production.storage!.receipts.automatedBackups).toBeUndefined();
  });

  it('reports missing default branch and leaves old projects untouched', async () => {
    const spec = setup('cloudrun', 'gcs');
    const lookup = vi.fn().mockResolvedValue(undefined);
    expect(await applyProjectCareDefaults(spec, null, lookup)).toEqual([expect.stringContaining('verified GitHub default branch')]);
    expect(spec.environments.production.runtimeObservation).toBeUndefined();
    delete spec.projectCare;
    const before = structuredClone(spec);
    await applyProjectCareDefaults(spec, null, lookup);
    expect(spec).toEqual(before);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

});
