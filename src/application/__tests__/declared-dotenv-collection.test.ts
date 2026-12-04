import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { gcpEngine } from '../cloud-engines.js';
import { registerHvSecretsTools } from '../../tools/hv-secrets.tools.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import * as paste from '../local-paste-page.js';
import { KNOWN_SECRETS } from '../local-secret-page.js';

const key = 'STAGING_AUTH_TEST_INBOX_TOKEN';
const environment = 'staging-gcp';
const reference = 'dotenv:.env.staging#' + key;
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function fixture(source = reference, selected = key) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hv-declared-dotenv-'));
  dirs.push(dir);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(dir, 'test.db')).migrate();
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'example', defaultPlatform: 'cloudrun' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name,
    secrets: { [selected]: { ownership: 'delegated', principal: 'test inbox', environments: [environment],
      credential: { role: 'inbox', label: 'Inbox token', purpose: 'Test sign-in', kind: 'opaque', source } },
      EXISTING_APP_KEY: { ownership: 'delegated', principal: 'app', environments: [environment] } },
    environments: { [environment]: { hosting: { provider: 'cloudrun' }, services: { web: {} } } },
  });
  vi.spyOn(SpecStore.prototype, 'get').mockReturnValue({ spec, revision: 1, source: { kind: 'repo', path: path.join(dir, '.hypervibe/spec.json') } });
  const write = vi.fn(async (_key: string, _value: string) => undefined);
  const nativeId = (name: string) => 'projects/example/secrets/staging-gcp-' + name;
  const observe = vi.fn(async (_name: string): Promise<'present' | 'absent'> => 'present');
  vi.spyOn(gcpEngine, 'secretStore').mockResolvedValue({ name: 'Google Secret Manager', write, observe, nativeSecretId: nativeId });
  const registry = new CommandRegistry();
  registerHvSecretsTools(registry, ctx);
  const collect = (missing = false, purpose?: string) => registry.execute('hv_secrets', { project: project.name, env: environment, action: 'collect',
    ...(missing ? {} : { key: selected }), ...(purpose ? { purpose } : {}) });
  return { dir, write, observe, nativeId, collect };
}

describe('collect a named runtime secret from its declared dotenv source', () => {
  it('offers a declared source on initial collection and preserves a slot filled while the page was open', async () => {
    const f = fixture();
    writeFileSync(path.join(f.dir, '.env.staging'), key + '=synthetic-declared');
    f.observe.mockImplementation(async name => name === key ? 'absent' : 'present');
    const form = vi.spyOn(paste, 'serveMultiPastePage').mockResolvedValue({ status: 'waiting', provider: 'secret', scope: environment, message: 'test' });
    await f.collect(true);
    const page = form.mock.calls[0][0];
    expect(page.spec.fields).toMatchObject([{ id: key, fromFile: path.join(f.dir, '.env.staging') }]);
    expect(JSON.stringify(page.spec)).toContain(f.nativeId(key));
    f.observe.mockResolvedValue('present');
    expect((await page.accept(key, { fromFile: true })).ok).toBe(false);
    expect(f.write).not.toHaveBeenCalled();
  });

  it('reviews the precise file, key and native destination and saves only on an authorized local submission', async () => {
    const f = fixture();
    const file = path.join(f.dir, '.env.staging');
    writeFileSync(file, key + '=synthetic-selected\nGITHUB_TOKEN=synthetic-management\n');
    writeFileSync(path.join(f.dir, '.env.' + environment), key + '=synthetic-wrong-file\n');
    const serve = paste.serveMultiPastePage;
    let opened!: (url: string) => void;
    const url = new Promise<string>(resolve => { opened = resolve; });
    vi.spyOn(paste, 'serveMultiPastePage').mockImplementation(params => serve({ ...params, waitMs: 2000, openBrowser: opened }));
    const pending = f.collect(false, 'test <em>literal text</em>');
    const address = new URL(await url);
    const page = await (await fetch(address)).text();
    expect(page).toContain(file);
    expect(page).toContain(key);
    expect(page).toContain(f.nativeId(key));
    expect(page).toContain('test &lt;em&gt;literal text&lt;/em&gt;');
    expect(page).not.toMatch(/synthetic-selected|synthetic-wrong-file|synthetic-management/);
    expect(f.write).not.toHaveBeenCalled();
    const body = new URLSearchParams({ fromfile: key, nonce: address.pathname.split('/').pop()! });
    expect((await fetch(address, { method: 'POST', body, headers: { origin: 'https://wrong.example' } })).status).toBe(403);
    expect(f.write).not.toHaveBeenCalled();
    const result = await fetch(address, { method: 'POST', body, headers: { origin: address.origin } });
    expect(result.status).toBe(200);
    expect(await result.text()).not.toMatch(/synthetic-selected|synthetic-wrong-file|synthetic-management/);
    const answer = await pending;
    expect(answer.ok).toBe(true);
    expect(JSON.stringify(answer)).not.toContain('synthetic-');
    expect(f.write.mock.calls).toEqual([[key, 'synthetic-selected']]);
  });

  it('runs the known issuer check and refuses a file changed since review', async () => {
    const selected = 'RESEND_API_KEY';
    const f = fixture('dotenv:.env.staging#' + selected, selected);
    const file = path.join(f.dir, '.env.staging');
    writeFileSync(file, selected + '=synthetic-api-key');
    const verify = vi.spyOn(KNOWN_SECRETS[selected], 'check').mockResolvedValue(false);
    const form = vi.spyOn(paste, 'serveMultiPastePage').mockResolvedValue({ status: 'waiting', provider: 'secret', scope: environment, message: 'test' });
    await f.collect();
    const page = form.mock.calls[0][0];
    const rejected = await page.accept(selected, { fromFile: true });
    expect(verify).toHaveBeenCalledWith('synthetic-api-key');
    expect(rejected.ok).toBe(false);
    expect(JSON.stringify(rejected)).not.toContain('synthetic-');
    writeFileSync(file, selected + '=synthetic-replacement');
    verify.mockResolvedValue(true);
    expect((await page.accept(selected, { fromFile: true })).ok).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.write).not.toHaveBeenCalled();
  });

  it('refuses protected destinations in missing-only forms before they can be submitted by paste or from a file', async () => {
    const selected = 'NPM_TOKEN';
    const f = fixture('dotenv:.env.staging#' + selected, selected);
    f.observe.mockResolvedValue('absent');
    writeFileSync(path.join(f.dir, '.env.staging'), selected + '=synthetic-build-only');
    const form = vi.spyOn(paste, 'serveMultiPastePage').mockResolvedValue({ status: 'waiting', provider: 'secret', scope: environment, message: 'test' });
    expect((await f.collect(true)).ok).toBe(false);
    expect(form).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each(['other-key', 'outside', 'link', 'build', 'management', 'missing'])('refuses %s without suggesting a different local value', async fault => {
    const selected = fault === 'build' ? 'NPM_TOKEN' : fault === 'management' ? 'GITHUB_TOKEN' : key;
    const source = 'dotenv:' + (fault === 'outside' ? '../.env.staging' : '.env.staging') + '#' + (fault === 'other-key' ? 'GITHUB_TOKEN' : selected);
    const f = fixture(source, selected);
    writeFileSync(path.join(f.dir, '.env'), selected + '=synthetic-fallback');
    if (fault === 'link') symlinkSync(path.join(f.dir, '.env'), path.join(f.dir, '.env.staging'));
    else if (fault !== 'missing') writeFileSync(path.join(f.dir, '.env.staging'), selected + '=synthetic-private');
    const form = vi.spyOn(paste, 'serveMultiPastePage').mockResolvedValue({ status: 'waiting', provider: 'secret', scope: environment, message: 'test' });
    const result = await f.collect();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('synthetic-');
    expect(form).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
});
