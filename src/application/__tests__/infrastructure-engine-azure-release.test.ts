import { describe, expect, it } from 'vitest';
import { AzureTokens } from '../../adapters/providers/azure/azure-ops.client.js';
import { azurePlatformError, buildWithAcrTasks, releaseAzureApp, releaseAzureJob, templateWithImage } from '../../adapters/providers/azure/azure-release.client.js';

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
function fake(route: (method: string, url: string, body?: string) => Response) {
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); const method = init?.method ?? 'GET';
    calls.push({ method, url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.startsWith('https://login.microsoftonline.com/')) return json(200, { access_token: 'token', expires_in: 3600 });
    return route(method, url, typeof init?.body === 'string' ? init.body : undefined);
  }) as typeof fetch;
  return { calls, tokens: new AzureTokens({ tenantId: 't', clientId: 'c', clientSecret: 's' }, fetchImpl) };
}
const registryId = '/subscriptions/s/resourceGroups/hv-app/providers/Microsoft.ContainerRegistry/registries/hvappshared123456';
const source = { commitSha: 'a'.repeat(40), archive: Buffer.from('tar'), uncommittedChangesExcluded: false };
const digest = `sha256:${'d'.repeat(64)}`;

describe('ACR Tasks builds', () => {
  it('uploads the exact commit, builds it remotely and returns the digest-pinned image', async () => {
    let polls = 0;
    const azure = fake((method, url) => {
      if (url.includes('listBuildSourceUploadUrl')) return json(200, { uploadUrl: 'https://blob.example/upload?sig=x', relativePath: 'source/123/src.tar.gz' });
      if (url.startsWith('https://blob.example/')) return new Response(null, { status: 201 });
      if (url.includes('scheduleRun')) return json(200, { properties: { runId: 'cb1' } });
      if (url.includes('listLogSasUrl')) return json(200, { logLink: 'https://logs.example/cb1' });
      if (url.includes('/runs/cb1?')) return json(200, { properties: polls++ ? { status: 'Succeeded', outputImages: [{ repository: 'app', tag: source.commitSha, digest }] } : { status: 'Running' } });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const built = await buildWithAcrTasks(azure.tokens, { registryId, loginServer: 'hvappshared123456.azurecr.io', source, pollMs: 1 });
    // The signed log URL never leaves Hypervibe; results carry a portal link.
    expect(built).toEqual({ image: `hvappshared123456.azurecr.io/app@${digest}`, logsUrl: `https://portal.azure.com/#resource${registryId}/runs` });
    expect(JSON.stringify(built)).not.toContain('logs.example');
    const run = JSON.parse(azure.calls.find((call) => call.url.includes('scheduleRun'))!.body!);
    expect(run).toMatchObject({ type: 'EncodedTaskRunRequest', sourceLocation: 'source/123/src.tar.gz',
      platform: { os: 'Linux', architecture: 'amd64' } });
  });

  it('runs the applied private-token task with only source and tag overrides', async () => {
    const azure = fake((_method, url) => {
      if (url.includes('listBuildSourceUploadUrl')) return json(200, { uploadUrl: 'https://blob.example/u', relativePath: 'source/123/src.tar.gz' });
      if (url.startsWith('https://blob.example/')) return new Response(null, { status: 201 });
      if (url.includes('scheduleRun')) return json(202, { properties: { runId: 'build1' } });
      return json(200, { properties: { status: 'Succeeded', outputImages: [{ repository: 'app', tag: source.commitSha, digest }] } });
    });
    const taskId = `${registryId}/tasks/hv-app-demo-images`;
    await buildWithAcrTasks(azure.tokens, { registryId, loginServer: 'registry.azurecr.io', source, taskId });
    const request = JSON.parse(azure.calls.find((call) => call.url.includes('scheduleRun'))!.body!);
    expect(request).toEqual({ type: 'TaskRunRequest', taskId, overrideTaskStepProperties: { contextPath: 'source/123/src.tar.gz', values: [{ name: 'IMAGE_TAG', value: source.commitSha, isSecret: false }] } });
    expect(azure.calls.some((call) => call.method === 'PUT' && call.url.includes('/tasks/'))).toBe(false);
  });

  it('keeps build failure logs outside command results', async () => {
    const azure = fake((_method, url) => {
      if (url.includes('listBuildSourceUploadUrl')) return json(200, { uploadUrl: 'https://blob.example/u', relativePath: 'source' });
      if (url.startsWith('https://blob.example/')) return new Response(null, { status: 201 });
      if (url.includes('scheduleRun')) return json(202, { name: 'build1' });
      if (url.includes('listLogSasUrl')) throw new Error('Do not read possibly secret-bearing logs');
      return json(200, { properties: { status: 'Failed' } });
    });
    expect(await buildWithAcrTasks(azure.tokens, { registryId, loginServer: 'registry.azurecr.io', source, taskId: `${registryId}/tasks/images` })).toMatchObject({ error: expect.stringContaining('failed; see its log') });
  });

  it('explains the free-credit pause and refuses a build without a digest', async () => {
    const base = (schedule: () => Response, run?: () => Response) => fake((_method, url) => {
      if (url.includes('listBuildSourceUploadUrl')) return json(200, { uploadUrl: 'https://blob.example/u', relativePath: 'p' });
      if (url.startsWith('https://blob.example/')) return new Response(null, { status: 201 });
      if (url.includes('scheduleRun')) return schedule();
      if (url.includes('listLogSasUrl')) return json(200, {});
      return run!();
    });
    const paused = base(() => json(400, { error: { code: 'TasksOperationsNotAllowed', message: 'paused' } }));
    await expect(buildWithAcrTasks(paused.tokens, { registryId, loginServer: 'r', source })).resolves.toEqual({ error: expect.stringMatching(/free-credit.*pay-as-you-go/) });
    const noDigest = base(() => json(200, { properties: { runId: 'cb2' } }), () => json(200, { properties: { status: 'Succeeded', outputImages: [{ repository: 'app', digest: 'latest' }] } }));
    await expect(buildWithAcrTasks(noDigest.tokens, { registryId, loginServer: 'r', source, pollMs: 1 })).resolves.toMatchObject({ error: expect.stringMatching(/refusing to release a mutable tag/) });
  });
});

describe('Container Apps releases', () => {
  const appId = '/subscriptions/s/resourceGroups/hv-app/providers/Microsoft.App/containerApps/hv-app-test-web';
  const template = { revisionSuffix: 'abc', containers: [{ name: 'app', image: 'old', env: [{ name: 'A', value: '1' }] }], scale: { minReplicas: 0 } };

  it('changes only the running image and drops the old revision suffix', () => {
    expect(templateWithImage(template, 'new')).toEqual({ containers: [{ name: 'app', image: 'new', env: [{ name: 'A', value: '1' }] }], scale: { minReplicas: 0 } });
  });

  it('is not fooled by the platform\'s own error pages', () => {
    expect(azurePlatformError(503, 'upstream connect error')).toMatch(/gateway/);
    expect(azurePlatformError(404, '<h1>Error 404 - This Container App is stopped or does not exist.</h1>')).toMatch(/stopped or does not exist/);
    expect(azurePlatformError(404, 'Not found')).toBeUndefined();
    expect(azurePlatformError(200, 'ok')).toBeUndefined();
  });

  const release = (health: () => Response, revisionHealth = 'Healthy', initialImage = 'old') => {
    let image = initialImage;
    let revision = 'rev-1';
    return fake((method, url, body) => {
      if (url.startsWith('https://hv-app-test-web.example.azurecontainerapps.io/')) return health();
      const updated = { ...template, containers: [{ ...template.containers[0], image }] };
      if (url.includes('/revisions/')) return json(200, { id: appId + '/revisions/' + revision, properties: {
        active: true, healthState: revisionHealth, provisioningState: 'Provisioned', template: updated } });
      if (method === 'PATCH') {
        image = JSON.parse(body!).properties.template.containers[0].image; revision = 'rev-2';
        return json(202);
      }
      return json(200, { id: appId, location: 'northeurope', properties: { provisioningState: 'Succeeded', template: updated,
        latestRevisionName: revision, latestReadyRevisionName: revision, configuration: { activeRevisionsMode: 'Single',
          ingress: { fqdn: 'hv-app-test-web.example.azurecontainerapps.io' } } } });
    });
  };

  it('waits for the new revision, then checks health through the app\'s own answer', async () => {
    const azure = release(() => new Response('ok', { status: 200 }));
    const result = await releaseAzureApp(azure.tokens, { id: appId, name: 'web', image: 'img@sha256:1', healthCheckPath: '/health', web: true, waitMs: 1000, fetchTimeoutMs: 1, retryMs: 1 });
    expect(result).toMatchObject({ status: 'released', url: 'https://hv-app-test-web.example.azurecontainerapps.io', health: { status: 200, path: '/health' } });
    const patch = azure.calls.find((call) => call.method === 'PATCH')!;
    expect(JSON.parse(patch.body!).location).toBe('northeurope');
    expect(JSON.parse(patch.body!).properties.template.containers[0].image).toBe('img@sha256:1');
  });

  it('only checks an app that already runs the image, since Azure makes no new revision for it', async () => {
    const running = release(() => new Response('ok'), 'Healthy', 'img@sha256:1');
    const result = await releaseAzureApp(running.tokens, { id: appId, name: 'web', image: 'img@sha256:1', web: true, waitMs: 1, fetchTimeoutMs: 1, retryMs: 1 });
    expect(result).toMatchObject({ status: 'released', health: { status: 200 } });
    expect(running.calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it.each([
    ['Healthy', 'old', 'unknown'],
    ['Unhealthy', 'candidate', 'failed'],
    ['Healthy', 'candidate', 'released'],
  ])('checks the active worker revision with health %s and image %s', async (healthState, revisionImage, status) => {
    const azure = fake((_method, url) => {
      const revision = appId + '/revisions/worker-b';
      if (url.includes('/revisions/')) return json(200, { id: revision, properties: {
        active: true, healthState, provisioningState: 'Provisioned', template: { containers: [{ name: 'app', image: revisionImage }] },
      } });
      return json(200, { id: appId, properties: { provisioningState: 'Succeeded', latestReadyRevisionName: 'worker-b',
        latestRevisionName: 'worker-b', template: { containers: [{ name: 'app', image: 'candidate' }] } } });
    });
    const result = await releaseAzureApp(azure.tokens, { id: appId, name: 'worker', image: 'candidate', web: false, waitMs: 0 });
    expect(result.status).toBe(status);
    expect(azure.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('fails a release whose app never answers, or that Azure reports unhealthy', async () => {
    const down = release(() => new Response('upstream connect error', { status: 503 }));
    await expect(releaseAzureApp(down.tokens, { id: appId, name: 'web', image: 'img', web: true, waitMs: 1000, fetchTimeoutMs: 1, retryMs: 1 })).resolves.toMatchObject({ status: 'failed', message: expect.stringMatching(/did not start/) });
    const unhealthy = release(() => new Response('ok', { status: 200 }), 'Unhealthy');
    await expect(releaseAzureApp(unhealthy.tokens, { id: appId, name: 'web', image: 'img', web: true, waitMs: 1000, fetchTimeoutMs: 1, retryMs: 1 })).resolves.toMatchObject({ status: 'failed', message: expect.stringMatching(/unhealthy/) });
  });

  it('waits for an accepted scheduled update to reach the exact job and image', async () => {
    const id = appId.replace('/containerApps/', '/jobs/');
    let reads = 0;
    const azure = fake((method) => {
      if (method === 'PATCH') return json(202);
      reads++;
      return json(200, { id, properties: { provisioningState: reads === 2 ? 'Updating' : 'Succeeded',
        template: { containers: [{ name: 'app', image: reads > 2 ? 'candidate' : 'old' }] } } });
    });
    expect(await releaseAzureJob(azure.tokens, { id, name: 'scheduled', image: 'candidate', waitMs: 1000, retryMs: 1 })).toMatchObject({ status: 'released' });
    expect(reads).toBe(3);
    expect(azure.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
  });

  it('returns unknown when HTTP transport fails on the healthy original revision', async () => {
    const azure = release(() => { throw new Error('TLS connection was interrupted'); });
    const result = await releaseAzureApp(azure.tokens, { id: appId, name: 'web', image: 'img', web: true, fetchTimeoutMs: 0 });
    expect(result).toMatchObject({ status: 'unknown', url: 'https://hv-app-test-web.example.azurecontainerapps.io' });
  });

  // #557: a declared health check that answers 4xx is not a healthy release; the "/" fallback keeps the lenient rule.
  it.each([401, 404])('fails a release whose declared health check answers HTTP %s', async (status) => {
    const strict = release(() => new Response('no', { status }));
    await expect(releaseAzureApp(strict.tokens, { id: appId, name: 'web', image: 'img', web: true, healthCheckPath: '/health', strictHealth: true, waitMs: 1000, fetchTimeoutMs: 1, retryMs: 1 }))
      .resolves.toMatchObject({ status: 'failed', health: { status, path: '/health' }, message: expect.stringContaining(`HTTP ${status}`) });
    const lenient = release(() => new Response('no', { status }));
    await expect(releaseAzureApp(lenient.tokens, { id: appId, name: 'web', image: 'img', web: true, waitMs: 1000, fetchTimeoutMs: 1, retryMs: 1 })).resolves.toMatchObject({ status: 'released', health: { status, path: '/' } });
  });
});

describe('Azure image builds', () => {
  it('preserves generated optional package-token mounts for ACR BuildKit', async () => {
    const { azureReleaseDockerfile } = await import('../../adapters/providers/azure/azure-release.client.js');
    const dockerfile = azureReleaseDockerfile({ runtime: { kind: 'node', version: '24', installCommand: 'npm ci' } as never, startCommand: 'npm start' });
    expect(dockerfile).toContain('--mount=type=secret,id=npm_token,required=false');
    expect(dockerfile).toContain('npm ci');
    expect(dockerfile).toContain('FROM node:24-slim');
  });
});
