import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { gcpEngineBackend } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { restrictToServiceRemoval, withConditionalServiceDeletion } from '../../../providers/gcp/conditional-service-removal.js';
import { ensureEngineBinary } from '../install.js';
import { runTofu } from '../runner.js';
import { materializeWorkingDirectory } from '../workspace.js';

it('the pinned Google provider deletes only the reviewed incarnation and cannot use the project credential directly', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'hv-conditional-delete-'));
  const project = 'sample-team-project',
    region = 'us-central1',
    service = 'old-native';
  const nativeName = 'projects/' + project + '/locations/' + region + '/services/' + service;
  const operation = 'projects/' + project + '/locations/' + region + '/operations/operation-test';
  const original = '11992a62-8d4e-4f54-80f9-b054914ad800',
    replacement = 'b3ba20c8-c47f-4473-ac6e-6407dd654188';
  let live: string | undefined = original,
    etag = 'v1',
    polls = 0;
  const reads = createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/' + nativeName) return void res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        name: nativeName,
        uid: live,
        etag,
        generation: '1',
        template: { containers: [{ image: 'example.invalid/app:fixture' }] },
      }),
    );
  });
  try {
    await new Promise<void>((resolve, reject) => {
      reads.once('error', reject);
      reads.listen(0, '127.0.0.1', resolve);
    });
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    const installed = await ensureEngineBinary();
    if (!installed.ok) throw new Error(installed.error);
    const work = materializeWorkingDirectory({
      parent: directory,
      requirements: gcpEngineBackend.providerRequirements,
      configuration: { files: { 'provider.tf.json': { provider: { google: [{ project, region }] } } }, resources: {} },
    });
    writeFileSync(
      path.join(work, 'terraform.tfstate'),
      JSON.stringify({
        version: 4,
        serial: 1,
        resources: [
          {
            mode: 'managed',
            type: 'google_cloud_run_v2_service',
            name: 'old',
            provider: 'provider["registry.opentofu.org/hashicorp/google"]',
            instances: [
              {
                schema_version: 0,
                attributes: { id: nativeName, project, location: region, name: service, deletion_protection: false },
              },
            ],
          },
        ],
      }),
    );
    const options = { binary: installed.binary, workingDirectory: work, redact: [], timeoutMs: 90_000 };
    const initEnv: Record<string, string> = {};
    for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) initEnv[key] = process.env[key];
    const init = await runTofu({ kind: 'init' }, { ...options, env: initEnv });
    expect(init.exitCode, init.stderr).toBe(0);
    const isolated = { GCE_METADATA_HOST: '127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
    const plan = async (file: string) => {
      const result = await runTofu(
        { kind: 'plan', out: file },
        {
          ...options,
          env: {
            ...isolated,
            GOOGLE_OAUTH_ACCESS_TOKEN: 'fixture-reader',
            GOOGLE_CLOUD_RUN_V2_CUSTOM_ENDPOINT: 'http://127.0.0.1:' + (reads.address() as AddressInfo).port + '/',
          },
        },
      );
      expect(result.exitCode, result.stderr).toBe(2);
    };
    const upstream = vi.fn(async (input: string | URL, init: RequestInit) => {
      const url = new URL(input);
      expect(url.origin).toBe('https://run.googleapis.com');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer private-executor-token');
      if (init.method === 'DELETE') {
        expect(url.pathname).toBe('/v2/' + nativeName);
        if (url.searchParams.get('etag') !== etag) return Response.json({ error: { code: 412 } }, { status: 412 });
        live = undefined;
        return Response.json({ name: operation, done: false });
      }
      expect(init.method).toBe('GET');
      expect(url.pathname).toBe('/v2/' + operation);
      polls++;
      return Response.json({ name: operation, done: true });
    });
    const loopbackFetch = globalThis.fetch;
    vi.stubGlobal('fetch', upstream);
    const apply = (file: string, review: string) =>
      withConditionalServiceDeletion({ nativeName, etag: review, token: 'private-executor-token' }, async (auth) => {
        expect(JSON.stringify(auth)).not.toContain('private-executor-token');
        const calls = upstream.mock.calls.length;
        for (const [method, path, token] of [
          ['POST', nativeName, auth.env.GOOGLE_OAUTH_ACCESS_TOKEN],
          ['DELETE', nativeName + '/other', auth.env.GOOGLE_OAUTH_ACCESS_TOKEN],
          ['DELETE', nativeName, 'untrusted'],
          ['GET', operation, auth.env.GOOGLE_OAUTH_ACCESS_TOKEN],
        ] as const) {
          const blocked = await loopbackFetch(new URL(path, auth.env.GOOGLE_CLOUD_RUN_V2_CUSTOM_ENDPOINT), {
            method,
            headers: { Authorization: 'Bearer ' + token },
          });
          expect(blocked.status).toBe(403);
        }
        expect(upstream.mock.calls.length).toBe(calls);
        return runTofu(
          { kind: 'apply', planFile: file },
          { ...options, redact: auth.redact, env: { ...isolated, ...auth.env } },
        );
      });
    await plan('original.tfplan');
    live = replacement;
    etag = 'v2';
    const refused = await apply('original.tfplan', 'v1');
    expect(refused).toMatchObject({ attempted: true, accepted: false, rejected: true });
    expect(refused.result.exitCode).not.toBe(0);
    expect(live).toBe(replacement);
    await plan('replacement.tfplan');
    const removed = await apply('replacement.tfplan', 'v2');
    expect(removed.result.exitCode, removed.result.stderr).toBe(0);
    expect(removed.accepted).toBe(true);
    expect(live).toBeUndefined();
    expect(polls).toBeGreaterThan(0);
  } finally {
    reads.closeAllConnections();
    reads.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
}, 260_000);

const request: Parameters<ReturnType<typeof restrictToServiceRemoval>['apply']>[0] = {
  backend: gcpEngineBackend,
  auth: { env: {}, redact: [] },
  state: { provider: 'gcp', projectId: 'project', environmentId: 'environment', partition: 'environment' },
  planId: 'saved-plan',
  approvedAddresses: ['google_cloud_run_v2_service.old'],
  segment: {
    id: 'review', engine: 'opentofu', planDigest: 'fixture', configurationDigest: 'fixture',
    engineVersion: 'fixture', providerVersions: {}, addresses: ['google_cloud_run_v2_service.old'],
  },
};

it.each([[true, false], [false, true], [true, undefined], [true, null]] as const)('requires both the project approval and the caller’s saved-plan check', async (approved, originalCheck) => {
  // A runtime validator must explicitly approve, including validators from JavaScript callers.
  const readPlan = vi.fn(() => originalCheck as boolean);
  const projectReview = vi.fn(() => approved);
  const fake = {
    inspectState: vi.fn(),
    apply: vi.fn(async (input: { verifySavedPlan?: (raw: unknown) => boolean }) => {
      expect(input.verifySavedPlan?.('saved-plan')).toBe(false);
      return { outcomes: {}, diagnostics: [] };
    }),
  };
  const engine = restrictToServiceRemoval(fake, {
    nativeName: 'projects/sample-team-project/locations/us-central1/services/old', etag: 'v1', verifySavedPlan: projectReview,
  }, 'test-only-token');
  const result = await engine.apply({ ...request, verifySavedPlan: readPlan });
  expect(projectReview).toHaveBeenCalledOnce();
  expect(readPlan).toHaveBeenCalledTimes(approved ? 1 : 0);
  expect(result.outcomes['google_cloud_run_v2_service.old']).toBe('not_started');
});

it('keeps the service outcome unknown if the post-delete observation cannot be read', async () => {
  const nativeName = 'projects/sample-team-project/locations/us-central1/services/old';
  const localFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init?.method === 'DELETE') return Response.json({ name: 'projects/sample-team-project/locations/us-central1/operations/done', done: true });
    throw new Error('Post-delete verification unavailable');
  }));
  try {
    const engine = restrictToServiceRemoval({
      inspectState: vi.fn(),
      apply: async input => {
        expect(input.verifySavedPlan?.('saved')).toBe(true);
        const response = await localFetch(input.auth.env.GOOGLE_CLOUD_RUN_V2_CUSTOM_ENDPOINT + nativeName, {
          method: 'DELETE', headers: { authorization: 'Bearer ' + input.auth.env.GOOGLE_OAUTH_ACCESS_TOKEN },
        });
        expect(response.ok).toBe(true);
        return { outcomes: { 'google_cloud_run_v2_service.old': 'succeeded' }, diagnostics: [] };
      },
    }, { nativeName, etag: 'v1', verifySavedPlan: () => true }, 'test-only-token');
    expect(await engine.apply(request)).toMatchObject({ outcomes: { 'google_cloud_run_v2_service.old': 'unknown' } });
  } finally { vi.unstubAllGlobals(); }
});
