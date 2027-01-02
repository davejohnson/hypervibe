import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectToolClient } from './tool-client.js';
import { expectActionableConnectionSetup } from './tool-result.js';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'os';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpCommandRegistrar } from '../../interfaces/mcp/adapter.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import * as envParser from '../../utils/env-parser.js';
// Importing adapters registers providers in the registry.
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';
import {
  registerStripePluginForTest,
  unregisterStripePluginForTest,
  type StripePluginModule,
} from '../../test/stripe-plugin-fixture.js';
import { S3StorageAdapter } from '../../adapters/providers/aws/s3.adapter.js';
import { registerImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';

vi.mock('../../domain/services/gcp-bootstrap.service.js', async (original) => {
  const actual = await original<typeof import('../../domain/services/gcp-bootstrap.service.js')>();
  return { ...actual, runGcpBootstrap: vi.fn() };
});

vi.mock('../../application/gcp-project-removal.js', () => ({ runGcpProjectRemoval: vi.fn() }));
vi.mock('../../application/aws-setup-removal.js', () => ({ runAwsSetupRemoval: vi.fn() }));
vi.mock('../../application/azure-setup-removal.js', () => ({ runAzureSetupRemoval: vi.fn() }));
// The command reaches it only through the per-cloud registry.

import { runGcpBootstrap } from '../../domain/services/gcp-bootstrap.service.js';
import { runGcpProjectRemoval } from '../../application/gcp-project-removal.js';
import { runAwsSetupRemoval } from '../../application/aws-setup-removal.js';
import { runAzureSetupRemoval } from '../../application/azure-setup-removal.js';
import * as googleLogin from '../../application/cloud-login.js';
import * as cloudPrepare from '../../domain/services/cloud-prepare.execute.js';
import * as gcpSetup from '../../domain/services/gcp-project-setup.service.js';
import { GcpBootstrapClient } from '../../adapters/providers/gcp/gcp-bootstrap.client.js';
import { registerConnectionsTools } from '../connections.tools.js';
import { createToolContext } from '../../application/context.js';
import { runCli } from '../../interfaces/cli/run.js';

let tempDir: string;
const githubTokenEnvironmentNames = [
  'NODE_AUTH_TOKEN',
  'HYPERVIBE_GITHUB_TOKEN',
  'HYPERVIBE_GITHUB_PACKAGES_TOKEN',
] as const;
const originalGitHubTokenEnvironment = Object.fromEntries(
  githubTokenEnvironmentNames.map((name) => [name, process.env[name]])
);

let cloudflarePlugin: CloudflarePluginModule;
let stripePlugin: StripePluginModule;

beforeEach(async () => {
  for (const name of githubTokenEnvironmentNames) {
    delete process.env[name];
  }
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-connections-tools-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  cloudflarePlugin = await registerCloudflarePluginForTest();
  await registerSendGridPluginForTest();
  stripePlugin = await registerStripePluginForTest();
});

afterEach(() => {
  unregisterCloudflarePluginForTest();
  unregisterSendGridPluginForTest();
  unregisterStripePluginForTest();
  vi.restoreAllMocks();
  vi.mocked(runGcpBootstrap).mockReset();
  vi.mocked(runGcpProjectRemoval).mockReset();
  vi.mocked(runAwsSetupRemoval).mockReset();
  vi.mocked(runAzureSetupRemoval).mockReset();
  delete process.env.HV_TEST_CLOUDFLARE_TOKEN;
  for (const name of githubTokenEnvironmentNames) {
    const original = originalGitHubTokenEnvironment[name];
    if (original === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original;
    }
  }
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeClient() {
  const server = new McpServer({ name: 'connections-tools-test', version: '0.0.0' });
  registerConnectionsTools(createMcpCommandRegistrar(server), createToolContext());
  return connectToolClient(server, 'connections-tools-test');
}

describe('hv_connections', () => {
  it('never defaults a worker request to a multi-service Cloud Run account', async () => {
    const project = new ProjectRepository().create({ name: 'invoices', gitRemoteUrl: 'https://github.com/example/invoices.git' });
    new ProjectSpecRepository().insert(project.id, 1, { version: 1, project: project.name, environments: {
      live: { hosting: { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' },
        services: { web: {}, worker: { workloadKind: 'worker' } } },
    } });
    const client = await makeClient();
    try {
      const request = { project: project.name, environment: 'live', provider: 'anthropic' };
      const scoped = { ...request, service: 'worker', scope: 'wrkspc_prod_2' };
      const guide = await client.call('hv_connections', { ...scoped, action: 'describe' });
      expect(guide.data.connectionAction.input).toEqual({ ...scoped, action: 'connect' });
      expect(guide.data.connectionSetup.credentialExample).toContain('service="worker"');
      const blocked = await client.call('hv_connections', guide.data.connectionAction.input);
      expect(blocked.error?.message).toContain('own Google identity');
      const ambiguous = await client.call('hv_connections', { ...request, action: 'connect' });
      expect(ambiguous.error?.message).toContain('Choose one service');
    } finally { await client.close(); }
  });

  it.each(['openai', 'anthropic'])('describes keyless %s setup without creating a connection or opening a form', async provider => {
    const client = await makeClient();
    try {
      const result = await client.call('hv_connections', { action: 'describe', provider });
      expect(result).toMatchObject({ ok: true, data: { provider: { name: provider }, connectionSetup: {
        credentialExample: expect.stringContaining('action="connect"'), setupDocsUrl: expect.stringMatching(/^https:\/\//),
      } } });
      expect(result.data.url).toBeUndefined();
      const bad = await client.call('hv_connections', { action: 'describe', provider, credentialsRef: 'env:INVALID' });
      expect(bad.ok).toBe(false);
      const noEnvironment = await client.call('hv_connections', { action: 'describe', provider, service: 'worker' });
      expect(noEnvironment.ok).toBe(false);
    } finally { await client.close(); }
  });

  it('previews enabling only reCAPTCHA in the exact Google project and verifies after approval', async () => {
    const project = new ProjectRepository().create({ name: 'sample-app', gitRemoteUrl: 'https://github.com/example/sample-app.git' });
    const projectId = 'sample-google-app';
    const planId = 'setup-64911623-ce53-47a6-a049-741b7516e1a7';
    vi.spyOn(cloudPrepare, 'getDefaultAdminAccessToken').mockResolvedValue('private-test-token');
    vi.spyOn(GcpBootstrapClient.prototype, 'getProject').mockResolvedValue({ name: 'projects/12345', projectId, state: 'ACTIVE' });
    const state = vi.spyOn(GcpBootstrapClient.prototype, 'getServiceState').mockResolvedValue('DISABLED');
    const run = vi.spyOn(gcpSetup, 'runGcpProjectSetup').mockImplementation(async ({ authorization, observeApiEnabled }) => {
      const confirmed = authorization.mode !== 'preview';
      if (confirmed) {
        state.mockResolvedValueOnce('ENABLED');
        expect(await observeApiEnabled!()).toBe(true);
      }
      return { success: true, mode: confirmed ? 'confirm' : 'preview', planId, requiresPlanId: true };
    });
    const client = await makeClient();
    const input = { project: project.name, action: 'prepare', provider: 'google-recaptcha', scope: 'example/sample-app#gcp:' + projectId };
    try {
      const wrong = await client.call('hv_connections', { ...input, scope: 'example/other-app#gcp:' + projectId });
      expect(wrong.ok).toBe(false);
      const unreviewed = await client.call('hv_connections', { ...input, confirm: true });
      expect(unreviewed.ok).toBe(false);
      expect(run).not.toHaveBeenCalled();
      const preview = await client.call('hv_connections', input);
      expect(preview).toMatchObject({ ok: true, confirmation: { retryInput: { ...input, gcpSetupPlanId: planId } } });
      const wanted = 'recaptchaenterprise.googleapis.com';
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ authorization: { mode: 'preview' }, authorizationPolicy: 'browser_only', gcpProjectId: projectId,
        contribution: { id: 'recaptcha-api', configuration: expect.objectContaining({
          resources: { 'google_project_service.recaptchaenterprise_googleapis_com': expect.any(Object) },
          files: expect.any(Object),
        }) },
      }));
      run.mockResolvedValueOnce({ success: false, mode: 'confirm', error: 'Google refused to enable the API.' });
      expect(await client.call('hv_connections', preview.confirmation.retryInput)).toMatchObject({
        ok: false, error: { message: 'Google refused to enable the API.' },
      });
      const applied = await client.call('hv_connections', preview.confirmation.retryInput);
      expect(applied.ok).toBe(true);
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'browser_approval', planId }, authorizationPolicy: 'browser_only' }));
      expect(state).toHaveBeenLastCalledWith(projectId, wanted);
      expect(JSON.stringify(applied)).not.toContain('private-test-token');
      state.mockResolvedValue('ENABLED');
      const count = run.mock.calls.length;
      expect(await client.call('hv_connections', input)).toMatchObject({ ok: true, data: { enabled: true } });
      expect(run).toHaveBeenCalledTimes(count);
    } finally { await client.close(); }
  });

  it('exposes the standalone worker check without a confirmation or a plan continuation', async () => {
    const project = new ProjectRepository().create({ name: 'worker-check' });
    const prepare = vi.spyOn(cloudPrepare, 'runCloudPrepare').mockResolvedValue({
      success: true, mode: 'inspection', workerAccessObservation: { allPresent: false },
    });
    const input = { project: project.name, provider: 'cloudrun', action: 'prepare', workerAccess: 'check' };
    const client = await makeClient();
    try {
      const checked = await client.call('hv_connections', input);
      expect(checked).toMatchObject({ ok: true, data: { mode: 'inspection', workerAccessObservation: { allPresent: false } } });
      expect(checked.confirmation).toBeUndefined();
      expect(checked.next ?? []).not.toContain('hv_plan');
      for (const extra of [{ confirm: true }, { action: 'verify' }, { secretScopeAccess: 'lifecycle' }, { gcsAccess: 'inspect' }]) {
        const invalid = await client.call('hv_connections', { ...input, ...extra });
        expect(invalid.ok).toBe(false);
      }
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
  });

  it.each(['catalog', 'describe'])('%s offers the GitHub sign-in from a fresh repository, without creating project or credential scope', async mode => {
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    execFileSync('git', ['init', '--quiet'], { cwd: tempDir });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/storefront.git'], { cwd: tempDir });
    const db = SqliteAdapter.getInstance().getDb(); const before = db.prepare('select total_changes() as count').get();
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { repositoryContext: true, ...(mode === 'describe' ? { provider: 'github', action: 'describe' } : {}) });
      expect(result.ok).toBe(true);
      const provider = mode === 'describe' ? result.data.provider : result.data.availableProviders.deployment.find((entry: { name: string }) => entry.name === 'github');
      expect(provider.credentialExample).toBe('hv_connections provider="github" action="connect"');
      // The Mac app shows its guided setup for this, instead of asking for a token.
      expect(provider.localSetup).toEqual({ cloud: 'github', connectionAction: 'connect' });
      expect(provider.setupHelpUrl).toBeUndefined();
      expect(provider.setupHelpUrls).toBeUndefined();
      expect(JSON.stringify(provider)).not.toMatch(/github\.com\/settings\/|HYPERVIBE_GITHUB_TOKEN|read:packages/);
      if (mode === 'describe') {
        expect(result.data.connectionSetup.scope).toBeUndefined();
        expect(result.data.connectionSetup.project).toBeUndefined();
      } else expect(result.data.project).toBeUndefined();
      expect(new ProjectRepository().findAll()).toEqual([]);
      expect(db.prepare('select total_changes() as count').get()).toEqual(before);
      expect(existsSync(path.join(tempDir, '.hypervibe'))).toBe(false);
    } finally { await t.close(); process.chdir(previousCwd); }
  });

  it('blocks malformed repository remote context instead of inventing form ownership', async () => {
    const previousCwd = process.cwd(); process.chdir(tempDir);
    execFileSync('git', ['init', '--quiet'], { cwd: tempDir });
    execFileSync('git', ['remote', 'add', 'origin', 'not-a-remote'], { cwd: tempDir });
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { repositoryContext: true, provider: 'github', action: 'describe' });
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
      expect(new ProjectRepository().findAll()).toEqual([]);
    } finally { await t.close(); process.chdir(previousCwd); }
  });

  it.each(['catalog', 'describe'])('%s does not initialize an unrecorded repository project', async mode => {
    const previousCwd = process.cwd();
    const previousDisabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    process.chdir(tempDir);
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    mkdirSync(path.join(tempDir, '.git'));
    mkdirSync(path.join(tempDir, '.hypervibe'));
    const file = path.join(tempDir, '.hypervibe/spec.json');
    writeFileSync(file, JSON.stringify(projectSpecSchema.parse({ version: 1, project: 'context-app',
      environments: { production: { hosting: { provider: 'railway' }, services: { web: { workloadKind: 'web' } } } } })));
    const beforeFile = readFileSync(file, 'utf8');
    const db = SqliteAdapter.getInstance().getDb();
    const before = db.prepare('select total_changes() as count').get();
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { project: 'context-app', ...(mode === 'describe' ? { provider: 'github', action: 'describe' } : {}) });
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(new ProjectRepository().findAll()).toEqual([]);
      expect(db.prepare('select total_changes() as count').get()).toEqual(before);
      expect(readFileSync(file, 'utf8')).toBe(beforeFile);
    } finally {
      await t.close(); process.chdir(previousCwd);
      if (previousDisabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = previousDisabled;
    }
  });

  it.each(['catalog', 'describe'])('%s leaves changed repository desired state and its journal unchanged', async mode => {
    const previousCwd = process.cwd();
    const previousDisabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    process.chdir(tempDir);
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    mkdirSync(path.join(tempDir, '.git'));
    mkdirSync(path.join(tempDir, '.hypervibe'));
    const project = new ProjectRepository().create({ name: 'context-app', defaultPlatform: 'railway' });
    const spec = projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { production: { hosting: { provider: 'railway' }, services: { web: { workloadKind: 'web' } } } } });
    const journal = new ProjectSpecRepository(); journal.insert(project.id, 1, spec);
    const file = path.join(tempDir, '.hypervibe/spec.json');
    writeFileSync(file, JSON.stringify({ ...spec, environments: { ...spec.environments, staging: spec.environments.production } }));
    const beforeFile = readFileSync(file, 'utf8');
    const db = SqliteAdapter.getInstance().getDb();
    const before = db.prepare('select total_changes() as count').get();
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { project: project.name, ...(mode === 'describe' ? { provider: 'github', action: 'describe' } : {}) });
      expect(result.ok).toBe(true);
      expect(journal.findLatest(project.id)?.revision).toBe(1);
      expect(journal.findLatest(project.id)?.document).toEqual(spec);
      expect(db.prepare('select total_changes() as count').get()).toEqual(before);
      expect(readFileSync(file, 'utf8')).toBe(beforeFile);
    } finally {
      await t.close(); process.chdir(previousCwd);
      if (previousDisabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = previousDisabled;
    }
  });

  it.each(['catalog', 'describe'])('%s resolves the selected repository without adopting its spec or bindings', async mode => {
    const previousCwd = process.cwd();
    const previousDisabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    process.chdir(tempDir); process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    execFileSync('git', ['init', '-q', tempDir]); mkdirSync(path.join(tempDir, '.hypervibe'));
    const origin = 'https://github.com/acme/selected-app';
    execFileSync('git', ['-C', tempDir, 'remote', 'add', 'origin', origin]);
    const project = new ProjectRepository().create({ name: 'selected-app', defaultPlatform: 'railway', gitRemoteUrl: origin });
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl,
      environments: { production: { hosting: { provider: 'railway' }, services: { web: { workloadKind: 'web' } } } } });
    const journal = new ProjectSpecRepository(); journal.insert(project.id, 1, spec);
    const file = path.join(tempDir, '.hypervibe/spec.json');
    writeFileSync(file, JSON.stringify({ ...spec, environments: { ...spec.environments, staging: spec.environments.production } }));
    const db = SqliteAdapter.getInstance().getDb(); const before = db.prepare('select total_changes() as count').get();
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { repositoryContext: true, ...(mode === 'describe' ? { provider: 'github', action: 'describe' } : {}) });
      expect(result.ok).toBe(true);
      if (mode === 'catalog') expect(result.data.project.name).toBe(project.name);
      else expect(result.data.connectionSetup.project).toBe(project.name);
      expect(journal.findLatest(project.id)?.revision).toBe(1);
      expect(journal.findLatest(project.id)?.document).toEqual(spec);
      expect(db.prepare('select total_changes() as count').get()).toEqual(before);
    } finally {
      await t.close(); process.chdir(previousCwd);
      if (previousDisabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = previousDisabled;
    }
  });

  it.each(['catalog', 'describe'])('%s never selects an unrelated sole cached project for a fresh repository', async mode => {
    const previousCwd = process.cwd(); process.chdir(tempDir);
    new ProjectRepository().create({ name: 'unrelated', defaultPlatform: 'railway' });
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { repositoryContext: true, ...(mode === 'describe' ? { provider: 'github', action: 'describe' } : {}) });
      expect(result.ok).toBe(true);
      expect(mode === 'catalog' ? result.data.project : result.data.connectionSetup.project).toBeUndefined();
      expect(JSON.stringify(result.data)).not.toContain('unrelated');
    } finally { await t.close(); process.chdir(previousCwd); }
  });

  it('rejects repository context mixed with an explicit project or a connection mutation', async () => {
    const t = await makeClient();
    try {
      for (const input of [
        { repositoryContext: true, project: 'some-app' },
        { repositoryContext: true, provider: 'github', action: 'add' },
      ]) {
        const result = await t.call('hv_connections', input);
        expect(result.ok).toBe(false);
        expect(result.error.code).toBe('VALIDATION');
      }
    } finally { await t.close(); }
  });

  it.each(['cloudrun', 'aws', 'azure'])('offers only browser sign-in for a %s project, even after an old package-key request', async host => {
    const project = new ProjectRepository().create({ name: 'existing-app', gitRemoteUrl: 'https://github.com/acme/example' });
    const deploy = { strategy: 'branch', trigger: 'ci', branch: 'main' };
    new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
      gitRemoteUrl: project.gitRemoteUrl, environments: {
        site: { hosting: { provider: host }, services: { web: {} }, deploy },
        previous: { hosting: { provider: 'railway' }, services: { web: {} }, deploy },
      } }));
    const client = await makeClient();
    try {
      const catalog = await client.call('hv_connections', { project: project.name });
      const github = catalog.data.availableProviders.deployment.find((p: { name: string }) => p.name === 'github');
      expect(github.localSetup.connectionAction).toBe('connect');
      expect(github.credentialFields).toBeUndefined();
      expect(github.defaultScalarKey).toBeUndefined();
      const described = await client.call('hv_connections', { provider: 'github', action: 'describe', project: project.name,
        environment: 'site', role: ['apiToken', 'packageReadToken'] });
      expect(described.ok).toBe(true);
      expect(described.data.connectionSetup.credentialExample).toContain('action="connect"');
      expect(JSON.stringify(described.data)).not.toMatch(/read:packages|settings\/tokens/);
      const opened = await client.call('hv_connections', { provider: 'github', action: 'connect', project: project.name,
        environment: 'site', role: 'packageReadToken' });
      expect(opened.ok).toBe(false);
      expect(opened.error.message).toContain('hosting');
    } finally { await client.close(); }
  });

  it('returns an exact token label and read-only package permissions for a single missing GitHub role', async () => {
    const unregister = registerImperativeFixtureProvider();
    try {
      const project = new ProjectRepository().create({ name: 'package-app', defaultPlatform: 'fixture-hosting' });
      new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
        gitRemoteUrl: 'https://github.com/acme/example', environments: {
          staging: { hosting: { provider: 'fixture-hosting' }, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } },
        } }));
      const t = await makeClient();
      const input = { provider: 'github', action: 'describe', role: 'packageReadToken', project: project.name, environment: 'staging' };
      const described = await t.call('hv_connections', input);
      expect(described.agentInstruction?.message).toContain('Never use browser automation');
      const setup = described.data.connectionSetup;
      expect(setup.roles).toHaveLength(1);
      expect(setup.tokenType).not.toMatch(/repo|workflow/i);
      expect(setup.requiredPermissions).toEqual(['read:packages']);
      expect(setup.roles[0].tokenLabel).toBe('package-app / staging: HYPERVIBE_GITHUB_PACKAGES_TOKEN (read:packages)');
      expect(new URL(setup.recommendedSetupUrl).searchParams.get('description')).toBe(setup.roles[0].tokenLabel);
      expect(new URL(setup.recommendedSetupUrl).searchParams.get('scopes')).toBe('read:packages');
      expect((await t.call('hv_connections', input)).data.connectionSetup).toEqual(setup);
      await t.close();
    } finally {
      unregister();
    }
  });

  it('still answers setup requests that name GitHub\'s old roles, with the sign-in', async () => {
    const t = await makeClient();
    try {
      const single = await t.call('hv_connections', { provider: 'github', action: 'describe', role: 'apiToken', scope: 'acme/storefront' });
      expect(single.ok, JSON.stringify(single)).toBe(true);
      expect(single.data.connectionSetup.credentialExample).toBe('hv_connections provider="github" scope="acme/storefront" action="connect"');
      expect(JSON.stringify(single)).not.toMatch(/github\.com\/settings\/|read:packages/);

      // An action returned before the sign-in existed asked for both roles.
      const both = await t.call('hv_connections', { provider: 'github', action: 'describe', role: ['apiToken', 'packageReadToken'], scope: 'acme/storefront' });
      expect(both.ok, JSON.stringify(both)).toBe(true);
      expect(both.data.connectionSetup.credentialExample).toBe('hv_connections provider="github" scope="acme/storefront" action="connect"');
      expect(JSON.stringify(both.data)).not.toMatch(/read:packages|settings\/tokens/);

      expect((await t.call('hv_connections', { provider: 'github', action: 'describe', role: 'notAField' })).ok).toBe(false);
    } finally { await t.close(); }
  });

  it('labels SendGrid management and send-only runtime roles in the public setup prompt', async () => {
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'sendgrid', action: 'describe' });
    expect(result.data.connectionSetup.roles).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceVariable: 'HYPERVIBE_SENDGRID_API_KEY', destinationRole: 'provider-management', issuer: 'SendGrid' }),
      expect.objectContaining({ sourceVariable: 'SENDGRID_API_KEY', destinationRole: 'application-runtime', permissions: ['mail.send'] }),
    ]));
    await t.close();
  });

  it('describes scoped credential forms without resolving credentials or writing connection state', async () => {
    const project = new ProjectRepository().create({ name: 'storefront', defaultPlatform: 'railway', gitRemoteUrl: 'git@github.com:acme/storefront.git' });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Provider access must not occur during describe'));
    const db = SqliteAdapter.getInstance().getDb();
    const before = db.prepare('select total_changes() as count').get();
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { action: 'describe', provider: 'github', project: project.name, scope: 'acme/checkout' });
      expect(result.ok).toBe(true);
      expect(result.data.provider.name).toBe('github');
      expect(result.data.connectionSetup.credentialExample).toBe('hv_connections project="storefront" provider="github" scope="acme/checkout" action="connect"');
      expect(result.data.connectionSetup.recommendedSetupUrl).toBeUndefined();
      expect(result.data.connectionSetup.agentSetup).toBeUndefined();
      expect(new ConnectionRepository().findAll()).toEqual([]);
      expect(db.prepare('select total_changes() as count').get()).toEqual(before);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('describes provider-owned cloud setup without creating a preview or reading local credentials', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Describe must stay local'));
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { action: 'describe', provider: 'cloudrun' });
      expect(result.ok).toBe(true);
      expect(result.data.provider.name).toBe('cloudrun');
      expect(result.data.connectionSetup.requiredPermissions.length).toBeGreaterThan(0);
      expect(result.data.connectionSetup.agentSetup).toBeUndefined();
      expect(runGcpBootstrap).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('rejects credentials and confirmation on the read-only description path', async () => {
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { action: 'describe', provider: 'github', credentialsRef: 'file:/must-not-be-read', confirm: true });
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
      expect(result.error.message).toContain('describe does not accept');
      expect(new ConnectionRepository().findAll()).toEqual([]);
    } finally { await t.close(); }
  });

  it('adds a Stripe Projects credential source without storing a credential value', async () => {
    vi.spyOn(stripePlugin.StripeProjectsAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      identity: 'Stripe Projects environment production',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'stripe-projects' });

    expect(result.ok).toBe(true);
    expect(result.data.credentialsSource).toBe('native-cli');
    expect(result.data.identity).toBe('Stripe Projects environment production');
    const connection = new ConnectionRepository().findByProvider('stripe-projects')!;
    expect(getSecretStore().decryptObject(connection.credentialsEncrypted)).toEqual({
      authMode: 'default',
    });
    await t.close();
  });

  it('maps a Stripe Projects service into provider credentials without a saved source connection', async () => {
    const stripeSecret = 'cfat_from_stripe_projects';
    vi.spyOn(stripePlugin.StripeProjectsAdapter.prototype, 'getSecret').mockResolvedValue({
      value: JSON.stringify({
        CLOUDFLARE_API_TOKEN: stripeSecret,
        CLOUDFLARE_WORKERS_ACCOUNT_ID: 'account_from_stripe_projects',
      }),
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      tokenKind: 'account',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      credentialsRef: 'stripe-projects://production/cloudflare/workers',
      credentialsMap: {
        apiToken: 'CLOUDFLARE_API_TOKEN',
        accountId: 'CLOUDFLARE_WORKERS_ACCOUNT_ID',
      },
    });

    expect(result.ok).toBe(true);
    expect(result.data.credentialsSource).toBe('stripe-projects');
    expect(new ConnectionRepository().findByProvider('stripe-projects')).toBeNull();
    expect(JSON.stringify(result)).not.toContain(stripeSecret);
    const connection = new ConnectionRepository().findByProvider('cloudflare')!;
    expect(getSecretStore().decryptObject(connection.credentialsEncrypted)).toMatchObject({
      apiToken: stripeSecret,
      accountId: 'account_from_stripe_projects',
      apiTokenKind: 'account',
    });
    await t.close();
  });

  it('rejects fields for a different connection action before any mutation', async () => {
    const t = await makeClient();
    const cases = [
      { provider: 'cloudflare', action: 'verify', credentials: { apiToken: 'do-not-save' } },
      { provider: 'cloudflare', action: 'remove', adminAccessTokenRef: 'env:ADMIN_TOKEN' },
      { provider: 'cloudflare', action: 'add', gcpProjectId: 'wrong-mode' },
      { provider: 'cloudflare', action: 'add', gcsAccess: 'inspect' },
      { provider: 'cloudflare', action: 'add', memorystoreAccess: 'inspect' },
      { provider: 'cloudflare', action: 'add', queueAccess: 'lifecycle' },
      { provider: 'cloudflare', action: 'add', adminAuth: 'default' },
      { provider: 'cloudflare', action: 'prepare', credentialsRef: 'env:CLOUDFLARE_TOKEN' },
      { provider: 'cloudrun', action: 'bootstrap', gcpProjectId: 'vibe-project', credentials: {} },
      { provider: 'cloudrun', action: 'bootstrap', gcpProjectId: 'vibe-project', adminAccessTokenRef: 'env:ADMIN_TOKEN' },
    ];

    for (const input of cases) {
      const result = await t.call('hv_connections', input);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
      expect(result.error.message).toContain('options for another connection action');
    }
    expect(new ConnectionRepository().findAll()).toEqual([]);
    await t.close();
  });

  it('previews a Google project removal and sends the decision to the user', async () => {
    const project = new ProjectRepository().create({ name: 'gcp-removal-app', defaultPlatform: 'cloudrun', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    vi.mocked(runGcpProjectRemoval).mockResolvedValue({ success: true, mode: 'preview', gcpProjectId: 'hv-demo-12345678', projectNumber: '4242', previewId: '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10' });
    const t = await makeClient();
    const input = { provider: 'cloudrun', action: 'remove-project', project: project.name, gcpProjectId: 'hv-demo-12345678', adminAuth: 'default' };
    const result = await t.call('hv_connections', input);
    expect(result.ok).toBe(true);
    expect(result.data.confirmCall).toBeUndefined();
    expect(result.agentInstruction).toMatchObject({ action: 'ask_user', message: expect.stringContaining('hv-demo-12345678') });
    expect(runGcpProjectRemoval).toHaveBeenCalledWith({ project, gcpProjectId: 'hv-demo-12345678', previewId: undefined, confirm: false });

    vi.mocked(runGcpProjectRemoval).mockResolvedValue({ success: false, mode: 'confirm', status: 'blocked', error: 'still holds resources', found: ['databases: hv-db'] });
    const refused = await t.call('hv_connections', { ...input, previewId: '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10', confirm: true });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatchObject({ code: 'VALIDATION', message: 'still holds resources', details: { found: ['databases: hv-db'] } });
    await t.close();
  });

  it.each([
    ['another provider', { provider: 'cloudsql' }],
    ['no Google project id', { gcpProjectId: undefined }],
    ['no project', { project: undefined }],
    ['no administrator sign-in', { adminAuth: undefined }],
    ['an Azure subscription id', { azureSubscriptionId: '22222222-2222-4222-8222-222222222222' }],
    ['an option from another action', { billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' }],
    ['a preview id on another action', { action: 'bootstrap', previewId: '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10' }],
  ])('never starts a Google project removal with %s', async (_what, change) => {
    const project = new ProjectRepository().create({ name: 'gcp-removal-guard', defaultPlatform: 'cloudrun', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'cloudrun', action: 'remove-project', project: project.name, gcpProjectId: 'hv-demo-12345678', adminAuth: 'default', ...change });
    expect(result.ok).toBe(false);
    expect(runGcpProjectRemoval).not.toHaveBeenCalled();
    expect(runGcpBootstrap).not.toHaveBeenCalled();
    await t.close();
  });

  it('previews removing a project\'s Azure setup through the same action, then confirms with the preview\'s subscription and id', async () => {
    const project = new ProjectRepository().create({ name: 'azure-removal-app', defaultPlatform: 'azure', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const subscriptionId = '22222222-2222-4222-8222-222222222222'; const previewId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    vi.mocked(runAzureSetupRemoval).mockResolvedValue({ success: true, mode: 'preview', subscriptionId, resourceGroup: 'hv-azure-removal-app', previewId,
      willDelete: ['Resource group hv-azure-removal-app'], willPurge: ['Purge the deleted Key Vault'], leftBehind: [] });
    const t = await makeClient();
    const input = { provider: 'azure', action: 'remove-project', project: project.name };
    const preview = await t.call('hv_connections', input);
    expect(preview.ok).toBe(true);
    expect(preview.data).toMatchObject({ subscriptionId, previewId, willDelete: ['Resource group hv-azure-removal-app'], willPurge: ['Purge the deleted Key Vault'] });
    expect(preview.data.confirmCall).toBeUndefined();
    expect(preview.hint).toContain('azureSubscriptionId');
    expect(preview.agentInstruction).toMatchObject({ action: 'ask_user', message: expect.stringContaining('willPurge') });
    expect(runAzureSetupRemoval).toHaveBeenCalledWith({ project, subscriptionId: '', previewId: undefined, confirm: false });

    vi.mocked(runAzureSetupRemoval).mockResolvedValue({ success: false, mode: 'confirm', status: 'pending', error: 'could not confirm', removed: ['Key Vault'], notRemoved: ['Resource group'] });
    const stopped = await t.call('hv_connections', { ...input, azureSubscriptionId: subscriptionId, previewId, confirm: true });
    expect(runAzureSetupRemoval).toHaveBeenLastCalledWith({ project, subscriptionId, previewId, confirm: true });
    expect(stopped.error).toMatchObject({ code: 'PROVIDER_ERROR', message: 'could not confirm', details: { removed: ['Key Vault'], notRemoved: ['Resource group'] } });
    expect(runGcpProjectRemoval).not.toHaveBeenCalled();
    await t.close();
  });

  it('previews an AWS setup removal through the same action, sends the decision to the user, and reports a stopped removal', async () => {
    const project = new ProjectRepository().create({ name: 'aws-removal-app', defaultPlatform: 'aws', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const previewId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    vi.mocked(runAwsSetupRemoval).mockResolvedValue({ success: true, mode: 'preview', awsAccountId: '123456789012', previewId, willDelete: ['Role hypervibe-deploy, which Hypervibe deploys with'] });
    const t = await makeClient();
    const input = { provider: 'aws', action: 'remove-project', project: project.name, awsAccountId: '123456789012' };
    const result = await t.call('hv_connections', input);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ project: { id: project.id, name: project.name }, previewId, willDelete: ['Role hypervibe-deploy, which Hypervibe deploys with'] });
    expect(result.data.confirmCall).toBeUndefined();
    expect(result.agentInstruction).toMatchObject({ action: 'ask_user', message: expect.stringContaining('AWS account 123456789012') });
    expect(runAwsSetupRemoval).toHaveBeenCalledWith({ project, awsAccountId: '123456789012', previewId: undefined, confirm: false });

    vi.mocked(runAwsSetupRemoval).mockResolvedValue({ success: false, mode: 'confirm', status: 'pending', error: 'The removal stopped', removed: ['User hypervibe-local'], notRemoved: ['Policy hypervibe-deploy'] });
    const stopped = await t.call('hv_connections', { ...input, previewId, confirm: true });
    expect(runAwsSetupRemoval).toHaveBeenLastCalledWith({ project, awsAccountId: '123456789012', previewId, confirm: true });
    expect(stopped.ok).toBe(false);
    expect(stopped.error).toMatchObject({ code: 'PROVIDER_ERROR', message: 'The removal stopped', details: { removed: ['User hypervibe-local'], notRemoved: ['Policy hypervibe-deploy'] } });
    expect(runGcpProjectRemoval).not.toHaveBeenCalled();
    await t.close();
  });

  it.each([
    ['a Google project id', { gcpProjectId: 'hv-demo-12345678' }],
    ['the Google administrator sign-in', { adminAuth: 'default' }],
    ['no project', { project: undefined }],
    ['an option from another action', { azureApproved: true }],
    ['a preview id on another action', { action: 'connect', previewId: '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10' }],
  ])('never starts an Azure setup removal with %s', async (_what, change) => {
    const project = new ProjectRepository().create({ name: 'azure-removal-guard', defaultPlatform: 'azure', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'azure', action: 'remove-project', project: project.name, ...change });
    expect(result.ok).toBe(false);
    expect(runAzureSetupRemoval).not.toHaveBeenCalled();
    expect(runGcpProjectRemoval).not.toHaveBeenCalled();
    await t.close();
  });

  it.each([
    ['no account id', { awsAccountId: undefined }],
    ['a Google project id', { gcpProjectId: 'hv-demo-12345678' }],
    ['a Google administrator sign-in option', { adminAuth: 'default' }],
    ['no project', { project: undefined }],
    ['a region from another action', { region: 'us-east-1' }],
    ['a preview id on connect', { action: 'connect', previewId: '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10' }],
  ])('never starts an AWS setup removal with %s', async (_what, change) => {
    const project = new ProjectRepository().create({ name: 'aws-removal-guard', defaultPlatform: 'aws', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'aws', action: 'remove-project', project: project.name, awsAccountId: '123456789012', ...change });
    expect(result.ok).toBe(false);
    expect(runAwsSetupRemoval).not.toHaveBeenCalled();
    expect(runGcpProjectRemoval).not.toHaveBeenCalled();
    await t.close();
  });

  it('previews the opinionated GCP bootstrap and stops for an exact billing choice', async () => {
    const project = new ProjectRepository().create({
      name: 'gcp-bootstrap-app',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'git@github.com:owner/repo.git',
    });
    vi.mocked(runGcpBootstrap).mockResolvedValue({
      success: true,
      mode: 'preview',
      scope: 'owner/repo',
      openBillingAccounts: [{
        name: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
        displayName: 'Primary billing',
      }],
      plannedSteps: ['create-project', 'link-selected-billing-account'],
      requiresConfirmation: true,
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudrun',
      action: 'bootstrap',
      project: project.name,
      adminAuth: 'default',
    });

    expect(result.ok).toBe(true);
    expect(result.data.project).toEqual({ id: project.id, name: project.name });
    expect(result.data.openBillingAccounts).toEqual([{
      name: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      displayName: 'Primary billing',
    }]);
    expect(result.hint).toContain('billingAccounts/AAAAAA-BBBBBB-CCCCCC');
    expect(result.hint).toContain('can create costs');
    expect(result.agentInstruction).toMatchObject({ action: 'ask_user' });
    expect(runGcpBootstrap).toHaveBeenCalledWith({
      project,
      gcpProjectId: undefined,
      scope: undefined,
      billingAccountName: undefined,
      authorization: { mode: 'preview' },
    });
    await t.close();
  });

  it('passes an explicit Google display name only for a Cloud Run bootstrap', async () => {
    const app = new ProjectRepository().create({ name: 'example-app', defaultPlatform: 'cloudrun', gitRemoteUrl: 'git@github.com:example/app.git' });
    const input = { project: app.name, provider: 'cloudrun', adminAuth: 'default', gcpProjectDisplayName: 'Example App' };
    vi.mocked(runGcpBootstrap).mockResolvedValue({ success: true, mode: 'preview' });
    const t = await makeClient();
    try {
      expect((await t.call('hv_connections', { ...input, action: 'prepare' })).ok).toBe(false);
      expect(runGcpBootstrap).not.toHaveBeenCalled();
      expect((await t.call('hv_connections', { ...input, action: 'bootstrap' })).ok).toBe(true);
      expect(runGcpBootstrap).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectDisplayName: 'Example App' }));
    } finally { await t.close(); }
  });

  it('offers only a local project repair when a bootstrap preview needs recovery', async () => {
    const project = new ProjectRepository().create({ name: 'recovery-app', defaultPlatform: 'cloudrun', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    const input = { provider: 'cloudrun', action: 'bootstrap', project: project.name, gcpProjectId: 'example-project',
      region: 'europe-west1', adminAuth: 'default', billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' };
    const recoverProjectState = 'repair-verified-project';
    const retryCall = { ...input, recoverProjectState };
    const failedPreview = { success: false, mode: 'preview' as const, error: 'Project setup requires local recovery.',
      projectRecovery: { projectId: input.gcpProjectId, projectNumber: '123456', previousPlanId: 'setup-prior', recoverProjectState, retryCall } };
    vi.mocked(runGcpBootstrap).mockResolvedValueOnce(failedPreview);
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', input);
      expect(result.error.code).toBe('CONFIRM_REQUIRED');
      expect(result.confirmation.retryInput).toEqual(retryCall);
      expect(result.error.details.projectRecovery.recoverProjectState).toBe(recoverProjectState);
      expect(result.hint).toContain('--recover-project-state');
      expect(result.agentInstruction.action).toBe('ask_user');
      const confirmCall = { ...input, gcpSetupPlanId: 'fresh-preview', confirm: true as const };
      const freshPreview = { success: true, mode: 'preview' as const, planId: 'fresh-preview', requiresPlanId: true as const, confirmCall, requiresConfirmation: true };
      vi.mocked(runGcpBootstrap).mockResolvedValue(freshPreview);
      const preview = await t.call('hv_connections', retryCall);
      expect(preview.data.planId).toBe('fresh-preview');
      expect(runGcpBootstrap).toHaveBeenLastCalledWith(expect.objectContaining({ recoverProjectState, authorization: { mode: 'preview' } }));
      expect(preview.hint).toContain('omit recoverProjectState');
      expect(preview.hint).toContain('--gcp-setup-plan-id fresh-preview');
      expect(preview.confirmation.retryInput).toEqual(confirmCall);
      expect(preview.agentInstruction.message).toContain('fresh-preview');
      vi.mocked(runGcpBootstrap).mockResolvedValueOnce(failedPreview);
      const output: string[] = [];
      const cli = await runCli(['connections', '--project', project.name, '--provider', 'cloudrun', '--action', 'bootstrap',
        '--gcp-project-id', input.gcpProjectId, '--billing-account-name', input.billingAccountName, '--region', input.region, '--admin-auth', 'default'], {
        initialize: false, io: { stdinIsTTY: true, confirm: async () => true, readStdin: async () => '',
          writeErr: line => output.push(line), writeOut: line => output.push(line) },
      });
      expect(cli).toBe(0);
      expect(output.join(' ')).toContain('--recover-project-state ' + recoverProjectState);
      expect(runGcpBootstrap).toHaveBeenLastCalledWith(expect.objectContaining({ gcpProjectId: input.gcpProjectId, recoverProjectState, authorization: { mode: 'preview' } }));
      vi.mocked(runGcpBootstrap).mockResolvedValueOnce(freshPreview).mockResolvedValueOnce({ success: true, mode: 'confirm' });
      const prompt = vi.fn(async () => true);
      const reviewed = await runCli(['connections', '--input', '-'], {
        initialize: false, io: { stdinIsTTY: true, confirm: prompt, readStdin: async () => JSON.stringify(retryCall),
          writeErr: line => output.push(line), writeOut: line => output.push(line) },
      });
      expect(reviewed).toBe(0);
      expect(prompt).toHaveBeenCalledWith(expect.stringContaining('fresh-preview'));
      const last = vi.mocked(runGcpBootstrap).mock.lastCall![0];
      expect(last).toMatchObject({ authorization: { mode: 'explicit_confirm', planId: 'fresh-preview' }, gcpProjectId: input.gcpProjectId });
      expect(last).not.toHaveProperty('recoverProjectState');
      vi.mocked(runGcpBootstrap).mockClear().mockResolvedValue(freshPreview);
      prompt.mockClear();
      const noninteractive = await runCli(['connections', '--input', '-', '--json'], {
        initialize: false, io: { stdinIsTTY: true, confirm: prompt, readStdin: async () => JSON.stringify(retryCall),
          writeOut: line => output.push(line), writeErr: line => output.push(line) },
      });
      expect(noninteractive).toBe(0);
      expect(prompt).not.toHaveBeenCalled();
      expect(runGcpBootstrap).toHaveBeenCalledTimes(1);
      expect(JSON.parse(output.at(-1)!).confirmation.retryInput).toEqual(confirmCall);
    } finally { await t.close(); }
  });

  it('previews the exact setup plan after billing selection without applying it', async () => {
    const project = new ProjectRepository().create({ name: 'gcp-selected-billing', defaultPlatform: 'cloudrun', gitRemoteUrl: 'git@github.com:owner/repo.git' });
    vi.mocked(runGcpBootstrap).mockResolvedValue({ success: true, mode: 'preview', planId: 'saved-project-plan', actions: [],
      openBillingAccounts: [{ name: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC', displayName: 'Test billing' }], requiresConfirmation: true });
    const t = await makeClient();
    try {
      const result = await t.call('hv_connections', { provider: 'cloudrun', action: 'bootstrap', project: project.name,
        gcpProjectId: 'example-project', region: 'europe-west1', adminAuth: 'default', billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' });
      expect(result.ok).toBe(true);
      expect(result.data.planId).toBe('saved-project-plan');
      expect(runGcpBootstrap).toHaveBeenCalledWith(expect.objectContaining({ region: 'europe-west1', billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC', authorization: { mode: 'preview' } }));
    } finally { await t.close(); }
  });

  it('binds bootstrap and prepare to the declared environment project and rejects conflicting or missing selections', async () => {
    const project = new ProjectRepository().create({ name: 'scoped-gcp', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/owner/repo.git' });
    new ProjectSpecRepository().insert(project.id, 1, { version: 1, project: project.name, environments: {
      staging: { hosting: { provider: 'cloudrun' }, services: {} },
      railway: { hosting: { provider: 'railway' }, services: {} },
      production: { hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId: 'dedicated-production' }, services: {} },
    } });
    const selected = new EnvironmentRepository().create({ projectId: project.id, name: 'production' });
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'cloudrun', scope: 'owner/repo',
      credentialsEncrypted: getSecretStore().encryptObject({ projectId: 'staging-project' }) }]);
    vi.mocked(runGcpBootstrap).mockResolvedValue({ success: true, mode: 'preview' });
    const prepare = vi.spyOn(cloudPrepare, 'runCloudPrepare').mockResolvedValue({ success: true, mode: 'preview' });
    const t = await makeClient();
    try {
      for (const action of ['bootstrap', 'prepare']) {
        const params = { provider: 'cloudrun', project: project.name, action, ...(action === 'bootstrap' ? { adminAuth: 'default' } : {}) };
        const run = action === 'bootstrap' ? vi.mocked(runGcpBootstrap) : prepare;
        const preview = await t.call('hv_connections', { ...params, environment: 'production' });
        expect(preview.ok).toBe(true);
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ environmentProjectId: 'dedicated-production' }));
        run.mockClear();
        for (const selection of [{ environment: 'production', gcpProjectId: 'staging-project' },
          { environment: 'railway' }, { environment: 'production', region: 'us-west1' },
          { environment: 'unknown', gcpProjectId: 'staging-project' }, { environment: 'staging', gcpProjectId: 'dedicated-production' },
          { gcpProjectId: 'dedicated-production' }, { gcpProjectId: 'some-other-project' }]) {
          const refused = await t.call('hv_connections', { ...params, ...selection, confirm: true, adminAuth: 'default',
            ...(action === 'bootstrap' ? { billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' } : {}) });
          expect(refused.error?.code).toBe('VALIDATION');
        }
        for (const binding of [{ projectId: 'staging-project' }, { projectId: 'dedicated-production', region: 'europe-west1' }]) {
          new EnvironmentRepository().update(selected.id, { platformBindings: binding });
          const refused = await t.call('hv_connections', { ...params, environment: 'production' });
          expect(refused.error?.code).toBe('VALIDATION');
        }
        new EnvironmentRepository().update(selected.id, { platformBindings: {} });
        expect(run).not.toHaveBeenCalled();
        const legacy = await t.call('hv_connections', { ...params, environment: 'staging' });
        expect(legacy.ok).toBe(true);
        expect(run.mock.lastCall?.[0].environmentProjectId).toBeUndefined();
      }
    } finally { await t.close(); }
  });

  it('confirms GCP bootstrap only with the exact billing account selected by the user', async () => {
    const project = new ProjectRepository().create({
      name: 'gcp-bootstrap-confirm',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'git@github.com:owner/repo.git',
    });
    vi.mocked(runGcpBootstrap).mockResolvedValue({
      success: true,
      mode: 'confirm',
      scope: 'owner/repo',
      message: 'GCP is ready for Hypervibe Cloud Run and Cloud SQL deploys.',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudrun',
      action: 'bootstrap',
      project: project.name,
      gcpProjectId: 'vibe-project',
      adminAuth: 'default',
      billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      confirm: true,
    });

    expect(result.ok).toBe(true);
    expect(result.next).toEqual(['hv_plan']);
    expect(runGcpBootstrap).toHaveBeenCalledWith(expect.objectContaining({
      project,
      gcpProjectId: 'vibe-project',
      billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      authorization: { mode: 'explicit_confirm' },
    }));
    await t.close();
  });

  it('rejects incomplete or unsafe GCP bootstrap calls before provider access', async () => {
    const t = await makeClient();
    const cases = [
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', gcpSetupPlanId: 'cloud-plan' },
      { provider: 'cloudrun', action: 'prepare', project: 'app', confirm: true, gcpSetupPlanId: 'cloud-plan' },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', gcpProjectId: 'vibe-project', billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
        confirm: true, recoverProjectState: 'repair', gcpSetupPlanId: 'cloud-plan' },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', recoverProjectState: 'repair', gcpProjectId: 'vibe-project',
        billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC', confirm: true },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', recoverProjectState: 'repair', gcpProjectId: 'vibe-project' },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', recoverProjectState: 'repair',
        billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' },
      { provider: 'cloudflare', action: 'connect', scope: 'app.example', recoverProjectState: 'repair' },
      { provider: 'railway', action: 'bootstrap', gcpProjectId: 'vibe-project' },
      { provider: 'cloudrun', action: 'bootstrap' },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', adminAuth: 'default', confirm: true, billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC' },
      { provider: 'cloudrun', action: 'bootstrap', project: 'app', gcpProjectId: 'vibe-project' },
      { provider: 'cloudrun', action: 'bootstrap', gcpProjectId: 'vibe-project', adminAuth: 'default' },
      {
        provider: 'cloudrun',
        action: 'bootstrap',
        project: 'app',
        gcpProjectId: 'vibe-project',
        adminAuth: 'default',
        confirm: true,
      },
    ];

    for (const input of cases) {
      const result = await t.call('hv_connections', input);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
    }
    expect(runGcpBootstrap).not.toHaveBeenCalled();
    await t.close();
  });

  it('allows staged GCP capabilities only through Cloud Run preparation', async () => {
    const t = await makeClient();
    for (const capability of [
      { region: 'europe-west1' },
      { gcsAccess: 'inspect' },
      { memorystoreAccess: 'inspect' },
      { queueAccess: 'lifecycle' },
    ]) {
      const result = await t.call('hv_connections', {
        provider: 'cloudflare',
        action: 'prepare',
        ...capability,
      });
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
      expect(result.error.message).toContain('only when preparing the shared cloudrun connection');
    }
    const mixedRemoval = await t.call('hv_connections', {
      provider: 'cloudrun',
      action: 'prepare',
      queueAccess: 'remove',
      memorystoreAccess: 'inspect',
    });
    expect(mixedRemoval.ok).toBe(false);
    expect(mixedRemoval.error.code).toBe('VALIDATION');
    expect(mixedRemoval.error.message).toContain('exact removal-only operation');
    await t.close();
  });

  it('binds assessment access to one declared website project and the browser decision', async () => {
    const project = new ProjectRepository().create({ name: 'web-app', defaultPlatform: 'cloudrun' });
    const hosting = { provider: 'cloudrun', gcpProjectId: 'web-app-project' };
    const recaptcha = { googleProjectId: 'web-app-project', allowedDomains: ['example.org'],
      siteKeySlot: 'SITE_KEY', legacySecretSlot: 'LEGACY_SECRET' };
    const slot = { ownership: 'delegated', principal: 'app-owner', environments: ['live', 'other'] };
    new ProjectSpecRepository().insert(project.id, 1, { version: 1, project: project.name,
      secrets: { SITE_KEY: slot, LEGACY_SECRET: slot }, environments: {
      live: { hosting, recaptcha, services: { web: {} } },
      other: { hosting, recaptcha: { ...recaptcha, googleProjectId: 'other-project' }, services: { web: {} } },
      empty: { hosting, services: {} },
    } });
    const input = { project: project.name, environment: 'live', provider: 'cloudrun', action: 'prepare', recaptchaAccess: 'assessments' };
    const planId = 'setup-16a21ebf-67bb-4363-9774-d625a84c5b13';
    const prepare = vi.spyOn(cloudPrepare, 'runCloudPrepare').mockResolvedValue({ success: true, mode: 'preview', planId });
    const client = await makeClient();
    try {
      for (const other of [{ confirm: true }, { confirm: true, gcpSetupPlanId: planId }, { environment: 'other' },
        { environment: 'empty' }, { environment: undefined }, { workerAccess: 'check' }, { provider: 'railway' },
        { deployServiceAccountEmail: 'other@web-app-project.iam.gserviceaccount.com' }]) {
        expect((await client.call('hv_connections', { ...input, ...other })).ok).toBe(false);
      }
      expect(prepare).not.toHaveBeenCalled();
      const preview = await client.call('hv_connections', input);
      expect(preview.ok, preview.error?.message).toBe(true);
      expect(preview.confirmation.retryInput).toEqual({ ...input, gcpSetupPlanId: planId });
      expect(preview.confirmation.message).toContain('may charge');
      prepare.mockResolvedValueOnce({ success: true, mode: 'confirm' });
      const applied = await client.call('hv_connections', preview.confirmation.retryInput);
      expect(applied.ok, applied.error?.message).toBe(true);
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'browser_approval', planId },
        recaptchaAccess: 'assessments', adminAuth: 'default', environmentProjectId: 'web-app-project' }));
    } finally { prepare.mockRestore(); await client.close(); }
  });

  it('routes temporary Cloud Armor access through the saved Google target and rejects identity overrides', async () => {
    const project = new ProjectRepository().create({ name: 'armored', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(project.id, 1, { version: 1, project: project.name, environments: {
      live: { hosting: { provider: 'cloudrun', gcpProjectId: 'web-app-project' }, services: {} },
    } });
    const target = vi.spyOn(googleLogin, 'googleSetupOperator');
    const prepare = vi.spyOn(cloudPrepare, 'runCloudPrepare');
    const run = vi.spyOn(gcpSetup, 'runGcpProjectSetup');
    const input = { project: project.name, environment: 'live', provider: 'cloudrun', action: 'prepare',
      frontendAccess: 'armorPreview' };
    const client = await makeClient();
    try {
      for (const other of [{ confirm: true }, { deployServiceAccountEmail: 'other@web-app-project.iam.gserviceaccount.com' },
        { budgetAccess: true }, { gcpProjectId: 'other-project' }, { adminAuth: 'default' }]) {
        expect((await client.call('hv_connections', { ...input, ...other })).ok).toBe(false);
      }
      expect(target).not.toHaveBeenCalled();
      const absent = await client.call('hv_connections', input);
      expect(absent.ok).toBe(false);
      expect(target, absent.error?.message).toHaveBeenCalledWith(expect.anything(), project.name, 'live', 'compute.googleapis.com');
      expect(prepare).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      const planId = 'setup-16a21ebf-67bb-4363-9774-d625a84c5b13';
      const projectId = 'web-app-project';
      const deploy = 'hypervibe-deploy@web-app-project.iam.gserviceaccount.com';
      const account = { projectId, email: deploy, uniqueId: '98765' };
      const operator = { projectId, deploy, client: { getServiceAccount: async () => account },
        identity: { project: 'projects/123', operator: 'selected', environment: 'live' },
        setup: { projectId: project.id, gcpProjectId: projectId, authorizationPolicy: 'browser_only' },
        declared: { googleHttpsLoadBalancer: { cloudArmorPreview: true } } };
      target.mockResolvedValue(operator as unknown as Awaited<ReturnType<typeof googleLogin.googleSetupOperator>>);
      run.mockResolvedValue({ success: true, mode: 'preview', planId, actions: [{
        id: 'test-grant', type: 'create', resource: { kind: 'project', name: 'Grant', provider: 'gcp' }, verified: true, reason: 'grant',
      }] });
      const start = Date.now();
      const preview = await client.call('hv_connections', input);
      expect(preview.ok, preview.error?.message).toBe(true);
      const retry = preview.confirmation.retryInput;
      expect(retry).toMatchObject({ ...input, gcpSetupPlanId: planId });
      const until = Date.parse(retry.cloudArmorExpiresAt);
      expect(until).toBeGreaterThanOrEqual(start + 3600000);
      expect(until).toBeLessThanOrEqual(Date.now() + 3600000);
      expect((await client.call('hv_connections', { ...input, gcpSetupPlanId: planId })).ok).toBe(false);
      expect((await client.call('hv_connections', { ...input, cloudArmorExpiresAt: retry.cloudArmorExpiresAt })).ok).toBe(false);
      run.mockResolvedValueOnce({ success: true, mode: 'confirm', planId });
      expect((await client.call('hv_connections', retry)).ok).toBe(true);
      expect(run).toHaveBeenCalledTimes(2);
      const first = run.mock.calls[0][0];
      expect(run.mock.calls[1][0]).toMatchObject({ authorization: { mode: 'browser_approval', planId },
        authenticationScope: first.authenticationScope, contribution: first.contribution });
      account.email = 'other@web-app-project.iam.gserviceaccount.com';
      expect((await client.call('hv_connections', retry)).ok).toBe(false);
      expect(run).toHaveBeenCalledTimes(2);
    } finally { await client.close(); }
  });

  it('uses only the selected environment and the browser decision for Google frontend permissions', async () => {
    const project = new ProjectRepository().create({ name: 'web-app', defaultPlatform: 'cloudrun' });
    new ProjectSpecRepository().insert(project.id, 1, { version: 1, project: project.name, environments: {
      live: { hosting: { provider: 'cloudrun', gcpProjectId: 'web-app-project' }, services: {} },
    } });
    const input = { project: project.name, environment: 'live', provider: 'cloudrun', action: 'prepare', frontendAccess: 'lifecycle' };
    const planId = 'setup-16a21ebf-67bb-4363-9774-d625a84c5b13';
    const prepare = vi.spyOn(cloudPrepare, 'runCloudPrepare').mockResolvedValue({ success: true, mode: 'preview', planId });
    const client = await makeClient();
    try {
      for (const other of [{ confirm: true }, { gcpSetupPlanId: planId, confirm: true }, { deployServiceAccountEmail: 'other@web-app-project.iam.gserviceaccount.com' }]) {
        expect((await client.call('hv_connections', { ...input, ...other })).ok).toBe(false);
      }
      expect(prepare).not.toHaveBeenCalled();
      const preview = await client.call('hv_connections', input);
      expect(preview.confirmation.retryInput).toEqual({ ...input, gcpSetupPlanId: planId });
      prepare.mockResolvedValueOnce({ success: true, mode: 'confirm' });
      const applied = await client.call('hv_connections', preview.confirmation.retryInput);
      expect(applied.ok, applied.error?.message).toBe(true);
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'browser_approval', planId },
        environmentProjectId: 'web-app-project' }));
    } finally { prepare.mockRestore(); await client.close(); }
  });

  it('rejects ambiguous or unused credential inputs before resolving secrets', async () => {
    const t = await makeClient();
    const cases = [
      {
        provider: 'railway',
        action: 'add',
        credentialsRef: 'env:HV_TEST_RAILWAY_TOKEN',
        credentialsKey: 'apiToken',
        credentialsMap: { apiToken: 'HV_TEST_RAILWAY_TOKEN' },
      },
      {
        provider: 'railway',
        action: 'prepare',
        confirm: true,
        adminCredentialsJsonRef: 'env:ADMIN_JSON',
        adminAccessTokenRef: 'env:ADMIN_TOKEN',
      },
      {
        provider: 'railway',
        action: 'prepare',
        confirm: true,
        adminAuth: 'default',
        adminAccessTokenRef: 'env:ADMIN_TOKEN',
      },
      {
        provider: 'railway',
        action: 'prepare',
        adminAccessTokenRef: 'env:ADMIN_TOKEN',
      },
      {
        provider: 'railway',
        action: 'prepare',
        adminAuth: 'default',
      },
      {
        provider: 'railway',
        action: 'prepare',
        confirm: true,
      },
    ];

    for (const input of cases) {
      const result = await t.call('hv_connections', input);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('VALIDATION');
    }
    expect(new ConnectionRepository().findAll()).toEqual([]);
    await t.close();
  });

  it('adds a native-CLI storage connection without asking for a credential value', async () => {
    vi.spyOn(S3StorageAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      email: 'AWS account 123456789012',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 's3' });

    expect(result.ok).toBe(true);
    expect(result.data.credentialsSource).toBe('native-cli');
    const connection = new ConnectionRepository().findByProvider('s3')!;
    expect(getSecretStore().decryptObject(connection.credentialsEncrypted)).toEqual({
      authMode: 'default',
    });
    await t.close();
  });

  it('still requires credentials for providers without a native CLI credential chain', async () => {
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'cloudflare' });

    expect(result.ok).toBe(false);
    expect(result.error.message).toContain('credentials are required');
    await t.close();
  });

  it('accepts explicit project context for add and returns it without changing provider scope', async () => {
    const project = new ProjectRepository().create({ name: 'connection-app', defaultPlatform: 'cloudrun' });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      project: project.name,
      provider: 'cloudflare',
      credentials: { apiToken: 'token-123' },
    });

    expect(result.ok).toBe(true);
    expect(result.data.project).toEqual({ id: project.id, name: project.name });
    expect(result.data.scope).toBe('global');
    await t.close();
  });

  it('add stores credentials and auto-verifies in one call', async () => {
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      email: 'dev@example.com',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      credentials: { apiToken: 'token-123' },
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.data.email).toBe('dev@example.com');

    const connection = new ConnectionRepository().findByProvider('cloudflare');
    expect(connection?.status).toBe('verified');
    await t.close();
  });

  it('add can resolve a token from a local env ref without echoing it', async () => {
    process.env.HV_TEST_CLOUDFLARE_TOKEN = 'token-from-env-ref';
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      credentialsRef: 'env:HV_TEST_CLOUDFLARE_TOKEN',
      credentialsKey: 'apiToken',
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.data.credentialsSource).toBe('env');
    expect(JSON.stringify(result)).not.toContain('token-from-env-ref');

    const connection = new ConnectionRepository().findByProvider('cloudflare')!;
    const decrypted = getSecretStore().decryptObject<{ apiToken: string }>(connection.credentialsEncrypted);
    expect(decrypted.apiToken).toBe('token-from-env-ref');
    expect(new AuditRepository().findByAction('connection.created')[0]?.details).toEqual({
      provider: 'cloudflare',
      scope: null,
      credentialsSource: 'env',
      credentialsRef: 'env:HV_TEST_CLOUDFLARE_TOKEN',
      credentialsKey: 'apiToken',
      credentialsResolution: { apiToken: { resolvedRef: 'env:HV_TEST_CLOUDFLARE_TOKEN', sourceKey: 'HV_TEST_CLOUDFLARE_TOKEN' } },
    });
    await t.close();
  });

  it('add can resolve a token directly from an existing .env file', async () => {
    const envPath = path.join(tempDir, '.env');
    writeFileSync(envPath, [
      '# local provider tokens',
      'export HYPERVIBE_CLOUDFLARE_TOKEN=token-from-dotenv-ref',
      '',
    ].join('\n'));
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      credentialsRef: `dotenv:${envPath}#HYPERVIBE_CLOUDFLARE_TOKEN`,
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.data.credentialsSource).toBe('dotenv');
    expect(JSON.stringify(result)).not.toContain('token-from-dotenv-ref');

    const connection = new ConnectionRepository().findByProvider('cloudflare')!;
    const decrypted = getSecretStore().decryptObject<{ apiToken: string }>(connection.credentialsEncrypted);
    expect(decrypted.apiToken).toBe('token-from-dotenv-ref');
    expect(new AuditRepository().findByAction('connection.created')[0]?.details).toMatchObject({ credentialsRef: `dotenv:${envPath}#HYPERVIBE_CLOUDFLARE_TOKEN` });
    await t.close();
  });

  it('add can map multiple provider credential fields from an existing .env file', async () => {
    const envPath = path.join(tempDir, '.env');
    writeFileSync(envPath, [
      'HYPERVIBE_GITHUB_TOKEN=gh-api-token',
      'HYPERVIBE_GITHUB_PACKAGES_TOKEN=gh-package-token',
    ].join('\n'));
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      credentialsRef: `dotenv:${envPath}`,
      credentialsMap: {
        apiToken: 'HYPERVIBE_GITHUB_TOKEN',
        packageReadToken: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN',
      },
    });

    expect(result.ok).toBe(true);
    expect(result.data.configuredRoles).toEqual([
      { issuer: 'GitHub', sourceField: 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', destinationRole: 'package-read', connectionField: 'packageReadToken', scope: 'global' },
    ]);
    expect(JSON.stringify(result)).not.toContain('gh-api-token');
    expect(JSON.stringify(result)).not.toContain('gh-package-token');

    const connection = new ConnectionRepository().findByProvider('github')!;
    const decrypted = getSecretStore().decryptObject<{ apiToken: string; packageReadToken?: string }>(connection.credentialsEncrypted);
    expect(decrypted.apiToken).toBe('gh-api-token');
    expect(decrypted.packageReadToken).toBe('gh-package-token');
    await t.close();
  });

  it('preserves role boundaries when only a package token exists and management access is requested', async () => {
    process.env.NODE_AUTH_TOKEN = 'gh-combined-token';
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['repo', 'workflow', 'read:packages'],
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      credentialsRef: 'env:HYPERVIBE_GITHUB_TOKEN',
    });

    expect(result.ok).toBe(false);
    expect(result.error.message).toContain('HYPERVIBE_GITHUB_TOKEN');
    expect(new ConnectionRepository().findByProvider('github')).toBeNull();
    expect(JSON.stringify(result)).not.toContain('gh-combined-token');
    await t.close();
  });

  it('preserves an explicit mapping of both roles to one existing dotenv source', async () => {
    const readSource = vi.spyOn(envParser, 'parseEnvFile');
    const envPath = path.join(tempDir, '.env');
    writeFileSync(envPath, 'NODE_AUTH_TOKEN=gh-combined-dotenv-token\n');
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['repo', 'workflow', 'read:packages'],
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      credentialsRef: `dotenv:${envPath}`,
      credentialsMap: {
        apiToken: 'NODE_AUTH_TOKEN',
        packageReadToken: 'NODE_AUTH_TOKEN',
      },
    });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('gh-combined-dotenv-token');
    const connection = new ConnectionRepository().findByProvider('github')!;
    const decrypted = getSecretStore().decryptObject<{
      apiToken: string;
      packageReadToken?: string;
    }>(connection.credentialsEncrypted);
    expect(decrypted.apiToken).toBe('gh-combined-dotenv-token');
    expect(decrypted.packageReadToken).toBe('gh-combined-dotenv-token');
    expect(readSource).toHaveBeenCalledTimes(1);
    expect(new AuditRepository().findByAction('connection.created')[0]?.details).toMatchObject({
      credentialsRef: `dotenv:${envPath}`,
      credentialsMap: { apiToken: 'NODE_AUTH_TOKEN', packageReadToken: 'NODE_AUTH_TOKEN' },
      credentialsResolution: {
        apiToken: { resolvedRef: `dotenv:${envPath}#NODE_AUTH_TOKEN`, sourceKey: 'NODE_AUTH_TOKEN' },
        packageReadToken: { resolvedRef: `dotenv:${envPath}#NODE_AUTH_TOKEN`, sourceKey: 'NODE_AUTH_TOKEN' },
      },
    });
    await t.close();
  });

  it('records an explicitly mapped legacy dotenv source without renaming it', async () => {
    const envPath = path.join(tempDir, '.env');
    writeFileSync(envPath, 'NODE_AUTH_TOKEN=synthetic-alias-credential\n');
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'reader' });
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'github', credentialsRef: `dotenv:${envPath}#NODE_AUTH_TOKEN` });
    expect(result.ok).toBe(true);
    expect(new AuditRepository().findByAction('connection.created')[0]?.details).toMatchObject({
      credentialsRef: `dotenv:${envPath}#NODE_AUTH_TOKEN`,
      credentialsResolution: { apiToken: { resolvedRef: `dotenv:${envPath}#NODE_AUTH_TOKEN`, sourceKey: 'NODE_AUTH_TOKEN' } },
    });
    expect(JSON.stringify(result)).not.toContain('synthetic-alias-credential');
    expect(JSON.stringify(new AuditRepository().findByAction('connection.created'))).not.toContain('synthetic-alias-credential');
    await t.close();
  });

  it('does not expose malformed private JSON in credential-reference parse diagnostics', async () => {
    process.env.HV_TEST_CLOUDFLARE_TOKEN = '{private-malformed-json';
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'cloudflare', credentialsRef: 'env:HV_TEST_CLOUDFLARE_TOKEN' });
    expect(result.ok).toBe(false);
    expect(result.error.message).toBe('credentialsRef JSON must resolve to a valid object.');
    expect(JSON.stringify(result)).not.toContain('private-malformed-json');
    expect(new ConnectionRepository().findByProvider('cloudflare')).toBeNull();
    expect(new AuditRepository().findByAction('connection.created')).toEqual([]);
    await t.close();
  });

  it('scrubs exact credential values from declared and resolved source metadata before auditing', async () => {
    process.env.HV_TEST_CLOUDFLARE_TOKEN = 'HV_TEST_CLOUDFLARE_TOKEN';
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'cloudflare', credentialsRef: 'env:HV_TEST_CLOUDFLARE_TOKEN' });
    expect(result.ok).toBe(true);
    const details = new AuditRepository().findByAction('connection.created')[0]?.details;
    expect(details).toMatchObject({ credentialsRef: 'env:[redacted]',
      credentialsResolution: { apiToken: { resolvedRef: 'env:[redacted]', sourceKey: '[redacted]' } } });
    expect(JSON.stringify(details)).not.toContain('HV_TEST_CLOUDFLARE_TOKEN');
    expect(JSON.stringify(result)).not.toContain('HV_TEST_CLOUDFLARE_TOKEN');
    await t.close();
  });

  it('requires an explicitly requested GitHub source even when both other roles exist', async () => {
    process.env.HYPERVIBE_GITHUB_TOKEN = 'gh-api-token';
    process.env.HYPERVIBE_GITHUB_PACKAGES_TOKEN = 'gh-package-token';

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      credentialsRef: 'env:NODE_AUTH_TOKEN',
    });

    expect(result.ok).toBe(false);
    expect(result.error.message).toContain('NODE_AUTH_TOKEN');
    expect(JSON.stringify(result)).not.toContain('gh-api-token');
    expect(JSON.stringify(result)).not.toContain('gh-package-token');
    expect(new ConnectionRepository().findByProvider('github')).toBeNull();
    await t.close();
  });

  it('records the verified GitHub login without assigning the management token to package pulls', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['repo', 'workflow', 'read:packages'],
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      credentials: { apiToken: 'gh-token' },
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.data.login).toBe('davejohnson');

    const connection = new ConnectionRepository().findByProvider('github')!;
    const decrypted = getSecretStore().decryptObject<{ apiToken: string; login?: string; packageReadToken?: string }>(connection.credentialsEncrypted);
    expect(decrypted.apiToken).toBe('gh-token');
    expect(decrypted.login).toBe('davejohnson');
    expect(decrypted.packageReadToken).toBeUndefined();
    await t.close();
  });

  it('points an older pasted key that only reads packages to the sign-in', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['read:packages'],
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      scope: 'davejohnson/apreskeys.com',
      credentials: { apiToken: 'gh-package-only-token' },
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.warnings).toContainEqual(expect.stringContaining('cannot set up deploys (it lacks repo, workflow)'));
    expect(result.warnings).toContainEqual(expect.stringContaining('Sign in instead with hv_connections provider="github" action="connect".'));
    await t.close();
  });

  it('rejects the non-canonical GitHub packagesToken credential key', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['repo', 'workflow', 'read:packages'],
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'github',
      scope: 'davejohnson/apreskeys.com',
      credentials: {
        apiToken: 'gh-api-token',
        packagesToken: 'package-token',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain('packagesToken');
    expect(new ConnectionRepository().findByProviderAndScope('github', 'davejohnson/apreskeys.com')).toBeNull();
    await t.close();
  });

  it('surfaces provider verification warnings without failing the connection', async () => {
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      tokenKind: 'account',
      warning: 'Token is valid, but zone access was not confirmed.',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      scope: 'apreskeys.com',
      credentials: { apiToken: 'cf-token' },
    });

    expect(result.ok).toBe(true);
    expect(result.data.status).toBe('verified');
    expect(result.warnings).toEqual(['Token is valid, but zone access was not confirmed.']);

    const connection = new ConnectionRepository().findByProviderAndScope('cloudflare', 'apreskeys.com');
    expect(connection?.status).toBe('verified');
    const decrypted = getSecretStore().decryptObject<{ apiTokenKind?: string }>(connection!.credentialsEncrypted);
    expect(decrypted.apiTokenKind).toBe('account');
    await t.close();
  });

  it('add keeps the connection but returns PROVIDER_ERROR when verification fails', async () => {
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({
      success: false,
      error: 'invalid token',
    });

    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      credentials: { apiToken: 'bad-token' },
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.message).toContain('invalid token');
    expect(result.hint).toContain('saved');
    expect(result.hint).toContain('Cloudflare Account API Token');
    expect(result.hint).toContain('https://dash.cloudflare.com/');

    const connection = new ConnectionRepository().findByProvider('cloudflare');
    expect(connection).not.toBeNull();
    expect(connection?.status).toBe('failed');
    await t.close();
  });

  it('rejects add without credentials and rejects invalid credential shapes', async () => {
    const t = await makeClient();

    const missing = await t.call('hv_connections', { provider: 'cloudflare' });
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe('VALIDATION');
    expect(missing.hint).toContain('Cloudflare Account API Token');
    expect(missing.hint).toContain('https://dash.cloudflare.com/');

    const invalid = await t.call('hv_connections', { provider: 'cloudflare', credentials: { nope: true } });
    expect(invalid.ok).toBe(false);
    expect(invalid.error.code).toBe('VALIDATION');
    expect(invalid.hint).toContain('Cloudflare Account API Token');
    await t.close();
  });

  it('verify returns NOT_FOUND when no connection exists', async () => {
    const t = await makeClient();
    const result = await t.call('hv_connections', { provider: 'cloudflare', action: 'verify' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.hint).toContain('Cloudflare Account API Token');
    expect(result.hint).toContain('https://dash.cloudflare.com/');
    await t.close();
  });

  it('verify returns structured Cloudflare setup details when the scoped connection is missing', async () => {
    const t = await makeClient();
    const result = await t.call('hv_connections', {
      provider: 'cloudflare',
      scope: 'hlspropertycare.com',
      action: 'verify',
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.error.message).toBe('No connection found for provider: cloudflare (hlspropertycare.com).');
    expectActionableConnectionSetup(result.error.details.connectionSetup, {
      provider: 'cloudflare',
      scope: 'hlspropertycare.com',
    });
    expect(result.agentInstruction.message).toContain('exact clickable setup link');
    expect(result.agentInstruction.message).toContain('Never use browser automation');
    expect(result.agentInstruction.message).toContain('complete credentialExample');
    await t.close();
  });

  it('remove deletes the connection', async () => {
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });

    const t = await makeClient();
    await t.call('hv_connections', { provider: 'cloudflare', credentials: { apiToken: 'token-123' } });

    const removed = await t.call('hv_connections', { provider: 'cloudflare', action: 'remove' });
    expect(removed.ok).toBe(true);
    expect(removed.data.removed).toBe(true);
    expect(new ConnectionRepository().findByProvider('cloudflare')).toBeNull();

    const again = await t.call('hv_connections', { provider: 'cloudflare', action: 'remove' });
    expect(again.ok).toBe(false);
    expect(again.error.code).toBe('NOT_FOUND');
    await t.close();
  });
});

describe('hv_connections', () => {
  it('lists in explicit project context and rejects an unknown project', async () => {
    const project = new ProjectRepository().create({ name: 'connection-list-app', defaultPlatform: 'cloudrun' });
    const t = await makeClient();

    new ConnectionRepository().create({ provider: 'github', scope: 'acme/saved', credentialsEncrypted: 'fixture' });
    const listed = await t.call('hv_connections', { project: project.name });
    expect(listed.ok).toBe(true);
    expect(listed.data.project).toEqual({ id: project.id, name: project.name });
    expect(listed.data.connections).toEqual([{ provider: 'github', scope: 'acme/saved', status: 'pending', lastVerifiedAt: null }]);
    expect(listed.data.availableProviders.deployment).toContainEqual(expect.objectContaining({ name: 'github' }));

    const unknown = await t.call('hv_connections', { project: 'does-not-exist' });
    expect(unknown.ok).toBe(false);
    expect(unknown.error.code).toBe('NOT_FOUND');
    expect(unknown.error.message).toContain('does-not-exist');
    expect(unknown.hint).toContain('hv_spec');
    expect(unknown.error.details).toMatchObject({
      requestedProject: 'does-not-exist',
      registeredProjectCount: 1,
    });
    expect(unknown.agentInstruction.action).toBe('continue');
    await t.close();
  });

  it.each([
    { view: 'requirements' },
    { environment: 'production' },
    { view: 'requirements', provider: 'github', action: 'describe' },
    { view: 'cloud-accounts', project: 'other-project' },
    { view: 'cloud-accounts', provider: 'aws', action: 'remove' },
  ])('rejects an ambiguous connection view request %j', async args => {
    const t = await makeClient();
    try {
      expect(await t.call('hv_connections', args)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    } finally {
      await t.close();
    }
  });

  it('lists only when no operation parameters are supplied', async () => {
    const t = await makeClient();
    const result = await t.call('hv_connections', { action: 'verify' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain('provider is required');
    expect(result.hint).toContain('hv_connections({project})');
    await t.close();
  });

  it('returns connections without credentials plus providers grouped by category', async () => {
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true, email: 'dev@example.com' });

    const t = await makeClient();
    await t.call('hv_connections', { provider: 'cloudflare', credentials: { apiToken: 'token-123' } });

    const result = await t.call('hv_connections', {});
    expect(result.ok).toBe(true);
    expect(result.hint).toContain('credential discovery only');
    expect(result.hint).toContain('credentials the user already controls');
    expect(result.hint).toContain('value-free handoff');
    expect(result.hint).toContain('Do not assume provider membership');
    expect(result.hint).toContain('run hv_plan');
    expect(result.data.connections).toHaveLength(1);
    expect(result.data.connections[0]).toMatchObject({
      provider: 'cloudflare',
      scope: 'global',
      status: 'verified',
    });
    expect(result.data.connections[0].lastVerifiedAt).toBeTruthy();
    // Never leak credentials
    expect(JSON.stringify(result.data)).not.toContain('token-123');
    expect(result.data.connections[0].credentialsEncrypted).toBeUndefined();

    expect(result.data.availableProviders.deployment).not.toContainEqual(
      expect.objectContaining({ name: 'railway' })
    );
    expect(result.data.availableProviders.deployment).toContainEqual(
      expect.objectContaining({ name: 'cloudrun' })
    );
    expect(result.data.availableProviders.secrets).toContainEqual(
      expect.objectContaining({ name: 'aws-secrets' })
    );
    expect(result.data.availableProviders.dns).toContainEqual(
      expect.objectContaining({
        name: 'cloudflare',
        displayName: 'Cloudflare',
        setupHelpUrl: expect.stringContaining(
          'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys='
        ),
        setupHelpUrls: expect.arrayContaining([
          expect.objectContaining({
            label: expect.stringContaining('Account API Token'),
            url: expect.stringContaining(
              'https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys='
            ),
          }),
          expect.objectContaining({
            label: expect.stringContaining('User API Token'),
            url: expect.stringContaining(
              'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys='
            ),
          }),
        ]),
        tokenType: expect.stringContaining('Cloudflare Account API Token'),
        requiredPermissions: expect.arrayContaining([
          expect.stringContaining('Zone -> Zone -> Read'),
          expect.stringContaining('Zone -> DNS -> Edit.'),
          expect.stringContaining('Zone Resources must be Include -> Specific zone'),
          expect.stringContaining('Registrar write permissions'),
        ]),
        notes: expect.arrayContaining([
          expect.stringContaining('Both links pre-fill the token name'),
          expect.stringContaining('narrow resources to the intended account and zone'),
          expect.stringContaining('cfut_'),
        ]),
      })
    );
    await t.close();
  });
});
