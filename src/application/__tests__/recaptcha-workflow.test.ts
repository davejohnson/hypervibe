import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import '../providers.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as gcp from '../infrastructure-engine.js';
import * as tofu from '../engine-shared.js';
import * as secrets from '../engine-secrets.js';
import { hashEnvValue } from '../../domain/ports/observe.port.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { GoogleRecaptcha } from '../../adapters/providers/gcp/recaptcha.client.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { projectStateBindingSchema, storeIdentity } from '../../domain/spec/project-engine-state.js';

const project = 'website', googleProject = 'fixture-project', number = '123456789';
const siteKey = 'example_public_site_key', legacySecret = 'example_private_legacy_secret';
const selected = { googleProjectId: googleProject, allowedDomains: ['staging.example.org'], siteKeySlot: 'WEBSITE_ID', legacySecretSlot: 'SERVER_KEY' };
const fields = { WEBSITE_ID: { ownership: 'delegated', principal: 'google', environments:['staging'] },
  SERVER_KEY: { ownership:'delegated', principal:'google', environments:['staging'] } };
const environment = { hosting:{provider:'aws'},services:{web:{}},recaptcha:selected };
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance();
  for (const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true});
});

async function website(legacy: boolean, hosting = environment.hosting) {
  const dir = mkdtempSync(path.join(tmpdir(),'hv-key-workflow-')); dirs.push(dir);
  vi.stubEnv('HYPERVIBE_DATA_DIR',dir);
  SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(dir,'state.db')).migrate();
  const ctx = createCommandContext(), commands = createCommandRegistry(ctx);
  ctx.repos.projects.create({ name:project,gitRemoteUrl:'https://github.com/example/website.git',defaultPlatform:'aws' });
  const call = async (name: string, args: Record<string,unknown>) => {
    const out = await commands.execute(name,{project,...args});
    expect(JSON.stringify(out)).not.toContain(legacySecret);
    expect(JSON.stringify(out)).not.toContain(siteKey);
    expect(out.ok,JSON.stringify(out.error)).toBe(true);
    return out.data as { applied?:boolean; planId:string;confirmActions:string[];htmlPath?:string;
      receipts?:{status:string;data?:{destinationPlanId:string;confirmActions:string[];changedSlots:string[];htmlPath?:string}}[] };
  };
  const { legacySecretSlot, ...siteOnly } = selected;
  await call('hv_spec',{spec:{gitRemoteUrl:'https://github.com/example/website.git',
    environments:{staging:{...environment,hosting,recaptcha:legacy ? selected : siteOnly}},
    secrets:legacy ? fields : { WEBSITE_ID:fields.WEBSITE_ID }}});
  const owner = canonicalJsonSha256(['example/website','staging']).slice(0,48);
  const native = { name:`projects/${number}/keys/${siteKey}`,displayName:'Existing website',createTime:'2025-11-04T16:30:00Z',
    labels:{'hypervibe-recaptcha-owner':owner}, webSettings:{integrationType:'SCORE',allowedDomains:selected.allowedDomains} };
  let privateReads = 0;
  let apiEnabled = false;
  vi.stubGlobal('fetch',vi.fn(async (url: string) => {
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/' + googleProject) {
      return Response.json({name:'projects/' + number,projectId:googleProject,state:'ACTIVE'});
    }
    const keyUrl = `https://recaptchaenterprise.googleapis.com/v1/projects/${googleProject}/keys/${siteKey}`;
    if (url === `https://recaptchaenterprise.googleapis.com/v1/projects/${googleProject}/keys?pageSize=1000`) return Response.json({keys:[native]});
    if (url === keyUrl) return apiEnabled ? Response.json(native) : Response.json({ error: { details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED',
      metadata: { service: 'recaptchaenterprise.googleapis.com', consumer: 'projects/' + number },
    }] } }, { status: 403 });
    if (url === keyUrl + ':retrieveLegacySecretKey') { privateReads++; return Response.json({legacySecretKey:legacySecret}); }
    throw new Error('Unexpected fixture request.');
  }));
  vi.spyOn(gcp,'engineGcpAdapter').mockResolvedValue({engineConnection:()=>({projectId:googleProject}),
    engineAccessToken:async ()=>'synthetic'} as never);
  const inspectState = vi.fn(async (): Promise<{ok:true;present:boolean;value?:string}> => ({ok:true,present:true,value:siteKey}));
  const plan = vi.fn(async (_input: { configuration: EngineConfiguration }) => ({ok:true,actions:[{type:'noop'}],blockers:[],unmanagedDeletes:[]}));
  vi.spyOn(tofu,'openTofuEngine').mockResolvedValue({ inspectState, plan } as never);
  const values = new Map<string,string>();
  vi.spyOn(secrets,'engineSecretStore').mockResolvedValue({name:'AWS Parameter Store',observe:async()=>'absent',
    nativeSecretId:key=>'arn:aws:ssm:us-west-2:123456789012:parameter/web/staging/'+key,
    inspectValueHash:async key => values.has(key)?hashEnvValue(values.get(key)!):null,
    write:async(key,value)=>{values.set(key,value);return undefined;}});
  const blocked = await commands.execute('hv_plan', { project, env: 'staging', scope: 'recaptcha-install' });
  expect(blocked.error?.message).toContain('hv_connections action="prepare" provider="google-recaptcha" project="website" environment="staging"');
  apiEnabled = true;
  return { ctx, commands, call, values, native, reads: () => privateReads, inspectState, plan };
}

async function transferredWebsite(hostProject = googleProject) {
  const region = 'us-central1', repository = 'builder/website';
  const hosting = {provider:'cloudrun',managementState:'project',region,gcpProjectId:hostProject};
  const fixture = await website(true, hosting);
  const { projects, environments } = fixture.ctx.repos;
  const app = projects.findByName(project)!;
  const env = environments.findByProjectAndName(app.id, 'staging')!;
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, project, hostProject, region]).slice(0,24);
  const state = projectStateBindingSchema.parse({version:1, repository, project:app.id, environment:env.id, stage:'active',
    store:{provider:'gcp',project:hostProject,region,bucket}, partitions:[{environmentId:env.id,partition:'environment'}]});
  const receipt = {repository:'example/website',repositoryId:725,store:storeIdentity(state)};
  const bind = (githubTransfer: unknown, projectState = state) => environments.updatePlatformBindings(env.id, {projectState,githubTransfer});
  bind(receipt);
  // Existing Google label from before the repository moved.
  const owner = 'ab3dc071ab0247c86a5b2ec661d0f97ddffbef5c662197a9';
  fixture.native.labels['hypervibe-recaptcha-owner'] = owner;
  return {...fixture, owner, receipt, bind, state};
}

it('keeps a managed key unchanged across a verified transfer and rechecks the receipt before reading secrets', async () => {
  const { call, plan, owner, bind, receipt, reads, values } = await transferredWebsite();
  const verified = await call('hv_plan', {env:'staging',scope:'recaptcha'});
  expect(verified.confirmActions).toEqual([]);
  expect(plan.mock.calls[0]?.[0].configuration.files['key.tf.json']).toMatchObject({
    resource:{google_recaptcha_enterprise_key:{website:{labels:{'hypervibe-recaptcha-owner':owner}}}},
  });
  const prepare = await call('hv_plan', {env:'staging',scope:'recaptcha-install'});
  expect(prepare.confirmActions).toHaveLength(1);
  bind({...receipt, store:'different-store'});
  const result = await call('hv_apply', {planId:prepare.planId,confirmActions:prepare.confirmActions});
  expect(result.applied).toBe(false);
  expect(reads()).toBe(0);
  expect(values.size).toBe(0);
});

it('rejects an unverified move, a different target, an inactive store and another environment’s label', async () => {
  const { commands, native, plan, bind, receipt, state } = await transferredWebsite();
  const refused = async () => {
    const result = await commands.execute('hv_plan', {project, env:'staging',scope:'recaptcha'});
    expect(result).toMatchObject({ok:false,error:{code:'VALIDATION'}});
    expect(plan).not.toHaveBeenCalled();
  };
  bind(undefined);
  await refused();
  bind({...receipt,repository:'elsewhere/website'});
  await refused();
  bind(receipt,{...state,stage:'transfer'});
  await refused();
  bind(receipt);
  native.labels['hypervibe-recaptcha-owner'] = canonicalJsonSha256([state.repository,'production']).slice(0,48);
  await refused();
  native.labels['hypervibe-recaptcha-owner'] = canonicalJsonSha256(['example/website','staging']).slice(0,48);
  expect(await commands.execute('hv_plan', {project,env:'staging',scope:'recaptcha'})).toMatchObject({ok:true});
});

it('does not extend a transfer to a key in a separate Google project', async () => {
  const { commands, plan } = await transferredWebsite('hosting-only');
  const result = await commands.execute('hv_plan', {project,env:'staging',scope:'recaptcha'});
  expect(result).toMatchObject({ok:false,error:{message:expect.stringContaining('cannot be adopted')}});
  expect(plan).not.toHaveBeenCalled();
});

it('does not create a duplicate or adopt a former owner’s key by name when private state is missing', async () => {
  const { commands, call, native, inspectState, plan, reads, bind, receipt, state } = await transferredWebsite();
  inspectState.mockResolvedValue({ok:true,present:false});
  const preview = () => commands.execute('hv_plan', {project,env:'staging',scope:'recaptcha'});
  bind(receipt,{...state,stage:'transfer'});
  expect(await preview()).toMatchObject({ok:false,error:{message:expect.stringContaining('Restore its private Google key state')}});
  expect(plan).not.toHaveBeenCalled();
  bind(undefined);
  expect(await preview()).toMatchObject({ok:false,error:{message:expect.stringContaining('Restore its private Google key state')}});
  bind(receipt);
  expect(await preview()).toMatchObject({ok:false,error:{message:expect.stringContaining('Restore its private Google key state')}});
  await call('hv_spec', {spec:{environments:{staging:{recaptcha:{existingKey:native.name}}}}});
  expect(await preview()).toMatchObject({ok:false,error:{message:expect.stringContaining('cannot be adopted')}});
  expect(plan).not.toHaveBeenCalled();
  expect(reads()).toBe(0);
});

it('upgrades an existing declaration without reusing its private read approval or changing either stored value', async () => {
  const { commands, call, values, reads } = await website(true);
  values.set('WEBSITE_ID', siteKey);
  values.set('SERVER_KEY', legacySecret);
  const plan = () => call('hv_plan', {env:'staging', scope:'recaptcha-install'});
  const old = await plan();
  expect(old.confirmActions).toHaveLength(1);
  await call('hv_spec', {spec:{
    environments:{staging:{recaptcha:{legacySecretSlot:null}}},
    secrets:{SERVER_KEY:null},
  }});
  const stale = await commands.execute('hv_apply', {project, planId:old.planId, confirmActions:old.confirmActions});
  expect(stale).toMatchObject({ok:false, error:{code:'VALIDATION', message:expect.stringMatching(/spec.*changed/i)}});
  const current = await plan();
  expect(current.confirmActions).toEqual([]);
  expect(values).toEqual(new Map([['WEBSITE_ID',siteKey],['SERVER_KEY',legacySecret]]));
  expect(reads()).toBe(0);
});

it('installs just the verified website key with one approval and never retrieves a legacy secret', async () => {
  const { call, values, reads, native } = await website(false);
  const plan = () => call('hv_plan',{env:'staging',scope:'recaptcha-install'});
  const first = await plan();
  expect(first.confirmActions).toHaveLength(1);
  const html = readFileSync(first.htmlPath ?? '', 'utf8');
  expect(html).toContain('WEBSITE_ID');
  expect(html).not.toContain('SERVER_KEY');
  expect(html).not.toContain(siteKey);
  expect((await call('hv_apply',{planId:first.planId,confirmActions:[]})).receipts?.[0]?.status).toBe('skipped_requires_confirm');
  expect(values.size).toBe(0);
  const stale = await plan();
  native.webSettings.allowedDomains = ['elsewhere.example.org'];
  expect((await call('hv_apply',{planId:stale.planId,confirmActions:stale.confirmActions})).applied).toBe(false);
  expect(values.size).toBe(0);
  native.webSettings.allowedDomains = selected.allowedDomains;
  const approved = await plan();
  expect((await call('hv_apply',{planId:approved.planId,confirmActions:approved.confirmActions})).applied).toBe(true);
  expect(values).toEqual(new Map([['WEBSITE_ID',siteKey]]));
  expect((await plan()).confirmActions).toEqual([]);
  expect(reads()).toBe(0);
});

it('previews Google retrieval without reading a secret, then privately prepares and verifies a separately approved AWS installation', async () => {
  const { ctx, call, values, reads } = await website(true);
  const prepare = await call('hv_plan',{env:'staging',scope:'recaptcha-install'});
  expect(reads()).toBe(0);
  const denied = await call('hv_apply',{planId:prepare.planId,confirmActions:[]});
  expect(denied.receipts?.[0]?.status).toBe('skipped_requires_confirm');
  expect(reads()).toBe(0);
  const approvedRead = await call('hv_plan',{env:'staging',scope:'recaptcha-install'});
  const prepared = await call('hv_apply',{planId:approvedRead.planId,confirmActions:approvedRead.confirmActions});
  expect(prepared.applied,JSON.stringify(prepared)).toBe(true);
  expect(reads()).toBe(1);
  const destination = prepared.receipts![0]!.data!;
  expect(new Set(destination.changedSlots)).toEqual(new Set(['WEBSITE_ID','SERVER_KEY']));
  expect(values.size).toBe(0);
  const saved = ctx.repos.runs.findById(destination.destinationPlanId)!;
  const report = readFileSync(destination.htmlPath!,'utf8');
  for (const value of [siteKey,legacySecret]) {
    expect(JSON.stringify(saved.plan)).not.toContain(value);
    expect(report).not.toContain(value);
  }
  const installed = await call('hv_apply',{planId:destination.destinationPlanId,confirmActions:destination.confirmActions});
  expect(installed.applied,JSON.stringify(installed)).toBe(true);
  expect(values).toEqual(new Map([['WEBSITE_ID',siteKey],['SERVER_KEY',legacySecret]]));
  expect(reads()).toBe(2);
});

it('validates exact native Google scope, separate identities and distinct declared runtime roles', () => {
  const spec = {version:1,project,secrets:fields,environments:{staging:environment}};
  expect(projectSpecSchema.safeParse(spec).success).toBe(true);
  for (const invalid of [{allowedDomains:[]},{allowedDomains:['https://example.org']},{siteKeySlot:'SERVER_KEY'},
    {siteKeySlot:'OTHER_KEY'},{existingKey:'projects/other-project/keys/test'}]) {
    expect(projectSpecSchema.safeParse({...spec,environments:{staging:{...environment,recaptcha:{...selected,...invalid}}}}).success).toBe(false);
  }
});

it('refuses foreign IDs, errors containing credential values, incomplete lists and repeated page tokens', async () => {
  const read = (body: unknown,status=200) => new GoogleRecaptcha(googleProject,number,'fixture',
    vi.fn(async ()=>Response.json(body,{status})));
  await expect(read({ name:'projects/foreign/keys/key',displayName:'fixture',createTime:'2026-11-03T00:00:00Z' }).read('key')).rejects.toThrow(/could not verify/);
  await expect(read({ error:{message:legacySecret}},403).pair('key')).rejects.toThrow(/^((?!example_private_legacy_secret).)*$/);
  await expect(read({nextPageToken:'repeat'}).list()).rejects.toThrow(/could not verify/);
  await expect(read({keys:null}).list()).rejects.toThrow(/could not verify/);
});

it('checks Google’s numeric parent before reading a key and blocks a saved decision after a non-owner label or AMP change', async () => {
  const dir = mkdtempSync(path.join(tmpdir(),'hv-key-adopt-')); dirs.push(dir);
  vi.stubEnv('HYPERVIBE_DATA_DIR',dir);
  SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(dir,'state.db')).migrate();
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  ctx.repos.projects.create({ name:project,gitRemoteUrl:'https://github.com/example/website.git',defaultPlatform:'aws' });
  const setKey = async (parent: string) => {
    const answer = await commands.execute('hv_spec',{project,spec:{gitRemoteUrl:'https://github.com/example/website.git',
      environments:{staging:{...environment,recaptcha:{...selected,existingKey:`projects/${parent}/keys/${siteKey}`}}},secrets:fields}});
    expect(answer.ok,JSON.stringify(answer.error)).toBe(true);
  };
  const native = { name:`projects/${number}/keys/${siteKey}`,displayName:'Existing website',createTime:'2025-11-04T16:30:00Z',
    labels:{ team:'identity' }, webSettings:{integrationType:'SCORE',allowedDomains:selected.allowedDomains,allowAmpTraffic:true} };
  const keyRead = vi.fn(() => Response.json(native));
  vi.stubGlobal('fetch',vi.fn(async (url:string) => {
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/' + googleProject) return Response.json({name:'projects/'+number,projectId:googleProject,state:'ACTIVE'});
    if (url === `https://recaptchaenterprise.googleapis.com/v1/projects/${googleProject}/keys/${siteKey}`) return keyRead();
    throw new Error('Unexpected fixture request.');
  }));
  vi.spyOn(gcp,'engineGcpAdapter').mockResolvedValue({engineConnection:()=>({projectId:googleProject}),
    engineAccessToken:async ()=>'synthetic'} as never);
  const apply = vi.fn();
  let managed = false;
  const segment = { id:'fixture',engine:'opentofu',engineVersion:'1.13.9',planDigest:'a'.repeat(64),
    configurationDigest:'b'.repeat(64),providerVersions:{'hashicorp/google':'8.9.0'} };
  const enginePlan = vi.fn(async () => ({ok:true,blockers:[],unmanagedDeletes:[],actions:[{type:'update'}],segment}));
  vi.spyOn(tofu,'openTofuEngine').mockResolvedValue({ inspectState:async ()=>managed?{ok:true,present:true,value:siteKey}:{ok:true,present:false},plan:enginePlan,apply } as never);
  const preview = () => commands.execute('hv_plan',{project,env:'staging',scope:'recaptcha'});
  await setKey('123456788');
  expect(await preview()).toMatchObject({ok:false,error:{message:expect.stringContaining('different Google project')}});
  expect(keyRead).not.toHaveBeenCalled();
  await setKey(number);
  const adopting = await preview();
  expect(adopting.ok,JSON.stringify(adopting.error)).toBe(true);
  const first = enginePlan.mock.calls as unknown as [{ configuration: { imports: Record<string,string> } }][];
  expect(Object.values(first[0]![0].configuration.imports)).toEqual([`projects/${googleProject}/keys/${siteKey}`]);
  managed = true;
  for (const drift of ['label','amp']) {
    const reviewed = await preview();
    expect(reviewed.ok).toBe(true);
    const {planId,confirmActions} = reviewed.data as {planId:string;confirmActions:string[]};
    if (drift === 'label') native.labels.team = 'other';
    else native.webSettings.allowAmpTraffic = false;
    const answer = await commands.execute('hv_apply',{project,planId,confirmActions});
    expect(answer.data).toMatchObject({applied:false,receipts:[{status:'blocked'}]});
    expect(apply).not.toHaveBeenCalled();
  }
});

it('reports service disablement only when Google confirms the selected project', async () => {
  const client = (consumer: string) => new GoogleRecaptcha(googleProject,number,'fixture',
    async ()=>Response.json({error:{message:legacySecret,details:[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',
      reason:'SERVICE_DISABLED',metadata:{consumer,service:'recaptchaenterprise.googleapis.com',activationUrl:'https://untrusted.invalid/'}}]}},{status:403}));
  await expect(client('projects/'+number).list()).rejects.toThrow('The reCAPTCHA API is off in Google project '+googleProject+'.');
  await expect(client('projects/999').list()).rejects.toThrow(/could not verify/);
});

it.each(['cloudrun','azure'])('rejects normalized aliases of owned database slots at spec validation on %s', provider => {
  const candidate = {version:1,project, secrets:{...fields,DATABASE__URL:fields.SERVER_KEY},
    environments:{staging:{hosting:{provider},services:{web:{}},database:{provider:provider === 'azure'?'azure-postgres':'cloudsql'},
      recaptcha:{...selected,legacySecretSlot:'DATABASE__URL'}}}};
  const result = projectSpecSchema.safeParse(candidate);
  expect(result.success).toBe(false);
  expect(result.error?.issues.some(issue=>issue.path.join('.')==='environments.staging.recaptcha.legacySecretSlot')).toBe(true);
});

it.each([['aws', 'DATABASE_URL'], ['cloudrun', 'DATABASE__URL'], ['azure', 'REDIS__URL'], ['azure', 'HV_WAKER_URL']])(
  'rejects retained runtime credential names at spec validation on %s for %s', (provider, key) => {
    const parsed = projectSpecSchema.safeParse({version:1,project,secrets:{...fields,[key]:fields.SERVER_KEY},
      environments:{staging:{hosting:{provider},services:{web:{}},recaptcha:{...selected,legacySecretSlot:key}}}});
    expect(parsed.error?.issues.some(issue => issue.path.join('.') === 'environments.staging.recaptcha.legacySecretSlot')).toBe(true);
  });

it('routes collection for an explicitly managed Google pair back to the private issuer flow', async () => {
  const spec = projectSpecSchema.parse({version:1,project,secrets:fields,environments:{staging:environment}});
  const opened = vi.fn();
  const collected = await secrets.collectOutsideKeys({} as never, {project:{name:project,id:'local'} as never,spec,environmentName:'staging',
    openBrowser:opened,store:{name:'Fixture',observe:async()=>'absent',write:async()=>undefined}});
  expect(collected).toMatchObject({status:'needs_secrets',message:expect.stringContaining('scope="recaptcha-install"')});
  expect(opened).not.toHaveBeenCalled();
});
