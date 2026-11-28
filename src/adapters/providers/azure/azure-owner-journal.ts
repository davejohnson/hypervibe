import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BlobServiceClient } from '@azure/storage-blob';
import type { TokenCredential } from '@azure/core-auth';
import { z } from 'zod';
import { OwnerLease, ownerRecord, type OwnerRecord, type OwnerScope, type OwnerVault } from '../../engine/opentofu/owner-journal.js';

const envelope = z.object({ version: z.literal(1), keyVersion: z.string().regex(/^[a-f0-9]{32}$/i),
  wrapped: z.string().regex(/^[a-zA-Z0-9_-]+$/), ciphertext: z.string().regex(/^[a-zA-Z0-9_-]+$/) }).strict();
type AzureVault = Extract<OwnerVault, {provider:'azure'}>;

/** Use the signed-in person's delegated tokens for Blob and Key Vault. The app's deploy
 * identity may be available to CI and must never open private management state. */
export class AzureOwnerJournal extends OwnerLease {
  private readonly blob;
  private readonly keyUrl: string;
  private readonly binding: Buffer;
  constructor(scope: OwnerScope, vault: AzureVault, private readonly credential: TokenCredential) {
    super(scope);
    this.blob = new BlobServiceClient('https://' + vault.storageAccount + '.blob.core.windows.net', credential)
      .getContainerClient(vault.container).getBlockBlobClient('hypervibe/owner.tfstate');
    this.keyUrl = 'https://' + vault.vault + '.vault.azure.net/keys/' + vault.key;
    this.binding = Buffer.from(JSON.stringify([scope.project, scope.repositoryId, scope.account, vault.storageAccount, vault.container, this.keyUrl]));
  }

  private async keyRequest(suffix: string, body?: object): Promise<{ kid?: string; key?: { kid?: string }; value?: string }> {
    const token = await this.credential.getToken('https://vault.azure.net/.default');
    if (!token) throw new Error('Sign in to Azure to open this owner checkpoint.');
    const response = await fetch(this.keyUrl + suffix + '?api-version=7.4', {
      method: body ? 'POST' : 'GET', redirect: 'error', headers: {Authorization: 'Bearer ' + token.token, 'Content-Type': 'application/json'},
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
    if (!response.ok) throw new Error('Key Vault did not confirm access to the exact owner key.');
    return await response.json() as {kid?:string; key?:{kid?:string}; value?:string};
  }

  private async object(): Promise<{record: OwnerRecord; etag: string} | null> {
    let properties;
    try { properties = await this.blob.getProperties(); }
    catch (error) {
      if ((error as {code?:string; statusCode?:number}).code === 'BlobNotFound' && (error as {statusCode?:number}).statusCode === 404) return null;
      throw new Error('Azure could not verify the owner blob.');
    }
    if (!properties.etag || !properties.versionId || !properties.contentLength || properties.contentLength > 16 * 1024 * 1024) throw new Error('The Azure owner blob has an unknown version or size.');
    const encoded = await this.blob.downloadToBuffer(0, properties.contentLength, {conditions: {ifMatch: properties.etag}});
    const item = envelope.parse(JSON.parse(encoded.toString()));
    const unwrapped = await this.keyRequest('/' + item.keyVersion + '/unwrapkey', {alg:'RSA-OAEP-256', value:item.wrapped});
    if (unwrapped.kid !== this.keyUrl + '/' + item.keyVersion || !unwrapped.value) throw new Error('Key Vault did not verify the recorded owner key version.');
    const key = Buffer.from(unwrapped.value, 'base64url');
    try {
      const bytes = Buffer.from(item.ciphertext, 'base64url');
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
      cipher.setAAD(this.binding); cipher.setAuthTag(bytes.subarray(12,28));
      const parsed = ownerRecord.parse(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString()));
      if (!isDeepStrictEqual(parsed.scope, this.scope)) throw new Error('This owner checkpoint belongs to another project.');
      return {record: parsed, etag: properties.etag};
    } finally { key.fill(0); }
  }
  async read(): Promise<OwnerRecord | null> { return (await this.object())?.record ?? null; }

  protected async replace(previous: OwnerRecord | null, next: OwnerRecord): Promise<OwnerRecord> {
    if (!ownerRecord.safeParse(next).success || !isDeepStrictEqual(next.scope, this.scope) || next.revision === previous?.revision)
      throw new Error('The requested Azure owner revision is invalid.');
    const before = await this.object();
    if (!isDeepStrictEqual(before?.record ?? null, previous)) throw new Error('The Azure owner checkpoint changed after review.');
    const id = (await this.keyRequest('')).key?.kid;
    const keyVersion = id?.split('/').at(-1);
    if (!keyVersion || !/^[a-f0-9]{32}$/i.test(keyVersion) || id !== this.keyUrl + '/' + keyVersion) throw new Error('Cannot identify the Azure owner key version.');
    const key = randomBytes(32);
    try {
      const wrapped = await this.keyRequest('/' + keyVersion + '/wrapkey', {alg:'RSA-OAEP-256', value:key.toString('base64url')});
      if (wrapped.kid !== id || !wrapped.value) throw new Error('Key Vault did not wrap the project key with the reviewed key.');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(this.binding);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(next)), cipher.final()]);
      const bytes = Buffer.from(JSON.stringify({version:1, keyVersion, wrapped:wrapped.value, ciphertext:Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url')}));
      try { await this.blob.upload(bytes, bytes.length, {conditions: before ? {ifMatch: before.etag} : {ifNoneMatch:'*'}}); }
      catch { /* An ambiguous write is settled by re-reading its authenticated revision. */ }
      const observed = await this.read();
      if (!isDeepStrictEqual(observed, next)) throw new Error('Azure did not confirm the requested owner revision.');
      return next;
    } finally { key.fill(0); }
  }
}
