import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Project } from '../../domain/entities/project.entity.js';
import type { ProjectSpec } from '../../domain/spec/spec.schema.js';
import { hashEnvValue } from '../../domain/ports/observe.port.js';
import type { CommandContext } from '../context.js';
import * as engineSecrets from '../engine-secrets.js';
import { previewRecaptchaDelivery, applyRecaptchaDelivery } from '../recaptcha-delivery.js';

const slots = { siteKeySlot: 'SITE_KEY', legacySecretSlot: 'SERVER_KEY' };
const pair = { siteKey: 'synthetic-public', legacySecret: 'synthetic-private' };
function fixture(provider = 'aws', platformBindings: Record<string, unknown> = {}) {
  const store = new Map<string, string>([[slots.legacySecretSlot, 'previous-private']]);
  const written: string[] = [];
  const id = (key: string) => 'native-staging/' + key;
  const inspect = vi.fn(async (key: string) => store.has(key) ? hashEnvValue(store.get(key)!) : null);
  const runtime = { name: 'fixture', nativeSecretId: id, inspectValueHash: inspect,
    observe: vi.fn(), write: vi.fn(async (key: string, value: string) => { store.set(key, value); written.push(key); return undefined; }) };
  vi.spyOn(engineSecrets, 'engineSecretStore').mockResolvedValue(runtime);
  const env = { hosting: { provider }, services: { web: {} }, envVars: {},
    recaptcha: { ...slots, googleProjectId: 'source-project', allowedDomains: ['app.example.org'] } };
  const declared = { ownership: 'delegated', environments: ['staging'], principal: 'owner' };
  const spec = { environments: { staging: env }, secrets: { SITE_KEY: declared, SERVER_KEY: declared } } as unknown as ProjectSpec;
  const target = { project: { id: 'app-id' } as Project, spec, environmentName: 'staging', specRevision: 3 };
  const ctx = { repos: { environments: { findByProjectAndName: () => ({ id: 'stage-id', platformBindings }) } } } as unknown as CommandContext;
  const preview = () => previewRecaptchaDelivery(ctx, target, slots, pair);
  const apply = (evidence: string) => applyRecaptchaDelivery(ctx, target, slots, pair, evidence);
  return { ctx, target, store, runtime, inspect, written, preview, apply };
}
afterEach(() => vi.restoreAllMocks());
it.each(['cloudrun', 'aws', 'azure'])('leaves a previous server secret alone when installing a native site key on %s', async provider => {
  const f = fixture(provider);
  const selected = f.target.spec.environments.staging?.recaptcha;
  if (!selected) throw new Error('Missing website key declaration');
  delete selected.legacySecretSlot;
  const values = { siteKey: pair.siteKey };
  const preview = () => previewRecaptchaDelivery(f.ctx, f.target, selected, values);
  expect((await previewRecaptchaDelivery(f.ctx, f.target, selected, pair)).kind).toBe('blocked');
  expect((await f.preview()).kind).toBe('blocked');
  const review = await preview();
  if (review.kind !== 'engine') throw new Error('Missing website key review');
  expect(review.changedSlots).toEqual(['SITE_KEY']);
  expect(await applyRecaptchaDelivery(f.ctx, f.target, selected, values, review.evidence)).toMatchObject({success:true});
  expect(await preview()).toMatchObject({changedSlots:[]});
  expect(f.inspect).not.toHaveBeenCalledWith('SERVER_KEY');
  expect(f.written).toEqual(['SITE_KEY']);
  expect(f.store.get('SERVER_KEY')).toBe('previous-private');
  selected.legacySecretSlot = 'SERVER_KEY';
  expect((await preview()).kind).toBe('blocked');
});

describe('installing a verified Google pair into a selected environment', () => {
  it.each(['cloudrun', 'aws', 'azure'])('reviews and verifies the two private values on %s and makes matching delivery a noop', async provider => {
    const f = fixture(provider);
    const review = await f.preview();
    expect(review.kind).toBe('engine');
    if (review.kind !== 'engine') throw new Error('Missing engine review');
    expect(new Set(review.changedSlots)).toEqual(new Set(Object.values(slots)));
    expect(JSON.stringify(review)).not.toContain(pair.siteKey);
    expect(JSON.stringify(review)).not.toContain(pair.legacySecret);
    expect(f.written).toEqual([]);
    expect(await f.apply(review.evidence)).toMatchObject({ success: true });
    expect(f.store).toEqual(new Map([[slots.siteKeySlot, pair.siteKey], [slots.legacySecretSlot, pair.legacySecret]]));
    const converged = await f.preview();
    if (converged.kind !== 'engine') throw new Error('Missing new review');
    expect(converged.changedSlots).toEqual([]);
    expect(await f.apply(converged.evidence)).toMatchObject({ success: true });
    expect(f.written).toHaveLength(2);
  });
  it.each(['values', 'target', 'roles', 'scope'] as const)('blocks stale %s before any provider write', async change => {
    const f = fixture();
    const review = await f.preview();
    if (review.kind !== 'engine') throw new Error('Missing review');
    if (change === 'values') f.store.set(slots.siteKeySlot, 'externally-changed');
    if (change === 'target') f.runtime.nativeSecretId = key => 'other-region/' + key;
    if (change === 'roles') f.target.spec.environments.staging!.recaptcha!.siteKeySlot = 'SERVER_KEY';
    if (change === 'scope') f.target.spec.secrets.SITE_KEY!.environments = ['production'];
    expect(await f.apply(review.evidence)).toMatchObject({ success: false });
    expect(f.written).toEqual([]);
  });
  it('suppresses provider error contents and verifies partial delivery before a reviewed retry', async () => {
    const f = fixture();
    const review = await f.preview();
    if (review.kind !== 'engine') throw new Error('Missing review');
    f.runtime.write.mockImplementationOnce(async (k, v) => { f.store.set(k, v); f.written.push(k); return undefined; })
      .mockRejectedValueOnce(new Error(pair.legacySecret));
    const partial = await f.apply(review.evidence);
    expect(partial.success).toBe(false);
    expect(JSON.stringify(partial)).not.toContain(pair.legacySecret);
    expect(f.written).toHaveLength(1);
    const retry = await f.preview();
    if (retry.kind !== 'engine') throw new Error('Missing retry review');
    expect(retry.changedSlots).toHaveLength(1);
    expect(await f.apply(retry.evidence)).toMatchObject({ success: true });
    expect(f.written).toHaveLength(2);
  });
  it('refuses a delegated slot that would overwrite an infrastructure-managed database URL', async () => {
    const f = fixture();
    const env = f.target.spec.environments.staging!;
    env.database = { provider: 'rds', engine: 'postgres' } as NonNullable<typeof env.database>;
    env.recaptcha!.siteKeySlot = 'DATABASE_URL';
    f.target.spec.secrets.DATABASE_URL = f.target.spec.secrets.SITE_KEY!;
    expect((await previewRecaptchaDelivery(f.ctx, f.target, { ...slots, siteKeySlot: 'DATABASE_URL' }, pair)).kind).toBe('blocked');
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.written).toEqual([]);
  });
  it.each([
    ['aws', 'DATABASE_URL'], ['aws', 'REDIS_URL'], ['cloudrun', 'DATABASE__URL'],
    ['azure', 'REDIS__URL'], ['azure', 'HV__WAKER_URL'],
  ])('protects retained infrastructure on %s when the desired spec omits the resource for %s', async (provider, key) => {
    const f = fixture(provider, { [provider]: { kind: 'opentofu', databaseLoginAt: '2026-01-01T00:00:00Z', databasePlacement: 'app' } });
    const retainedKey = key.replace(/_+/g, '_');
    f.store.set(retainedKey, 'existing-infrastructure-login');
    const destination = { ...slots, legacySecretSlot: key };
    Object.assign(f.target.spec.environments.staging!.recaptcha!, destination);
    f.target.spec.secrets[key] = f.target.spec.secrets.SERVER_KEY!;
    f.runtime.nativeSecretId = name => 'native-staging/' + name.replace(/_+/g, '_');
    const review = await previewRecaptchaDelivery(f.ctx, f.target, destination, pair);
    if (review.kind === 'engine') await applyRecaptchaDelivery(f.ctx, f.target, destination, pair, review.evidence);
    expect(f.written).toEqual([]);
    expect(f.store.get(retainedKey)).toBe('existing-infrastructure-login');
    expect(review.kind).toBe('blocked');
    expect(f.inspect).not.toHaveBeenCalled();
  });
  it('blocks unknown reads and colliding store paths', async () => {
    const f = fixture();
    f.inspect.mockRejectedValueOnce(new Error(pair.legacySecret));
    const unknown = await f.preview();
    expect(unknown.kind).toBe('blocked');
    expect(JSON.stringify(unknown)).not.toContain(pair.legacySecret);
    f.runtime.nativeSecretId = () => 'colliding-id';
    expect((await f.preview()).kind).toBe('blocked');
    expect(f.written).toEqual([]);
  });
});
