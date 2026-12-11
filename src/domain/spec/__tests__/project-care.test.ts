import { describe, expect, it, vi } from 'vitest';
import '../../../application/providers.js';
import { applyProjectCareDefaults } from '../project-care.js';
import { currentProjectSpecSchema, projectSpecSchema } from '../spec.schema.js';

it('retains separate www DNS evidence through a repeated patch but honors deliberate removal on replacement', async () => {
  const root = { hosting: { provider: 'cloudrun' }, services: { web: {} }, domain: 'example.org' };
  const pair = { domain: 'www.example.org', redirectToApex: true,
    dns: { provider: 'cloudflare', zone: { id: 'zone', name: 'example.org', accountId: 'acct' },
      adoptRecords: [{ name: 'www.example.org', id: 'www', type: 'CNAME', values: ['target.example.net'] }] } };
  const previous = projectSpecSchema.parse({ version: 1, project: 'paired', environments: { live: { ...root, domains: [pair] } } });
  const patch = projectSpecSchema.parse({ ...previous, environments: { live: root } });
  const replacement = structuredClone(patch);
  await applyProjectCareDefaults(patch, previous, vi.fn());
  expect(patch).toEqual(previous);
  await applyProjectCareDefaults(replacement, previous, vi.fn(), { replace: true });
  expect(replacement.environments.live?.domains).toBeUndefined();
});

it('does not infer public www routes for private DNS', async () => {
  const zone = (name: string) => ({ provider: 'cloudflare', zone: { id: 'zone', name, accountId: 'acct' }, policy: { exposure: 'private' } });
  const spec = projectSpecSchema.parse({ version: 1, project: 'private', environments: {
    live: { hosting: { provider: 'cloudrun' }, services: { web: {} }, domain: 'example.org', dns: zone('example.org'),
      domains: [{ domain: 'example.net', dns: zone('example.net') }] },
  } });
  const unchanged = structuredClone(spec);
  await applyProjectCareDefaults(spec, null, vi.fn());
  expect(spec).toEqual(unchanged);
});

it('leaves existing deployments, shared hosting suffixes and www belonging to another environment alone', async () => {
  const site = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const previous = projectSpecSchema.parse({ version: 1, project: 'legacy', environments: {
    live: { ...site, domain: 'example.org' }, old: { ...site, domain: 'www.example.net' },
  } });
  const spec = projectSpecSchema.parse({ ...previous, environments: {
    ...previous.environments, separate: { ...site, domain: 'example.net' },
    shared: { ...site, domain: 'someone.github.io' }, provider: { ...site, domain: 'tenant.run.app' },
    nested: { ...site, domain: 'example.co.uk', domains: [{ domain: 'www.example.co.uk' }] },
  } });
  const unchanged = structuredClone(spec);
  await applyProjectCareDefaults(spec, previous, vi.fn());
  expect(spec).toEqual(unchanged);
});

const projectCare = { alarms: true, backups: true };
const remote = 'https://github.com/shop/invoices.git';
const setup = (provider: string, storage: string, extra = {}) => projectSpecSchema.parse({
  version: 1, project: 'invoices', gitRemoteUrl: remote, projectCare,
  environments: { production: { hosting: { provider }, database: {},
    storage: { receipts: { provider: storage, type: 'bucket', region: 'us-west-2', injectInto: [] } }, ...extra } },
});

describe('project care', () => {
  it.each([['aws', 's3'], ['cloudrun', 'gcs'], ['azure', 'azureblob']])('proposes native alarms and backups for %s resources without GitHub polling', async (host, store) => {
    const spec = setup(host, store);
    const lookup = vi.fn().mockResolvedValue('trunk');
    expect(await applyProjectCareDefaults(spec, null, lookup)).toEqual([]);
    const env = spec.environments.production;
    expect(env.alarms).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(env.database!.automatedBackups).toBe(true);
    expect(env.storage!.receipts.automatedBackups).toBe(true);
    expect(env.backups).toBeUndefined();
    expect(projectSpecSchema.parse(spec)).toEqual(spec);
  });

  it.each([
    { github: { enabled: false } },
    { github: { repository: 'another/invoices' } },
    { devops: { code: { provider: 'github', scope: 'another/invoices' }, ci: { provider: 'github-actions' } } },
    { devops: { code: { provider: 'github', scope: 'shop/invoices' } } },
  ])('requires a matching release repository and GitHub Actions authority for preview deploys', async authority => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'invoices', gitRemoteUrl: remote, ...authority,
      environments: { preview: { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } } } });
    const lookup = vi.fn().mockResolvedValue('trunk');
    await applyProjectCareDefaults(spec, null, lookup);
    expect(lookup).not.toHaveBeenCalled();
    expect(spec.environments.preview.deploy).toBeUndefined();
  });

  it('preserves opt-outs and observes new data without recreating removed alarms', async () => {
    const spec = setup('aws', 's3', { backups: { mode: 'disabled', reason: 'Separate backup program.' } });
    await applyProjectCareDefaults(spec, null, async () => 'main');
    expect(spec.environments.production.alarms).toBe(true);
    expect(spec.environments.production.database!.automatedBackups).toBeUndefined();
    const next = structuredClone(spec);
    next.environments.production.alarms = false;
    delete next.environments.production.backups;
    next.environments.production.storage!.invoices = { ...next.environments.production.storage!.receipts };
    await applyProjectCareDefaults(next, spec, async () => { throw Error('Unexpected lookup'); });
    expect(next.environments.production.alarms).toBe(false);
    expect(next.environments.production.storage!.invoices.automatedBackups).toBe(true);
    expect(next.environments.production.storage!.receipts.automatedBackups).toBeUndefined();
  });

  it('tolerates legacy projectCare.runtimeObservation and rejects removed environment.runtimeObservation with upgrade guidance', async () => {
    const legacy = projectSpecSchema.parse({
      version: 1, project: 'invoices',
      projectCare: { runtimeObservation: true, backups: true, pendingRuntimeObservation: ['production'] },
      environments: { production: { hosting: { provider: 'cloudrun' }, database: {} } },
    });
    expect(await applyProjectCareDefaults(legacy, null, async () => 'main')).toEqual([]);
    expect(legacy.projectCare?.pendingRuntimeObservation).toBeUndefined();
    expect(legacy.environments.production.database?.automatedBackups).toBe(true);

    const removed = currentProjectSpecSchema.safeParse({
      version: 1, project: 'invoices',
      environments: { production: { hosting: { provider: 'cloudrun' }, runtimeObservation: { branch: 'main', intervalMinutes: 15 } } },
    });
    expect(removed.success).toBe(false);
    if (!removed.success) {
      expect(removed.error.issues.map(issue => issue.message).join(' ')).toContain('alarms: true');
      expect(removed.error.issues.map(issue => issue.message).join(' ')).toContain('hypervibe-observe-*.yml');
    }
  });
});
