import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import * as googleSignIn from '../../domain/services/cloud-prepare.execute.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { createCommandContext } from '../context.js';
import { planGcpSharedDatabaseRemoval } from '../gcp-shared-database-removal.js';

describe('planGcpSharedDatabaseRemoval Google authentication', () => {
  let dir: string;
  const repository = 'acme/invoice-app';
  const gcpProject = 'invoice-prod-123';
  const region = 'us-central1';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-shared-db-removal-'));
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    initializeDatabase();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setupProject(withOperator = true) {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'invoice-app', defaultPlatform: 'cloudrun', gitRemoteUrl: `https://github.com/${repository}` });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production-gcp' });
    const deploymentEmail = `hv-deploy@${gcpProject}.iam.gserviceaccount.com`;
    const bucket = 'hv-state-' + canonicalJsonSha256([repository, project.name, gcpProject, region]).slice(0, 24);
    const projectState = withOperator ? {
      version: 1, project: project.id, environment: env.id, repository, stage: 'active',
      store: { provider: 'gcp', project: gcpProject, region, bucket },
      googleOperator: {
        deployment: { id: '111111111111111111111', email: deploymentEmail },
        runtime: { id: '222222222222222222222', email: `hv-runtime@${gcpProject}.iam.gserviceaccount.com` },
      },
      partitions: [{ environmentId: env.id, partition: 'environment' }],
    } : undefined;
    ctx.repos.environments.updatePlatformBindings(env.id, {
      provider: 'cloudrun', projectId: gcpProject, environmentId: region,
      ...(projectState ? { projectState } : {}),
    });
    return { ctx, project, env, deploymentEmail };
  }

  function saveRepoKey(ctx: ReturnType<typeof createCommandContext>, projectId: string, clientEmail: string) {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const connection = ctx.repos.connections.upsert({
      provider: 'cloudrun',
      scope: repository,
      credentialsEncrypted: ctx.secretStore.encryptObject({
        projectId,
        credentials: JSON.stringify({ type: 'service_account', project_id: projectId, client_email: clientEmail, private_key: privateKey }),
      }),
    });
    ctx.repos.connections.updateStatus(connection.id, 'verified');
  }

  it('uses the verified repository deployment key for the matching Google project instead of ADC impersonation', async () => {
    const { ctx, project, deploymentEmail } = setupProject(true);
    saveRepoKey(ctx, gcpProject, deploymentEmail);
    const admin = vi.spyOn(googleSignIn, 'getDefaultAdminAccessToken').mockResolvedValue('personal-token');
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      calls.push(target);
      if (target.includes(':generateAccessToken')) return Response.json({ error: { code: 403 } }, { status: 403 });
      if (target === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'deploy-token', expires_in: 3600 });
      if (target.startsWith(`https://sqladmin.googleapis.com/v1/projects/${gcpProject}/instances`)
        && new Headers(init?.headers).get('Authorization') === 'Bearer deploy-token') {
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }));

    const result = await planGcpSharedDatabaseRemoval(ctx, { project, specRevision: 1 });
    expect(result).toEqual({ blocked: [`${project.name} has no shared database server in ${gcpProject} (${region}). There is nothing to remove.`] });
    expect(admin).not.toHaveBeenCalled();
    expect(calls.some(url => url.includes(':generateAccessToken'))).toBe(false);
    expect(calls).toContain('https://oauth2.googleapis.com/token');
  });

  it('uses project operator impersonation when no deployment key is saved locally', async () => {
    const { ctx, project } = setupProject(true);
    vi.spyOn(googleSignIn, 'getDefaultAdminAccessToken').mockResolvedValue('personal-token');
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes(':generateAccessToken')) {
        return Response.json({ accessToken: 'impersonated-token', expireTime: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (target.startsWith(`https://sqladmin.googleapis.com/v1/projects/${gcpProject}/instances`)
        && new Headers(init?.headers).get('Authorization') === 'Bearer impersonated-token') {
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }));

    const result = await planGcpSharedDatabaseRemoval(ctx, { project, specRevision: 1 });
    expect(result).toEqual({ blocked: [`${project.name} has no shared database server in ${gcpProject} (${region}). There is nothing to remove.`] });
  });

  it('refuses a repository key that belongs to a different Google project', async () => {
    const { ctx, project } = setupProject(false);
    saveRepoKey(ctx, 'other-gcp-proj', 'hv-deploy@other-gcp-proj.iam.gserviceaccount.com');
    const provider = vi.fn(() => { throw new Error('Unexpected provider request'); });
    vi.stubGlobal('fetch', provider);

    const result = await planGcpSharedDatabaseRemoval(ctx, { project, specRevision: 1 });
    expect(result).toMatchObject({ blocked: [expect.stringContaining(`no saved access to Google Cloud project ${gcpProject}`)] });
    expect(provider).not.toHaveBeenCalled();
  });
});
