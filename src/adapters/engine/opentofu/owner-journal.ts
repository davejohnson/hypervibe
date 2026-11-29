import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineAuthentication } from '../../../domain/ports/infrastructure-engine.port.js';
import { runTofu, type TofuCommand } from './runner.js';
import { PRIVATE_FILE_MODE } from '../../storage/paths.js';

import { ownerScopeSchema, ownerVaultSchema, type OwnerScope, type OwnerVault } from '../../../domain/plan/owner-state.contract.js';
export { ownerVaultSchema, type OwnerScope, type OwnerVault } from '../../../domain/plan/owner-state.contract.js';
const segment = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

export const ownerRecord = z.object({
  version: z.literal(1), scope: ownerScopeSchema, revision: z.uuid(),
  lease: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), operation: segment, planId: z.uuid().optional(), phase: z.enum(['reserved', 'started']) }).strict().nullable(),
  // Base64-compressed, project-scoped records. Raw records only cross the internal, encrypted state boundary.
  archive: z.string().max(8 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  archiveKey: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type OwnerRecord = z.infer<typeof ownerRecord>;

export function ownerJournalSettings(input: Exclude<OwnerVault, {provider: 'azure'}>): { backend: object; encryption: string } {
  const vault = ownerVaultSchema.parse(input);
  let backend: object;
  let keyType: string;
  let settings: Record<string, string | number>;
  if (vault.provider === 'gcp') {
    if (vault.key.split('/')[1] !== vault.project) throw new Error('The owner key belongs to a different Google Cloud project.');
    backend = { gcs: { bucket: vault.bucket, prefix: 'hypervibe/owner' } };
    keyType = 'gcp_kms'; settings = { kms_encryption_key: vault.key, key_length: 32 };
  } else if (vault.provider === 'aws') {
    if (!vault.key.startsWith('arn:aws:kms:' + vault.region + ':' + vault.account + ':key/')) throw new Error('The owner key belongs to a different AWS account or region.');
    backend = { s3: { bucket: vault.bucket, key: 'hypervibe/owner.tfstate', region: vault.region, allowed_account_ids: [vault.account], use_lockfile: true, encrypt: true } };
    keyType = 'aws_kms'; settings = { kms_key_id: vault.key, region: vault.region, key_spec: 'AES_256' };
  } else {
    throw new Error('Use the signed-in Azure owner to open the Blob journal.');
  }
  const encryption = [
    'key_provider "' + keyType + '" "owner" {',
    ...Object.entries(settings).map(([key, value]) => '  ' + key + ' = ' + JSON.stringify(value)), '}',
    'method "aes_gcm" "owner" { keys = key_provider.' + keyType + '.owner }',
    'state {', '  method = method.aes_gcm.owner', '  enforced = true', '}',
    'plan {', '  method = method.aes_gcm.owner', '  enforced = true', '}',
  ].join('\n');
  return { backend, encryption };
}

const address = 'terraform_data.owner';
type Workspace = { binary: string; auth: EngineAuthentication; backend: object; encryption: string };

export abstract class OwnerLease {
  constructor(protected readonly scope: OwnerScope) { ownerScopeSchema.parse(scope); }
  abstract read(): Promise<OwnerRecord | null>;
  protected abstract replace(previous: OwnerRecord | null, next: OwnerRecord): Promise<OwnerRecord>;

  initialize(archive: string, archiveKey: string) {
    return this.replace(null, { version: 1, scope: this.scope, revision: randomUUID(), lease: null, archive, archiveKey });
  }

  async acquire(prior: OwnerRecord, operation: string, proof = randomBytes(32).toString('hex'), planId?: string): Promise<{ held: OwnerRecord; proof: string }> {
    if (prior.lease) throw new Error('Another operation holds the owner journal. Keep its records until its outcome has been reconciled.');
    const held = await this.replace(prior, { ...prior, revision: randomUUID(), lease: { id: createHash('sha256').update(proof).digest('hex'), operation, ...(planId ? {planId:z.uuid().parse(planId)} : {}), phase: 'reserved' } });
    return { held, proof };
  }

  async start(reserved: OwnerRecord, proof: string): Promise<OwnerRecord> {
    if (reserved.lease?.phase !== 'reserved' || reserved.lease.id !== createHash('sha256').update(proof).digest('hex')) throw new Error('The reserved owner lease is unavailable.');
    return this.replace(reserved, {...reserved, revision: randomUUID(), lease: {...reserved.lease, phase:'started'}});
  }

  async releaseUnstarted(reserved: OwnerRecord): Promise<OwnerRecord> {
    // start() must win its own compare-and-swap before invoking the application command.
    if (reserved.lease?.phase !== 'reserved') throw new Error('The operation may already have run. Preserve its owner lease.');
    return this.replace(reserved, {...reserved, revision: randomUUID(), lease:null});
  }

  async checkpoint(held: OwnerRecord, proof: string, archive: string): Promise<OwnerRecord> {
    if (held.lease?.phase !== 'started' || held.lease.id !== createHash('sha256').update(proof).digest('hex')) throw new Error('Saving an owner checkpoint requires the exact held lease.');
    return this.replace(held, { ...held, revision: randomUUID(), lease: null, archive });
  }
}

/** A dedicated encrypted backend contains just this one built-in resource. OpenTofu serializes each
 * compare-and-swap using the backend's native lock and the saved plan's lineage/serial checks. */
export class OwnerJournal extends OwnerLease {
  constructor(private readonly workspace: Workspace, scope: OwnerScope) { super(scope); }

  private async inWorkspace<T>(record: OwnerRecord | null, use: (run: (command: TofuCommand) => Promise<string>) => Promise<T>): Promise<T> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-owner-'));
    try {
      fs.writeFileSync(path.join(directory, 'owner.tf.json'), JSON.stringify({
        terraform: { backend: this.workspace.backend },
        variable: { owner_key: { type: 'string', sensitive: true } },
        resource: { terraform_data: { owner: { input: record ? { ...record, archiveKey: '${var.owner_key}' } : null, lifecycle: [{ prevent_destroy: true }] } } },
      }), { mode: PRIVATE_FILE_MODE });
      const run = async (command: TofuCommand): Promise<string> => {
        const result = await runTofu(command, { binary: this.workspace.binary, workingDirectory: directory,
          maxStdoutBytes: command.kind.startsWith('show-') ? 128 * 1024 * 1024 : undefined,
          env: { ...this.workspace.auth.env, TF_ENCRYPTION: this.workspace.encryption, TF_VAR_owner_key: record?.archiveKey ?? '' }, redact: this.workspace.auth.redact });
        if ((result.exitCode !== 0 && !(command.kind === 'plan' && result.exitCode === 2)) || result.interrupted || result.truncated)
          throw new Error('The owner journal could not finish its ' + command.kind + ' operation. Its current revision must be verified before retrying.');
        return result.stdout;
      };
      await run({ kind: 'init' });
      return await use(run);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }

  private readVisible(text: string): OwnerRecord | null {
    const document = JSON.parse(text);
    if (typeof document.format_version !== 'string' || !document.format_version.startsWith('1.')) throw new Error('The owner journal format is unknown.');
    if (document.values === undefined && Object.keys(document).length === 1) return null;
    const root = document.values?.root_module;
    const resources = root?.resources;
    if (root?.child_modules || !Array.isArray(resources) || resources.length !== 1 || resources[0].address !== address
      || resources[0].type !== 'terraform_data' || resources[0].mode !== 'managed' || resources[0].tainted) throw new Error('The owner journal has unexpected resources.');
    const parsed = ownerRecord.safeParse(resources[0].values?.input);
    if (!parsed.success || !isDeepStrictEqual(parsed.data.scope, this.scope)) throw new Error('The owner journal belongs to another scope or has an unknown record.');
    return parsed.data;
  }

  read(): Promise<OwnerRecord | null> {
    return this.inWorkspace(null, async run => this.readVisible(await run({ kind: 'show-state' })));
  }

  protected async replace(previous: OwnerRecord | null, next: OwnerRecord): Promise<OwnerRecord> {
    if (!ownerRecord.safeParse(next).success || !isDeepStrictEqual(next.scope, this.scope) || next.revision === previous?.revision)
      throw new Error('The new owner journal record is invalid.');
    return this.inWorkspace(next, async run => {
      // Compare the *saved plan*, so a concurrent lock acquisition between the read and preview cannot be overwritten.
      await run({ kind: 'plan', out: 'owner.tfplan' });
      const preview = JSON.parse(await run({ kind: 'show-plan', planFile: 'owner.tfplan' }));
      const changes = preview.resource_changes;
      const change = Array.isArray(changes) && changes.length === 1 && changes[0].address === address && changes[0].change;
      if (!change || !isDeepStrictEqual(change.actions, [previous ? 'update' : 'create'])
        || (previous ? !isDeepStrictEqual(change.before?.input, previous) : change.before !== null)
        || !isDeepStrictEqual(change.after?.input, next)) throw new Error('The owner journal changed. Read its current revision before continuing.');
      try { await run({ kind: 'apply', planFile: 'owner.tfplan' }); } catch { /* The write might have committed before its response was lost. */ }
      const actual = this.readVisible(await run({ kind: 'show-state' }));
      if (!isDeepStrictEqual(next, actual)) throw new Error('The requested owner journal revision was not confirmed.');
      return next;
    });
  }

}
