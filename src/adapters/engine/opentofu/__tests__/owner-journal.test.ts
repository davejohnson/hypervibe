import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureEngineBinary } from '../install.js';
import { encryptionEnvironment } from '../workspace.js';
import { OwnerJournal, type OwnerScope } from '../owner-journal.js';

const root = mkdtempSync(path.join(tmpdir(), 'hv-owner-journal-test-'));
const state = path.join(root, 'terraform.tfstate');
const scope: OwnerScope = { cloud: 'aws', account: '123456789012', repository: 'example/site', project: 'site', repositoryId: '123' };
let binary: string;
beforeAll(async () => {
  const engine = await ensureEngineBinary();
  if (!engine.ok) throw new Error(engine.error);
  binary = engine.binary;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
function client(selected = scope) {
  return new OwnerJournal({ binary, auth: { env: {}, redact: [] }, backend: { local: { path: state } },
    encryption: encryptionEnvironment('fixturekeptseparatelyfromthejournal000').TF_ENCRYPTION! }, selected);
}

it('keeps one writer across two independent owner workspaces, rejects stale records and preserves a checkpoint after the original goes offline', async () => {
  const source = client();
  const archive = Buffer.from('a private operation checkpoint').toString('base64');
  expect(await source.read()).toBeNull();
  const initial = await source.initialize(archive, 'ab'.repeat(32));
  const replacement = client();
  const outcomes = await Promise.allSettled([source.acquire(initial, 'hv_apply'), replacement.acquire(initial, 'hv_apply')]);
  expect(outcomes.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  const winner = outcomes.find(row => row.status === 'fulfilled')!;
  if (winner.status !== 'fulfilled') throw new Error('The lease was lost');
  const held = await replacement.read();
  expect(held?.lease?.operation).toBe('hv_apply');
  await expect(replacement.acquire(held!, 'hv_deploy')).rejects.toThrow(/holds/);
  await expect(replacement.checkpoint(held!, 'a different device', archive)).rejects.toThrow(/lease/);
  const started = await replacement.start(held!, winner.value.proof);
  await expect(replacement.releaseUnstarted(started)).rejects.toThrow(/already/);
  const next = await replacement.checkpoint(started, winner.value.proof, Buffer.from('new private checkpoint').toString('base64'));
  expect(await client().read()).toEqual(next);
  await expect(source.checkpoint(started, winner.value.proof, archive)).rejects.toThrow(/changed/);
  await expect(client({ ...scope, project: 'other' }).read()).rejects.toThrow(/scope/);
  const abandoned = await source.acquire(next, 'hv_apply');
  await replacement.releaseUnstarted(abandoned.held);
  await expect(source.start(abandoned.held, abandoned.proof)).rejects.toThrow(/changed/);
  const encrypted = readFileSync(state, 'utf8');
  expect(encrypted).not.toContain('example/site');
  expect(encrypted).not.toContain(archive);
}, 120_000);
