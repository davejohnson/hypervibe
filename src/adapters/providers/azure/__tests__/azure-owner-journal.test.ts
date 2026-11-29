import { constants, generateKeyPairSync, privateDecrypt, publicEncrypt } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { afterEach, expect, it, vi } from 'vitest';
import { AzureOwnerJournal } from '../azure-owner-journal.js';
import { azureOwnerAccess } from '../../owner-vault-observation.js';

afterEach(()=>{vi.restoreAllMocks(); vi.unstubAllGlobals();});
it('uses the exact Entra owner key to protect a versioned Blob and reconciles a lost write response through its ETag',async()=>{
  const scope={cloud:'azure' as const, account:'11111111-1111-4111-8111-111111111111',repository:'example/site',repositoryId:'9',project:'site'};
  const vault={provider:'azure' as const, tenant:'22222222-2222-4222-8222-222222222222',subscription:scope.account,
    resourceGroup:'hv-owner',storageAccount:'hvownerfixture',container:'private',vault:'hv-owner-vault',key:'owner'};
  const creds={getToken:async()=>({token:'delegated-owner',expiresOnTimestamp:Date.now()+3600000})};
  const keyUrl='https://'+vault.vault+'.vault.azure.net/keys/owner', kid=keyUrl+'/'+'1'.repeat(32);
  const rsa=generateKeyPairSync('rsa',{modulusLength:2048});
  vi.stubGlobal('fetch',vi.fn(async(url:string, options:RequestInit)=>{
    expect(options.redirect).toBe('error');
    const base=url.split('?')[0];
    if(base===keyUrl) return Response.json({key:{kid}});
    const body=JSON.parse(String(options.body));expect(body.alg).toBe('RSA-OAEP-256');
    const input=Buffer.from(body.value,'base64url');
    const value=base===kid+'/wrapkey' ? publicEncrypt({key:rsa.publicKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING},input) :
      base===kid+'/unwrapkey' ? privateDecrypt({key:rsa.privateKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING},input) : undefined;
    return value ? Response.json({kid,value:value.toString('base64url')}) : new Response(null,{status:404});
  }));
  let revision=0, payload:Buffer | undefined;
  const client={getProperties:async()=>{
    if(!payload) throw Object.assign(new Error(),{code:'BlobNotFound',statusCode:404});
    return {etag:String(revision),versionId:String(revision),contentLength:payload.length};
  }, downloadToBuffer:async(_start:number,_length:number,opts:{conditions:{ifMatch:string}})=>{
    if(!payload || opts.conditions.ifMatch!==String(revision)) throw new Error('ETag changed');
    return Buffer.from(payload);
  },upload:async(bytes:Buffer,_size:number,opts:{conditions:{ifMatch?:string; ifNoneMatch?:string}})=>{
    if(payload ? opts.conditions.ifMatch!==String(revision) : opts.conditions.ifNoneMatch!=='*') throw new Error('Precondition failed');
    payload=Buffer.from(bytes);revision++;throw new Error('Response was lost');
  }};
  vi.spyOn(BlobServiceClient.prototype,'getContainerClient').mockReturnValue({getBlockBlobClient:()=>client} as unknown as ReturnType<BlobServiceClient['getContainerClient']>);
  const first=new AzureOwnerJournal(scope,vault,creds), second=new AzureOwnerJournal(scope,vault,creds);
  const archived=Buffer.from('private state on a separate device').toString('base64'), archiveKey='b2'.repeat(32);
  const original=await first.initialize(archived,archiveKey);
  expect(payload?.toString()).not.toContain(archiveKey);expect(payload?.toString()).not.toContain(archived);
  const both=await Promise.allSettled([first.acquire(original,'hv_apply'),second.acquire(original,'hv_apply')]);
  expect(both.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  const held=(await second.read())!;expect(held.lease?.phase).toBe('reserved');
  await second.releaseUnstarted(held);
  await expect(first.releaseUnstarted(held)).rejects.toThrow(/changed/);
  await expect(new AzureOwnerJournal({...scope,project:'foreign'},vault,creds).read()).rejects.toThrow();
});

it('rejects an inherited workload grant capable of changing owner storage access',async()=>{
  const id='33333333-3333-4333-8333-333333333333',other='44444444-4444-4444-8444-444444444444';
  const root='/subscriptions/11111111-1111-4111-8111-111111111111',role=root+'/providers/Microsoft.Authorization/roleDefinitions/';
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.includes('roleAssignments')) return Response.json({value:[{properties:{principalId:id,principalType:'User',roleDefinitionId:role+id}},
      {properties:{principalId:other,principalType:'ServicePrincipal',roleDefinitionId:role+other}}]});
    const owner=url.includes(role+id);return Response.json({id:role+(owner?id:other),properties:{permissions:[owner?
      {actions:[],dataActions:['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read']}:{actions:['*'],dataActions:[]}]}});
  }));
  await expect(azureOwnerAccess(root,'delegated','storage',id)).rejects.toThrow(/Unverified/);
});
