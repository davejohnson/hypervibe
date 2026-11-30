import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import * as googleSignIn from '../../domain/services/cloud-prepare.execute.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { createCommandContext } from '../context.js';
import { resolveEngineContext } from '../infrastructure-engine.js';

let directory: string;
afterEach(() => { SqliteAdapter.resetInstance(); SecretStore.resetInstance(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(directory, {recursive:true, force:true}); });

it('opens the cloned Google environment with the teammate’s Google identity and refuses a revoked or CI identity', async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-google-operator-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  initializeDatabase();
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({name:'site', defaultPlatform:'cloudrun', gitRemoteUrl:'https://github.com/acme/site'});
  const environment = ctx.repos.environments.create({projectId:project.id,name:'staging'});
  const cloud = 'site-project', region = 'us-central1', repository = 'acme/site';
  const googleOperator = {deployment:{id:'111111111111111111111',email:'deploy@site-project.iam.gserviceaccount.com'},
    runtime:{id:'222222222222222222222',email:'app@site-project.iam.gserviceaccount.com'}};
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, project.name, cloud, region]).slice(0,24);
  ctx.repos.environments.updatePlatformBindings(environment.id, {projectState:{version:1, project:project.id, environment:environment.id, repository,
    store:{provider:'gcp', project:cloud, region, bucket}, stage:'active', googleOperator, partitions:[{environmentId:environment.id,partition:'environment'}]}});
  const spec = projectSpecSchema.parse({version:1, project:'site',environments:{staging:{hosting:{provider:'cloudrun',gcpProjectId:cloud,region,managementState:'project'},services:{}}}});
  const signIn = vi.spyOn(googleSignIn,'getDefaultAdminAccessToken').mockResolvedValue('personal-token');
  const exchange = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + googleOperator.deployment.id + ':generateAccessToken');
    expect(JSON.parse(String(init?.body))).toEqual({scope:['https://www.googleapis.com/auth/cloud-platform'], lifetime:'3600s'});
    return new Headers(init?.headers).get('authorization') === 'Bearer personal-token'
      ? Response.json({accessToken:'deployment-token',expireTime:new Date(Date.now()+3600000).toISOString()})
      : Response.json({error:{code:403}}, {status:403});
  });
  vi.stubGlobal('fetch',exchange);
  const open = () => resolveEngineContext(ctx,project,spec,'staging');
  const ready = await open();
  expect(ready, JSON.stringify('blocked' in ready ? ready : {})).not.toHaveProperty('blocked');
  if ('blocked' in ready) return;
  expect(ready.auth.env).toEqual({GOOGLE_PROJECT:cloud,GOOGLE_OAUTH_ACCESS_TOKEN:'deployment-token'});
  expect(ready.auth.projectState?.(ready.state)?.backend).toMatchObject({gcs:{bucket}});
  expect(await ready.adapter.engineAccessToken()).toBe('deployment-token');
  for (const identity of ['revoked-human', 'github-release-identity']) {
    signIn.mockResolvedValue(identity);
    expect(await open()).toMatchObject({blocked:expect.stringContaining('Service Account Token Creator')});
  }
  expect(ctx.repos.connections.findAllByProvider('cloudrun')).toHaveLength(0);
  expect(exchange).toHaveBeenCalledTimes(3);
});
