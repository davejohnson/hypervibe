import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { OpenTofuEngine } from '../engine.js';
import { ensureEngineBinary } from '../install.js';
import type { EngineStateIdentity } from '../../../../domain/ports/infrastructure-engine.port.js';
import { azureOwnerBackend, buildAzureOwnerVault, exactAzureOwnerDeployment } from '../../../providers/azure/tofu/azure-owner-vault.js';
import { planOwnerVaultSetup, applyOwnerVaultSetup } from '../../../../application/owner-vault-setup.js';
import * as azureSetup from '../../../../application/azure-owner-vault-setup.js';
import * as vaultAccess from '../../../../application/owner-vault-access.js';
import * as engines from '../../../../application/engine-shared.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import { projectSpecSchema } from '../../../../domain/spec/spec.schema.js';
import { createCommandContext } from '../../../../application/context.js';
import { buildAwsOwnerVault } from '../../../providers/aws/tofu/aws-owner-vault.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';

it('validates the S3/KMS graph and submits only the saved Azure deployment to an isolated HTTP fixture', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hv-vault-native-'));
  const installed = await ensureEngineBinary();
  if (!installed.ok) throw new Error(installed.error);
  const plugins = path.join(root,'plugins');
  mkdirSync(plugins);
  const engine = new OpenTofuEngine({binary:installed.binary, dataDir: root, pluginCacheDir: plugins,timeoutMs:180_000,
    cipher: { encrypt: text=>Buffer.from(text).toString('base64'), decrypt: text=>Buffer.from(text,'base64').toString() }});
  let stored: string | undefined;
  const writes: string[] = [];
  const requests: string[] = [];
  const server = createServer(async (req,res) => {
    requests.push(req.url!);
    if (req.headers.authorization !== 'Bearer synthetic-arm-access') { res.writeHead(403).end(); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = Buffer.concat(chunks).toString();
      writes.push(data);
      stored = JSON.stringify({...JSON.parse(data), id: new URL(req.url!,'http://localhost').pathname});
    }
    res.writeHead(stored ? 200 : 404, {'Content-Type':'application/json'}).end(stored ?? '{}');
  });
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local test listener');
    const aws = buildAwsOwnerVault({account:'123456789012',region:'us-east-1',bucket:'hv-owner-project',alias:'alias/hv-owner-project',
      marker:'a'.repeat(24), principal:'arn:aws:iam::123456789012:user/hypervibe/hypervibe-local'});
    expect(await engine.validate(awsEngineBackend,aws)).toEqual({ok:true});
    const vault = { provider:'azure' as const,subscription:'11111111-1111-1111-1111-111111111111',tenant:'22222222-2222-2222-2222-222222222222',
      resourceGroup:'hv-owner-fixture',vault:'hv-owner-fixture',key:'owner-state',container:'owner-state',storageAccount:'hvofixture'};
    const azure = buildAzureOwnerVault(vault, 'a'.repeat(24),'centralus','33333333-3333-3333-3333-333333333333');
    const config = azure.files['owner.tf.json'] as {provider:{restapi:[{uri:string}]};resource:{restapi_object:{owner:{data:string,path:string}}}};
    config.provider.restapi[0].uri = 'http://127.0.0.1:' + address.port;
    const state: EngineStateIdentity = { provider:'azure',projectId:'example',environmentId:'owner',partition:'project-shared' };
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(root,'project.sqlite')).migrate();
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'example', gitRemoteUrl: 'https://github.com/example/cloud-app' });
    const environment = ctx.repos.environments.create({projectId:project.id,name:'production'});
    const spec = projectSpecSchema.parse({version:1,project:project.name,ownerState:{enabled:true},environments:{
      production:{hosting:{provider:'azure',engine:'opentofu'},services:{web:{}}}}});
    const params = {project,spec,environmentName:environment.name,specRevision:1};
    const auth = {env:{REST_API_BEARER:'synthetic-arm-access'},redact:['synthetic-arm-access']};
    let converged = false;
    vi.spyOn(engines,'openTofuEngine').mockResolvedValue(engine);
    vi.spyOn(azureSetup,'prepareAzureOwnerVault').mockResolvedValue({backend:azureOwnerBackend,configuration:azure,environmentId:environment.id,
      state:{...state,projectId:project.id},label:'Azure owner vault',ownerId:'owner-id',repository:'example/cloud-app',administrator:async()=>auth,
      verifyPlan:raw=>exactAzureOwnerDeployment(raw,azure),inspect:async()=>writes.length ? (converged ? vault : 'pending') : 'absent'});
    vi.spyOn(vaultAccess,'verifyOwnerVault').mockResolvedValue({nativeId:'native-fingerprint'} as never);
    const preview = await planOwnerVaultSetup(ctx,params);
    if (!('plan' in preview) || !preview.plan) throw new Error('blocked' in preview ? preview.blocked : 'missing plan');
    const approved = { ...params,planId:preview.plan.planRunId,confirmActions:preview.plan.confirmActions };
    expect(approved.confirmActions).toEqual(['owner-state:setup-vault']);
    expect(await applyOwnerVaultSetup(ctx,{...approved,confirmActions:[]})).toMatchObject({kind:'blocked'});
    expect(await applyOwnerVaultSetup(ctx,{...approved,confirmActions:[...approved.confirmActions,'another-operation']})).toMatchObject({kind:'blocked'});
    expect(writes).toEqual([]);
    const applied = await applyOwnerVaultSetup(ctx,approved);
    if (applied.kind !== 'executed') throw new Error(applied.reason);
    const applyId = applied.result.applyRunId!;
    expect(ctx.repos.runs.findById(applyId)?.status).toBe('pending');
    expect(await planOwnerVaultSetup(ctx,params)).toMatchObject({blocked:expect.stringContaining('still creating')});
    converged = true;
    expect(await planOwnerVaultSetup(ctx,params)).toEqual({ready:vault});
    const verified = ctx.repos.runs.findById(applyId);
    expect(verified?.status).toBe('succeeded');
    expect(verified?.receipts.at(-1)?.step).toBe('owner-state:verify-vault');
    expect(writes.map(data=>JSON.parse(data))).toEqual([JSON.parse(config.resource.restapi_object.owner.data)]);
    expect(requests.every(url=>url===config.resource.restapi_object.owner.path + '?api-version=2022-09-01')).toBe(true);
  } finally {
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    if (server.listening) await new Promise<void>(resolve=>server.close(()=>resolve()));
    rmSync(root,{recursive:true,force:true});
  }
},300_000);
