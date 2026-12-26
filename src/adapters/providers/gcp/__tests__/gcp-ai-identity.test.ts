import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifiedGoogleAiAccount } from '../gcp-ai-identity.js';

const projectId = 'sample-project';
const email = 'invoice-worker@sample-project.iam.gserviceaccount.com';
const account = { name: `projects/${projectId}/serviceAccounts/${email}`, email, projectId, uniqueId: '123456789012345678901' };
const live = {
  name: 'projects/sample-project/locations/us-central1/workerPools/invoice-worker', uid: 'expected-uid',
  labels: { 'managed-by': 'hypervibe', 'hv-service': 'worker', 'hv-environment': 'live' },
  template: { serviceAccount: email },
  generation: '3', observedGeneration: '3', terminalCondition: { state: 'CONDITION_SUCCEEDED' },
  latestReadyRevision: 'worker-00003', latestCreatedRevision: 'worker-00003',
  instanceSplitStatuses: [{ revision: 'worker-00003', percent: 100 }],
};
const request = { projectId, region: 'us-central1', service: 'worker', exclusive: true, email, token: 'test-access', bindings: {
  projectId, provider: 'cloudrun', environmentId: 'us-central1', engine: { kind: 'opentofu' },
  services: { worker: { resourceUid: live.uid, environmentLabel: 'live', workerPoolName: 'invoice-worker' } },
} };

describe('Google workload identity verification', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('checks the deployed pool and reads its permanent subject from Google IAM', async () => {
    const read = vi.fn().mockResolvedValueOnce(Response.json(live)).mockResolvedValueOnce(Response.json(account));
    vi.stubGlobal('fetch', read);
    await expect(verifiedGoogleAiAccount(request)).resolves.toEqual({ gcpServiceAccountEmail: email, subject: account.uniqueId });
    expect(read.mock.calls[0]?.[0]).toBe(`https://run.googleapis.com/v2/${live.name}`);
    expect(read.mock.calls[1]?.[0]).toContain(encodeURIComponent(email));
  });

  it.each([
    { ...live, uid: 'replacement' }, { ...live, labels: { ...live.labels, 'hv-service': 'web' } },
    { ...live, template: { serviceAccount: 'web@sample-project.iam.gserviceaccount.com' } },
    { ...live, reconciling: true }, { ...live, observedGeneration: '2' }, { ...live, terminalCondition: { state: 'CONDITION_FAILED' } },
    { ...live, instanceSplitStatuses: [{ revision: 'worker-00002', percent: 100 }] },
  ])('refuses a changed or shared deployment before the account lookup', async changed => {
    const read = vi.fn().mockResolvedValueOnce(Response.json(changed));
    vi.stubGlobal('fetch', read);
    await expect(verifiedGoogleAiAccount(request)).rejects.toThrow(/workload/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('refuses a verified worker account if another service also runs as that account', async () => {
    const web = { ...live, name: live.name.replace('workerPools/invoice-worker', 'services/web'),
      uid: 'web-uid', latestReadyRevision: 'web-00003', latestCreatedRevision: 'web-00003',
      trafficStatuses: [{ revision: 'web-00003', percent: 100 }], labels: { ...live.labels, 'hv-service': 'web' } };
    const bindings = { ...request.bindings, services: { ...request.bindings.services,
      web: { serviceId: 'web', resourceUid: web.uid, environmentLabel: 'live' } } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(live)).mockResolvedValueOnce(Response.json(web)));
    await expect(verifiedGoogleAiAccount({ ...request, bindings })).rejects.toThrow('also attached to web');
    const stale = vi.fn().mockResolvedValueOnce(Response.json(live)).mockResolvedValueOnce(Response.json(account));
    vi.stubGlobal('fetch', stale);
    await expect(verifiedGoogleAiAccount({ ...request, exclusive: false, bindings })).rejects.toThrow(/service/i);
    const tagged = { ...web, template: { serviceAccount: 'web@sample-project.iam.gserviceaccount.com' },
      trafficStatuses: [...web.trafficStatuses, { revision: 'web-00002', tag: 'preview' }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(live))
      .mockResolvedValueOnce(Response.json(tagged)).mockResolvedValueOnce(Response.json(account)));
    await expect(verifiedGoogleAiAccount({ ...request, bindings })).rejects.toThrow(/revision/i);
  });

  it.each([{ disabled: true }, { projectId: 'other-project' }, { uniqueId: 'bad' }])('rejects an invalid Google identity', async invalid => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(live)).mockResolvedValueOnce(Response.json({ ...account, ...invalid })));
    await expect(verifiedGoogleAiAccount(request)).rejects.toThrow();
  });
});
