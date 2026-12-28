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
import { CommandRegistry } from '../commands.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { launchEnvironment } from '../launch.js';
import { engineGcpAdapter, resolveEngineContext } from '../infrastructure-engine.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';

let directory: string;
afterEach(() => { SqliteAdapter.resetInstance(); SecretStore.resetInstance(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(directory, {recursive:true, force:true}); });

it.each([true, false])('inspects a selected project operator with a hosting project pin of %s', async pinned => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-worker-operator-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  initializeDatabase();
  const ctx = createCommandContext();
  const repository = 'acme/site';
  const project = ctx.repos.projects.create({ name: 'site', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/' + repository });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const projectId = 'site-project';
  const region = 'us-central1';
  const googleOperator = {
    deployment: { id: '111111111111111111111', email: 'deployer@site-project.iam.gserviceaccount.com' },
    runtime: { id: '222222222222222222222', email: 'runtime@site-project.iam.gserviceaccount.com' },
  };
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, project.name, projectId, region]).slice(0, 24);
  const state = { version: 1, project: project.id, environment: environment.id, repository, stage: 'active',
    store: { provider: 'gcp', project: projectId, region, bucket }, googleOperator,
    partitions: [{ environmentId: environment.id, partition: 'environment' }] };
  ctx.repos.environments.updatePlatformBindings(environment.id, { projectState: state });
  new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
    environments: { staging: { hosting: { provider: 'cloudrun', ...(pinned && { gcpProjectId: projectId }), region, managementState: 'project' }, services: {} } } }));
  if (pinned) {
    const key = ctx.repos.connections.create({ provider: 'cloudrun', scope: repository,
      credentialsEncrypted: ctx.secretStore.encryptObject({ projectId, credentials: JSON.stringify({ type: 'service_account',
        project_id: projectId, client_email: 'other-deployer@site-project.iam.gserviceaccount.com' }) }) });
    ctx.repos.connections.updateStatus(key.id, 'verified');
  }
  let deployId = googleOperator.deployment.id;
  const reads = vi.fn<typeof fetch>(async (url, init) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    const projectName = 'projects/12345';
    if (path.endsWith('/projects/' + projectId) && !init?.method?.match(/POST|PUT|PATCH|DELETE/)) {
      return Response.json({ name: projectName, projectId, state: 'ACTIVE' });
    }
    for (const { id, email } of Object.values(googleOperator)) {
      if (path.endsWith('/serviceAccounts/' + email)) {
        return Response.json({ name: 'projects/' + projectId + '/serviceAccounts/' + email, projectId, email,
          uniqueId: email === googleOperator.deployment.email ? deployId : id });
      }
    }
    if (path.endsWith(':getIamPolicy') && init?.method === 'POST') return Response.json({ etag: 'a' });
    if (path.endsWith('/services/workflows.googleapis.com')) {
      const service = 'workflows.googleapis.com';
      return Response.json({ name: projectName + '/services/' + service, parent: projectName, state: 'ENABLED', config: { name: service } });
    }
    throw new Error('Unexpected provider request');
  });
  vi.stubGlobal('fetch', reads);
  const commands = new CommandRegistry();
  registerConnectionsTools(commands, ctx);
  const input = { project: project.name, environment: environment.name, provider: 'cloudrun', action: 'prepare', workerAccess: 'check', adminAccessToken: 'read-token' };
  const result = await commands.execute('hv_connections', input);
  expect(result).toMatchObject({ ok: true, data: { mode: 'inspection', workerAccessObservation: { checks: expect.arrayContaining([
    expect.objectContaining({ member: 'serviceAccount:' + googleOperator.deployment.email, role: 'roles/workflows.editor', status: 'absent' }),
    expect.objectContaining({ member: 'serviceAccount:' + googleOperator.runtime.email, role: 'roles/iam.serviceAccountUser', status: 'absent' }),
  ]) } } });
  const observedPaths = reads.mock.calls.map(([url]) => decodeURIComponent(new URL(String(url)).pathname));
  for (const { email } of Object.values(googleOperator)) expect(observedPaths.some(path => path.endsWith('/serviceAccounts/' + email))).toBe(true);
  deployId = '333333333333333333333';
  expect(await commands.execute('hv_connections', input)).toMatchObject({ ok: true, data: { workerAccessObservation: { checks: expect.arrayContaining([
    expect.objectContaining({ member: 'serviceAccount:' + googleOperator.deployment.email, role: 'roles/workflows.editor', status: 'unknown' }),
  ]) } } });
  reads.mockClear();
  expect(await commands.execute('hv_connections', { ...input, deployServiceAccountEmail: 'replacement@site-project.iam.gserviceaccount.com' })).toMatchObject({ ok: false });
  ctx.repos.environments.updatePlatformBindings(environment.id, { projectState: { ...state, repository: 'someone/else' } });
  expect(await commands.execute('hv_connections', input)).toMatchObject({ ok: false });
  expect(reads).not.toHaveBeenCalled();
});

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
  // The owner's computer holds the key of the recorded deployment account itself: it uses the key, with no personal sign-in.
  const own = ctx.repos.connections.create({ provider:'cloudrun',scope:repository,
    credentialsEncrypted:ctx.secretStore.encryptObject({ projectId:cloud, credentials:JSON.stringify({ type:'service_account',
      project_id:cloud,client_email:googleOperator.deployment.email }) }) });
  ctx.repos.connections.updateStatus(own.id,'verified');
  const keyed = vi.spyOn(CloudRunAdapter.prototype,'connect').mockResolvedValue(undefined);
  const before = exchange.mock.calls.length;
  expect(await engineGcpAdapter(project, spec.environments.staging!.hosting, ctx.repos.environments.findById(environment.id))).toBeInstanceOf(CloudRunAdapter);
  expect(keyed).toHaveBeenCalledWith(expect.objectContaining({ projectId: cloud }), expect.anything());
  expect(exchange.mock.calls.length).toBe(before);
  keyed.mockRestore();
  ctx.repos.connections.delete(own.id);
  const key = ctx.repos.connections.create({ provider:'cloudrun',scope:repository,
    credentialsEncrypted:ctx.secretStore.encryptObject({ projectId:cloud, credentials:JSON.stringify({ type:'service_account',
      project_id:cloud,client_email:'other-deployer@site-project.iam.gserviceaccount.com' }) }) });
  ctx.repos.connections.updateStatus(key.id,'verified');
  // Exercise real preparation member selection, stopping before administrator access.
  const prepare = googleSignIn.runCloudPrepare;
  const regionPreparation = vi.spyOn(googleSignIn,'runCloudPrepare').mockImplementation(params =>
    prepare({ ...params, authorization: { mode: 'explicit_confirm' }, adminAuth:undefined }));
  const launched = await launchEnvironment(ctx,{project,spec,specRevision:1,environmentName:'staging'});
  expect(launched).toMatchObject({status:'blocked',message:expect.stringContaining('deploy service account email')});
  expect(launched).not.toHaveProperty('details.plan');
  new ProjectSpecRepository().insert(project.id,1,spec);
  const commands = new CommandRegistry();
  registerConnectionsTools(commands,ctx);
  const reviewed = await commands.execute('hv_connections',{project:project.name,environment:'staging',provider:'cloudrun',action:'prepare'});
  expect(reviewed).toMatchObject({ok:false,error:{message:expect.stringContaining('deploy service account email')}});
  for (const identity of ['revoked-human', 'github-release-identity']) {
    signIn.mockResolvedValue(identity);
    expect(await open()).toMatchObject({blocked:expect.stringContaining('Service Account Token Creator')});
  }
  ctx.repos.environments.updatePlatformBindings(environment.id,{projectState:{stage:'active'}});
  const malformed = await commands.execute('hv_connections',{project:project.name,environment:'staging',provider:'cloudrun',action:'prepare'});
  expect(malformed).toMatchObject({ok:false,error:{message:expect.stringContaining('deploy service account email')}});
  regionPreparation.mockRestore();
  expect(ctx.repos.connections.findAllByProvider('cloudrun')).toHaveLength(1);
  expect(exchange).toHaveBeenCalledTimes(4);
});
