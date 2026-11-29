import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { SqliteAdapter, initializeDatabase } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { ensureEngineBinary } from '../../adapters/engine/opentofu/install.js';
import { runTofu, type TofuCommand } from '../../adapters/engine/opentofu/runner.js';
import { engineStatePaths, ensureEngineStateDirectories, loadOrCreateStatePassphrase, encryptionEnvironment } from '../../adapters/engine/opentofu/workspace.js';
import { runLocalCommitRelease } from '../engine-release.js';
import { readRepoSpecFile, writeRepoSpecDocument } from '../../domain/spec/repo-spec-file.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as access from '../owner-vault-access.js';
import * as journals from '../../adapters/engine/opentofu/owner-journal.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';

const original = process.env.HYPERVIBE_DATA_DIR;
const dirs: string[] = [];
function folder() { const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hv-owner-command-')); dirs.push(dir); return dir; }
afterEach(() => {
  vi.restoreAllMocks(); SqliteAdapter.resetInstance(); SecretStore.resetInstance();
  if (original === undefined) delete process.env.HYPERVIBE_DATA_DIR; else process.env.HYPERVIBE_DATA_DIR=original;
  for (const dir of dirs) fs.rmSync(dir,{recursive:true,force:true});
});
const scope = {project:'site',repository:'example/site',repositoryId:'815',cloud:'aws' as const,account:'111122223333'};
const vault = {provider:'aws' as const, account:scope.account,region:'us-east-1',bucket:'site-private-state',
  key:'arn:aws:kms:us-east-1:111122223333:key/00000000-0000-4000-8000-000000000000'};
function device(dir: string, workspace = dir) {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); process.env.HYPERVIBE_DATA_DIR=dir;
  initializeDatabase();
  const ctx=createCommandContext(); const registry=createCommandRegistry(ctx);
  return {ctx, call: (id:string,input:Record<string,unknown>)=>runWithWorkspaceDirectories([workspace],()=>registry.execute(id,input))};
}

it.each([true, false])('reads and edits a feature branch without restoring personal records (locator present: %s)', async withLocator => {
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  try {
    const checkout = folder();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout });
    git('init', '--quiet', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/' + scope.repository);
    const settings = path.join(checkout, '.hypervibe/spec.json');
    fs.mkdirSync(path.dirname(settings));
    const spec = { version: 1, project: 'site', ownerState: { enabled: true },
      environments: { production: { hosting: { provider: 'aws' }, services: { web: { startCommand: 'node server.js' } } } } };
    fs.writeFileSync(settings, JSON.stringify(spec));
    if (withLocator) fs.writeFileSync(path.join(checkout, '.hypervibe/owner.json'), JSON.stringify({ version: 1, scope, vault, nativeId: 'fixture-vault' }));
    git('add', '.hypervibe');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Project settings');
    git('switch', '--quiet', '-c', 'feature/app');
    const local = device(folder(), checkout);
    const projects = withLocator ? [local.ctx.repos.projects.create({ name: 'neighbor' })] : [];
    const privateVault = vi.spyOn(access, 'verifyOwnerVault');
    const read = await local.call('hv_spec', {});
    expect(read, read.error?.message).toMatchObject({ ok: true, data: { revision: null, specSource: { kind: 'repo', path: settings }, spec } });

    const edit = await local.call('hv_spec', { project: 'site', spec: { environments: { production: { envVars: { APP_MODE: 'preview' } } } } });
    expect(edit, edit.error?.message).toMatchObject({ ok: true, data: { revision: null, changed: { environments: ['production'] } } });
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toMatchObject({ ...spec,
      environments: { production: { ...spec.environments.production, envVars: { APP_MODE: 'preview' } } } });
    const simultaneous = await Promise.all(['FIRST_SETTING', 'SECOND_SETTING'].map(key =>
      local.call('hv_spec', { project: 'site', spec: { environments: { production: { envVars: { [key]: 'committed' } } } } })));
    const acceptedKeys = ['FIRST_SETTING', 'SECOND_SETTING'].filter((_, index) => simultaneous[index]!.ok);
    expect(acceptedKeys.length).toBeGreaterThan(0);
    const savedEnvironment = JSON.parse(fs.readFileSync(settings, 'utf8')).environments.production.envVars;
    for (const key of acceptedKeys) expect(savedEnvironment[key], key).toBe('committed');
    for (const [index, result] of simultaneous.entries()) {
      if (result.ok) continue;
      expect(result.error?.message).toMatch(/read the latest settings and retry/i);
      const key = ['FIRST_SETTING', 'SECOND_SETTING'][index]!;
      expect((await local.call('hv_spec', { spec: { environments: { production: { envVars: { [key]: 'committed' } } } } })).ok).toBe(true);
    }
    expect(JSON.parse(fs.readFileSync(settings, 'utf8')).environments.production.envVars).toMatchObject({
      APP_MODE: 'preview', FIRST_SETTING: 'committed', SECOND_SETTING: 'committed',
    });
    const reviewed = fs.readFileSync(settings, 'utf8');
    const wrongCheckout = await local.call('hv_spec', { project: 'unrelated', spec: { project: 'unrelated', environments: {} } });
    expect(wrongCheckout.ok).toBe(false);
    for (const invalid of [
      { project: 'other' },
      { project: ' site ' },
      ...(!withLocator ? [{ ownerState: null }] : []),
      { secrets: { API_KEY: { principal: 'owner', value: 'fixture-private-value' } } },
    ]) {
      const rejected = await local.call('hv_spec', { project: 'site', spec: invalid });
      expect(rejected.ok).toBe(false);
      expect(JSON.stringify(rejected)).not.toContain('fixture-private-value');
    }
    expect(fs.readFileSync(settings, 'utf8')).toBe(reviewed);
    expect(git('status', '--short', '--untracked-files=all').toString().trim()).toBe('M .hypervibe/spec.json');
    if (withLocator) {
      expect(await local.call('hv_spec', { spec: { ownerState: null } })).toMatchObject({ ok: true });
    }
    expect((await local.call('hv_deploy', { project: 'site', env: 'production' })).ok).toBe(false);
    expect(local.ctx.repos.projects.findAll()).toEqual(projects);
    if (withLocator) {
      fs.writeFileSync(settings, '{');
      expect((await local.call('hv_spec', {})).error?.message).toContain('is not valid JSON');
    }
    expect(privateVault).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it('honors another process publishing the settings and refuses a redirected file', async () => {
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  try {
    const checkout = folder();
    execFileSync('git', ['init', '--quiet'], { cwd: checkout });
    const dir = path.join(checkout, '.hypervibe');
    fs.mkdirSync(dir);
    const settings = path.join(dir, 'spec.json');
    fs.writeFileSync(settings, JSON.stringify({ version: 1, project: 'site', environments: {} }));
    const original = readRepoSpecFile(checkout)!;
    const lock = settings + '.lock';
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      fs.writeFileSync(process.argv[1], 'another writer', { flag: 'wx' });
      process.stdout.write('ready');
      process.stdin.resume();
    `, lock]);
    const finished = once(holder, 'exit');
    try {
      await once(holder.stdout, 'data');
      expect(() => writeRepoSpecDocument(original.spec, checkout, original)).toThrow(/retry your change/i);
      expect(fs.readFileSync(lock, 'utf8')).toBe('another writer');
    } finally {
      holder.stdin.end();
      await finished;
    }
    expect(() => writeRepoSpecDocument(original.spec, checkout, original)).toThrow(/move the lock file aside/i);
    fs.renameSync(lock, path.join(checkout, 'interrupted-save'));
    expect(() => writeRepoSpecDocument(original.spec, checkout, original)).not.toThrow();

    const latest = readRepoSpecFile(checkout)!;
    const replacement = path.join(checkout, 'other');
    fs.renameSync(dir, replacement);
    fs.symlinkSync(replacement, dir, 'dir');
    expect(() => writeRepoSpecDocument(latest.spec, checkout, latest)).toThrow(/retry your change/i);
    expect(fs.readdirSync(replacement)).toEqual(['spec.json']);
  } finally { vi.unstubAllEnvs(); }
});

it.each(['replacement', 'original'] as const)('connects GitHub from the %s checkout before opening its owner vault', async machine => {
  const checkout = folder();
  execFileSync('git', ['init', '--quiet'], { cwd: checkout });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/' + scope.repository], { cwd: checkout });
  const spec = { version: 1, project: scope.project, ownerState: { enabled: true },
    environments: { production: { hosting: { provider: 'aws' }, services: { web: { startCommand: 'node server.js' } } } } };
  const local = device(folder(), checkout);
  const verify = vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'fixture-owner' });
  const repository = vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({
    full_name: scope.repository, id: Number(scope.repositoryId), default_branch: 'main',
  });
  const reference = path.join(folder(), '.env');
  fs.writeFileSync(reference, 'HYPERVIBE_GITHUB_TOKEN=fixture-only\n');
  const connection = { provider: 'github', scope: scope.repository, credentialsRef: 'dotenv:' + reference + '#HYPERVIBE_GITHUB_TOKEN' };
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  try {
    if (machine === 'replacement') {
      fs.mkdirSync(path.join(checkout, '.hypervibe'));
      fs.writeFileSync(path.join(checkout, '.hypervibe/spec.json'), JSON.stringify(spec));
      fs.writeFileSync(path.join(checkout, '.hypervibe/owner.json'), JSON.stringify({ version: 1, scope, vault, nativeId: 'fixture-vault' }));
    } else {
      const project = local.ctx.repos.projects.create({ name: scope.project, gitRemoteUrl: 'https://github.com/' + scope.repository });
      expect(await local.call('hv_spec', { project: scope.project, spec })).toMatchObject({ ok: true });
      local.ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    }
    const projects = local.ctx.repos.projects.findAll();
    const ownerReview = () => machine === 'replacement'
      ? local.call('hv_status', { project: scope.project, scope: 'owner-state' })
      : local.call('hv_plan', { project: scope.project, scope: 'owner-state', env: 'production', ownerVault: vault });
    const hint = (await ownerReview()).error?.message;
    expect(hint).toContain('Connect GitHub');
    expect(hint).toContain('scope="' + scope.repository + '"');
    expect(await local.call('hv_connections', { provider: 'github', action: 'describe', scope: scope.repository })).toMatchObject({
      ok: true, data: { connectionSetup: { recommendedSetupUrl: expect.stringContaining('github.com') } },
    });
    for (const input of [{ ...connection, scope: 'example/other' }, { ...connection, scope: 'example/*' },
      { ...connection, scope: undefined }, { provider: 'github', action: 'remove', scope: scope.repository }]) {
      expect(await local.call('hv_connections', input)).toMatchObject({ ok: false });
    }
    expect(verify).not.toHaveBeenCalled();
    verify.mockResolvedValueOnce({ success: false, error: 'GitHub rejected the test credential' });
    expect(await local.call('hv_connections', connection)).toMatchObject({ ok: false });
    expect((await ownerReview()).error?.message).toContain('Connect GitHub');
    expect(repository).not.toHaveBeenCalled();
    const connected = await local.call('hv_connections', { ...connection, ...(machine === 'replacement' ? {} : { action: 'add' }) });
    expect(connected, connected.error?.message).toMatchObject({ ok: true, data: { scope: scope.repository, status: 'verified' } });
    expect(verify).toHaveBeenCalledTimes(2);
    expect((await ownerReview()).error?.message).toContain('awsOwnerAccount');
    expect(repository).toHaveBeenCalledWith('example', 'site');
    expect((await local.call('hv_deploy', { project: scope.project, env: 'production' })).error?.message).toContain('portable project');
    expect(await local.call('hv_spec', { project: scope.project, spec })).toMatchObject({ ok: machine === 'replacement' });
    expect(local.ctx.repos.projects.findAll()).toEqual(projects);
  } finally { vi.unstubAllEnvs(); }
});

it('enrolls through plan and apply, restores the exact checkpoint with the first machine offline, and refreshes stale devices before their next write',async()=>{
  const source=folder(), target=folder(), remote=path.join(folder(),'owner.tfstate');
  vi.spyOn(access,'verifyOwnerVault').mockResolvedValue({scope,auth:{env:{},redact:[]},nativeId:'immutable-owner-id',principal:'owner',principalId:'identity'});
  // A random test key stands in for the cloud KMS key. Both devices use real encrypted state and plans.
  const journalEncryption = [
    'key_provider "pbkdf2" "fixture" {', `  passphrase = "${randomBytes(32).toString('hex')}"`,
    '  iterations = 200000', '}',
    'method "aes_gcm" "fixture" { keys = key_provider.pbkdf2.fixture }',
    'state {', '  method = method.aes_gcm.fixture', '  enforced = true', '}',
    'plan {', '  method = method.aes_gcm.fixture', '  enforced = true', '}',
  ].join('\n');
  vi.spyOn(journals, 'ownerJournalSettings').mockReturnValue({backend: {local: {path: remote}}, encryption: journalEncryption});
  const checkout=folder();
  execFileSync('git',['init','--quiet','-b','main'],{cwd:checkout});
  execFileSync('git',['remote','add','origin','https://github.com/'+scope.repository],{cwd:checkout});
  const a=device(source,checkout);
  const project=a.ctx.repos.projects.create({name:scope.project,gitRemoteUrl:'https://github.com/'+scope.repository,defaultPlatform:'aws'});
  const saved = await a.call('hv_spec',{project:'site',spec:{project:'site',version:1,ownerState:{enabled:true},environments:{production:{hosting:{provider:'aws'},services:{web:{startCommand:'node server.js'}}}}}});
  expect(saved,JSON.stringify(saved)).toMatchObject({ok:true});
  const env = a.ctx.repos.environments.create({projectId:project.id, name:'production', platformBindings:{provider:'aws',projectId:scope.account, engine:{kind:'opentofu'}}});
  const checkResource = async (dir:string,create:boolean) => {
    const engine = await ensureEngineBinary();
    if (!engine.ok) throw new Error(engine.error);
    const state=engineStatePaths({provider:'aws',projectId:project.id,environmentId:env.id,partition:'environment'},dir);
    ensureEngineStateDirectories(state);
    const pass=loadOrCreateStatePassphrase(state,createCommandContext().secretStore);
    const work=folder();
    fs.writeFileSync(path.join(work,'main.tf.json'),JSON.stringify({terraform:{backend:{local:{path:state.statePath}}},
      resource:{terraform_data:{site:{input:'retained-workload'}}}}));
    const run=(command:TofuCommand)=>runTofu(command,{binary:engine.binary,workingDirectory:work,env:encryptionEnvironment(pass),redact:[pass]});
    expect((await run({kind:'init'})).exitCode).toBe(0);
    const plan=await run({kind:'plan',out:'review.tfplan'});expect(plan.exitCode).toBe(create?2:0);
    if(create) expect((await run({kind:'apply',planFile:'review.tfplan'})).exitCode).toBe(0);
    return JSON.parse((await run({kind:'show-state'})).stdout).values.root_module.resources[0].values.id;
  };
  const originalResource=await checkResource(source,true);
  const commit='a'.repeat(40), image='registry.example/site@sha256:'+'b'.repeat(64);
  const recordedSpec=new SpecStore().getForInspection(project)!;
  const release=async(firstImage:boolean, revision=commit)=>runLocalCommitRelease({project,spec:recordedSpec.spec,environmentName:'production',specRevision:recordedSpec.revision},
    {commitSha:revision,archive:Buffer.from('fixture'),uncommittedChangesExcluded:false},['web'],{cloudName:'AWS',provider:'aws',environmentId:env.id,
      buildPhrase:'for the recovery fixture',firstImage,createdNoun:'services',resourceOf:()=>originalResource,build:async()=>({image}),
      recordImage:()=>{},releaseWorkload:async({name})=>({service:name,status:'released',message:'Deployed the fixture',imageUri:image})});
  expect(await release(false)).toHaveProperty('applyRunId');
  expect(await release(true,'c'.repeat(40))).toHaveProperty('applyRunId');
  const ownerInput={project:'site',ownerVault:vault,scope:'owner-state'};
  const enroll=await a.call('hv_plan',{...ownerInput,env:'production'});
  expect(enroll,enroll.error?.message).toMatchObject({ok:true,data:{confirmActions:['owner-state:enroll:site']}});
  const review=enroll.data as {planId:string;confirmActions:string[]};
  const applied=await a.call('hv_apply',{project:'site',planId:review.planId,confirmActions:review.confirmActions});
  expect(applied,JSON.stringify(applied)).toMatchObject({ok:true,data:{applied:true}});
  const locator=JSON.parse(fs.readFileSync(path.join(checkout,'.hypervibe','owner.json'),'utf8'));
  expect(Object.keys(locator).sort()).toEqual(['nativeId','scope','vault','version']);
  const offline=source+'-offline', offlineCheckout=checkout+'-offline';
  fs.renameSync(source,offline);fs.renameSync(checkout,offlineCheckout);dirs.push(offline,offlineCheckout);
  const b=device(target);
  const recover={...ownerInput,repository:scope.repository};
  const inspect=await b.call('hv_status',recover);
  expect(inspect,inspect.error?.message).toMatchObject({ok:true,data:{project:'site',activeOperation:null}});
  expect(inspect.data).toMatchObject({environments:[{name:'production',recordedRelease:{commit,
    workloads:[{service:'web',imageDigest:'sha256:'+'b'.repeat(64)}]}}]});
  expect(b.ctx.repos.projects.findAll()).toHaveLength(0);
  const restore=async(current:ReturnType<typeof device>)=>{
    const plan=await current.call('hv_plan',{...recover,intent:'restore'});
    expect(plan,JSON.stringify(plan)).toMatchObject({ok:true,data:{confirmActions:['owner-state:restore:site']}});
    const info=plan.data as typeof review;
    expect(await current.call('hv_apply',{planId:info.planId,confirmActions:[]})).toMatchObject({ok:false});
    const restored=await current.call('hv_apply',{planId:info.planId,confirmActions:info.confirmActions});
    expect(restored,JSON.stringify(restored)).toMatchObject({ok:true,data:{restored:true}});
  };
  await restore(b);
  expect(await checkResource(target,false)).toBe(originalResource);
  expect(b.ctx.repos.projects.findByName('site')?.id).toBe(project.id);
  // Health must not import a changed checkout spec and leave the owner checkpoint divergent.
  const drifted=folder();
  execFileSync('git',['init','--quiet','-b','main'],{cwd:drifted});
  execFileSync('git',['remote','add','origin','https://github.com/'+scope.repository],{cwd:drifted});
  fs.mkdirSync(path.join(drifted,'.hypervibe'));
  fs.writeFileSync(path.join(drifted,'.hypervibe','spec.json'),JSON.stringify({...recordedSpec.spec,ownerState:undefined}));
  const revisions=()=>SqliteAdapter.currentDatabase()!.prepare('SELECT COUNT(*) AS n FROM project_specs WHERE project_id=?').get(project.id);
  const prior=revisions();
  const healthDevice=device(target,drifted);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC','0');
  try {
    expect(await healthDevice.call('hv_health',{project:'site',env:'production'})).toMatchObject({ok:false});
    expect(revisions()).toEqual(prior);
  }
  finally { vi.unstubAllEnvs(); }
  // Saving a spec goes through the same command-wide lease as planning, applying and deploying.
  const changed=await b.call('hv_spec',{project:'site',spec:{environments:{production:{envVars:{APP_MODE:'reviewed'}}}}});
  expect(changed,JSON.stringify(changed)).toMatchObject({ok:true});
  fs.renameSync(offline,source);
  const back=device(source);
  expect(await back.call('hv_spec',{project:'  site  ',spec:{}})).toMatchObject({ok:false,error:{message:expect.stringMatching(/stale/)}});
  await restore(back);
  const next=await back.call('hv_spec',{project:'site',spec:{environments:{production:{envVars:{APP_MODE:'refreshed'}}}}});
  expect(next,JSON.stringify(next)).toMatchObject({ok:true});
  await restore(device(target));
}, 360_000);
