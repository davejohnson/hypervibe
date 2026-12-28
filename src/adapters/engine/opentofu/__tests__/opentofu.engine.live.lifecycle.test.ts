/**
 * Runs the managed pinned OpenTofu binary in ordinary acceptance. Uses only
 * the built-in terraform_data resource, so it
 * needs no cloud account; the Cloud Run validation step downloads the pinned
 * Google provider and verifies its checksum.
 */
import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenTofuEngine } from '../engine.js';
import { recordStateWrite, stateBeforeReviewedWrite, stateWriteReceiptPath } from '../state-write.js';
import { engineStatePaths, fileDigest, loadOrCreateStatePassphrase } from '../workspace.js';
import { SECRET, cipher, builtinBackend, config, auth, useLiveEngine } from './live-engine.fixture.js';

describe('OpenTofu engine (real binary, no cloud writes): plan, apply and recovery', () => {
  const live = useLiveEngine();
  const { dataDir, state, paths } = live;
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(() => { engine = live.engine; binary = live.binary; });

  it('plans, applies, reaches noop and rejects a stale saved plan, with secrets encrypted at rest', async () => {
    const configuration = config({ app: { input: '${var.secret}' } });
    const first = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-1' });
    if (!first.ok) throw new Error(first.error);
    expect(first.blockers).toEqual([]);
    expect(first.actions.map((a) => [a.id, a.type])).toEqual([['service:app', 'create']]);
    expect(fs.readFileSync(first.planFile).includes(SECRET)).toBe(false);
    expect(fs.existsSync(paths.statePath)).toBe(false);

    const segment = first.actions[0]!.metadata!.engineSegment as any;
    const applied = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-1', segment, approvedAddresses: segment.addresses });
    expect(applied.outcomes).toEqual({ 'terraform_data.app': 'succeeded' });
    const inspected = await engine.inspectState({ backend: builtinBackend, configuration, auth, state,
      project: value => {
        const resources = (value as { values: { root_module: { resources: Array<{ address: string; values: { id: string } }> } } }).values.root_module.resources;
        return resources.map(resource => ({ address: resource.address, id: resource.values.id }));
      } });
    expect(inspected).toEqual({ ok: true, present: true, value: [{ address: 'terraform_data.app', id: expect.any(String) }] });
    expect(JSON.stringify(inspected)).not.toContain(SECRET);
    expect(await engine.inspectState({ backend: builtinBackend, configuration, auth, state,
      project: () => { throw Error(`malformed private state ${SECRET}`); } })).toMatchObject({ ok: false, stage: 'state inspection' });

    const stateBytes = fs.readFileSync(paths.statePath, 'utf8');
    expect(stateBytes).not.toContain(SECRET);
    expect(stateBytes).not.toContain('terraform_data');
    const oldCopies = path.join(paths.root, 'backups');
    fs.mkdirSync(oldCopies, { recursive: true });
    fs.writeFileSync(path.join(oldCopies, 'old.tfstate'), 'previously saved');

    const second = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-2' });
    if (!second.ok) throw new Error(second.error);
    expect(second.actions.map((a) => a.type)).toEqual(['noop']);
    expect(second.actions[0]!.metadata).toBeUndefined();

    const priorDigest = fileDigest(paths.statePath);
    const replay = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-1', segment,
      recordPriorStateDigest: true, approvedAddresses: segment.addresses });
    const receipt = JSON.parse(fs.readFileSync(stateWriteReceiptPath(paths), 'utf8'));
    expect(receipt).toMatchObject({ planId: 'plan-1', priorDigest });
    expect(JSON.stringify(receipt)).not.toContain(SECRET);
    expect(replay.outcomes['terraform_data.app']).not.toBe('succeeded');
    expect(replay.diagnostics.join('\n')).toMatch(/stale|plan/i);
    expect(replay.diagnostics.join('\n')).not.toContain(SECRET);
    expect(fs.readdirSync(oldCopies)).toEqual(['old.tfstate']);
    expect(fs.readFileSync(path.join(oldCopies, 'old.tfstate'), 'utf8')).toBe('previously saved');
  }, 300_000);

  it('rejects a tampered saved plan and partial approval without starting', async () => {
    const configuration = config({ app: { input: '${var.secret}' }, extra: { input: 'x' } });
    const planned = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-3' });
    if (!planned.ok) throw new Error(planned.error);
    const segment = planned.actions.find((a) => a.id === 'service:extra')!.metadata!.engineSegment as any;
    const partial = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-3', segment, approvedAddresses: [] });
    expect(partial.diagnostics[0]).toMatch(/approved/);
    fs.appendFileSync(planned.planFile, 'x');
    const tampered = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-3', segment, approvedAddresses: segment.addresses });
    expect(tampered).toEqual({
      outcomes: { 'terraform_data.extra': 'not_started' },
      diagnostics: ['The saved engine plan changed after review. Re-run hv_plan.'],
      structuredDiagnostics: [
        {
          category: 'drift',
          provider: 'opentofu',
          operation: 'apply',
          stage: 'plan verification',
          summary: 'The saved engine plan changed after review. Re-run hv_plan.',
        },
      ],
    });
  }, 300_000);

  it('checks the exact private plan values before saving a reviewed change', async () => {
    const isolatedState = { ...state, environmentId: 'review-plan' };
    const plans = engineStatePaths(isolatedState, dataDir).plans;
    const settings = (account: string) => config({ target: { input: { account, credential: '${var.secret}' } } });
    const params = { backend: builtinBackend, auth, state: isolatedState };
    const initial = await engine.plan({ ...params, configuration: settings('old'), planId: 'initial' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = ['terraform_data.target'];
    expect((await engine.apply({ ...params, planId: 'initial', segment: { ...initial.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual({ 'terraform_data.target': 'succeeded' });

    type Values = { input: { account: string; credential: string } };
    type Entry = { address: string; change: { before: Values; after: Values; actions: string[] } };
    let observed: unknown;
    const verifyPlannedChanges = (document: unknown) => {
      const entry = (document as { resource_changes: Entry[] }).resource_changes.find(row => row.address === addresses[0]);
      observed = entry?.change;
      return entry?.change.before.input.account === 'old' && entry?.change.after.input.account === 'approved';
    };
    const mismatch = {
      ok: false,
      stage: 'plan review',
      error: 'The saved engine plan does not match the reviewed change.',
      diagnostic: {
        category: 'drift',
        provider: 'opentofu',
        operation: 'plan',
        stage: 'plan review',
        summary: 'The saved engine plan does not match the reviewed change.',
      },
    };
    const denied = await engine.plan({ ...params, configuration: settings('other'), planId: 'wrong-account', verifyPlannedChanges });
    expect(denied).toEqual(mismatch);
    expect(observed).toMatchObject({ actions: ['update'], before: { input: { account: 'old', credential: '[redacted]' } },
      after: { input: { account: 'other', credential: '[redacted]' } } });
    expect(await engine.plan({ ...params, configuration: settings('approved'), planId: 'failed-review',
      verifyPlannedChanges: () => { throw new Error(SECRET); } })).toEqual(mismatch);
    expect(fs.readdirSync(plans).filter(name => /^(wrong-account|failed-review)\./.test(name))).toEqual([]);
    const approved = await engine.plan({ ...params, configuration: settings('approved'), planId: 'exact-account', verifyPlannedChanges });
    if (!approved.ok) throw new Error(approved.error);
    expect(approved.actions.map(action => action.type)).toEqual(['update']);
    expect(JSON.stringify(approved)).not.toContain(SECRET);
    expect(fs.existsSync(approved.planFile)).toBe(true);
    const inspection = { ...params, planId: 'exact-account', segment: { ...approved.segment, addresses },
      project: (shown: unknown) => (shown as { resource_changes: Entry[] }).resource_changes[0]!.change.before.input.account };
    expect(await engine.inspectReviewedPlan(inspection)).toEqual({ ok: true, value: 'old' });
    expect(await engine.inspectReviewedPlan({ ...inspection, segment: { ...inspection.segment, planDigest: 'wrong' } })).toMatchObject({ ok: false });
  }, 300_000);

  it('reads the saved plan back at apply and applies nothing unless it does what was reviewed', async () => {
    const isolatedState = { ...state, environmentId: 'review-apply' };
    const params = { backend: builtinBackend, auth, state: isolatedState };
    const addresses = ['terraform_data.server'];
    type Shown = { resource_changes: Array<{ address: string; change: { actions: string[]; before: { input?: string } | null; after: { input?: string } | null } }> };
    const does = (operation: string, name: string) => (shown: unknown) => {
      const change = (shown as Shown).resource_changes.find((row) => row.address === addresses[0])?.change;
      return change?.actions.join(',') === operation && (change.before ?? change.after)?.input === name;
    };
    const refused = {
      outcomes: { 'terraform_data.server': 'not_started' },
      diagnostics: ['The saved engine plan does not do what was reviewed. Nothing was applied. Re-run hv_plan.'],
      structuredDiagnostics: [
        {
          category: 'drift',
          provider: 'opentofu',
          operation: 'apply',
          stage: 'plan review',
          summary: 'The saved engine plan does not do what was reviewed. Nothing was applied. Re-run hv_plan.',
        },
      ],
    };
    const created = await engine.plan({ ...params, configuration: config({ server: { input: 'server-a' } }), planId: 'make' });
    if (!created.ok) throw new Error(created.error);
    const make = { ...created.segment, addresses };
    // The same saved plan, offered as a delete, as a create of another server, and with a review that fails outright.
    for (const verifySavedPlan of [does('delete', 'server-a'), does('create', 'server-b'), () => { throw new Error(SECRET); }]) {
      expect(await engine.apply({ ...params, planId: 'make', segment: make, approvedAddresses: addresses, verifySavedPlan })).toEqual(refused);
    }
    expect((await engine.apply({ ...params, planId: 'make', segment: make, approvedAddresses: addresses, verifySavedPlan: does('create', 'server-a') })).outcomes).toEqual({ 'terraform_data.server': 'succeeded' });

    // A saved delete cannot be applied under approval of anything else, and names what saved state holds.
    const removed = await engine.plan({ ...params, configuration: config({ server: { input: 'server-a' } }), planId: 'unmake', destroy: true });
    if (!removed.ok) throw new Error(removed.error);
    const unmake = { ...removed.segment, addresses };
    expect(await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('create', 'server-a') })).toEqual(refused);
    expect(await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('delete', 'server-b') })).toEqual(refused);
    expect((await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('delete', 'server-a') })).outcomes).toEqual({ 'terraform_data.server': 'succeeded' });
  }, 300_000);

  it('reports partial failure per address', async () => {
    const failing = { input: 'boom', provisioner: [{ 'local-exec': { command: 'exit 1' } }] };
    const configuration = config({ app: { input: '${var.secret}' }, good: { input: 'ok' }, bad: failing });
    const planned = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-4' });
    if (!planned.ok) throw new Error(planned.error);
    const addresses = planned.actions.flatMap((a) => ((a.metadata?.engineSegment as any)?.addresses ?? []) as string[]);
    const segment = { ...(planned.actions.find((a) => a.metadata)!.metadata!.engineSegment as any), addresses };
    const result = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-4', segment, approvedAddresses: addresses });
    expect(result.outcomes).toMatchObject({ 'terraform_data.good': 'succeeded', 'terraform_data.bad': 'failed' });
  }, 300_000);

  it('encrypts and inspects state with the default production PBKDF2 settings', async () => {
    await live.withProductionDefaultEncryption(async () => {
      const isolatedState = { ...state, environmentId: 'default-pbkdf2' };
      const isolatedPaths = engineStatePaths(isolatedState, dataDir);
      const configuration = config({ prod: { input: '${var.secret}' } });
      const planned = await engine.plan({ backend: builtinBackend, configuration, auth, state: isolatedState, planId: 'prod-default' });
      if (!planned.ok) throw new Error(planned.error);
      const addresses = ['terraform_data.prod'];
      const applied = await engine.apply({ backend: builtinBackend, auth, state: isolatedState, planId: 'prod-default',
        segment: { ...planned.segment, addresses }, approvedAddresses: addresses });
      expect(applied.outcomes).toEqual({ 'terraform_data.prod': 'succeeded' });
      expect(fs.readFileSync(isolatedPaths.statePath, 'utf8')).not.toContain(SECRET);
      const inspected = await engine.inspectState({ backend: builtinBackend, configuration, auth, state: isolatedState,
        project: value => (value as { values: { root_module: { resources: Array<{ address: string }> } } }).values.root_module.resources.map(r => r.address) });
      expect(inspected).toEqual({ ok: true, present: true, value: ['terraform_data.prod'] });
    });
  }, 300_000);

  it('refuses to mint a new key for existing state', () => {
    const existing = engineStatePaths({ ...state, environmentId: 'missing-key' }, dataDir);
    fs.mkdirSync(existing.root, { recursive: true });
    fs.writeFileSync(existing.statePath, 'existing state');
    expect(() => loadOrCreateStatePassphrase(existing, cipher)).toThrow(/original passphrase\.enc/);
    expect(fs.existsSync(existing.passphraseFile)).toBe(false);
    expect(fs.readFileSync(existing.statePath, 'utf8')).toBe('existing state');
  });

  it('recovers only the reviewed, protected resource after a failed create', async () => {
    const isolatedState = { ...state, environmentId: 'protected-recovery' };
    const recoveryPaths = engineStatePaths(isolatedState, dataDir);
    const address = 'terraform_data.protected';
    const configuration = config({
      protected: { input: '${var.secret}', lifecycle: { prevent_destroy: true },
        provisioner: [{ 'local-exec': { command: 'exit 1' } }] },
      sibling: { input: 'unrelated' },
    });
    const params = { backend: builtinBackend, configuration, auth, state: isolatedState };
    const initial = await engine.plan({ ...params, planId: 'first-create' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = Object.keys(configuration.resources);
    const failed = await engine.apply({ ...params, planId: 'first-create', segment: { ...initial.segment, addresses }, approvedAddresses: addresses });
    expect(failed.outcomes).toMatchObject({ [address]: 'failed', 'terraform_data.sibling': 'succeeded' });
    expect(await engine.plan({ ...params, planId: 'blocked-retry' })).toMatchObject({ ok: false, error: expect.stringContaining('prevent_destroy') });

    type Row = { address: string; tainted?: boolean; values: { id: string } };
    const rows = (value: unknown) => (value as { values: { root_module: { resources: Row[] } } }).values.root_module.resources;
    const identities = (value: unknown) => rows(value).map(row => ({ address: row.address, id: row.values.id, tainted: row.tainted === true }));
    const projection = await engine.inspectState({ ...params, project: identities });
    if (!projection.ok || !projection.present) throw new Error('Expected readable state after partial create.');
    const owned = projection.value.find(row => row.address === address)!;
    expect(owned).toMatchObject({ tainted: true, id: expect.any(String) });
    const verifyResource = (value: unknown, expectedTainted: boolean) => rows(value).some(row =>
      row.address === address && row.values.id === owned.id && (row.tainted === true) === expectedTainted);
    const stateDigest = fileDigest(recoveryPaths.statePath);
    const recovery = { ...params, address, stateDigest, verifyResource };
    recordStateWrite(recoveryPaths, 'previous-setup');
    expect(await engine.recoverTaintedResource({ ...recovery, stateDigest: '0'.repeat(64) })).toMatchObject({ ok: false });
    expect(await engine.recoverTaintedResource({ ...recovery, address: 'terraform_data.sibling' })).toMatchObject({ ok: false });
    expect(await engine.recoverTaintedResource({ ...recovery, verifyResource: () => false })).toMatchObject({ ok: false });
    expect(fileDigest(recoveryPaths.statePath)).toBe(stateDigest);
    expect(stateBeforeReviewedWrite(recoveryPaths, 'previous-setup')?.digest).toBe(stateDigest);
    // A failed process response after the native write is settled by reading the same object.
    const shim = path.join(dataDir, 'tofu-interrupted-response');
    fs.symlinkSync(binary, path.join(dataDir, 'pinned-tofu'));
    fs.writeFileSync(shim, [
      '#!/bin/sh', 'tofu="$(dirname "$0")/pinned-tofu"',
      'if [ "$1" = untaint ]; then',
      '  if [ -f "$(dirname "$0")/refuse-write" ]; then echo "state is locked" >&2; exit 1; fi',
      '  "$tofu" "$@" && exit 17', '  exit 1', 'fi', 'exec "$tofu" "$@"', '',
    ].join('\n'), { mode: 0o700 });
    const interrupted = new OpenTofuEngine({ binary: shim, dataDir, cipher });
    const refuseWrite = path.join(dataDir, 'refuse-write');
    fs.writeFileSync(refuseWrite, '');
    expect(await interrupted.recoverTaintedResource(recovery)).toMatchObject({ ok: false, error: expect.stringContaining('state is locked') });
    expect(fileDigest(recoveryPaths.statePath)).toBe(stateDigest);
    expect(stateBeforeReviewedWrite(recoveryPaths, 'previous-setup')).toBeUndefined();
    fs.unlinkSync(refuseWrite);
    expect(await interrupted.recoverTaintedResource(recovery)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(recoveryPaths.root, 'backups'))).toBe(false);
    expect(fs.statSync(recoveryPaths.statePath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(recoveryPaths.statePath, 'utf8')).not.toContain(SECRET);
    expect(await engine.inspectState({ ...params, project: identities }))
      .toEqual({ ...projection, value: projection.value.map(row => ({ ...row, tainted: false })) });
    expect(await engine.recoverTaintedResource(recovery)).toMatchObject({ ok: false });
    const retry = await engine.plan({ ...params, planId: 'remaining-work' });
    if (!retry.ok) throw new Error(retry.error);
    expect(retry.actions.map(action => action.type)).toEqual(['noop', 'noop']);
  }, 300_000);
});
