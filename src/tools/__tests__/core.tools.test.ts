import { mockManagedPublication } from '../../domain/services/__tests__/managed-publication.test-utils.js';
import { compileManagedGitHubFiles } from '../../domain/services/github-infrastructure.service.js';
import type { IProviderLifecycleAdapter } from '../../domain/ports/provider.port.js';
import '../../application/providers.js';
import { z } from 'zod';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import * as publishedSetup from '../../application/production-git.js';
import * as careBranch from '../../application/project-care-defaults.js';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { connectToolClient } from './tool-client.js';
import { expectActionableConnectionSetup } from './tool-result.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { ComponentRepository } from '../../adapters/db/repositories/component.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import { PublicDnsClient } from '../../adapters/dns/public-dns.client.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import {
  loadAppStorePluginModule,
  registerAppStorePluginForTest,
  unregisterAppStorePluginForTest,
} from '../../test/appstore-plugin-fixture.js';

const { AppStoreConnectAdapter } = await loadAppStorePluginModule();
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { hashEnvValue, type ObservedState } from '../../domain/ports/observe.port.js';
import { buildBranchDeployWorkflow, resolveBranchDeployTargets } from '../../domain/services/github-ops.service.js';
import {
  githubActionsWorkflowInputHash,
  workflowFiles,
  workflowFilesContentHash,
} from '../../domain/services/ci-deploy.service.js';
import { bootstrapActionResultFromSummary } from '../core.tools.js';
import { applyDatabaseSeed } from '../../application/apply-plan.js';
import { createToolContext } from '../../application/context.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { deriveHypervibeSecretValues } from '../../domain/services/hypervibe-secret-value.js';
import { environmentDeploymentContractHash } from '../../domain/services/deployment-contract.service.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

// A synthetic lifecycle owner keeps generic import/cleanup safety independent of clouds.
const fixtureDatabaseProvider = providerRegistry.get('cloudsql')!;
providerRegistry.register({
  ...fixtureDatabaseProvider,
  metadata: {
    ...fixtureDatabaseProvider.metadata, name: 'fixture-database', displayName: 'Fixture database',
    lifecycle: { databaseEngines: ['postgres'], databaseConnectivity: { compatibleHostingProviders: ['fixture-imperative', 'fixture-hosting'] } },
    maturity: { lifecycle: { database: { status: 'ready-for-live' } } },
  },
  retainedCleanup: {
    resources: ['backup'],
    destroy: (adapter, target) => (adapter as { destroyRetainedBackup: (target: unknown) => Promise<{ success: boolean; message: string }> }).destroyRetainedBackup(target),
  },
});

// Synthetic hosting supports only the generic lifecycle contracts under test.
const fixtureHostingProvider = providerRegistry.get('cloudrun')!;
for (const [name, workloadKinds] of [['fixture-hosting', ['web', 'worker', 'cron']], ['fixture-web-hosting', ['web']]] as const) {
  providerRegistry.register({
    ...fixtureHostingProvider,
    metadata: {
      ...fixtureHostingProvider.metadata, name, displayName: name,
      lifecycle: { hosting: { workloadKinds, customDomains: 'unsupported', teardownBoundary: 'services' } },
      maturity: { lifecycle: { hosting: { status: 'ready-for-live' } } },
    },
  });
}

providerRegistry.register({
  metadata: {
    name: 'fixture-cache', displayName: 'Fixture cache', category: 'cache',
    credentialsSchema: z.object({ projectId: z.string().optional(), credentials: z.string().optional() }),
    lifecycle: { cacheEngines: ['redis'], cacheConnectivity: { compatibleHostingProviders: ['fixture-imperative', 'fixture-hosting'] } },
    maturity: { lifecycle: { cache: { status: 'ready-for-live' } } },
  },
  factory: () => ({}),
  inspection: {
    resources: ['cache'], defaultResource: 'cache',
    selectors: { cache: { mode: 'provider-resource', optional: ['project', 'scope', 'id', 'name', 'limit'], mutuallyExclusive: [['id', 'name']], list: true, scopeKeys: ['projectId'] } },
    inspect: async () => ({ observation: 'absent', resource: 'cache', caches: [], partial: false, truncated: false }),
  },
});


let tempDir: string;
let cloudflarePlugin: CloudflarePluginModule;

beforeEach(async () => {
  vi.spyOn(PublicDnsClient.prototype, 'query').mockResolvedValue({ status: 'unknown' });
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-core-tools-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  cloudflarePlugin = await registerCloudflarePluginForTest();
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
  vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets').mockResolvedValue([
    'FIXTURE_API_TOKEN',
    'IMAGE_REGISTRY_USERNAME',
    'IMAGE_REGISTRY_TOKEN',
    'DATABASE_URL',
  ]);
});

afterEach(() => {
  unregisterAppStorePluginForTest();
  unregisterCloudflarePluginForTest();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeClient() {
  const { createServer } = await import('../../server.js');
  const server = createServer();
  return connectToolClient(server, 'core-tools-test');
}

const SPEC = {
  project: 'core-spec-app',
  environments: {
    staging: {
      hosting: { provider: 'fixture-imperative' },
      services: { web: { startCommand: 'npm start' } },
      envVars: { NODE_ENV: 'staging' },
    },
  },
};

describe('bootstrap action receipt mapping', () => {
  it('fails domain actions when bootstrap records domain attachment or DNS errors', () => {
    const result = bootstrapActionResultFromSummary(
      {
        id: 'domain:apreskeys.com',
        resource: { kind: 'domain', name: 'apreskeys.com', provider: 'fixture-imperative' },
      },
      {
        success: true,
        summary: {
          customDomainAttached: false,
          customDomainError: 'Problem processing request',
          domainDnsConfigured: false,
          domainDnsError: 'No Cloudflare connection available for apreskeys.com',
        },
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Problem processing request');
    expect(result.error).toContain('No Cloudflare connection available for apreskeys.com');
  });

  it('surfaces provider-specific bootstrap errors instead of generic bootstrap failed', () => {
    const result = bootstrapActionResultFromSummary(
      {
        id: 'service:web',
        resource: { kind: 'service', name: 'web', provider: 'fixture-imperative' },
      },
      {
        success: false,
        summary: {
          sendgridApiKeySyncError: 'SendGrid API key is valid but cannot complete setupEmail. Missing domain-auth scopes.',
        },
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Missing domain-auth scopes');
    expect(result.error).not.toBe('bootstrap failed');
  });

  it('returns CI-pending bootstrap metadata on successful service actions', () => {
    const result = bootstrapActionResultFromSummary(
      {
        id: 'service:web',
        resource: { kind: 'service', name: 'web', provider: 'fixture-imperative' },
      },
      {
        success: true,
        summary: {
          deploymentMode: 'provision',
          appDeploymentPending: true,
          deploymentDeferralRequested: true,
          runtimeRolloutRequired: true,
          rolloutBaselines: {
            web: { state: 'present', deploymentId: 'deployment-before-config' },
          },
          appDeployment: { status: 'pending_ci' },
          deploySource: { strategy: 'branch', trigger: 'ci', branch: 'main' },
        },
      }
    );

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      deploymentMode: 'provision',
      appDeploymentPending: true,
      deploymentDeferred: true,
      runtimeRolloutRequired: true,
      rolloutBaselines: {
        web: { state: 'present', deploymentId: 'deployment-before-config' },
      },
      appDeployment: { status: 'pending_ci' },
      deploySource: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    });
  });
});

describe('hv_spec', () => {
  it('reports private files that need attention without exposing commented values in the response', async () => {
    const cwd = process.cwd();
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hv-private-')));
    const project = path.basename(root);
    const t = await makeClient();
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    try {
      execFileSync('git', ['init', '-q', root]);
      process.chdir(root);
      const cloud = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
      const saved = await t.call('hv_spec', { project, spec: { environments: { production: cloud, preview: cloud, old: cloud } } });
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      writeFileSync('.env.preview', '# cHJpdmF0ZQ==\n');
      mkdirSync('.env.old');
      const result = await t.call('hv_spec', { project, spec: { environments: { preview: null, old: null } } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('cHJpdmF0ZQ');
      expect(result.warnings).toContainEqual(expect.stringContaining('kept .env.preview'));
      expect(result.warnings).toContainEqual(expect.stringContaining('could not check .env.old'));
      expect(result.data.removedEnvironmentEnvFiles).toContainEqual(
        expect.objectContaining({ path: path.join(root, '.env.old'), removed: false, unverified: true }));
      expect(readFileSync('.env.preview', 'utf8')).toBe('# cHJpdmF0ZQ==\n');
    } finally {
      process.chdir(cwd);
      vi.unstubAllEnvs();
      await t.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes the default Google project from the live environment binding when the spec is unpinned', async () => {
    const t = await makeClient();
    try {
      const name = 'existing-google-site';
      const project = new ProjectRepository().create({ name, defaultPlatform: 'cloudrun' });
      const environment = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
      new SpecStore().replace(project, { version: 1, project: name, primaryEnvironment: 'site', environments: { site: environment } });
      new EnvironmentRepository().create({ projectId: project.id, name: 'site',
        platformBindings: { provider: 'cloudrun', projectId: 'customer-established-site', environmentId: 'us-central1' } });
      expect((await t.call('hv_spec', { project: name, spec: { environments: { preview: environment } } })).ok).toBe(true);
      const saved = (await t.call('hv_spec', { project: name })).data.spec.environments;
      expect(saved.preview.hosting.gcpProjectId).toBe('customer-established-site');
      expect(saved.site.hosting.gcpProjectId).toBeUndefined();
    } finally { await t.close(); }
  });

  it('puts new Google environments in the app project and preserves explicit and existing placements', async () => {
    const t = await makeClient();
    const project = 'shared-site';
    try {
      const cloud = { hosting: { provider: 'cloudrun', region: 'us-central1' }, services: { web: {} }, database: {} };
      const earlier = new ProjectRepository().create({ name: project, defaultPlatform: 'cloudrun' });
      new SpecStore().replace(earlier, { version: 1, project, primaryEnvironment: 'site', environments: {
        site: { ...cloud, hosting: { ...cloud.hosting, gcpProjectId: 'site-customer-live' },
          database: { placement: 'dedicated', version: 16, appAccess: 'database-only' } },
        existing: { ...cloud, hosting: { ...cloud.hosting, gcpProjectId: 'site-original-preview' },
          database: { placement: 'app', version: 16, hostEnvironment: 'site' } },
        unpinned: { hosting: cloud.hosting },
      } });
      const result = await t.call('hv_spec', { project, spec: {
        gitRemoteUrl: 'https://github.com/examples/shared-site.git', primaryEnvironment: 'site',
        environments: { rehearsal: cloud, site: { ...cloud, database: { version: 17 }, hosting: { ...cloud.hosting, gcpProjectId: 'site-customer-live' } },
          separate: { ...cloud, database: { placement: 'dedicated' } },
          staticPreview: { hosting: cloud.hosting, services: { web: {} } },
          awsPreview: { hosting: { provider: 'aws', region: 'us-west-2' }, services: { web: {} }, database: {} },
          azurePreview: { hosting: { provider: 'azure', region: 'westus2' }, services: { web: {} }, database: {} },
          split: { ...cloud, hosting: { ...cloud.hosting, gcpProjectId: 'site-customer-split' } },
          overseas: { ...cloud, hosting: { ...cloud.hosting, region: 'europe-west1' } },
          nextMajor: { ...cloud, database: { version: 18 } } },
      } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const read = async () => (await t.call('hv_spec', { project })).data.spec.environments;
      const saved = await read();
      expect(saved.rehearsal.database).toMatchObject({ placement: 'dedicated', version: 17 });
      expect(saved.rehearsal.database).not.toHaveProperty('hostEnvironment');
      for (const name of ['rehearsal', 'staticPreview', 'separate', 'overseas', 'nextMajor']) {
        expect(saved[name].hosting.gcpProjectId).toEqual(saved.site.hosting.gcpProjectId);
      }
      for (const [preview, provider, region, database] of [
        [saved.awsPreview, 'aws', 'us-west-2', 'rds'], [saved.azurePreview, 'azure', 'westus2', 'azure-postgres'],
      ] as const) {
        expect(preview.hosting).toMatchObject({ provider, region });
        expect(preview.hosting).not.toHaveProperty('gcpProjectId');
        expect(preview.database).toMatchObject({ provider: database, placement: 'app' });
        expect(preview.database).not.toHaveProperty('hostEnvironment');
      }
      expect(saved.split.hosting.gcpProjectId).toBe('site-customer-split');
      expect(saved.existing.hosting.gcpProjectId).toBe('site-original-preview');
      expect(saved.existing.database).toMatchObject({ placement: 'app', hostEnvironment: 'site' });
      expect(saved.unpinned.hosting).not.toHaveProperty('gcpProjectId');
      expect(saved.site.database).toMatchObject({ placement: 'dedicated', appAccess: 'database-only' });
      expect(saved.separate.database).not.toHaveProperty('hostEnvironment');
      expect(saved.overseas.database).toMatchObject({ placement: 'dedicated' });
      expect(saved.nextMajor.database).toMatchObject({ placement: 'dedicated', version: 18 });
      expect((await t.call('hv_spec', { project, spec: {} })).ok).toBe(true);
      expect(await read()).toEqual(saved);
    } finally { await t.close(); }
  });

  it('records new managed database defaults and leaves existing database declarations alone', async () => {
    const t = await makeClient();
    const name = 'database-settings';
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: 'cloudrun' });
      const gcp = { hosting: { provider: 'cloudrun' } };
      new SpecStore().replace(project, { version: 1, project: name, environments: {
        staging: { ...gcp, database: {} }, existing: gcp, retained: gcp,
      } });
      new EnvironmentRepository().create({ projectId: project.id, name: 'retained', platformBindings: {
        engine: { kind: 'opentofu', database: { instanceName: 'existing-cloudsql' } },
      } });
      const result = await t.call('hv_spec', { project: name, spec: { environments: {
        existing: { database: {} }, retained: { database: {} }, production: { ...gcp, database: {} }, sandbox: { ...gcp, database: {} },
        custom: { ...gcp, database: { size: 'large', deletionProtection: false } },
        shared: { ...gcp, database: { placement: 'app' } },
        aws: { hosting: { provider: 'aws' }, database: {} }, azure: { hosting: { provider: 'azure' }, database: {} },
      } } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const recorded = (await t.call('hv_spec', { project: name })).data.spec;
      const saved = recorded.environments;
      expect(recorded.databaseServers).toEqual({
        aws: { minCapacity: 0, maxCapacity: 2, pauseAfterSeconds: 600, deletionProtection: false },
        azure: { skuName: 'B_Standard_B1ms', storageMb: 32768 },
      });
      expect(saved.aws.database).toMatchObject({ provider: 'rds', engine: 'postgres', placement: 'app' });
      // No default version: a brand-new server's version is worked out when it is planned.
      expect(saved.aws.database).not.toHaveProperty('version');
      expect(saved.azure.database).toMatchObject({ provider: 'azure-postgres', engine: 'postgres', placement: 'app' });
      expect(saved.azure.database).not.toHaveProperty('version');
      // Hypervibe has no default version: a first Google database records none, and planning asks for the choice.
      expect(saved.shared.database).toMatchObject({ placement: 'app' });
      for (const target of ['shared', 'production', 'sandbox', 'custom']) expect(saved[target].database).not.toHaveProperty('version');
      for (const target of ['existing', 'production', 'sandbox']) {
        expect(saved[target].database).toMatchObject({ provider: 'cloudsql', size: 'micro', deletionProtection: true, placement: 'dedicated', appAccess: 'database-only' });
      }
      expect(saved.custom.database).toMatchObject({ size: 'large', deletionProtection: false });
      for (const target of ['staging', 'retained', 'shared', 'aws', 'azure']) {
        expect(saved[target].database).not.toHaveProperty('size');
        expect(saved[target].database).not.toHaveProperty('deletionProtection');
        expect(saved[target].database).not.toHaveProperty('appAccess');
      }
      // While some existing database records no version, nothing is assumed for a new one.
      const unsure = await t.call('hv_spec', { project: name, spec: { environments: { production: { database: { version: 18 } }, early: { ...gcp, database: {} } } } });
      expect(unsure.ok, JSON.stringify(unsure)).toBe(true);
      expect((await t.call('hv_spec', { project: name })).data.spec.environments.early.database).not.toHaveProperty('version');
      // Once every existing database records the same version, a new environment follows it; when they disagree, none is assumed.
      const all = Object.fromEntries(['staging', 'existing', 'retained', 'production', 'sandbox', 'custom', 'shared', 'early'].map((each) => [each, { database: { version: 18 } }]));
      const followed = await t.call('hv_spec', { project: name, spec: { environments: { ...all, later: { ...gcp, database: {} } } } });
      expect(followed.ok, JSON.stringify(followed)).toBe(true);
      expect((await t.call('hv_spec', { project: name })).data.spec.environments.later.database).toMatchObject({ version: 18, placement: 'dedicated' });
      const split = await t.call('hv_spec', { project: name, spec: { environments: { custom: { database: { version: 17 } }, undecided: { ...gcp, database: {} } } } });
      expect(split.ok, JSON.stringify(split)).toBe(true);
      expect((await t.call('hv_spec', { project: name })).data.spec.environments.undecided.database).not.toHaveProperty('version');
      const moved = await t.call('hv_spec', { project: name, spec: { environments: {
        sandbox: { database: { placement: 'app', size: null, deletionProtection: null, appAccess: null } },
      } } });
      expect(moved.ok, JSON.stringify(moved)).toBe(true);
      const movedDatabase = (await t.call('hv_spec', { project: name })).data.spec.environments.sandbox.database;
      expect(movedDatabase.placement).toBe('app');
      expect(movedDatabase).not.toHaveProperty('size');
      expect(movedDatabase).not.toHaveProperty('deletionProtection');
    } finally { await t.close(); }
  });

  it.each(['explicit first', 'implicit first'])('records shared database versions and project capacity with the %s in one write', async (order) => {
    const t = await makeClient();
    const name = 'custom-shared-database';
    const servers = {
      aws: { minCapacity: 1, maxCapacity: 4, pauseAfterSeconds: 900, deletionProtection: false },
      azure: { skuName: 'B_Standard_B2ms', storageMb: 65536 },
    };
    const explicit = {
      'aws-owner': { hosting: { provider: 'aws' }, database: { version: 16 } },
      'azure-owner': { hosting: { provider: 'azure' }, database: { version: 15 } },
    };
    const implicit = {
      'aws-sibling': { hosting: { provider: 'aws' }, database: {} },
      'azure-sibling': { hosting: { provider: 'azure' }, database: {} },
    };
    try {
      const environments = order === 'explicit first' ? { ...explicit, ...implicit } : { ...implicit, ...explicit };
      const write = await t.call('hv_spec', { project: name, spec: { databaseServers: servers, environments } });
      expect(write.ok, JSON.stringify(write)).toBe(true);
      const saved = (await t.call('hv_spec', { project: name })).data.spec;
      expect(saved.databaseServers).toEqual(servers);
      for (const tenant of ['owner', 'sibling']) {
        expect(saved.environments['aws-' + tenant].database).toMatchObject({ version: 16, placement: 'app' });
        expect(saved.environments['azure-' + tenant].database).toMatchObject({ version: 15, placement: 'app' });
      }
      const enablePause = await t.call('hv_spec', { project: name, spec: { databaseServers: { aws: { minCapacity: 0 } } } });
      expect(enablePause.ok, JSON.stringify(enablePause)).toBe(true);
      expect((await t.call('hv_spec', { project: name })).data.spec.databaseServers.aws)
        .toEqual({ ...servers.aws, minCapacity: 0 });
    } finally { await t.close(); }
  });

  it('warns in status and plans when the app\'s environments record different versions, even when nothing else can be read', async () => {
    const t = await makeClient();
    const name = 'recorded-versions';
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: 'cloudrun' });
      const environment = (version: number) => ({ hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql', version }, cache: { provider: 'memorystore', version: '7.2' } });
      new SpecStore().replace(project, { version: 1, project: name, environments: { production: environment(18), staging: environment(16) } });
      for (const tool of ['hv_status', 'hv_plan']) {
        const result = await t.call(tool, { project: name, env: 'staging' });
        expect(result.warnings, tool).toContainEqual(expect.stringContaining('record different PostgreSQL versions (production 18, staging 16)'));
      }
      new SpecStore().merge(project, { environments: { staging: { database: { version: 18 } } } });
      const agreed = await t.call('hv_status', { project: name, env: 'staging' });
      expect(JSON.stringify(agreed.warnings ?? [])).not.toContain('record different');
    } finally { await t.close(); }
  });

  it('records the Redis version the app already runs on a new cache, assumes none otherwise, and refuses one a provider cannot use', async () => {
    const t = await makeClient();
    const name = 'cache-version';
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: 'cloudrun' });
      const environment = (version?: string) => ({ hosting: { provider: 'cloudrun' }, cache: { provider: 'memorystore', ...(version && { version }) } });
      new SpecStore().replace(project, { version: 1, project: name, environments: { older: environment('7.2') } });
      expect((await t.call('hv_spec', { project: name, spec: { environments: { second: environment() } } })).ok).toBe(true);
      const saved = async () => (await t.call('hv_spec', { project: name })).data.spec.environments;
      expect((await saved()).second.cache.version).toBe('7.2');
      expect((await t.call('hv_spec', { project: name, spec: { environments: { newer: environment('8.0') } } })).ok).toBe(true);
      expect((await t.call('hv_spec', { project: name, spec: { environments: { third: environment() } } })).ok).toBe(true);
      expect((await saved()).third.cache).not.toHaveProperty('version');
      const railway = await t.call('hv_spec', { project: name, spec: { environments: { other: { hosting: { provider: 'fixture-imperative' }, cache: { provider: 'fixture-imperative', version: '8.0' } } } } });
      expect(railway.ok).toBe(false);
      expect(JSON.stringify(railway.error)).toContain('cache.version is used only by Google Memorystore caches');
    } finally { await t.close(); }
  });

  it.each(['aws', 'azure'])('assumes no version for a new %s environment when the server it joins records none, whatever is added beside it', async cloud => {
    const t = await makeClient();
    const name = 'unrecorded-shared-server';
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: cloud });
      const hosting = { provider: cloud };
      new SpecStore().replace(project, { version: 1, project: name, environments: { older: { hosting, database: { placement: 'app' } } } });
      const write = await t.call('hv_spec', { project: name, spec: { environments: {
        chosen: { hosting, database: { placement: 'app', version: 18 } }, follower: { hosting, database: { placement: 'app' } },
      } } });
      expect(write.ok, JSON.stringify(write)).toBe(true);
      const saved = (await t.call('hv_spec', { project: name })).data.spec.environments;
      expect(saved.follower.database).not.toHaveProperty('version');
      expect(saved.older.database).not.toHaveProperty('version');
    } finally { await t.close(); }
  });

  it('keeps existing shared database capacity implicit when a new tenant joins an older project spec', async () => {
    const t = await makeClient();
    const name = 'existing-shared-database';
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: 'aws' });
      const aws = { hosting: { provider: 'aws' } };
      const azure = { hosting: { provider: 'azure' } };
      new SpecStore().replace(project, { version: 1, project: name, environments: {
        'old-aws': { ...aws, database: { version: 16 } }, 'old-azure': { ...azure, database: {} },
      } });
      const write = await t.call('hv_spec', { project: name, spec: { environments: {
        'new-aws': { ...aws, database: {} }, 'new-azure': { ...azure, database: {} },
      } } });
      expect(write.ok, JSON.stringify(write)).toBe(true);
      const saved = (await t.call('hv_spec', { project: name })).data.spec;
      expect(saved).not.toHaveProperty('databaseServers');
      expect(saved.environments['old-aws'].database).toEqual({ provider: 'rds', engine: 'postgres', version: 16 });
      expect(saved.environments['old-azure'].database).toEqual({ provider: 'azure-postgres', engine: 'postgres' });
      expect(saved.environments['new-aws'].database).toMatchObject({ version: 16, placement: 'app' });
      // The existing Azure database records no version, so nothing is assumed for the new one.
      expect(saved.environments['new-azure'].database).toMatchObject({ placement: 'app' });
      expect(saved.environments['new-azure'].database).not.toHaveProperty('version');
    } finally { await t.close(); }
  });

  it.each([
    { cloud: 'aws', declared: true }, { cloud: 'aws', declared: false }, { cloud: 'azure', declared: true },
  ] as const)('requires an explicit second server beside a retained $cloud dedicated database (declared: $declared)', async ({ cloud, declared }) => {
    const t = await makeClient();
    const name = 'retained-dedicated-database';
    const hosting = { provider: cloud };
    const server = cloud === 'aws' ? { minCapacity: 1, maxCapacity: 8 } : { skuName: 'B_Standard_B2ms', storageMb: 65536 };
    try {
      const project = new ProjectRepository().create({ name, defaultPlatform: cloud });
      new SpecStore().replace(project, { version: 1, project: name, environments: {
        production: { hosting, ...(declared ? { database: { version: 16 } } : {}) },
      } });
      new EnvironmentRepository().create({ projectId: project.id, name: 'production', platformBindings: {
        [cloud]: { kind: 'opentofu', databaseLoginAt: '2026-10-01T00:00:00Z', ...(cloud === 'azure' && { databasePlacement: 'dedicated' }) },
      } });
      const saved = async () => (await t.call('hv_spec', { project: name })).data.spec;
      const original = await saved();
      const add = (database: Record<string, unknown>) => t.call('hv_spec', { project: name, spec: { environments: { staging: { hosting, database } } } });
      const implicit = await add({});
      expect(implicit.ok).toBe(false);
      expect(implicit.error.message).toContain('production has a dedicated PostgreSQL server');
      expect(await saved()).toEqual(original);
      const separate = await add({ placement: 'app' });
      expect(separate.ok, JSON.stringify(separate)).toBe(true);
      // A new environment follows the version the app already records, and assumes none otherwise.
      const staging = (await saved()).environments.staging.database;
      expect(staging).toMatchObject({ placement: 'app' });
      expect(staging.version).toBe(declared ? 16 : undefined);
      const extra = await t.call('hv_spec', { project: name, spec: { environments: { isolated: { hosting, database: { server } } } } });
      expect(extra.ok, JSON.stringify(extra)).toBe(true);
      expect((await saved()).environments.isolated.database).toMatchObject({ placement: 'dedicated', server });
      expect((await saved()).environments.production).toEqual(original.environments.production);
    } finally { await t.close(); }
  });

  it('keeps database defaults implicit for a retained Cloud SQL instance and existing shared servers in a fresh checkout', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hv-restored-db-')));
    const name = 'restore-bound-instance';
    const t = await makeClient();
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/apps/' + name + '.git'], { cwd: root });
      mkdirSync(path.join(root, '.hypervibe'));
      writeFileSync(path.join(root, '.hypervibe', 'bindings.json'), JSON.stringify({ version: 1, project: name,
        environments: {
          production: { platformBindings: { engine: { kind: 'opentofu', database: { instanceName: 'existing-cloudsql' } } } },
          'previous-aws': { platformBindings: { aws: { kind: 'opentofu', sharedDatabase: true, databaseLoginAt: '2026-10-01T00:00:00Z' } } },
          'previous-azure': { platformBindings: { azure: { kind: 'opentofu', databaseLoginAt: '2026-10-01T00:00:00Z' } } },
        },
      }));
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(root);
      const gcp = { hosting: { provider: 'cloudrun' }, database: {} };
      const result = await t.call('hv_spec', { project: name, spec: { environments: { production: gcp, new: gcp,
        'new-aws': { hosting: { provider: 'aws' }, database: {} },
        'new-azure': { hosting: { provider: 'azure' }, database: {} },
      } } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const saved = JSON.parse(readFileSync(path.join(root, '.hypervibe', 'spec.json'), 'utf8'));
      expect(saved).not.toHaveProperty('databaseServers');
      const { environments } = saved;
      expect(environments['new-aws'].database).toMatchObject({ placement: 'app' });
      expect(environments['new-aws'].database).not.toHaveProperty('version');
      expect(environments['new-azure'].database).toMatchObject({ placement: 'app' });
      expect(environments['new-azure'].database).not.toHaveProperty('version');
      expect(environments.production.database).not.toHaveProperty('size');
      expect(environments.production.database).not.toHaveProperty('deletionProtection');
      expect(environments.production.database).not.toHaveProperty('appAccess');
      expect(environments.new.database).toMatchObject({ size: 'micro', deletionProtection: true, appAccess: 'database-only' });
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      await t.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('declines incident email without enabling monitoring on an older project', async () => {
    const t = await makeClient();
    const project = 'app-without-monitoring';
    try {
      const saved = await t.call('hv_spec', { project, spec: { projectCare: { backups: false }, environments: {
        live: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
      } } });
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      const before = await t.call('hv_spec', { project });
      expect(before.data.spec.environments.live.alarms).toBeUndefined();
      expect(before.hint).toContain('set only alarmEmail to false');
      expect(await t.call('hv_spec', { project, spec: { environments: { live: { alarmEmail: false } } } })).toMatchObject({ ok: true });
      const after = await t.call('hv_spec', { project });
      expect(after.data.spec.environments.live).toEqual({ ...before.data.spec.environments.live, alarmEmail: false });
      expect(after.warnings ?? []).not.toContainEqual(expect.stringMatching(/incident email/i));
    } finally { await t.close(); }
  });

  it('offers GCP incident email during setup and respects the saved choice on the next read', async () => {
    const t = await makeClient();
    const project = 'app-notices';
    const save = (env: object) => t.call('hv_spec', { project, spec: { environments: { live: env } } });
    try {
      const created = await save({ hosting: { provider: 'cloudrun' }, services: { web: {} },
        spendWarning: { monthlyAmount: 15, ownerEmail: 'billing@example.org' } });
      expect(created.ok, JSON.stringify(created)).toBe(true);
      expect(created.warnings).toContainEqual(expect.stringMatching(/live.*incident email/i));
      const read = await t.call('hv_spec', { project });
      expect(read.data.spec.environments.live).not.toHaveProperty('alarmEmail');
      expect(read.warnings).toContainEqual(expect.stringMatching(/live.*incident email/i));
      for (const alarmEmail of ['no-mailbox', 'a${name}@example.org', true, ['ops@example.org']]) {
        expect(await save({ alarms: true, alarmEmail })).toMatchObject({ ok: false });
      }
      expect(await save({ alarms: true, alarmEmail: 'ops@example.org' })).toMatchObject({ ok: true });
      const optedIn = await t.call('hv_spec', { project });
      expect(optedIn.data.spec.environments.live.alarmEmail).toBe('ops@example.org');
      const team = ['ops@example.org', 'owner@example.org'];
      for (const alarmEmail of [[], [...team, 'bad'], [...team, 'OPS@example.org'],
        Array.from({ length: 17 }, (_, i) => `user${i}@example.org`)]) {
        expect(await save({ alarmEmail })).toMatchObject({ ok: false });
      }
      expect(await save({ alarmEmail: team })).toMatchObject({ ok: true });
      expect((await t.call('hv_spec', { project })).data.spec.environments.live.alarmEmail).toEqual(team);
      expect(optedIn.warnings ?? []).not.toContainEqual(expect.stringMatching(/incident email/i));
      expect(await save({ alarms: false })).toMatchObject({ ok: false });
      expect(await save({ alarmEmail: false })).toMatchObject({ ok: true });
      const optedOut = await t.call('hv_spec', { project });
      expect(optedOut.data.spec.environments.live.alarms).toBe(true);
      expect(optedOut.warnings ?? []).not.toContainEqual(expect.stringMatching(/incident email/i));
    } finally { await t.close(); }
  });

  it('persists native backups and source-aware monitoring on a fresh cloud project and respects later exclusions', async () => {
    const t = await makeClient();
    const name = 'first-cloud-care';
    try {
      const repository = 'invoices/' + name;
      const branch = vi.spyOn(careBranch, 'projectDefaultBranch').mockResolvedValue('trunk');
      const result = await t.call('hv_spec', { project: name, spec: {
        gitRemoteUrl: 'https://github.com/' + repository + '.git',
        environments: {
          production: {hosting: {provider:'aws'}, database: {}},
          testing: {hosting: {provider:'aws'}, database: {}},
        }
      }});
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const saved = (await t.call('hv_spec', {project:name})).data.spec;
      expect(saved.projectCare).toEqual({alarms:true, backups:true});
      expect(branch).not.toHaveBeenCalled();
      expect(saved.environments.production.alarms).toBe(true);
      expect(saved.environments.production.database.automatedBackups).toBe(true);
      // The supported Aurora testing profile reaches cloud connection setup with its native backup intent intact.
      const plan = await t.call('hv_plan', {project: name, env: 'testing'});
      expect(plan).toMatchObject({ok: false, error: {details: {blocked: [expect.stringContaining('no AWS access yet')]}}});
      expect(saved.environments.production.backups).toBeUndefined();
      const review = await t.call('hv_plan', {project: name, env: 'production', scope: 'backups'});
      expect(review).toMatchObject({ok: true, data: {mode: 'observation', nativeBackups: {
        database: {status: 'unknown'}, scheduledIsolatedRestore: 'unsupported',
      }}});
      const status = await t.call('hv_status', {project: name, env: 'production'});
      expect(status.data.nativeBackups).toEqual(review.data.nativeBackups);
      const disabled = await t.call('hv_spec', {project:name, spec:{environments:{production:{
        backups:{mode:'disabled', reason:'Managed separately.'}, alarms:false
      }}}});
      expect(disabled.ok).toBe(true);
      const next = (await t.call('hv_spec', {project:name})).data.spec;
      expect(next.environments.production.alarms).toBe(false);
      expect(next.environments.production.backups.mode).toBe('disabled');
    } finally { vi.restoreAllMocks(); await t.close(); }
  });

  it('records push releases on the verified default branch for new cloud previews', async () => {
    const project = 'preview-releases';
    const cwd = process.cwd();
    const root = realpathSync(mkdtempSync(path.join(tempDir, 'checkout-')));
    const t = await makeClient();
    const app = (provider: string) => ({ hosting: { provider }, services: { web: {} } });
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
      git('init', '-q', '-b', 'feature');
      git('-c', 'user.name=Example', '-c', 'user.email=example@example.com', 'commit', '-qm', 'Example app', '--allow-empty');
      git('remote', 'add', 'origin', 'https://github.com/example/' + project + '.git');
      git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
      process.chdir(root);
      const result = await t.call('hv_spec', { project, spec: {
        primaryEnvironment: 'staging',
        environments: {
          staging: app('cloudrun'), production: app('cloudrun'), verify: app('aws'), demo: app('azure'),
          tools: { hosting: { provider: 'aws' }, database: {} },
          manual: { ...app('azure'), deploy: { strategy: 'manual' } },
          cleared: { ...app('aws'), deploy: null },
          custom: { ...app('aws'), deploy: { strategy: 'branch', trigger: 'ci', branch: 'next', autoDeploy: false } },
          legacyhost: app('fixture-imperative'),
          internal: { ...app('aws'), services: { api: { public: false } } },
        },
      } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const { environments } = (await t.call('hv_spec', { project })).data.spec;
      for (const name of ['production', 'verify', 'demo']) {
        expect(environments[name].deploy).toEqual({ strategy: 'branch', trigger: 'ci', branch: 'trunk', autoDeploy: true });
      }
      for (const name of ['staging', 'tools', 'legacyhost', 'internal', 'cleared']) expect(environments[name].deploy).toBeUndefined();
      expect(environments.manual.deploy).toEqual({ strategy: 'manual' });
      expect(environments.custom.deploy).toEqual({ strategy: 'branch', trigger: 'ci', branch: 'next', autoDeploy: false });
    } finally { process.chdir(cwd); await t.close(); }
  });

  it('keeps an offline preview manual and accepts its verified branch through an explicit spec edit', async () => {
    const t = await makeClient();
    const project = 'offline-preview';
    const gitRemoteUrl = 'https://github.com/example/' + project + '.git';
    const app = { hosting: { provider: 'aws' }, production: false, services: { web: {} } };
    try {
      const existing = new ProjectRepository().create({ name: project, gitRemoteUrl });
      new SpecStore().replace(existing, { version: 1, project, environments: { legacy: app } });
      new EnvironmentRepository().create({ projectId: existing.id, name: 'installed' });
      const branch = vi.spyOn(careBranch, 'projectDefaultBranch').mockResolvedValue(undefined);
      const added = await t.call('hv_spec', { project, spec: { environments: { preview: app, installed: app, cleared: { ...app, deploy: null } } } });
      expect(added.ok, JSON.stringify(added)).toBe(true);
      expect(added.warnings).toContainEqual(expect.stringContaining('Verify the default branch of example/' + project));
      expect(branch).toHaveBeenCalledExactlyOnceWith('example/' + project, null);
      branch.mockClear().mockResolvedValue('release');
      const unrelated = await t.call('hv_spec', { project, spec: {} });
      expect(unrelated.ok).toBe(true);
      expect(branch).not.toHaveBeenCalled();
      const read = async () => (await t.call('hv_spec', { project })).data.spec.environments;
      const saved = await read();
      for (const name of ['preview', 'legacy', 'installed', 'cleared']) expect(saved[name].deploy).toBeUndefined();
      const deploy = { strategy: 'branch', trigger: 'ci', branch: 'release', autoDeploy: true };
      const edited = await t.call('hv_spec', { project, spec: { environments: { preview: { deploy } } } });
      expect(edited.ok, JSON.stringify(edited)).toBe(true);
      expect((await read()).preview.deploy).toEqual(deploy);
    } finally { await t.close(); }
  });

  it('preserves the manual release chosen while a new preview looks up the GitHub branch', async () => {
    const t = await makeClient();
    const project = 'concurrent-preview';
    const remote = 'https://github.com/example/' + project;
    const cwd = process.cwd();
    const repoSetting = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const [first, second] = ['a', 'b'].map(dir => {
      const checkout = path.join(tempDir, dir);
      mkdirSync(checkout);
      execFileSync('git', ['init', '-q'], { cwd: checkout });
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: checkout });
      return checkout;
    });
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(first!);
      const app = { hosting: { provider: 'aws' }, services: { web: {} } };
      const initial = await t.call('hv_spec', { project, spec: {
        gitRemoteUrl: remote, projectCare: { runtimeObservation: false, backups: false }, environments: { live: app },
      } });
      expect(initial.ok).toBe(true);
      const file = '.hypervibe/spec.json';
      mkdirSync(path.join(second!, '.hypervibe'));
      writeFileSync(path.join(second!, file), readFileSync(path.join(first!, file)));
      let lookupStarted!: () => void;
      let finishLookup!: (branch: string) => void;
      const started = new Promise<void>(resolve => { lookupStarted = resolve; });
      vi.spyOn(careBranch, 'projectDefaultBranch').mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; lookupStarted(); }));
      const edit = t.call('hv_spec', { project, spec: { environments: { test: app } } });
      await started;
      process.chdir(second!);
      const manual = await t.call('hv_spec', { project, spec: { environments: { test: { ...app, deploy: { strategy: 'manual' } } } } });
      process.chdir(first!);
      finishLookup('trunk');
      expect(manual.ok).toBe(true);
      expect((await edit).error.message).toContain('Project settings changed');
      expect(JSON.parse(readFileSync(path.join(first!, file), 'utf8')).environments.test).toBeUndefined();
      expect(JSON.parse(readFileSync(path.join(second!, file), 'utf8')).environments.test.deploy).toEqual({ strategy: 'manual' });
    } finally {
      process.chdir(cwd);
      if (repoSetting === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = repoSetting;
      await t.close();
    }
  });

  it('validates a promotion against the completed preview policy and the target cloud', async () => {
    const t = await makeClient();
    const project = 'review-promotion';
    vi.spyOn(careBranch, 'projectDefaultBranch').mockResolvedValue('trunk');
    try {
      const app = { hosting: { provider: 'aws' }, services: { web: {} } };
      const setup = { gitRemoteUrl: 'https://github.com/example/' + project, environments: {
        preview: { ...app, production: false }, live: { ...app, production: true,
          deploy: { strategy: 'branch', trigger: 'ci', branch: 'trunk', autoDeploy: false, promoteFrom: 'preview' } },
      } };
      const result = await t.call('hv_spec', { project, spec: setup });
      expect(result.ok).toBe(false);
      expect(result.error.message).toContain('deploy.promoteFrom is not yet managed');
      const invalid = await t.call('hv_spec', { project, spec: { ...setup, environments: { ...setup.environments,
        preview: { ...setup.environments.preview, deploy: { strategy: 'manual' } },
      } } });
      expect(invalid.error.details).toContainEqual(expect.objectContaining({ message: expect.stringContaining('promoteFrom source') }));
    } finally { await t.close(); }
  });

  it('records where a new app is live and preserves that choice on a full spec replacement', async () => {
    const t = await makeClient();
    const project = 'environment-roles';
    try {
      const host = { hosting: { provider: 'fixture-imperative' } };
      const environments = { storefront: host, live: host, preprod: host, 'product-demo': host, rehearsal: { ...host, production: false } };
      expect((await t.call('hv_spec', { project, spec: { primaryEnvironment: 'preprod', environments } })).ok).toBe(true);
      const roles = async () => Object.fromEntries(Object.entries((await t.call('hv_spec', { project })).data.spec.environments)
        .map(([name, env]) => [name, (env as { production?: boolean }).production]));
      expect(await roles()).toEqual({ storefront: false, live: false, preprod: true, 'product-demo': false, rehearsal: false });
      expect((await t.call('hv_spec', { project, replace: true, spec: { project, environments: { rehearsal: host } } })).ok).toBe(true);
      expect(await roles()).toEqual({ rehearsal: false });
    } finally { await t.close(); }
  });

  it.each([['cloudrun', 'us-west1'], ['aws', 'us-west-2'], ['azure', 'westus2']])(
    'records a nearby %s region once and keeps staging with the app when a teammate joins', async (provider, region) => {
      const t = await makeClient();
      const project = 'nearby-app';
      const app = { hosting: { provider }, services: { web: {} } };
      for (const key of ['CI', 'SSH_CONNECTION', 'CODESPACES']) vi.stubEnv(key, undefined);
      const options = Intl.DateTimeFormat().resolvedOptions();
      const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, timeZone: 'America/Vancouver' });
      try {
        await t.call('hv_spec', { project, spec: { environments: { live: app } } });
        const read = async () => (await t.call('hv_spec', { project })).data.spec.environments;
        expect((await read()).live.hosting).toMatchObject({ region });
        zone.mockReturnValue({ ...options, timeZone: 'Asia/Tokyo' });
        const saved = await t.call('hv_spec', { project, replace: true, spec: { environments: { live: app, staging: app } } });
        expect(saved.ok, JSON.stringify(saved)).toBe(true);
        expect(await read()).toMatchObject({ live: { hosting: { region } }, staging: { hosting: { region } } });
      } finally { zone.mockRestore(); vi.unstubAllEnvs(); await t.close(); }
    });

  it('honors a chosen audience region and the only permitted region over proximity', async () => {
    const t = await makeClient();
    const project = 'audience-app';
    try {
      const written = await t.call('hv_spec', { project, spec: { environments: {
        live: { hosting: { provider: 'aws', region: 'ap-northeast-1' }, services: { web: {} } },
        preview: { hosting: { provider: 'cloudrun', allowedRegions: ['northamerica-northeast1'] }, services: { web: {} } },
      } } });
      const read = await t.call('hv_spec', { project });
      for (const reply of [written, read]) {
        const notes = (reply.warnings ?? []).filter((s: string) => s.includes('Data residency'));
        expect(notes).toEqual([expect.stringMatching(/preview.*northamerica-northeast1.*build source.*US.*secret/i)]);
      }
      expect(read.data.spec.environments).toMatchObject({
        live: { hosting: { region: 'ap-northeast-1' } }, preview: { hosting: { region: 'northamerica-northeast1' } },
      });
    } finally { await t.close(); }
  });

  it.each(['aws', 'azure'])('records the first %s site as primary and shares its server with a later environment', async cloud => {
    const t = await makeClient();
    const project = 'purpose-defaults';
    const app = { hosting: { provider: cloud }, database: {}, services: { web: {} } };
    try {
      const site = await t.call('hv_spec', { project, spec: { environments: { sandbox: app } } });
      expect(site.ok, JSON.stringify(site)).toBe(true);
      const extra = await t.call('hv_spec', { project, spec: { environments: { production: app } } });
      expect(extra.ok, JSON.stringify(extra)).toBe(true);
      const saved = (await t.call('hv_spec', { project })).data.spec;
      expect(saved.primaryEnvironment).toBe('sandbox');
      expect(saved.environments.sandbox).toMatchObject({ production: true, database: { placement: 'app' } });
      expect(saved.environments.sandbox.database).not.toHaveProperty('version');
      expect(saved.environments.production).toMatchObject({ production: false, database: { placement: 'app' } });
    } finally { await t.close(); }
  });

  it.each(['fixture-imperative', 'fixture-hosting'])(
    'warns about resource differences on spec write/read without copying them for %s', async (provider) => {
      const t = await makeClient();
      try {
        const written = await t.call('hv_spec', {
          project: 'resource-parity-app',
          spec: { project: 'resource-parity-app', environments: {
            production: { hosting: { provider }, services: {
              web: { startCommand: 'npm start' },
              reports: { startCommand: 'npm run reports' },
            } },
            staging: { hosting: { provider }, services: { web: { startCommand: 'npm start' } } },
          } },
        });
        expect(written.ok).toBe(true);
        expect(written.warnings).toContainEqual(expect.stringContaining('service:reports'));
        expect(written.warnings).toContainEqual(expect.stringContaining('may behave differently'));
        expect(written.data).not.toHaveProperty('spec');
        const read = await t.call('hv_spec', { project: 'resource-parity-app' });
        expect(read.ok).toBe(true);
        expect(read.warnings).toContainEqual(expect.stringContaining('service:reports'));
        expect(read.data.revision).toBe(written.data.revision);
        expect(read.data.spec.environments.staging.services.reports).toBeUndefined();
      } finally {
        await t.close();
      }
    }
  );

  it('keeps resource notes visible in an early managed-CI binding plan without adding missing resources', async () => {
    const t = await makeClient();
    try {
      const written = await t.call('hv_spec', {
        project: 'resource-parity-plan',
        spec: {
          project: 'resource-parity-plan',
          devops: {
            code: { provider: 'github', scope: 'test-owner/resource-parity-plan', repository: {
              state: 'present', management: 'external', visibility: 'private', defaultBranch: 'main',
            } },
            ci: { provider: 'github-actions', runner: { mode: 'provider-hosted' } },
            canonicalEnvironment: 'production',
          },
          environments: {
            production: { hosting: { provider: 'fixture-imperative' }, services: {
              web: { startCommand: 'npm start' },
              reminders: { workloadKind: 'cron', startCommand: 'npm run reminders', cronSchedule: '0 * * * *' },
            } },
            staging: { hosting: { provider: 'fixture-imperative' }, services: { web: { startCommand: 'npm start' } },
              deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } },
          },
        },
      });
      expect(written.ok).toBe(true);
      const planned = await t.call('hv_plan', { project: 'resource-parity-plan', env: 'staging', includeEnvFile: false });
      expect(planned.ok).toBe(true);
      expect(planned.data.scope).toBe('managed-ci-bindings');
      expect(planned.warnings).toContainEqual(expect.stringContaining('service:reminders'));
      expect(planned.data.actions.some((action: PlanAction) => action.resource.name === 'reminders')).toBe(false);
    } finally {
      await t.close();
    }
  });

  it('bootstraps the read-first MCP workflow in a completely new git repository', async () => {
    vi.spyOn(publishedSetup, 'readPublishedSetup').mockResolvedValue({});
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-fresh-project-')));
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', [
      'remote',
      'add',
      'origin',
      'git@github.com:davejohnson/fresh-agent-app.git',
    ], { cwd: repoDir });
    writeFileSync(path.join(repoDir, '.node-version'), '24\n', 'utf8');
    writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ engines: { node: '>=20' } }), 'utf8');

    let t: Awaited<ReturnType<typeof makeClient>> | null = null;
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      new ProjectRepository().create({
        name: 'unrelated-existing-app',
        gitRemoteUrl: 'git@github.com:davejohnson/unrelated-existing-app.git',
      });
      t = await makeClient();

      const discovered = await t.call('hv_spec', {});
      expect(discovered).toMatchObject({
        ok: true,
        data: {
          initialized: false,
          project: {
            name: 'fresh-agent-app',
            gitRemoteUrl: 'git@github.com:davejohnson/fresh-agent-app.git',
          },
          revision: null,
          spec: null,
          repositoryRuntime: {
            status: 'detected',
            runtime: { kind: 'node', version: '24' },
          },
          bootstrap: {
            required: true,
            nextCommand: 'hv_spec',
            requiredSpecFields: ['project', 'environments'],
            suggestedRuntime: { kind: 'node', version: '24' },
          },
        },
        agentInstruction: { action: 'continue' },
        next: ['hv_spec'],
      });
      expect(discovered.hint).toContain('normal fresh-project state');
      expect(discovered.hint).toContain('Do not run hv_plan or hv_deploy');
      expect(new ProjectRepository().findByName('fresh-agent-app')).toBeNull();
      expect(new ProjectRepository().findByName('unrelated-existing-app')).toBeTruthy();

      const typo = await t.call('hv_spec', {
        project: 'fresh-agent-ap',
      });
      expect(typo).toMatchObject({
        ok: false,
        error: {
          code: 'NOT_FOUND',
          details: {
            requestedProject: 'fresh-agent-ap',
            repositoryProject: 'fresh-agent-app',
            registeredProjects: [
              expect.objectContaining({ name: 'unrelated-existing-app' }),
            ],
            registeredProjectCount: 1,
          },
        },
        agentInstruction: { action: 'continue' },
      });
      expect(typo.hint).toContain('Check the project name');
      expect(typo.hint).toContain('hv_spec({})');
      expect(new ProjectRepository().findByName('fresh-agent-ap')).toBeNull();

      const explicitDiscovery = await t.call('hv_spec', {
        project: 'fresh-agent-app',
      });
      expect(explicitDiscovery).toMatchObject({
        ok: true,
        data: {
          initialized: false,
          project: { name: 'fresh-agent-app' },
        },
        agentInstruction: { action: 'continue' },
      });
      expect(new ProjectRepository().findByName('fresh-agent-app')).toBeNull();

      // A file left by an earlier version: one empty connection slot, one in use, one under the owner's own comment.
      const oldSlotHint = '; add the value locally, then reference this key with hv_connections.';
      writeFileSync(path.join(repoDir, '.env'), [
        `# Hypervibe: Key that lets Railway pull the app's private image from GitHub${oldSlotHint}`,
        'HYPERVIBE_GITHUB_PACKAGES_TOKEN=',
        '',
        `# Hypervibe: Manage deployments through the selected Railway workspace connection.${oldSlotHint}`,
        'HYPERVIBE_RAILWAY_TOKEN=railway-value-in-use',
        '',
        '# mine',
        'HYPERVIBE_SENDGRID_API_KEY=',
        '',
      ].join('\n'), { mode: 0o600 });

      const initialized = await t.call('hv_spec', {
        project: 'fresh-agent-app',
        spec: {
          project: 'fresh-agent-app',
          devops: {
            code: {
              provider: 'github',
              scope: 'davejohnson/fresh-agent-app',
              repository: { state: 'present', management: 'external', visibility: 'private', defaultBranch: 'main' },
            },
            ci: { provider: 'github-actions', runner: { mode: 'provider-hosted' } },
            canonicalEnvironment: 'staging',
          },
          environments: {
            staging: {
              production: false,
              hosting: { provider: 'fixture-imperative' },
              services: { web: { startCommand: 'npm start' } },
              deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
            },
          },
        },
      });
      expect(initialized.ok).toBe(true);
      expect(initialized.data.revision).toBe(1);
      const saved = JSON.parse(readFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), 'utf8'));
      expect(saved.github).toMatchObject({
        backlogReview:true,
        dependencies: { alerts: true, securityUpdates: true, autoMergePatches: true, majorVersionUpdates: false,
          versionUpdates: [{ ecosystem: 'npm' }, { ecosystem: 'github-actions' }] },
        security: { codeScanning: 'whenAvailable', secretScanning: 'whenAvailable', pushProtection: 'whenAvailable' },
        collaboration: { pullRequests: { deleteBranchOnMerge: true, requireReview: false } },
      });
      expect((await t.call('hv_spec', { project: 'fresh-agent-app' })).data.spec.runtime).toEqual({ kind: 'node', version: '24' });
      expect(initialized.data.runtimeReview).toMatchObject({ status: 'review-required' });
      expect(initialized.data.project).toMatchObject({
        name: 'fresh-agent-app',
        gitRemoteUrl: 'git@github.com:davejohnson/fresh-agent-app.git',
      });
      expect(new ProjectRepository().findByName('fresh-agent-app')).toMatchObject({
        gitRemoteUrl: 'git@github.com:davejohnson/fresh-agent-app.git',
        defaultPlatform: 'fixture-imperative',
      });
      expect(JSON.parse(
        readFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), 'utf8')
      )).toMatchObject({
        project: 'fresh-agent-app',
        runtime: { kind: 'node', version: '24' },
      });
      // Connection keys are pasted on Hypervibe's local page: no slot is written, and the old empty one is cleared.
      const initializedLocalEnv = readFileSync(path.join(repoDir, '.env'), 'utf8');
      expect(initializedLocalEnv).not.toContain('HYPERVIBE_GITHUB_PACKAGES_TOKEN');
      expect(initializedLocalEnv).toContain(`${oldSlotHint}\nHYPERVIBE_RAILWAY_TOKEN=railway-value-in-use\n`);
      expect(initializedLocalEnv).toContain('# mine\nHYPERVIBE_SENDGRID_API_KEY=\n');
      expect(initialized.data.localEnv.removedKeys).toEqual(['HYPERVIBE_GITHUB_PACKAGES_TOKEN']);
      expect(initialized.data.localEnv.addedKeys).toEqual([]);
      expect(initializedLocalEnv).not.toContain('HYPERVIBE_GITHUB_TOKEN');

      rmSync(path.join(repoDir, '.env'));

      const plan = await t.call('hv_plan', {
        project: 'fresh-agent-app',
        env: 'staging',
      });
      expect(plan.ok, JSON.stringify(plan)).toBe(true);
      expect(plan.data.scope).toBe('managed-ci-bindings');
      expect(plan.data.blocked).toContainEqual(expect.objectContaining({
        provider: 'fixture-imperative',
      }));
      expect(plan.data.blocked).not.toContainEqual(expect.objectContaining({ provider: 'github' }));
      expect(plan.data.actions.some((action: { resource: { kind: string } }) =>
        action.resource.kind === 'ci'
      )).toBe(false);
      expect(existsSync(path.join(repoDir, '.env'))).toBe(false);
      expect(plan.data.localEnv).toBeUndefined();
      expect(readFileSync(path.join(repoDir, '.env.staging'), 'utf8'))
        .not.toContain('HYPERVIBE_RAILWAY_TOKEN');
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('refreshes local-spec env placeholders only from the matching project checkout', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-local-spec-')));
    const projectName = path.basename(repoDir);
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '1';
    process.chdir(repoDir);
    let t: Awaited<ReturnType<typeof makeClient>> | undefined;

    try {
      t = await makeClient();
      const set = await t.call('hv_spec', {
        spec: {
          project: projectName,
          secrets: {
            SESSION_SECRET: {
              principal: 'github:owner',
              environments: ['staging'],
            },
          },
          environments: {
            staging: {
              hosting: { provider: 'fixture-imperative' },
              services: { web: { startCommand: 'npm start' } },
            },
          },
        },
      });

      expect(set.ok).toBe(true);
      expect(set.data.specSource).toEqual({ kind: 'local' });
      expect(readFileSync(path.join(repoDir, '.env'), 'utf8'))
        .toMatch(/# Hypervibe: [^\n]+\nSESSION_SECRET=/);
      expect(readFileSync(path.join(repoDir, '.gitignore'), 'utf8')).toContain('/.env');
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // This exercises local Git, filesystem permission checks, and multiple MCP
  // requests. Under the full serial suite it can exceed the global 10-second
  // unit-test budget without a product failure; retain a finite local deadline.
  it('plans with portable base values while leaving private files unchanged', async () => {
    vi.spyOn(publishedSetup, 'readPublishedSetup').mockResolvedValue({});
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-environment-secret-inputs-')));
    const projectName = path.basename(repoDir);
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    execFileSync('git', [
      'remote',
      'add',
      'origin',
      `git@github.com:davejohnson/${projectName}.git`,
    ], { cwd: repoDir });
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    process.chdir(repoDir);
    let t: Awaited<ReturnType<typeof makeClient>> | undefined;

    try {
      t = await makeClient();
      const initialized = await t.call('hv_spec', {
        spec: {
          project: projectName,
          gitRemoteUrl: `git@github.com:davejohnson/${projectName}.git`,
          secrets: {
            OWNER_MANAGED_SECRET: {
              principal: 'github:davejohnson',
              environments: ['production', 'staging'],
            },
            PUBLIC_WIDGET_KEY: {
              principal: 'github:davejohnson',
              environments: ['production', 'staging'],
            },
            WEBHOOK_SIGNING_SECRET: {
              principal: 'github:davejohnson',
              environments: ['production', 'staging'],
            },
          },
          environments: {
            production: {
              production: true,
              hosting: { provider: 'fixture-imperative' },
              services: { web: { startCommand: 'npm start' } },
              envFile: { mode: 'off' },
              envVarExceptions: ['PORTABLE_RUNTIME_VALUE'],
            },
            staging: {
              production: false,
              hosting: { provider: 'fixture-imperative' },
              services: { preview: { startCommand: 'npm start' } },
              envFile: { mode: 'explicit', include: ['PORTABLE_RUNTIME_VALUE'] },
            },
            review: {
              hosting: { provider: 'fixture-imperative' },
              services: { preview: { startCommand: 'npm start' } },
              envFile: { mode: 'off' },
              envVarExceptions: [
                'OWNER_MANAGED_SECRET',
                'PORTABLE_RUNTIME_VALUE',
                'PUBLIC_WIDGET_KEY',
                'WEBHOOK_SIGNING_SECRET',
              ],
            },
          },
        },
      });
      expect(initialized.ok).toBe(true);

      const baseValues = [
        'OWNER_MANAGED_SECRET=production-owner-secret',
        'HYPERVIBE_RAILWAY_TOKEN=',
        'PORTABLE_RUNTIME_VALUE=shared-runtime-value',
        'PUBLIC_WIDGET_KEY=production-widget-key',
        'WEBHOOK_SIGNING_SECRET=production-webhook-secret',
        '',
      ].join('\n');
      writeFileSync(path.join(repoDir, '.env'), baseValues, { mode: 0o600 });
      const connection = new ConnectionRepository().create({
        provider: 'fixture-imperative',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }),
      });
      new ConnectionRepository().updateStatus(connection.id, 'verified');
      vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
        success: true,
        adapter: {
          name: 'fixture-imperative',
          capabilities: { supportsObserve: false },
        } as never,
      });
      const stagingPath = path.join(repoDir, '.env.staging');
      const beforePlan = readFileSync(stagingPath, 'utf8');

      const plan = await t.call('hv_plan', {
        project: projectName,
        env: 'staging',
        includeEnvFile: false,
      });

      expect(plan.ok, JSON.stringify(plan)).toBe(true);
      expect(plan.data.inputRequired.map((entry: { key: string }) => entry.key)).toEqual([
        'OWNER_MANAGED_SECRET',
        'PUBLIC_WIDGET_KEY',
        'WEBHOOK_SIGNING_SECRET',
      ]);
      expect(plan.data.credentialRequest).toEqual({
        command: 'hv_cloud_requests',
        input: { env: 'staging', planId: plan.data.planId },
        requirements: plan.data.inputRequired,
      });
      expect(plan.next).toContain('hv_cloud_requests');
      expect(plan.data.localEnv).toBeUndefined();
      expect(plan.hint).toContain(`dotenv:${stagingPath}#OWNER_MANAGED_SECRET`);
      expect(plan.agentInstruction.action).toBe('ask_user');
      expect(existsSync(stagingPath)).toBe(true);
      const stagingContent = readFileSync(stagingPath, 'utf8');
      for (const key of ['OWNER_MANAGED_SECRET', 'PUBLIC_WIDGET_KEY', 'WEBHOOK_SIGNING_SECRET']) {
        expect(stagingContent).toMatch(new RegExp(`# Hypervibe: [^\\n]+\\n${key}=`));
      }
      expect(stagingContent).toContain('for staging runtime');
      expect(stagingContent).not.toContain('production runtime');
      expect(stagingContent).not.toContain('production-owner-secret');
      expect(stagingContent).not.toContain('PORTABLE_RUNTIME_VALUE');
      expect(stagingContent).not.toContain('production-widget-key');
      expect(stagingContent).not.toContain('production-webhook-secret');
      const updatedBase = readFileSync(path.join(repoDir, '.env'), 'utf8');
      expect(updatedBase).toContain('OWNER_MANAGED_SECRET=production-owner-secret');
      expect(updatedBase).toContain('PORTABLE_RUNTIME_VALUE=shared-runtime-value');
      expect(updatedBase).toContain('PUBLIC_WIDGET_KEY=production-widget-key');
      expect(updatedBase).toContain('WEBHOOK_SIGNING_SECRET=production-webhook-secret');
      expect(execFileSync(
        'git',
        ['check-ignore', '--no-index', '--quiet', '--', '.env.staging'],
        { cwd: repoDir }
      )).toEqual(Buffer.alloc(0));

      const ignoreFile = path.join(repoDir, '.gitignore');
      const protectedRules = readFileSync(ignoreFile, 'utf8');
      const exposedRules = protectedRules + '\n!/.env.staging\n';
      writeFileSync(ignoreFile, exposedRules);
      const input = { project: projectName, env: 'staging', includeEnvFile: true };
      const refused = await t.call('hv_plan', input);
      expect(refused.ok).toBe(false);
      expect(refused.error?.message).toMatch(/\.env\.staging.*\.gitignore/);
      expect(readFileSync(ignoreFile, 'utf8')).toBe(exposedRules);
      expect(readFileSync(stagingPath, 'utf8')).toBe(beforePlan);
      writeFileSync(ignoreFile, protectedRules);
      const syncPlan = await t.call('hv_plan', input);
      expect(syncPlan.ok).toBe(true);
      // The staging file has empty slots, so the three delegated secrets are inherited from the shared .env,
      // and the plan says where they came from instead of asking for them.
      expect(syncPlan.data.inputRequired ?? []).toEqual([]);
      expect(syncPlan.warnings).toContainEqual(
        'Using OWNER_MANAGED_SECRET, PUBLIC_WIDGET_KEY, WEBHOOK_SIGNING_SECRET from the shared .env, because .env.staging has no value for them. Check these are right for "staging".'
      );
      expect(JSON.stringify(syncPlan)).not.toContain('production-owner-secret');
      expect(readFileSync(stagingPath, 'utf8')).toBe(beforePlan);
      expect(readFileSync(path.join(repoDir, '.env'), 'utf8')).toBe(baseValues);
      expect(syncPlan.warnings).toContainEqual(expect.stringContaining(
        `Loaded 1 deploy env var(s) from ${stagingPath} and ${path.join(repoDir, '.env')} (inherited PORTABLE_RUNTIME_VALUE)`
      ));
      const storedSyncPlan = new RunRepository().findById(syncPlan.data.planId)!.plan as Record<string, unknown>;
      const overrides = storedSyncPlan.overrides as Record<string, unknown>;
      expect(overrides.envFileKeys).toEqual(['PORTABLE_RUNTIME_VALUE']);
      expect(getSecretStore().decryptObject(overrides.envFileVarsEncrypted as string)).toEqual({
        PORTABLE_RUNTIME_VALUE: 'shared-runtime-value',
      });

      // An explicit input is already known to this plan and must not trigger a
      // second request merely because its delegated declaration still exists.
      writeFileSync(stagingPath, readFileSync(stagingPath, 'utf8').replace(
        'OWNER_MANAGED_SECRET=', 'OWNER_MANAGED_SECRET=synthetic-staging-input'
      ));
      const partlySuppliedPlan = await t.call('hv_plan', {
        project: projectName, env: 'staging', includeEnvFile: false,
        secretRefs: { OWNER_MANAGED_SECRET: `dotenv:${stagingPath}#OWNER_MANAGED_SECRET` },
      });
      expect(partlySuppliedPlan.ok).toBe(true);
      expect(partlySuppliedPlan.data.credentialRequest.requirements.map((entry: { key: string }) => entry.key))
        .toEqual(['PUBLIC_WIDGET_KEY', 'WEBHOOK_SIGNING_SECRET']);
      expect(JSON.stringify(partlySuppliedPlan)).not.toContain('synthetic-staging-input');

      const reviewPath = path.join(repoDir, '.env.review');
      expect(existsSync(reviewPath)).toBe(true);
      const reviewPlan = await t.call('hv_plan', {
        project: projectName,
        env: 'review',
        includeEnvFile: false,
      });
      expect(reviewPlan.ok).toBe(true);
      expect(reviewPlan.data).not.toHaveProperty('credentialRequest');
      expect(reviewPlan.data.localEnv).toBeUndefined();
      expect(existsSync(reviewPath)).toBe(true);
      expect(readFileSync(reviewPath, 'utf8')).toBe('');
      expect(statSync(reviewPath).mode & 0o777).toBe(0o600);
      expect(execFileSync(
        'git',
        ['check-ignore', '--no-index', '--quiet', '--', '.env.review'],
        { cwd: repoDir }
      )).toEqual(Buffer.alloc(0));
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps hv_spec and hv_plan from writing local-project env slots into a checkout with a conflicting repo spec', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const parentDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-conflicting-checkout-')));
    const repoDir = path.join(parentDir, 'selected-local-app');
    mkdirSync(repoDir);
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    execFileSync('git', [
      'remote',
      'add',
      'origin',
      'git@github.com:davejohnson/selected-local-app.git',
    ], { cwd: repoDir });
    process.chdir(repoDir);
    let t: Awaited<ReturnType<typeof makeClient>> | undefined;

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '1';
      const project = new ProjectRepository().create({
        name: 'selected-local-app',
        gitRemoteUrl: 'git@github.com:davejohnson/selected-local-app.git',
        defaultPlatform: 'fixture-imperative',
        policies: {},
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        gitRemoteUrl: project.gitRemoteUrl,
        secrets: {
          SESSION_SECRET: {
            principal: 'github:owner',
            environments: ['production'],
          },
        },
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
          },
        },
      });

      const foreignSpec = projectSpecSchema.parse({
        version: 1,
        project: 'foreign-checkout-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
          },
        },
      });
      mkdirSync(path.join(repoDir, '.hypervibe'));
      const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
      const foreignDocument = `${JSON.stringify(foreignSpec, null, 2)}\n`;
      writeFileSync(specPath, foreignDocument, 'utf8');
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      t = await makeClient();

      const updated = await t.call('hv_spec', {
        project: project.name,
        spec: {
          secrets: {
            SECOND_SECRET: {
              principal: 'github:owner',
              environments: ['production'],
            },
          },
        },
      });
      expect(updated.ok).toBe(true);
      expect(updated.data.specSource).toEqual({ kind: 'local' });
      expect(updated.data.localEnv).toBeNull();
      expect(updated.data.envTemplate).toBeNull();

      const plan = await t.call('hv_plan', {
        project: project.name,
        env: 'production',
      });
      expect(plan.ok).toBe(false);
      expect(plan.error).toMatchObject({ code: 'VALIDATION' });
      expect(plan.error.message).toContain('repository recorded for this production project');
      expect(readFileSync(specPath, 'utf8')).toBe(foreignDocument);
      for (const fileName of ['.env', '.env.example', '.env.production', '.gitignore']) {
        expect(existsSync(path.join(repoDir, fileName))).toBe(false);
      }
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'a different origin',
      origin: 'git@github.com:someone-else/selected-project-b.git',
    },
    { label: 'no readable origin', origin: undefined },
  ])('keeps hv_spec from claiming a same-named spec-less checkout with $label', async ({ origin }) => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const parentDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-unrelated-checkout-')));
    const repoDir = path.join(parentDir, 'selected-project-b');
    mkdirSync(repoDir);
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    if (origin) {
      execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: repoDir });
    }
    writeFileSync(path.join(repoDir, 'tracked.txt'), 'tracked-before\n', 'utf8');
    execFileSync('git', ['add', '--', 'tracked.txt'], { cwd: repoDir });
    writeFileSync(path.join(repoDir, 'untracked.txt'), 'untracked-before\n', 'utf8');
    process.chdir(repoDir);
    let t: Awaited<ReturnType<typeof makeClient>> | undefined;

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '1';
      const project = new ProjectRepository().create({
        name: 'selected-project-b',
        gitRemoteUrl: 'git@github.com:davejohnson/selected-project-b.git',
        defaultPlatform: 'fixture-imperative',
        policies: {},
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        gitRemoteUrl: project.gitRemoteUrl,
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
          },
        },
      });
      const statusBefore = execFileSync(
        'git',
        ['status', '--porcelain=v1', '--untracked-files=all'],
        { cwd: repoDir, encoding: 'utf8' }
      );

      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      t = await makeClient();
      const updated = await t.call('hv_spec', {
        project: project.name,
        spec: {
          secrets: {
            SESSION_SECRET: {
              principal: 'github:owner',
              environments: ['production'],
            },
          },
        },
      });

      expect(updated.ok).toBe(true);
      expect(updated.data.specSource).toEqual({ kind: 'local' });
      expect(updated.data.localEnv).toBeNull();
      expect(updated.data.envTemplate).toBeNull();
      expect(readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8')).toBe('tracked-before\n');
      expect(readFileSync(path.join(repoDir, 'untracked.txt'), 'utf8')).toBe('untracked-before\n');
      expect(execFileSync(
        'git',
        ['status', '--porcelain=v1', '--untracked-files=all'],
        { cwd: repoDir, encoding: 'utf8' }
      )).toBe(statusBefore);
      for (const fileName of ['.env', '.env.example', '.gitignore', '.hypervibe']) {
        expect(existsSync(path.join(repoDir, fileName))).toBe(false);
      }
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it('creates a project, stores the spec, and bumps revisions on merge', async () => {
    const t = await makeClient();
    const set = await t.call('hv_spec', { spec: SPEC });
    expect(set.ok).toBe(true);
    expect(set.data.revision).toBe(1);
    expect(set.next).toContain('hv_plan');

    const merge = await t.call('hv_spec', {
      project: 'core-spec-app',
      spec: { environments: { staging: { services: { worker: { workloadKind: 'worker' } } } } },
    });
    expect(merge.data.revision).toBe(2);

    const project = new ProjectRepository().findByName('core-spec-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        services: {
          web: {
            serviceId: 'svc-web',
            url: 'https://user:password@unsafe.example.com/private?token=secret',
            customDomains: ['app.example.com/path?ignored=1'],
          },
        },
      },
    });

    const get = await t.call('hv_spec', { project: 'core-spec-app' });
    expect(get.ok).toBe(true);
    expect(Object.keys(get.data.spec.environments.staging.services)).toEqual(['web', 'worker']);
    expect(get.data).not.toHaveProperty('environments');
    await t.close();
  });

  it('rejects a spec project that contradicts the selected project', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });

    const existingMismatch = await t.call('hv_spec', {
      project: 'core-spec-app',
      spec: { project: 'other-app' },
    });
    expect(existingMismatch.ok).toBe(false);
    expect(existingMismatch.error.code).toBe('VALIDATION');
    expect(existingMismatch.error.details).toEqual({
      selectedProject: 'core-spec-app',
      specProject: 'other-app',
    });
    expect(new SpecStore().get(new ProjectRepository().findByName('core-spec-app')!)?.revision).toBe(1);

    const newMismatch = await t.call('hv_spec', {
      project: 'new-selected-app',
      spec: { project: 'new-other-app', environments: {} },
    });
    expect(newMismatch.ok).toBe(false);
    expect(newMismatch.error.code).toBe('VALIDATION');
    expect(new ProjectRepository().findByName('new-selected-app')).toBeNull();
    expect(new ProjectRepository().findByName('new-other-app')).toBeNull();
    await t.close();
  });

  it('persists top-level gitRemoteUrl into project metadata', async () => {
    const t = await makeClient();
    const gitRemoteUrl = 'git@github.com:davejohnson/apreskeys.com.git';
    const set = await t.call('hv_spec', {
      spec: {
        ...SPEC,
        project: 'remote-spec-app',
        gitRemoteUrl,
      },
    });
    expect(set.ok).toBe(true);
    expect(set.data.project.gitRemoteUrl).toBe(gitRemoteUrl);
    expect(new ProjectRepository().findByName('remote-spec-app')!.gitRemoteUrl).toBe(gitRemoteUrl);

    const get = await t.call('hv_spec', { project: 'remote-spec-app' });
    expect(get.ok).toBe(true);
    expect(get.data.project.gitRemoteUrl).toBe(gitRemoteUrl);
    expect(get.data.spec.gitRemoteUrl).toBe(gitRemoteUrl);
    await t.close();
  });

  it('syncs gitRemoteUrl from a merge patch into an existing project', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    const gitRemoteUrl = 'https://github.com/davejohnson/apreskeys.com.git';

    const merge = await t.call('hv_spec', {
      project: 'core-spec-app',
      spec: { gitRemoteUrl },
    });
    expect(merge.ok).toBe(true);
    expect(merge.data.project.gitRemoteUrl).toBe(gitRemoteUrl);
    expect(new ProjectRepository().findByName('core-spec-app')!.gitRemoteUrl).toBe(gitRemoteUrl);
    await t.close();
  });

  it('rejects invalid specs with field-level details', async () => {
    const t = await makeClient();
    const bad = await t.call('hv_spec', {
      spec: {
        project: 'bad-app',
        environments: { staging: { hosting: { provider: 'fixture-imperative' }, services: { job: { workloadKind: 'cron' } } } },
      },
    });
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('VALIDATION');
    expect(JSON.stringify(bad.error.details)).toContain('cronSchedule');
    expect(new ProjectRepository().findByName('bad-app')).toBeNull();
    await t.close();
  });

  it('blocks a new runtime key that is missing from a matching release environment', async () => {
    const t = await makeClient();
    const result = await t.call('hv_spec', {
      spec: {
        project: 'coverage-block-app',
        environments: {
          staging: { hosting: { provider: 'fixture-imperative' }, services: { web: {} } },
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            envVars: { RECAPTCHA_SITE_KEY: 'production-site-id' },
          },
        },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', message: 'Environment-variable coverage is incomplete.' },
    });
    expect(result.error.details).toContainEqual(expect.objectContaining({
      key: 'RECAPTCHA_SITE_KEY',
      environment: 'staging',
      reason: 'missing_environment',
    }));
    expect(result.agentInstruction.action).toBe('continue');
    expect(result.hint).toContain('staging');
    expect(result.hint).toContain('envVarExceptions');
    expect(JSON.stringify(result)).not.toContain('production-site-id');
    expect(new ProjectRepository().findByName('coverage-block-app')).toBeNull();
    await t.close();
  });

  it('records an intentional envVars deletion and returns a scoped spec-write receipt', async () => {
    const t = await makeClient();
    const project = 'coverage-patch-app';
    const shared = { hosting: { provider: 'fixture-imperative' }, services: { web: {} }, envVars: { MEDIA_DIR: '/data' } };
    const initial = await t.call('hv_spec', { spec: { project, environments: {
      staging: shared, production: { ...shared, domain: 'production.example.com', dns: { provider: 'cloudflare', zone: { id: 'zone-1', name: 'example.com', accountId: 'acc-1' } } },
    } } });
    expect(initial.ok).toBe(true);
    const patch = await t.call('hv_spec', { project, spec: { environments: { staging: { envVars: { MEDIA_DIR: null } } } } });
    expect(patch).toMatchObject({ ok: true, data: { revision: 2, environmentVariableCoverage: { complete: true } } });
    expect(patch.data).not.toHaveProperty('spec');
    expect(patch.data).not.toHaveProperty('backupPolicies');
    expect(patch.data.changed.environments).toEqual(['staging']);
    expect(JSON.stringify(patch.data.connections)).not.toContain('cloudflare');
    const read = await t.call('hv_spec', { project });
    expect(read.data.spec.environments.staging.envVars).not.toHaveProperty('MEDIA_DIR');
    expect(read.data.spec.environments.production.envVars.MEDIA_DIR).toBe('/data');
    const all = await t.call('hv_connections', { project, view: 'requirements' });
    expect(all.data.connections).toContainEqual(expect.objectContaining({ provider: 'cloudflare', environments: ['production'] }));
    const implicit = await t.call('hv_connections', { project, environment: 'staging' });
    expect(implicit).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('view="requirements"') } });
    const listed = await t.call('hv_connections', { project, view: 'requirements', environment: 'staging' });
    expect(listed.ok).toBe(true);
    expect(listed.data.connections).toEqual([expect.objectContaining({ provider: 'fixture-imperative', environments: ['staging'], status: 'missing' })]);
    expect(JSON.stringify(listed.data)).not.toMatch(/cloudflare|credentialExample|setupHelpUrls/);
    expect(listed.hint).toContain('action="describe"');
    await t.close();
  });

  it('accepts separate values, delegated slots, and explicit environment exceptions', async () => {
    const t = await makeClient();
    const result = await t.call('hv_spec', {
      spec: {
        project: 'coverage-complete-app',
        secrets: {
          RECAPTCHA_SECRET_KEY: {
            principal: 'github:dave',
            environments: ['staging', 'production'],
          },
        },
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            envVars: { RECAPTCHA_SITE_KEY: 'staging-site-id' },
            envVarExceptions: ['PRODUCTION_ONLY_FLAG'],
          },
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            envVars: {
              RECAPTCHA_SITE_KEY: 'production-site-id',
              PRODUCTION_ONLY_FLAG: 'enabled',
            },
          },
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.data.environmentVariableCoverage).toEqual({ complete: true, issues: [] });
    expect((await t.call('hv_spec', { project: 'coverage-complete-app' })).data.spec.secrets.RECAPTCHA_SECRET_KEY.environments).toEqual(['staging', 'production']);
    await t.close();
  });

  it('blocks adding a matching environment until existing runtime keys are covered', async () => {
    const t = await makeClient();
    const initial = await t.call('hv_spec', {
      spec: {
        project: 'coverage-expansion-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            envVars: { SITE_KEY: 'production-id' },
          },
        },
      },
    });
    expect(initial.ok).toBe(true);

    const expanded = await t.call('hv_spec', {
      project: 'coverage-expansion-app',
      spec: {
        environments: {
          staging: { hosting: { provider: 'fixture-imperative' }, services: { web: {} } },
        },
      },
    });

    expect(expanded).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(expanded.error.details).toContainEqual(expect.objectContaining({
      key: 'SITE_KEY', environment: 'staging',
    }));
    await t.close();
  });

  it('grandfathers pre-existing gaps without allowing new ones', async () => {
    const project = new ProjectRepository().create({ name: 'legacy-coverage-app' });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: { hosting: { provider: 'fixture-imperative' }, services: { web: {} } },
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: {} },
          envVars: { LEGACY_GAP: 'production-only' },
        },
      },
    }));
    const t = await makeClient();
    const unrelated = await t.call('hv_spec', {
      project: project.name,
      spec: { gitRemoteUrl: 'git@github.com:davejohnson/legacy-coverage-app.git' },
    });

    expect(unrelated.ok).toBe(true);
    expect(unrelated.data.environmentVariableCoverage.complete).toBe(false);
    expect(unrelated.warnings).toContainEqual(expect.stringContaining('pre-existing'));
    expect(JSON.stringify(unrelated.data.environmentVariableCoverage)).not.toContain('production-only');
    await t.close();
  });

  it.each(['fixture-imperative', 'fixture-hosting'])(
    'allows a staging-only service rename on %s without taking ownership of production configuration', async (provider) => {
      const t = await makeClient();
      const project = `rename-coverage-${provider}`;
      const production = { hosting: { provider }, services: { web: { workloadKind: 'web' } } };
      const initial = await t.call('hv_spec', { spec: {
        project,
        secrets: { APP_SIGNING_KEY: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'] } },
        environments: {
          production,
          staging: { hosting: { provider }, services: { preview: { workloadKind: 'web' } }, envVars: { CONTACT_EMAIL: 'owner@example.test' } },
        },
      } });
      expect(initial.ok).toBe(true);
      const beforeProduction = (await t.call('hv_spec', { project })).data.spec.environments.production;
      const renamed = await t.call('hv_spec', { project, spec: {
        environments: { staging: { services: { preview: null, web: { workloadKind: 'web' } } } },
      } });
      expect(renamed, JSON.stringify(renamed.error)).toMatchObject({ ok: true });
      const read = await t.call('hv_spec', { project });
      expect(read.data.spec.environments.production).toEqual(beforeProduction);
      expect(read.data.spec.secrets.APP_SIGNING_KEY.environments).toEqual(['staging']);
      expect(Object.keys(read.data.spec.environments.staging.services)).toEqual(['web']);
      expect(renamed.data.environmentVariableCoverage.issues).toHaveLength(2);
      expect(renamed.warnings).toContainEqual(expect.stringContaining('declaration'));
      // A new input is not grandfathered merely because a service was renamed.
      const newKey = await t.call('hv_spec', { project, spec: {
        environments: { staging: { envVars: { NEW_REQUIRED_INPUT: 'new-value' } } },
      } });
      expect(newKey).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      await t.close();
    }
  );

  it('does not treat adding a matching service as renaming an existing one', async () => {
    const t = await makeClient();
    const project = 'added-service-coverage';
    const initial = await t.call('hv_spec', { spec: { project, environments: {
      production: { hosting: { provider: 'fixture-imperative' }, services: { web: {} } },
      staging: { hosting: { provider: 'fixture-imperative' }, services: { preview: {} }, envVars: { CONTACT_EMAIL: 'owner@example.test' } },
    } } });
    expect(initial.ok).toBe(true);
    const added = await t.call('hv_spec', { project, spec: { environments: { staging: { services: { web: {} } } } } });
    expect(added).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    await t.close();
  });

  it('rejects unknown hosting providers with the available list', async () => {
    const t = await makeClient();
    const bad = await t.call('hv_spec', {
      spec: {
        project: 'bad-provider-app',
        environments: { staging: { hosting: { provider: 'definitely-not-real' }, services: {} } },
      },
    });
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('VALIDATION');
    expect(bad.hint).toContain('fixture-imperative');
    expect(new ProjectRepository().findByName('bad-provider-app')).toBeNull();
    await t.close();
  });

  it('rejects unsupported hosting workload kinds before creating project state', async () => {
    const t = await makeClient();
    const bad = await t.call('hv_spec', {
      spec: {
        project: 'unsupported-workload-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-web-hosting' },
            services: {
              processor: { workloadKind: 'worker', startCommand: 'npm run worker' },
            },
          },
        },
      },
    });

    expect(bad).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        details: {
          path: 'environments.staging.services.processor.workloadKind',
          workloadKind: 'worker',
        },
      },
    });
    expect(bad.error.message).toContain('fixture-web-hosting hosting does not support workload kind "worker"');
    expect(bad.hint).toContain('Supported workload kinds for fixture-web-hosting: web');
    expect(new ProjectRepository().findByName('unsupported-workload-app')).toBeNull();
    await t.close();
  });

  it('rejects application-managed queue constraints before project or provider mutation', async () => {
    const t = await makeClient();
    const adapterSpy = vi.spyOn(adapterFactory, 'getProviderAdapter');
    const missingDatabase = await t.call('hv_spec', {
      spec: {
        project: 'postgres-queue-database-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: { jobs: { workloadKind: 'worker' } },
            queues: { jobs: {} },
          },
        },
      },
    });
    expect(missingDatabase).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        details: {
          path: 'environments.staging.queues',
          capability: 'queue',
        },
      },
    });
    expect(missingDatabase.error.message).toContain('require a declared PostgreSQL database');
    expect(new ProjectRepository().findByName('postgres-queue-database-app')).toBeNull();

    const bad = await t.call('hv_spec', {
      spec: {
        project: 'postgres-queue-option-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            database: { provider: 'fixture-imperative' },
            services: { jobs: { workloadKind: 'worker' } },
            queues: { jobs: { ackDeadlineSeconds: 120 } },
          },
        },
      },
    });

    expect(bad).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        details: {
          path: 'environments.staging.queues.jobs.ackDeadlineSeconds',
          capability: 'queue',
        },
      },
    });
    expect(bad.error.message).toContain('do not support ackDeadlineSeconds');
    expect(bad.hint).toContain('provider-managed Pub/Sub queues');
    expect(new ProjectRepository().findByName('postgres-queue-option-app')).toBeNull();
    expect(adapterSpy).not.toHaveBeenCalled();
    await t.close();
  });

  it('requires confirmation before switching branch deploys to provider-native integrations', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'native-switch-app',
        gitRemoteUrl: 'git@github.com:davejohnson/native-switch-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });

    const bad = await t.call('hv_spec', {
      project: 'native-switch-app',
      spec: {
        environments: {
          production: {
            deploy: { strategy: 'branch', trigger: 'native', branch: 'main' },
          },
        },
      },
    });

    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('CONFIRM_REQUIRED');
    expect(bad.error.details).toContainEqual(expect.objectContaining({
      environment: 'production',
      provider: 'fixture-imperative',
    }));
    expect(bad.hint).toContain('Do not switch from trigger="ci" to trigger="native"');

    const get = await t.call('hv_spec', { project: 'native-switch-app' });
    expect(get.data.spec.environments.production.deploy.trigger).toBe('ci');
    await t.close();
  });

  it('allows provider-native branch deploys when explicitly confirmed', async () => {
    const t = await makeClient();
    const set = await t.call('hv_spec', {
      confirmNativeDeploy: true,
      spec: {
        project: 'native-confirmed-app',
        gitRemoteUrl: 'git@github.com:davejohnson/native-confirmed-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            deploy: { strategy: 'branch', trigger: 'native', branch: 'main' },
          },
        },
      },
    });

    expect(set.ok).toBe(true);
    expect((await t.call('hv_spec', { project: 'native-confirmed-app' })).data.spec.environments.production.deploy.trigger).toBe('native');
    expect(set.warnings).toContainEqual(expect.stringContaining('Fixture Hosting native deploys require the Fixture Hosting GitHub App'));
    await t.close();
  });

  it('checks the package key before a managed private image pull, including an older key covering both', async () => {
    const t = await makeClient();
    const scope = 'acme/private-image-app';
    const envPath = path.join(tempDir, '.env');
    writeFileSync(envPath, 'NODE_AUTH_TOKEN=fixture-combined-pat\n');
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true, login: 'acme-owner', scopes: ['repo', 'workflow', 'read:packages'],
    });
    const connect = (repo: string, both: boolean) => t.call('hv_connections', {
      provider: 'github', scope: repo, credentialsRef: `dotenv:${envPath}`,
      credentialsMap: { apiToken: 'NODE_AUTH_TOKEN', ...(both ? { packageReadToken: 'NODE_AUTH_TOKEN' } : {}) },
    });
    expect((await connect(scope, false)).ok).toBe(true);
    expect((await connect('another/repo', true)).ok).toBe(true);
    const environment = { hosting: { provider: 'fixture-imperative' }, services: { web: {} } };
    const project = 'private-image-app';
    const saved = await t.call('hv_spec', { spec: {
      project, gitRemoteUrl: `https://github.com/${scope}.git`,
      environments: {
        production: { ...environment, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } },
        staging: environment,
      },
    } });
    expect(saved.ok).toBe(true);
    const missing = saved.data.connections.missing.find((item: { provider: string }) => item.provider === 'github');
    expect(missing).toMatchObject({
      scope, environments: ['production'], missingCredentialKeys: ['packageReadToken'],
      guidance: expect.stringContaining('one pasted GitHub key (read:packages)'),
    });
    expect(JSON.stringify(missing)).not.toContain('fixture-combined-pat');
    expect((await connect(scope, true)).ok).toBe(true);
    const read = await t.call('hv_spec', { project });
    expect(read.data.connections.required).toContainEqual(expect.objectContaining({ provider: 'github', scope, status: 'verified' }));
    expect(read.data.connections.missing).not.toContainEqual(expect.objectContaining({ provider: 'github' }));
    await t.close();
  });

  it.each(['new', 'exact', 'unverified', 'unreadable', 'owner wildcard', 'wildcard with package access'])(
    'offers usable private image recovery when the connection is %s', async state => {
      const t = await makeClient();
      const previousCwd = process.cwd();
      const project = 'private-image-setup';
      const scope = `acme/${project}`;
      vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
      try {
        process.chdir(tempDir);
        execFileSync('git', ['init', '-q']);
        const gitRemoteUrl = `https://github.com/${scope}.git`;
        execFileSync('git', ['remote', 'add', 'origin', gitRemoteUrl]);
        vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
          success: true, login: 'acme-owner', id: 81, scopes: ['repo', 'workflow', 'read:packages'],
        });
        if (state !== 'new') {
          const repo = new ConnectionRepository();
          const connection = repo.create({
            provider: 'github', scope: state.includes('wildcard') ? 'acme/*' : scope,
            credentialsEncrypted: state === 'unreadable' ? 'unreadable-encrypted-record' : getSecretStore().encryptObject({
              apiToken: 'existing-primary', login: 'acme-owner',
              ...(state === 'wildcard with package access' ? { packageReadToken: 'existing-package' } : {}),
            }),
          });
          if (state !== 'unverified') repo.updateStatus(connection.id, 'verified');
        }
        const environment = { hosting: { provider: 'fixture-imperative' }, services: { web: {} } };
        const saved = await t.call('hv_spec', { spec: { project, gitRemoteUrl,
          github: { repository: scope, canonicalEnvironment: 'staging' },
          environments: { production: { ...environment, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } }, staging: environment },
        } });
        expect(saved.ok).toBe(true);
        const listed = await t.call('hv_connections', { project, view: 'requirements', environment: 'production' });
        const github = listed.data.connections.find((item: { provider: string }) => item.provider === 'github');
        const missing = saved.data.connections.missing.find((item: { provider: string }) => item.provider === 'github');
        const slots = (saved.data.localEnv?.addedKeys ?? []).filter((key: string) => key.startsWith('HYPERVIBE_GITHUB'));
        if (state === 'wildcard with package access') {
          expect(missing).toBeUndefined();
          expect(github.status).toBe('verified');
          expect(slots).toEqual([]);
          return;
        }
        if (state === 'unreadable') {
          expect(missing.status).toBe('unverified');
          expect(missing).not.toHaveProperty('missingCredentialKeys');
          expect(missing.guidance).toContain('Restore local credential access');
          expect(slots).toEqual([]);
          return;
        }
        if (state === 'unverified') {
          expect(missing.status).toBe('unverified');
          expect(missing).not.toHaveProperty('missingCredentialKeys');
          expect(slots).toEqual([]);
          expect(github.connectionAction).toEqual({ project, provider: 'github', action: 'verify', scope });
          expect((await t.call('hv_connections', github.connectionAction)).ok).toBe(true);
          const reread = await t.call('hv_spec', { project });
          expect(reread.data.connections.missing).toContainEqual(expect.objectContaining({ scope, missingCredentialKeys: ['packageReadToken'] }));
          return;
        }
        const needPrimary = state === 'new';
        // The key goes on the connection that holds GitHub access; the browser sign-in has no scope.
        const keyScope = state === 'exact' ? scope : state === 'owner wildcard' ? 'acme/*' : undefined;
        expect(missing.environments).toEqual(needPrimary ? ['production', 'staging'] : ['production']);
        expect(missing.missingCredentialKeys).toEqual(needPrimary ? ['apiToken', 'packageReadToken'] : ['packageReadToken']);
        // The key is pasted on the local page, so no file slot is written for it.
        expect(slots).toEqual([]);
        expect(missing.connectionAction).toEqual(github.connectionAction);
        let action = github.connectionAction;
        if (needPrimary) {
          const first = (await t.call('hv_connections', action)).data.connectionSetup;
          expect(first.credentialExample).toBe(`hv_connections project="${project}" provider="github" scope="${scope}" action="connect"`);
          expect(JSON.stringify(first)).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|github\.com\/settings\//);
          expect(missing.guidance).toContain('one pasted GitHub key (read:packages)');
          // The person signs in through the browser.
          new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null,
            credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'signed-in-access', login: 'acme-owner' }) }]);
          action = (await t.call('hv_spec', { project })).data.connections.missing.find((item: { provider: string }) => item.provider === 'github').connectionAction;
        }
        expect(action).toEqual({ project, provider: 'github', action: 'describe', role: 'packageReadToken', ...(keyScope ? { scope: keyScope } : {}) });
        const setup = (await t.call('hv_connections', action)).data.connectionSetup;
        expect(setup.roles.map((role: { credentialKey: string }) => role.credentialKey)).toEqual(['packageReadToken']);
        expect(new URL(setup.recommendedSetupUrl).searchParams.get('scopes')).toBe('read:packages');
        const example = setup.credentialExample;
        expect(example).toContain('action="connect" role="packageReadToken"');
        expect(example).not.toContain('credentialsRef');
        if (keyScope) expect(example).toContain(`scope="${keyScope}"`);
        else expect(example).not.toContain('scope=');
        // A key already kept in a private file still works through its reference.
        writeFileSync(path.join(tempDir, '.env'), 'HYPERVIBE_GITHUB_PACKAGES_TOKEN=packages-value\n');
        const credentialsRef = `dotenv:${path.join(tempDir, '.env')}#HYPERVIBE_GITHUB_PACKAGES_TOKEN`;
        expect((await t.call('hv_connections', { provider: 'github', project, ...(keyScope ? { scope: keyScope } : {}),
          credentialsRef, credentialsKey: 'packageReadToken' })).ok).toBe(true);
        const reread = await t.call('hv_spec', { project });
        expect(reread.data.connections.missing).not.toContainEqual(expect.objectContaining({ provider: 'github' }));
      } finally {
        await t.close();
        process.chdir(previousCwd);
        vi.unstubAllEnvs();
      }
    }
  );

  it('returns required connection setup immediately from the desired spec', async () => {
    const t = await makeClient();
    const set = await t.call('hv_spec', {
      spec: {
        project: 'connection-check-app',
        gitRemoteUrl: 'git@github.com:davejohnson/connection-check-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'connection-check-app.com',
            domainRegistration: { provider: 'cloudflare' },
            email: { enabled: true },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    expect(set.ok).toBe(true);
    expect(set.data.connections.missing.map((entry: { provider: string }) => entry.provider).sort()).toEqual([
      'cloudflare',
      'fixture-imperative',
      'github',
      'sendgrid',
    ]);
    const cloudflare = set.data.connections.missing.find((entry: { provider: string }) => entry.provider === 'cloudflare');
    const github = set.data.connections.missing.find((entry: { provider: string }) => entry.provider === 'github');
    expect(set.hint).toContain('action="describe"');
    for (const entry of [cloudflare, github]) {
      expect(entry).not.toHaveProperty('connectionSetup');
      const described = await t.call('hv_connections', { project: 'connection-check-app', provider: entry.provider, action: 'describe', scope: entry.scope });
      expectActionableConnectionSetup(described.data.connectionSetup, { provider: entry.provider, project: 'connection-check-app' });
    }
    expect(set.next).toEqual(['hv_connections', 'hv_plan']);
    await t.close();
  });

  it('defaults repository-only canonical GitHub Actions secret plans to repository', async () => {
    const t = await makeClient();
    const set = await t.call('hv_spec', {
      spec: {
        project: 'canonical-actions-secret-app',
        devops: {
          code: { provider: 'github', scope: 'davejohnson/canonical-actions-secret-app' },
          ci: { provider: 'github-actions' },
        },
        secrets: {
          CI_TOKEN: {
            principal: 'github:davejohnson',
            githubActions: { repository: true },
          },
        },
        environments: {},
      },
    });

    expect(set.ok).toBe(true);
    const plan = await t.call('hv_plan', { project: 'canonical-actions-secret-app' });
    expect(plan.ok).toBe(true);
    expect(plan.data.environment).toBe('repository');
    expect(plan.data.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'secret:github:repository:CI_TOKEN', type: 'update' }),
    ]));
    expect(plan.data.actionScopedBlocked).toContainEqual(expect.objectContaining({
      provider: 'github',
      actionIds: expect.arrayContaining(['secret:github:repository:CI_TOKEN', 'repo:github-infrastructure-pr']),
    }));
    await t.close();
  });

  it('does not treat a verified Cloudflare connection for another zone as domain-ready', async () => {
    const repo = new ConnectionRepository();
    const otherZone = repo.create({
      provider: 'cloudflare',
      scope: 'other.com',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'cf-token' }),
    });
    repo.updateStatus(otherZone.id, 'verified');

    const t = await makeClient();
    const set = await t.call('hv_spec', {
      spec: {
        project: 'wrong-zone-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'staging.apreskeys.com',
            dns: { provider: 'cloudflare', zone: { id: 'zone-1', name: 'apreskeys.com', accountId: 'acc-1' } },
          },
        },
      },
    });
    expect(set.ok).toBe(true);
    expect(set.data.connections.missing).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'missing',
      scope: 'apreskeys.com',
    }));
    await t.close();
  });

  it('hydrates a local project from repo-backed desired state and sees teammate spec edits', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-team-spec-')));
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    mkdirSync(path.join(repoDir, '.hypervibe'));
    const specPath = path.join(repoDir, '.hypervibe', 'spec.json');
    const repoSpec = {
      version: 1,
      project: 'team-shared-app',
      gitRemoteUrl: 'git@github.com:davejohnson/team-shared-app.git',
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { startCommand: 'npm start' } },
          envVars: { NODE_ENV: 'production' },
        },
      },
    };
    execFileSync('git', ['remote', 'add', 'origin', repoSpec.gitRemoteUrl], { cwd: repoDir });
    writeFileSync(specPath, `${JSON.stringify(repoSpec, null, 2)}\n`, 'utf8');
    writeFileSync(path.join(repoDir, '.hypervibe', 'bindings.json'), `${JSON.stringify({
      version: 1,
      project: 'team-shared-app',
      environments: {
        production: {
          platformBindings: {
            provider: 'fixture-imperative',
            projectId: 'rp-shared',
            environmentId: 're-production',
            apiToken: 'should-not-hydrate',
            connectionString: 'postgres://user:secret@example.com/db',
            services: { web: { serviceId: 'svc-web', deployToken: 'should-not-hydrate' } },
          },
        },
      },
    }, null, 2)}\n`, 'utf8');

    let t: Awaited<ReturnType<typeof makeClient>> | null = null;
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      t = await makeClient();

      const get = await t.call('hv_spec', {});
      expect(get.ok).toBe(true);
      expect(get.data.project.name).toBe('team-shared-app');
      expect(get.data.project.gitRemoteUrl).toBe('git@github.com:davejohnson/team-shared-app.git');
      expect(get.data.specSource).toEqual({ kind: 'repo', path: specPath });
      const project = new ProjectRepository().findByName('team-shared-app')!;
      expect(project).toBeTruthy();
      expect(new EnvironmentRepository().findByProjectAndName(project.id, 'production')!.platformBindings).toMatchObject({
        provider: 'fixture-imperative',
        projectId: 'rp-shared',
        environmentId: 're-production',
        services: { web: { serviceId: 'svc-web' } },
      });
      const hydratedBindings = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!.platformBindings as {
        apiToken?: string;
        connectionString?: string;
        services?: { web?: { deployToken?: string } };
      };
      expect(hydratedBindings.apiToken).toBeUndefined();
      expect(hydratedBindings.connectionString).toBeUndefined();
      expect(hydratedBindings.services?.web?.deployToken).toBeUndefined();

      const envRepo = new EnvironmentRepository();
      const hydratedEnvironment = envRepo.findByProjectAndName(project.id, 'production')!;
      envRepo.updatePlatformBindings(hydratedEnvironment.id, {
        ci: {
          deployBranch: {
            '.github/workflows/deploy-fixture-imperative-production.yml': {
              contentHash: 'workflow-hash',
              syncedEnvironmentSecrets: ['IMAGE_REGISTRY_TOKEN'],
              syncedEnvironmentSecretHashes: { IMAGE_REGISTRY_TOKEN: 'local-secret-hash' },
            },
          },
        },
        github: {
          pagesCertificateAttempt: { domain: 'team-shared-app.example.com' },
          openAIActionsSecretName: 'OPENAI_API_KEY',
          openAIActionsSecretHash: 'local-openai-secret-hash',
          openAIActionsSecretSyncedAt: '2026-08-20T00:00:00.000Z',
        },
      });
      await t.close();
      t = await makeClient();
      await t.call('hv_spec', {});
      expect(
        new EnvironmentRepository()
          .findByProjectAndName(project.id, 'production')!
          .platformBindings
      ).toMatchObject({
        ci: {
          deployBranch: {
            '.github/workflows/deploy-fixture-imperative-production.yml': {
              contentHash: 'workflow-hash',
              syncedEnvironmentSecrets: ['IMAGE_REGISTRY_TOKEN'],
              syncedEnvironmentSecretHashes: { IMAGE_REGISTRY_TOKEN: 'local-secret-hash' },
            },
          },
        },
        github: {
          pagesCertificateAttempt: { domain: 'team-shared-app.example.com' },
          openAIActionsSecretName: 'OPENAI_API_KEY',
          openAIActionsSecretHash: 'local-openai-secret-hash',
          openAIActionsSecretSyncedAt: '2026-08-20T00:00:00.000Z',
        },
      });

      writeFileSync(specPath, `${JSON.stringify({
        ...repoSpec,
        environments: {
          production: {
            ...repoSpec.environments.production,
            services: {
              ...repoSpec.environments.production.services,
              daily: { workloadKind: 'cron', startCommand: 'npm run cron', cronSchedule: '0 8 * * *' },
            },
          },
        },
      }, null, 2)}\n`, 'utf8');

      const updated = await t.call('hv_spec', {});
      expect(updated.ok).toBe(true);
      expect(updated.data.revision).toBe(2);
      expect(Object.keys(updated.data.spec.environments.production.services)).toEqual(['web', 'daily']);
      expect(updated.data.spec.environments.production.services.daily).toMatchObject({
        workloadKind: 'cron',
        cronSchedule: '0 8 * * *',
      });
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('hv_plan / hv_status / hv_apply', () => {
  function sha256(value: string) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  function storedPlanAction(planId: string, actionId: string): PlanAction | undefined {
    const plan = new RunRepository().findById(planId)?.plan as { actions?: PlanAction[] } | undefined;
    return plan?.actions?.find((action) => action.id === actionId);
  }

  function acceptManagedWorkflow(
    project: NonNullable<ReturnType<ProjectRepository['findByName']>>,
    environmentName: string,
    syncedEnvironmentSecretHashes: Record<string, string> = {}
  ) {
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const target = targets.find((candidate) => candidate.environmentName === environmentName)!;
    const migration = migrationFor(target);
    const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
    const files = workflowFiles(workflow);
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, environmentName)!;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: workflowFilesContentHash(files),
            inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target, migration }),
            managedPaths: files.map((file) => file.path),
            syncedEnvironmentSecrets: Object.keys(syncedEnvironmentSecretHashes),
            syncedEnvironmentSecretHashes,
          },
        },
      },
    });
    return { files, workflow };
  }

  function verifyConnection(provider: string, credentials: Record<string, unknown> = { apiToken: `${provider}-token` }) {
    const repo = new ConnectionRepository();
    const conn = repo.create({ provider, credentialsEncrypted: getSecretStore().encryptObject(credentials) });
    repo.updateStatus(conn.id, 'verified');
  }

  function verifyRailwayConnection() {
    verifyConnection('fixture-imperative');
  }

  function mockObserved(observed: ObservedState | null) {
    const normalizedObserved = observed
      ? {
        ...observed,
        services: observed.services.map((service) => ({
          ...service,
          sourceState: service.sourceState ?? (service.source ? 'connected' : 'disconnected'),
        })),
      }
      : null;
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue(
      normalizedObserved
        ? {
          success: true,
          adapter: ({
            name: 'fixture-imperative',
            capabilities: {
              supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
              supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
              supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
              supportsObserve: true,
            },
            connect: async () => {}, verify: async () => ({ success: true }),
            ensureProject: async () => ({ success: true, message: 'ok' }),
            ensureComponent: async () => { throw new Error('unused'); },
            deploy: async () => { throw new Error('unused'); },
            setEnvVars: async () => ({ success: true, message: 'ok' }),
            observe: async () => normalizedObserved,
          } as IProviderLifecycleAdapter),
        }
        : { success: false, error: 'no adapter' }
    );
  }

  function bindObservedRailwayWeb(
    project: NonNullable<ReturnType<ProjectRepository['findByName']>>,
    options: { url?: string } = {}
  ) {
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: {
          web: { serviceId: 'svc-1', ...(options.url ? { url: options.url } : {}) },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web',
        externalId: 'svc-1',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: [],
        envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });
  }

  function mockPendingGitHubPublication(_projectName: string, pullRequestNumber: number) {
    // GitHub has no applied deployment marker for this fixture yet.
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue(null);
    const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true,
      login: 'davejohnson',
      scopes: ['repo', 'workflow', 'read:packages'],
    });
    const {write: writeWorkflow} = mockManagedPublication(pullRequestNumber);
    const setSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();
    return { getFileContent, writeWorkflow, setSecret };
  }

  it('shows secret-safe repository changes and observation coverage in public status and plan', async () => {
    const t = await makeClient();
    const name = 'reviewable-repository';
    const setup = await t.call('hv_spec', {spec: {project: name, gitRemoteUrl: 'https://github.com/davejohnson/' + name,
      environments: {}, runtime: {kind: 'node', version: '22', installCommand: 'npm ci'},
      github: {actions: {tests: {kind: 'check', category: 'test', runtime: {kind: 'node'}, commands: ['npm test']}}}}});
    expect(setup.ok).toBe(true);
    verifyConnection('github', {apiToken: 'fixture', login: 'davejohnson'});
    const current = await t.call('hv_spec', { project: name });
    const files = compileManagedGitHubFiles(current.data.spec.github, current.data.spec.runtime, [], 'davejohnson/' + name);
    const workflow = files.find(f => f.path === '.github/workflows/hypervibe-tests.yml')!;
    let live: string | Error = workflow.content.replace('hv_spec;', 'hv_spec_set;');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === workflow.path) {
        if (live instanceof Error) throw live;
        return live;
      }
      return files.find(f => f.path === filePath)?.content ?? null;
    });
    for (const [value, expected] of [[live, 'generator header'], [workflow.content.replace('npm test', 'private-observed-command'), 'job steps'],
      [new Error('private-observed-command'), 'unknown']] as const) {
      live = value;
      for (const command of ['hv_status', 'hv_plan']) {
        const result = await t.call(command, {project: name});
        expect(result.ok).toBe(true);
        const actions = result.data.drift ?? result.data.actions;
        const summary = actions.find((a: any) => a.id === 'repo:github-infrastructure-pr').diff.find((field: any) => field.field === 'file:' + workflow.path);
        expect(JSON.stringify(summary)).toContain(expected);
        expect(JSON.stringify(result)).not.toContain('private-observed-command');
        if (command === 'hv_status') expect(result.data.coverage.repositoryFiles).toBe('included');
      }
    }
    await t.close();
  });

  it('rejects a stored unsupported workload spec before provider observation or planning', async () => {
    const project = new ProjectRepository().create({ name: 'stored-unsupported-workload-app' });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-web-hosting' },
          services: {
            scheduled: {
              workloadKind: 'cron',
              startCommand: 'npm run scheduled',
              cronSchedule: '0 * * * *',
            },
          },
        },
      },
    }));
    const adapterSpy = vi.spyOn(adapterFactory, 'getProviderAdapter');
    const t = await makeClient();

    const plan = await t.call('hv_plan', {
      project: project.name,
      env: 'staging',
    });

    expect(plan).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        details: {
          path: 'environments.staging.services.scheduled.workloadKind',
          workloadKind: 'cron',
        },
      },
    });
    expect(adapterSpy).not.toHaveBeenCalled();
    expect(new RunRepository().findByProjectId(project.id)).toEqual([]);
    await t.close();
  });

  it('refuses an unsafe tracked .env before persisting a plan', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-plan-env-safety-')));
    const projectName = path.basename(repoDir);
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
    process.chdir(repoDir);
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '1';
    const project = new ProjectRepository().create({ name: projectName });
    new SpecStore().replace(project, {
      version: 1,
      project: projectName,
      environments: {
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { startCommand: 'npm start' } },
        },
      },
    });
    writeFileSync(path.join(repoDir, '.env'), 'LOCAL_VALUE=test-only\n', 'utf8');
    execFileSync('git', ['add', '--force', '.env'], { cwd: repoDir });
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    let t: Awaited<ReturnType<typeof makeClient>> | undefined;

    try {
      t = await makeClient();
      const runsBefore = new RunRepository().findByProjectId(project.id);

      const plan = await t.call('hv_plan', { project: projectName, env: 'staging' });

      expect(plan).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL',
          message: expect.stringContaining('git already tracks .env'),
        },
      });
      expect(new RunRepository().findByProjectId(project.id)).toEqual(runsBefore);
    } finally {
      if (t) await t.close();
      process.chdir(oldCwd);
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('plans creates for a fresh environment and blocks without connections', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    mockObserved(null);

    const plan = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });
    expect(plan.ok).toBe(true);
    expect(plan.data.verified).toBe(false);
    expect(plan.data.summary.create).toBeGreaterThan(0);
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({ provider: 'fixture-imperative' }));
    expect(path.isAbsolute(plan.data.htmlPath)).toBe(true);
    const report = readFileSync(plan.data.htmlPath, 'utf8');
    expect(report).toContain(plan.data.planId);
    expect(report).toContain('Blockers');
    expect(new RunRepository().findById(plan.data.planId)?.plan).toMatchObject({
      reviewBlockers: expect.arrayContaining([plan.data.blocked[0].reason]),
    });
    expect(plan.hint).toContain('hv_connections');
    await t.close();
  });

  it('returns the saved plan ID when its final review cannot be written', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    mockObserved(null);
    vi.spyOn(RunRepository.prototype, 'updatePlanReview').mockImplementationOnce(() => { throw new Error('Storage is read-only'); });
    try {
      const result = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });
      expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL', details: { persisted: true, planId: expect.any(String) } }, next: ['hv_plan'] });
      expect(new RunRepository().findById(result.error.details.planId)?.type).toBe('plan');
    } finally { await t.close(); }
  });

  it('adopts an exact Railway domain on a bound service even when the legacy binding omitted its hostname', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'legacy-domain-adoption-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: {
              web: {
                startCommand: 'npm start',
                public: true,
              },
            },
            domain: 'staging.example.com',
            envVars: { NODE_ENV: 'staging' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare');
    const project = new ProjectRepository().findByName('legacy-domain-adoption-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: {
          web: {
            serviceId: 'svc-1',
          },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'web',
        externalId: 'svc-1',
        workloadKind: 'web',
        customDomains: ['staging.example.com'],
        customDomainStatus: {
          'staging.example.com': {
            providerDomainId: 'provider-domain-1',
            providerVerified: true,
            certificateStatus: 'CERTIFICATE_STATUS_TYPE_VALID',
            dnsConfigured: false,
          },
        },
        config: { startCommand: 'npm start', public: true },
        envVarKeys: ['NODE_ENV'],
        envVarHashes: { NODE_ENV: hashEnvValue('staging') },
        status: 'running',
      }],
      databases: [],
      completeness: {
        project: 'complete',
        environment: 'complete',
        services: 'complete',
        databases: 'complete',
      },
      partial: false,
      warnings: [],
    });

    const before = await t.call('hv_status', {
      project: project.name,
      env: 'staging',
    });
    expect(before.ok).toBe(true);
    expect(before.data.drift).toContainEqual(expect.objectContaining({
      id: 'domain:staging.example.com',
      type: 'update',
      metadata: expect.objectContaining({
        operation: 'customDomainAdopt',
        providerDomainId: 'provider-domain-1',
        projectId: 'rp-1',
        serviceName: 'web',
        serviceId: 'svc-1',
        environmentId: 're-1',
      }),
    }));

    const plan = await t.call('hv_plan', {
      project: project.name,
      env: 'staging',
    });
    const domainAction = storedPlanAction(
      plan.data.planId,
      'domain:staging.example.com'
    );
    expect(domainAction).toMatchObject({
      type: 'update',
      metadata: { operation: 'customDomainAdopt' },
    });

    const apply = await t.call('hv_apply', {
      project: project.name,
      planId: plan.data.planId,
    });
    expect(apply.ok).toBe(true);
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:staging.example.com',
      status: 'succeeded',
      data: expect.objectContaining({
        applied: 1,
        skipped: 0,
        providerMutations: 0,
        providerDomainId: 'provider-domain-1',
      }),
    }));
    expect(new EnvironmentRepository()
      .findByProjectAndName(project.id, 'staging')?.platformBindings)
      .toMatchObject({
        domainDns: {
          name: 'staging.example.com',
          proxied: true,
          providerDomainId: 'provider-domain-1',
          serviceName: 'web',
          serviceId: 'svc-1',
          environmentId: 're-1',
        },
      });

    const after = await t.call('hv_status', {
      project: project.name,
      env: 'staging',
    });
    expect(after.ok).toBe(true);
    expect(after.data.inSync).toBe(true);
    expect(after.data.drift).not.toContainEqual(expect.objectContaining({
      id: 'domain:staging.example.com',
    }));
    await t.close();
  });

  it('plans Cloudflare domain registration from desired state as a confirm-gated action', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-plan-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'apreskeys.com',
            domainRegistration: { provider: 'cloudflare', years: 1, autoRenew: false },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1', registrarApiToken: 'cfut_registrar' });
    mockObserved(null);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue(null);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([
      {
        name: 'apreskeys.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '10.00' },
      },
    ]);

    const plan = await t.call('hv_plan', { project: 'domain-plan-app', env: 'production' });
    expect(plan.ok).toBe(true);
    const register = plan.data.actions.find((action: { id: string }) => action.id === 'domain:apreskeys.com:register');
    expect(register).toMatchObject({
      type: 'create',
      resource: { kind: 'domain', name: 'apreskeys.com', provider: 'cloudflare' },
      requiresConfirm: true,
      billable: true,
    });
    expect(register.reason).toContain('account acct-1');
    expect(register.reason).toContain('1 year');
    expect(register.reason).toContain('auto-renew off');
    expect(register.metadata).toBeUndefined();
    expect(JSON.stringify(storedPlanAction(plan.data.planId, register.id)?.metadata)).toContain('10.00');
    const attach = plan.data.actions.find((action: { id: string }) => action.id === 'domain:apreskeys.com');
    expect(attach.dependsOn).toContain('domain:apreskeys.com:register');
    expect(plan.hint).toContain('confirmActions');
    await t.close();
  });

  it('does not use a different Registrar search result to authorize a domain purchase', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-exact-candidate-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'requested-example.com',
            domainRegistration: { provider: 'cloudflare', years: 1 },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1', registrarApiToken: 'cfut_registrar' });
    mockObserved(null);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue(null);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([
      {
        name: 'different-example.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '10.00' },
      },
    ]);

    const plan = await t.call('hv_plan', { project: 'domain-exact-candidate-app', env: 'production' });

    expect(plan.ok).toBe(true);
    expect(plan.data.actions).not.toContainEqual(expect.objectContaining({
      id: 'domain:requested-example.com:register',
    }));
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({ provider: 'cloudflare', reason: expect.stringContaining('availability') }));
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'did not return an availability result for requested-example.com'
    ));
    await t.close();
  });

  it('blocks Cloudflare domain registration early when only an account API token is connected', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-account-token-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'apreskeys.com',
            domainRegistration: { provider: 'cloudflare', years: 1 },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1' });
    mockObserved(null);

    const plan = await t.call('hv_plan', { project: 'domain-account-token-app', env: 'production' });

    expect(plan.ok).toBe(true);
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      reason: expect.stringContaining('CLOUDFLARE_REGISTRAR_API_TOKEN'),
      requiredCredentialKeys: ['apiToken', 'accountId', 'registrarApiToken'],
    }));
    const cloudflareSetup = plan.data.connectionSetup.find(
      (entry: { provider: string }) => entry.provider === 'cloudflare'
    );
    expect(cloudflareSetup.localEnvInputs.map((input: { envKey: string }) => input.envKey)).toEqual([
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_REGISTRAR_API_TOKEN',
    ]);
    expect(cloudflareSetup.credentialExample).toContain(
      'credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID","registrarApiToken":"CLOUDFLARE_REGISTRAR_API_TOKEN"}'
    );
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining('https://dash.cloudflare.com/profile/api-tokens'),
    }));
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining('permissionGroupKeys='),
    }));
    await t.close();
  });

  it('applies Cloudflare domain registration only when the plan action is explicitly confirmed', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-apply-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'apreskeys.com',
            domainRegistration: { provider: 'cloudflare', years: 1, autoRenew: true },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1', registrarApiToken: 'cfut_registrar' });
    const project = new ProjectRepository().findByName('domain-apply-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { web: { serviceId: 'svc-1' } },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'web', externalId: 'svc-1', workloadKind: 'web', customDomains: ['apreskeys.com'],
        config: { startCommand: 'npm start' },
        envVarKeys: [], envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue(null);
    const checkRegistrarDomains = vi.spyOn(
      cloudflarePlugin.CloudflareAdapter.prototype,
      'checkRegistrarDomains'
    ).mockResolvedValue([
      {
        name: 'apreskeys.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '10.00' },
      },
    ]);
    const create = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'createRegistrarRegistration').mockResolvedValue({
      completed: true,
      created_at: '2026-06-15T00:00:00.000Z',
      updated_at: '2026-06-15T00:00:01.000Z',
      links: { self: '/status', resource: '/domain' },
      state: 'succeeded',
    });

    const plan = await t.call('hv_plan', { project: 'domain-apply-app', env: 'production' });
    expect(plan.ok).toBe(true);
    const unconfirmed = await t.call('hv_apply', { project: 'domain-apply-app', planId: plan.data.planId });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:apreskeys.com:register',
      status: 'skipped_requires_confirm',
    }));
    expect(create).not.toHaveBeenCalled();

    const plan2 = await t.call('hv_plan', { project: 'domain-apply-app', env: 'production' });
    checkRegistrarDomains.mockResolvedValue([
      {
        name: 'apreskeys.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '11.00', renewal_cost: '10.00' },
      },
    ]);
    const staleTerms = await t.call('hv_apply', {
      project: 'domain-apply-app',
      planId: plan2.data.planId,
      confirmActions: ['domain:apreskeys.com:register'],
    });
    expect(staleTerms.ok).toBe(true);
    expect(staleTerms.data.applied).toBe(false);
    expect(staleTerms.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:apreskeys.com:register',
      status: 'blocked',
      message: expect.stringContaining('terms'),
    }));
    expect(create).not.toHaveBeenCalled();

    const plan3 = await t.call('hv_plan', { project: 'domain-apply-app', env: 'production' });
    const confirmed = await t.call('hv_apply', {
      project: 'domain-apply-app',
      planId: plan3.data.planId,
      confirmActions: ['domain:apreskeys.com:register'],
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:apreskeys.com:register',
      status: 'succeeded',
    }));
    expect(create).toHaveBeenCalledWith('acct-1', {
      domainName: 'apreskeys.com',
      autoRenew: true,
      privacyMode: 'redaction',
      years: 1,
    });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    expect(environment.platformBindings.domainRegistrations).toMatchObject({
      'apreskeys.com': { provider: 'cloudflare', accountId: 'acct-1', state: 'succeeded', completed: true },
    });
    await t.close();
  });

  it.each([false, true])('keeps a Cloudflare purchase pending without resubmitting (lost acknowledgement: %s)', async (lost) => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-pending-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'pending-example.com',
            domainRegistration: { provider: 'cloudflare', years: 1, autoRenew: true },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1', registrarApiToken: 'cfut_registrar' });
    const project = new ProjectRepository().findByName('domain-pending-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { web: { serviceId: 'svc-1' } },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'web', externalId: 'svc-1', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: [], envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([
      {
        name: 'pending-example.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '10.00' },
      },
    ]);
    const create = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'createRegistrarRegistration').mockResolvedValue({
      completed: false,
      created_at: '2026-06-15T00:00:00.000Z',
      updated_at: '2026-06-15T00:00:01.000Z',
      links: { self: '/status', resource: '/domain' },
      state: 'in_progress',
    });

    if (lost) create.mockRejectedValueOnce(new Error('Connection closed after submission'));
    const poll = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'getRegistrarRegistrationStatus').mockResolvedValue({
      completed: false, created_at: '2026-06-15T00:00:00Z', updated_at: '2026-06-15T00:01:00Z',
      links: { self: '/status?token=private-registrar-response' }, state: 'in_progress', context: { token: 'private-registrar-response' },
    });

    const plan = await t.call('hv_plan', { project: 'domain-pending-app', env: 'production' });
    expect(plan.ok).toBe(true);
    const attach = plan.data.actions.find((action: { id: string }) => action.id === 'domain:pending-example.com');
    expect(attach.dependsOn).toContain('domain:pending-example.com:register');

    vi.spyOn(EnvironmentRepository.prototype, 'syncRepoBindingsForId').mockImplementationOnce(() => { throw Error('private-export-detail'); });
    const beforeSend = await t.call('hv_apply', { project: 'domain-pending-app', planId: plan.data.planId,
      confirmActions: ['domain:pending-example.com:register'] });
    expect(JSON.stringify(beforeSend)).not.toContain('private-export-detail');
    expect(create).not.toHaveBeenCalled();
    const retryPlan = await t.call('hv_plan', { project: 'domain-pending-app', env: 'production' });
    expect(retryPlan.data.actions).toContainEqual(expect.objectContaining({ id: 'domain:pending-example.com:register', type: 'create', requiresConfirm: true }));
    const apply = await t.call('hv_apply', {
      project: 'domain-pending-app',
      planId: retryPlan.data.planId,
      confirmActions: ['domain:pending-example.com:register'],
    });

    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(false);
    expect(apply.data.error).toBeUndefined();
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:pending-example.com:register',
      status: 'pending',
      message: expect.stringContaining(lost ? 'unknown' : 'in_progress'),
    }));
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'domain:pending-example.com',
      status: 'aborted',
      message: expect.stringContaining('earlier pending result'),
    }));
    expect(apply.hint).toContain('pending provider workflows');
    expect(create).toHaveBeenCalledWith('acct-1', {
      domainName: 'pending-example.com',
      autoRenew: true,
      privacyMode: 'redaction',
      years: 1,
    });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    expect(environment.platformBindings.domainRegistrations).toMatchObject({
      'pending-example.com': {
        provider: 'cloudflare',
        accountId: 'acct-1',
        state: lost ? 'submitted' : 'in_progress',
        completed: false,
      },
    });
    const next = await t.call('hv_plan', { project: project.name, env: 'production' });
    const purchase = next.data.actions.find((action: { id: string }) => action.id === 'domain:pending-example.com:register');
    expect(purchase.type).toBe('update');
    await t.call('hv_apply', { project: project.name, planId: next.data.planId });
    expect(JSON.stringify(new EnvironmentRepository().findByProjectAndName(project.id, 'production')?.platformBindings)).not.toContain('private-registrar-response');
    expect(poll).toHaveBeenCalledWith('acct-1', 'pending-example.com');
    expect(create).toHaveBeenCalledTimes(1);
    const terminal = { completed: true, state: 'failed', links: { self: '/status' },
      created_at: '2026-06-15T00:00:00Z', updated_at: '2026-06-15T00:02:00Z' };
    poll.mockResolvedValueOnce(terminal);
    const statusPlan = await t.call('hv_plan', { project: project.name, env: 'production' });
    await t.call('hv_apply', { project: project.name, planId: statusPlan.data.planId });
    await t.call('hv_apply', { project: project.name, planId: retryPlan.data.planId, confirmActions: [purchase.id] });
    expect(create).toHaveBeenCalledTimes(1);
    const newPurchase = await t.call('hv_plan', { project: project.name, env: 'production' });
    const nextAction = newPurchase.data.actions.find((action: { id: string }) => action.id === purchase.id);
    expect(nextAction.type).toBe(lost ? 'update' : 'create');
    if (lost) {
      poll.mockResolvedValueOnce({ ...terminal, state: 'succeeded' });
      const active = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'hasActiveRegistrarRegistration').mockResolvedValue(true);
      const recovered = await t.call('hv_apply', { project: project.name, planId: newPurchase.data.planId });
      expect(active).toHaveBeenCalledWith('acct-1', 'pending-example.com');
      expect(recovered.data.receipts).toContainEqual(expect.objectContaining({ actionId: purchase.id, status: 'succeeded' }));
    } else {
      await t.call('hv_apply', { project: project.name, planId: newPurchase.data.planId, confirmActions: [purchase.id] });
    }
    expect(create).toHaveBeenCalledTimes(lost ? 1 : 2);
    await t.close();
  });

  it('does not treat an existing Cloudflare DNS zone as completed domain registration', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-zone-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'zone-example.com',
            domainRegistration: { provider: 'cloudflare', years: 1 },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('cloudflare', { apiToken: 'cfat_dns', accountId: 'acct-1', registrarApiToken: 'cfut_registrar' });
    mockObserved(null);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue({
      id: 'zone-1',
      name: 'zone-example.com',
      status: 'active',
      paused: false,
      type: 'full',
      name_servers: ['ns1.example.com', 'ns2.example.com'],
    });
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([
      {
        name: 'zone-example.com',
        registrable: true,
        tier: 'standard',
        pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '10.00' },
      },
    ]);

    const plan = await t.call('hv_plan', { project: 'domain-zone-app', env: 'production' });

    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: 'domain:zone-example.com:register',
      type: 'create',
      requiresConfirm: true,
    }));
    await t.close();
  });

  it('plans and applies iOS bundle ID, capabilities, and TestFlight actions end to end', async () => {
    const BUNDLE = 'com.example.app';
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ios-e2e-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            ios: {
              bundleId: BUNDLE,
              capabilities: ['PUSH_NOTIFICATIONS'],
              testflight: { groups: { Beta: { testers: ['a@example.com'] } } },
            },
          },
        },
      },
    });
    await registerAppStorePluginForTest();
    verifyRailwayConnection();
    verifyConnection('appstoreconnect', { keyId: 'K1', issuerId: 'I1', privateKey: 'pk' });
    const project = new ProjectRepository().findByName('ios-e2e-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-1' } },
      },
    });
    // Hosting is already converged so the only executable actions are ios:*.
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 'svc-1', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: [], envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    // ASC reads: bundle ID missing, app record exists, no groups/testers yet.
    const findBundleId = vi.spyOn(AppStoreConnectAdapter.prototype, 'findBundleIdByIdentifier').mockResolvedValue(null);
    const capabilities = vi.spyOn(AppStoreConnectAdapter.prototype, 'getBundleIdCapabilities').mockResolvedValue([]);
    const findApp = vi.spyOn(AppStoreConnectAdapter.prototype, 'findAppByBundleId')
      .mockResolvedValue({ id: 'app-1', bundleId: BUNDLE, name: 'Example' });
    const listGroups = vi.spyOn(AppStoreConnectAdapter.prototype, 'listBetaGroups').mockResolvedValue([]);
    const listTesters = vi.spyOn(AppStoreConnectAdapter.prototype, 'listBetaTesters').mockResolvedValue([]);
    // ASC writes used at apply time.
    const registerBundleId = vi.spyOn(AppStoreConnectAdapter.prototype, 'registerBundleId')
      .mockResolvedValue({ id: 'bid-1', identifier: BUNDLE, name: 'ios-e2e-app', platform: 'IOS' });
    const enableCapabilities = vi.spyOn(AppStoreConnectAdapter.prototype, 'enableCapabilities')
      .mockResolvedValue({ enabled: ['PUSH_NOTIFICATIONS'], alreadyEnabled: [], errors: [] });
    const getOrCreateGroup = vi.spyOn(AppStoreConnectAdapter.prototype, 'getOrCreateBetaGroup')
      .mockResolvedValue({ group: { id: 'grp-1', name: 'Beta', isInternal: false }, created: true });
    vi.spyOn(AppStoreConnectAdapter.prototype, 'findBetaGroupByName')
      .mockResolvedValue({ id: 'grp-1', name: 'Beta', isInternal: false });
    const getOrCreateTester = vi.spyOn(AppStoreConnectAdapter.prototype, 'getOrCreateBetaTester')
      .mockResolvedValue({ tester: { id: 'tester-1', email: 'a@example.com' }, created: true });

    const plan = await t.call('hv_plan', { project: 'ios-e2e-app', env: 'production' });
    expect(plan.ok).toBe(true);
    const ids = plan.data.actions.map((action: { id: string }) => action.id);
    expect(ids).toEqual(expect.arrayContaining([
      `ios:bundle-id:${BUNDLE}`,
      `ios:capabilities:${BUNDLE}`,
      'ios:group:Beta',
      'ios:testers:Beta',
    ]));
    expect(plan.data.actions.find((action: { id: string }) => action.id === `ios:bundle-id:${BUNDLE}`)).toMatchObject({
      type: 'create',
      resource: { kind: 'ios', name: BUNDLE, provider: 'appstoreconnect' },
    });
    // The app record already exists, so its action is a noop.
    expect(plan.data.actions.find((action: { id: string }) => action.id === `ios:app:${BUNDLE}`)).toBeUndefined();
    expect(storedPlanAction(plan.data.planId, `ios:app:${BUNDLE}`)).toMatchObject({ type: 'noop' });
    expect(plan.data.totalActionCount).toBe(plan.data.pendingActionCount + plan.data.noopActionCount);
    expect(plan.data.noopActionCount).toBeGreaterThan(0);

    const apply = await t.call('hv_apply', { project: 'ios-e2e-app', planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(true);
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: `ios:bundle-id:${BUNDLE}`, status: 'succeeded' }));
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: `ios:capabilities:${BUNDLE}`, status: 'succeeded' }));
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: `ios:app:${BUNDLE}`, status: 'skipped_noop' }));
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: 'ios:group:Beta', status: 'succeeded' }));
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: 'ios:testers:Beta', status: 'succeeded' }));
    expect(registerBundleId).toHaveBeenCalledWith(BUNDLE, 'ios-e2e-app', 'IOS');
    expect(enableCapabilities).toHaveBeenCalledWith('bid-1', ['PUSH_NOTIFICATIONS']);
    expect(getOrCreateGroup).toHaveBeenCalledWith(expect.objectContaining({ appId: 'app-1', name: 'Beta' }));
    expect(getOrCreateTester).toHaveBeenCalledWith(expect.objectContaining({ email: 'a@example.com', groupIds: ['grp-1'] }));

    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    expect(environment.platformBindings.ios).toMatchObject({
      bundleIdResourceId: 'bid-1',
      appId: 'app-1',
      testflight: { groups: { Beta: { groupId: 'grp-1' } } },
    });

    // Re-point the reads at the converged Apple-side state for hv_status.
    findBundleId.mockResolvedValue({ id: 'bid-1', identifier: BUNDLE, name: 'ios-e2e-app', platform: 'IOS' });
    capabilities.mockResolvedValue([{ id: 'cap-1', type: 'PUSH_NOTIFICATIONS' }]);
    findApp.mockResolvedValue({ id: 'app-1', bundleId: BUNDLE, name: 'Example' });
    listGroups.mockResolvedValue([{ id: 'grp-1', name: 'Beta', isInternal: false }]);
    listTesters.mockResolvedValue([{ id: 'tester-1', email: 'a@example.com' }]);

    const status = await t.call('hv_status', { project: 'ios-e2e-app', env: 'production' });
    expect(status.ok).toBe(true);
    expect(status.data.ios).toMatchObject({
      bundleId: BUNDLE,
      bundleIdRegistered: true,
      capabilitiesMissing: [],
      appRecord: 'found',
    });
    expect(status.data.ios.groups.inSync).toContain('Beta');
    expect(status.data.inSync).toBe(true);
    await t.close();
  });

  it('plans and applies GitHub Actions deploy workflow setup from deploy.trigger="ci"', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-plan-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-plan-app.git',
        github: {
          collaboration: {
            issues: { enabled: false, templates: false },
            pullRequests: { requirePr: true },
          },
        },
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-plan-app')!;
    bindObservedRailwayWeb(project);
    const { writeWorkflow, setSecret } = mockPendingGitHubPublication('ci-plan-app', 42);

    const plan = await t.call('hv_plan', { project: 'ci-plan-app', env: 'production' });
    expect(plan.ok).toBe(true);
    const ci = plan.data.actions.find((action: { id: string }) => action.id === 'ci:github-actions:production:deploy-branch');
    expect(ci).toMatchObject({
      type: 'create',
      resource: { kind: 'ci', name: 'deploy-branch:production', provider: 'github' },
    });
    expect(ci.metadata).toBeUndefined();
    expect(storedPlanAction(plan.data.planId, ci.id)?.metadata?.workflow).toMatchObject({
      path: '.github/workflows/deploy-fixture-imperative-production.yml',
    });

    const apply = await t.call('hv_apply', { project: 'ci-plan-app', planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(false);
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'ci:github-actions:production:deploy-branch',
      status: 'pending',
      data: expect.objectContaining({
        pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/davejohnson/ci-plan-app/pull/42',
      }),
    }));
    expect(writeWorkflow.mock.calls[0][4]).toContainEqual({
      path: '.github/workflows/deploy-fixture-imperative-production.yml', content: expect.stringContaining('Deploy Fixture Hosting (production)'),
    });
    expect(writeWorkflow).toHaveBeenCalledTimes(1);
    expect(setSecret).not.toHaveBeenCalled();
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    expect(environment.platformBindings.ci).toBeUndefined();
    expect(apply.hint).toMatch(/merge.*pull request.*hv_plan.*hv_apply/i);
    await t.close();
  });

  it.each(['repository', 'global'])('returns actionable package setup for a %s GitHub primary when plan/apply need a Railway image pull', async primary => {
    const unexpectedRequest = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request in the package setup fixture'));
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-missing-image-token-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-missing-image-token-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: { RELEASE_MARKER: 'current' },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const scope = 'davejohnson/ci-missing-image-token-app';
    const repo = new ConnectionRepository();
    const primaryConnection = repo.create({ provider: 'github', scope: primary === 'repository' ? scope : null,
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'gh-token', login: 'davejohnson' }) });
    repo.updateStatus(primaryConnection.id, 'verified');
    // Either saved connection already holds GitHub access; only the Railway image key is missing.
    const expectedKeys = ['packageReadToken'];
    const project = new ProjectRepository().findByName('ci-missing-image-token-app')!;
    bindObservedRailwayWeb(project);
    const { getFileContent, setSecret } = mockPendingGitHubPublication(
      'ci-missing-image-token-app',
      43
    );

    const publicationPlan = await t.call('hv_plan', { project: 'ci-missing-image-token-app', env: 'production' });
    expect(publicationPlan.ok).toBe(true);
    expect(publicationPlan.data.scope).toBe('managed-ci-publication');
    expect(publicationPlan.data.blocked).toEqual([]);
    expect(publicationPlan.data.actionScopedBlocked).toBeUndefined();
    const publicationCi = publicationPlan.data.actions.find(
      (action: { id: string }) => action.id === 'ci:github-actions:production:deploy-branch'
    );
    expect(publicationCi).toMatchObject({ type: 'create' });
    expect(storedPlanAction(publicationPlan.data.planId, publicationCi.id)?.metadata)
      .toMatchObject({ workflowPublicationRequired: true });

    const publicationApply = await t.call('hv_apply', {
      project: 'ci-missing-image-token-app',
      planId: publicationPlan.data.planId,
    });
    expect(publicationApply.ok).toBe(true);
    expect(publicationApply.data.applied).toBe(false);
    expect(publicationApply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: publicationCi.id,
      status: 'pending',
      data: expect.objectContaining({
        pullRequestNumber: 43,
        pullRequestUrl: 'https://github.com/davejohnson/ci-missing-image-token-app/pull/43',
      }),
    }));
    expect(setSecret).not.toHaveBeenCalled();

    const accepted = acceptManagedWorkflow(project, 'production', {
      FIXTURE_API_TOKEN: sha256('railway-token'),
    });
    const acceptedFiles = new Map(accepted.files.map((file) => [file.path, file.content]));
    getFileContent.mockImplementation(async (_owner, _repo, filePath) => acceptedFiles.get(filePath) ?? null);

    const syncPlan = await t.call('hv_plan', { project: 'ci-missing-image-token-app', env: 'production' });
    expect(syncPlan.ok).toBe(true);
    expect(syncPlan.data.scope).toBe('full');
    const ci = syncPlan.data.actions.find(
      (action: { id: string }) => action.id === 'ci:github-actions:production:deploy-branch'
    );
    expect(ci.metadata).toBeUndefined();
    expect(storedPlanAction(syncPlan.data.planId, ci.id)?.metadata).toMatchObject({
      missingProviderSecrets: ['IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'],
    });
    expect(storedPlanAction(syncPlan.data.planId, ci.id)?.metadata?.workflowPublicationRequired).toBeUndefined();
    const service = syncPlan.data.actions.find((action: { id: string }) => action.id === 'service:web');
    expect(service).toMatchObject({ type: 'update' });
    expect(storedPlanAction(syncPlan.data.planId, service.id)?.dependsOn).toContain(ci.id);
    expect(syncPlan.data.actionScopedBlocked).toContainEqual(expect.objectContaining({
      provider: 'github',
      scope, requiredCredentialKeys: expectedKeys,
    }));
    expect(syncPlan.warnings).toContainEqual(expect.stringContaining('action="connect" role="packageReadToken"'));
    expect(syncPlan.next).toEqual(['hv_connections', 'hv_plan']);
    const setup = expectActionableConnectionSetup(syncPlan.data.connectionSetup, {
      provider: 'github',
      project: 'ci-missing-image-token-app',
      ...(primary === 'repository' ? { scope } : {}),
    });
    expect(setup.roles.map((role: { credentialKey: string }) => role.credentialKey)).toEqual(expectedKeys);
    // The command names the connection that receives the key; a connection without a scope gets none.
    if (primary === 'global') expect(setup.credentialExample).not.toContain('scope=');
    expect(syncPlan.agentInstruction).toMatchObject({ action: 'ask_user' });
    expect(syncPlan.agentInstruction.message).toContain('exact clickable setup links');
    expect(syncPlan.agentInstruction.message).toContain('Never use browser automation');
    expect(syncPlan.agentInstruction.message).toContain('real local path');
    expect(syncPlan.agentInstruction.message).not.toContain('ask the user for an exported token');

    const apply = await t.call('hv_apply', { project: 'ci-missing-image-token-app', planId: syncPlan.data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error.code).toBe('MISSING_CONNECTION');
    expect(apply.error.details.blocked).toContainEqual(expect.objectContaining({
      provider: 'github',
      scope, requiredCredentialKeys: expectedKeys,
    }));
    expectActionableConnectionSetup(apply.error.details.connectionSetup, {
      provider: 'github',
      project: 'ci-missing-image-token-app',
      ...(primary === 'repository' ? { scope } : {}),
    });
    expect(apply.hint).not.toMatch(/combined|classic PAT|HYPERVIBE_GITHUB_TOKEN/);
    expect(apply.hint).toContain('one pasted GitHub key (read:packages)');
    expect(apply.hint).toContain('connectionSetup');
    expect(apply.next).toEqual(['hv_connections', 'hv_plan', 'hv_apply']);
    expect(setSecret).not.toHaveBeenCalledWith('davejohnson', 'ci-missing-image-token-app', 'FIXTURE_API_TOKEN', 'railway-token');
    expect(setSecret).not.toHaveBeenCalledWith('davejohnson', 'ci-missing-image-token-app', 'IMAGE_REGISTRY_TOKEN', expect.any(String));
    expect(repo.findById(primaryConnection.id)?.status).toBe('verified');
    expect(unexpectedRequest).not.toHaveBeenCalled();
    await t.close();
  });

  it('does not turn a reviewed workflow-publication action into secret sync after the files become accepted', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-publication-authority-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-publication-authority-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('github', {
      apiToken: 'gh-token',
      login: 'davejohnson',
      packageReadToken: 'gh-package-token',
    });
    const project = new ProjectRepository().findByName('ci-publication-authority-app')!;
    bindObservedRailwayWeb(project);
    const { getFileContent, writeWorkflow, setSecret } = mockPendingGitHubPublication(
      project.name,
      45
    );

    const plan = await t.call('hv_plan', { project: project.name, env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('managed-ci-publication');
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const target = targets.find((candidate) => candidate.environmentName === 'production')!;
    const migration = migrationFor(target);
    const acceptedFiles = workflowFiles(buildBranchDeployWorkflow('fixture-imperative', target, migration));
    const acceptedByPath = new Map(acceptedFiles.map((file) => [file.path, file.content]));
    getFileContent.mockImplementation(async (_owner, _repo, filePath) => acceptedByPath.get(filePath) ?? null);

    const apply = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(false);
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'ci:github-actions:production:deploy-branch',
      status: 'blocked',
      message: 'GitHub Actions workflow publication is no longer pending',
    }));
    expect(writeWorkflow).not.toHaveBeenCalled();
    expect(setSecret).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks apply before independent actions when a full plan is missing Cloudflare for domain convergence', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-domain-soft-block-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-domain-soft-block-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'apreskeys.com',
            dns: { provider: 'cloudflare', zone: { id: 'zone-1', name: 'apreskeys.com', accountId: 'acc-1' } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-domain-soft-block-app')!;
    bindObservedRailwayWeb(project, { url: 'https://web-production.up.railway.app' });
    const { getFileContent, setSecret } = mockPendingGitHubPublication(
      'ci-domain-soft-block-app',
      44
    );

    const publicationPlan = await t.call('hv_plan', { project: 'ci-domain-soft-block-app', env: 'production' });
    expect(publicationPlan.ok).toBe(true);
    expect(publicationPlan.data.scope).toBe('managed-ci-publication');
    expect(publicationPlan.data.blocked).toEqual([]);
    expect(publicationPlan.data.actionScopedBlocked).toBeUndefined();

    const publicationApply = await t.call('hv_apply', {
      project: 'ci-domain-soft-block-app',
      planId: publicationPlan.data.planId,
    });
    expect(publicationApply.ok).toBe(true);
    expect(publicationApply.data.applied).toBe(false);
    expect(publicationApply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'ci:github-actions:production:deploy-branch',
      status: 'pending',
      data: expect.objectContaining({
        pullRequestNumber: 44,
        pullRequestUrl: 'https://github.com/davejohnson/ci-domain-soft-block-app/pull/44',
      }),
    }));
    expect(setSecret).not.toHaveBeenCalled();

    const accepted = acceptManagedWorkflow(project, 'production', {
      FIXTURE_API_TOKEN: sha256('fixture-imperative-token'),
      IMAGE_REGISTRY_USERNAME: sha256('davejohnson'),
      IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
    });
    const acceptedFiles = new Map(accepted.files.map((file) => [file.path, file.content]));
    getFileContent.mockImplementation(async (_owner, _repo, filePath) => acceptedFiles.get(filePath) ?? null);

    const plan = await t.call('hv_plan', { project: 'ci-domain-soft-block-app', env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('full');
    expect(plan.data.blocked).toContainEqual(expect.objectContaining({ provider: 'cloudflare' }));
    expect(plan.data.actionScopedBlocked).toBeUndefined();
    expect(plan.next).toEqual(['hv_connections', 'hv_plan']);
    expect(plan.hint).toContain('Do not run hv_apply until these connections verify');

    const apply = await t.call('hv_apply', { project: 'ci-domain-soft-block-app', planId: plan.data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error.code).toBe('MISSING_CONNECTION');
    expect(apply.error.details.blocked).toContainEqual(expect.objectContaining({ provider: 'cloudflare' }));
    expectActionableConnectionSetup(apply.error.details.connectionSetup, {
      provider: 'cloudflare',
      project: 'ci-domain-soft-block-app',
      scope: 'apreskeys.com',
    });
    expect(apply.hint).toContain('connectionSetup');
    expect(setSecret).not.toHaveBeenCalled();
    await t.close();
  });

  it('reports drift via hv_status against observed state', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();
    const { ProjectRepository } = await import('../../adapters/db/repositories/project.repository.js');
    const project = new ProjectRepository().findByName('core-spec-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', projectId: 'rp-1', services: { web: { serviceId: 's-1' } } },
    });
    mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(),
      projectExists: true, projectId: 'rp-1',
      services: [{
        name: 'web', externalId: 's-1', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'node legacy.js' },
        envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('staging') },
        status: 'running',
      }],
      databases: [], partial: false, warnings: [],
    });

    // Status also lists the versions the app records, across all its environments.
    new SpecStore().merge(project, { environments: { cloud: { hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql', version: 18 }, cache: { provider: 'memorystore' } } } });
    const status = await t.call('hv_status', { project: 'core-spec-app', env: 'staging' });
    expect(status.ok).toBe(true);
    expect(status.data.recordedVersions).toEqual({ PostgreSQL: { cloud: 18 }, Redis: { cloud: null } });
    expect(status.data.verified).toBe(true);
    expect(status.data.inSync).toBe(false);
    const drift = status.data.drift.find((a: { id: string }) => a.id === 'service:web');
    expect(drift.type).toBe('update');
    await t.close();
  });

  it('reports binding-only drift when a local managed-secret binding has a failed receipt', async () => {
    const t = await makeClient();
    const project = new ProjectRepository().create({
      name: 'failed-secret-binding-status-app',
      defaultPlatform: 'fixture-imperative',
    });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      secrets: {
        SESSION_SECRET: {
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          generation: 1,
          environments: ['production'],
        },
      },
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { startCommand: 'npm start' } },
        },
      },
    });
    new SpecStore().replace(project, spec);
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { web: { serviceId: 's-1' } },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web', startCommand: 'npm start' },
      envVarSpec: {},
    });
    const runs = new RunRepository();
    const plan = runs.create({
      projectId: project.id,
      environmentId: environment.id,
      type: 'plan',
      plan: {},
    });
    const reservation = runs.reserveApply({
      projectId: project.id,
      environmentId: environment.id,
      planRunId: plan.id,
      environmentName: environment.name,
      specRevision: 1,
    });
    if (!reservation.reserved) throw new Error('Expected a local apply reservation');
    runs.addReceipt(reservation.run.id, {
      step: 'secret:SESSION_SECRET',
      status: 'failure',
      error: 'repository export failed',
      timestamp: new Date().toISOString(),
    });
    runs.updateStatus(reservation.run.id, 'failed', 'repository export failed');
    const generatedValue = deriveHypervibeSecretValues(spec, 'production').SESSION_SECRET;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      delegatedEnvBindings: [{
        name: 'SESSION_SECRET',
        principal: 'hypervibe',
        valueHash: hashEnvValue(generatedValue),
        source: 'hypervibe-generated',
        generator: 'random-base64url-32-v1',
        generation: 1,
        syncedAt: new Date().toISOString(),
        applyRunId: reservation.run.id,
        actionId: 'secret:SESSION_SECRET',
      }],
    });
    verifyRailwayConnection();
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'web',
        externalId: 's-1',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: ['SESSION_SECRET'],
        envVarHashes: { SESSION_SECRET: hashEnvValue(generatedValue) },
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', { project: project.name, env: 'production' });

    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(false);
    expect(status.data.drift).toContainEqual(expect.objectContaining({
      id: 'secret:SESSION_SECRET',
      type: 'update',
      metadata: expect.objectContaining({ bindingOnly: true }),
    }));
    await t.close();
  });

  async function nativeRailwayFixture(switches: Record<string, boolean | null>, desired?: boolean, hideBranch = false) {
    const t = await makeClient();
    const name = 'native-push-status';
    const repo = 'davejohnson/' + name;
    const names = Object.keys(switches);
    const setup = await t.call('hv_spec', {
      confirmNativeDeploy: true,
      spec: {
        project: name, gitRemoteUrl: 'https://github.com/' + repo,
        environments: { production: {
          hosting: { provider: 'fixture-imperative' }, services: Object.fromEntries(names.map(key => [key, { startCommand: 'npm start' }])),
          envVars: {}, deploy: { strategy: 'branch', trigger: 'native', branch: 'main', autoDeploy: desired },
        } },
      },
    });
    expect(setup.ok).toBe(true);
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName(name)!;
    new EnvironmentRepository().create({
      projectId: project.id, name: 'production', platformBindings: {
        provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 'rail-env-1',
        services: Object.fromEntries(names.map(key => [key, { serviceId: 'svc-' + key }])),
      },
    });
    const observe = (values: Record<string, boolean | null>) => mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(), projectExists: true,
      projectId: 'rp-1', environmentId: 'rail-env-1', partial: false, warnings: [], databases: [],
      services: Object.entries(values).map(([key, enabled]) => ({
        name: key, externalId: 'svc-' + key, workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' }, source: hideBranch ? { repo } : { repo, branch: 'main' }, sourceState: 'connected',
        ...(enabled !== null ? { autoDeployEnabled: enabled } : {}),
        envVarKeys: [], envVarHashes: {}, status: 'running',
      })),
    });

    observe(switches);
    return { t, name, repo, observe };
  }

  it.each<{ switches: Record<string, boolean | null>; reported: boolean | null }>([
    { switches: { web: true }, reported: true },
    { switches: { web: false }, reported: false },
    { switches: { web: null }, reported: null },
    { switches: { web: false, worker: true }, reported: true },
    { switches: { web: false, worker: null }, reported: null },
  ])('reports Railway push-to-deploy from the live switches $switches', async ({ switches, reported }) => {
    const { t, name, repo } = await nativeRailwayFixture(switches, false);
    const status = await t.call('hv_status', { project: name, env: 'production' });
    expect(status.ok).toBe(true);
    expect(status.data.deploySource.observed.web).toBe(repo + '@main');
    expect(status.data.deploySource.pushToDeploy).toBe(reported);
    expect(status.data.deploySource.autoDeployByService).toEqual(switches);
    await t.close();
  });

  it('previews only a pause on the published native configuration before a manual policy can merge', async () => {
    const { t, name } = await nativeRailwayFixture({ web: true });
    const input = { project: name, env: 'production', scope: 'pause-autodeploy' };
    const plan = await t.call('hv_plan', input);
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('pause-autodeploy');
    expect(plan.data.actions).toHaveLength(1);
    const action = storedPlanAction(plan.data.planId, plan.data.actions[0].id);
    expect(action).toMatchObject({ type: 'update', verified: true, resource: { kind: 'service', name: 'web' },
      metadata: { operation: 'providerNativeAutoDeploySet', enabled: false } });
    const withRuntimeInput = await t.call('hv_plan', { ...input, envVars: { SHOULD_STAY_UNTOUCHED: 'yes' } });
    expect(withRuntimeInput.ok).toBe(false);
    expect(withRuntimeInput.error.message).toMatch(/only project|does not accept|takes only/i);
    await t.close();
  });

  it('reports a connected native source as drift for manual deployment ownership', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'manual-source-status-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: {},
            deploy: { strategy: 'manual' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('manual-source-status-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-production',
        services: {
          web: {
            serviceId: 'svc-web',
            source: { repo: 'dave/billforge', branch: 'main' },
          },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-production',
      services: [{
        name: 'web',
        externalId: 'svc-web',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        source: { repo: 'dave/billforge', branch: 'main' },
        sourceState: 'connected',
        envVarKeys: [],
        envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', {
      project: project.name,
      env: 'production',
    });

    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(false);
    expect(status.data.drift).toContainEqual(expect.objectContaining({
      id: 'service:web:deploy-source',
      metadata: expect.objectContaining({
        operation: 'providerNativeDeploySourceDisconnect',
        desiredDeployMode: 'manual',
      }),
    }));
    await t.close();
  });

  it('does not report in sync when a declared managed database alias is missing', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'database-alias-status-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: {
              'events-worker': {
                workloadKind: 'worker',
                startCommand: 'npm run events:worker',
                public: false,
                databaseEnvAliases: {
                  POSTGRES_DB_URL: 'DATABASE_URL',
                },
              },
            },
            database: { provider: 'fixture-imperative', engine: 'postgres' },
            envVars: { NODE_ENV: 'staging' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('database-alias-status-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { 'events-worker': { serviceId: 'svc-worker' } },
      },
    });
    new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: 'db-1',
      bindings: {
        provider: 'fixture-imperative',
        pluginName: 'postgres-db',
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'events-worker',
        externalId: 'svc-worker',
        workloadKind: 'web',
        customDomains: [],
        config: {
          startCommand: 'npm run events:worker',
          public: false,
        },
        envVarKeys: ['NODE_ENV', 'DATABASE_URL', 'DIRECT_URL'],
        envVarHashes: {
          NODE_ENV: hashEnvValue('staging'),
          DATABASE_URL: hashEnvValue('postgresql://resolved-internal'),
          DIRECT_URL: hashEnvValue('postgresql://resolved-private'),
        },
        status: 'running',
      }],
      databases: [{
        provider: 'fixture-imperative',
        engine: 'postgres',
        externalId: 'db-1',
        status: 'running',
      }],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', {
      project: project.name,
      env: 'staging',
    });

    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(false);
    expect(status.data.runtimeHealth.status).toBe('unverified');
    expect(status.data.managedDatabase.services['events-worker'].aliases)
      .toEqual({ POSTGRES_DB_URL: 'DATABASE_URL' });
    expect(status.data.drift.find((action: { id: string }) => action.id === 'service:events-worker')?.diff)
      .toContainEqual({ field: 'env:POSTGRES_DB_URL' });
    await t.close();
  });

  it('exposes sanitized observed service endpoints via hv_status', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();
    const { ProjectRepository } = await import('../../adapters/db/repositories/project.repository.js');
    const project = new ProjectRepository().findByName('core-spec-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', projectId: 'rp-1', services: { web: { serviceId: 's-1' } } },
    });
    const observedAt = new Date().toISOString();
    mockObserved({
      provider: 'fixture-imperative', observedAt,
      projectExists: true, projectId: 'rp-1',
      services: [{
        name: 'web', externalId: 's-1', workloadKind: 'web',
        url: 'https://web-staging-1234.up.railway.app/private/sentinel-path?token=sentinel-query#sentinel-fragment',
        customDomains: ['App.Example.com', 'app.example.com', 'not a domain', 'ftp://weird'],
        config: { startCommand: 'npm start' },
        envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('staging') },
        status: 'running',
      }, {
        name: 'worker', externalId: 's-2', workloadKind: 'worker',
        url: 'https://sentinel-user:sentinel-password@worker.example.com',
        customDomains: ['a'.repeat(64) + '.example.com'],
        config: { startCommand: 'npm run worker' },
        envVarKeys: [], envVarHashes: {},
        status: 'failed',
      }],
      databases: [], partial: false, warnings: [],
    });

    const status = await t.call('hv_status', { project: 'core-spec-app', env: 'staging' });
    expect(status.ok).toBe(true);
    expect(status.data.observedAt).toBe(observedAt);
    expect(status.data.services).toEqual([{
      name: 'web',
      status: 'running',
      url: 'https://web-staging-1234.up.railway.app',
      customDomains: ['app.example.com'],
    }, {
      name: 'worker',
      status: 'failed',
    }]);
    expect(JSON.stringify(status.data.services)).not.toContain('sentinel');
    await t.close();
  });

  it('uses provider metadata in hv_status so Railway web and worker kinds do not drift permanently', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'railway-worker-status-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { worker: { workloadKind: 'worker', startCommand: 'npm start' } },
            envVars: { NODE_ENV: 'production' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const { ProjectRepository } = await import('../../adapters/db/repositories/project.repository.js');
    const project = new ProjectRepository().findByName('railway-worker-status-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { worker: { serviceId: 's-worker' } },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'worker',
        externalId: 's-worker',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: ['NODE_ENV'],
        envVarHashes: { NODE_ENV: hashEnvValue('production') },
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', { project: 'railway-worker-status-app', env: 'production' });

    expect(status.ok).toBe(true);
    expect(status.data.drift.find((a: { id: string }) => a.id === 'service:worker')).toBeUndefined();
    expect(status.data.inSync).toBe(true);
    await t.close();
  });

  it('reports webhook readiness through both shared plan and status commands', async () => {
    const t = await makeClient();
    try {
      const saved = await t.call('hv_spec', { spec: { project: 'webhook-readiness-app', environments: { production: {
        hosting: { provider: 'fixture-imperative' }, services: { web: {} },
        envVars: { STRIPE_WEBHOOK_URL: 'http://example.com/private-hook', STRIPE_WEBHOOK_SECRET: 'private-signer' },
      } } } });
      expect(saved.ok).toBe(true);
      verifyRailwayConnection();
      const project = new ProjectRepository().findByName('webhook-readiness-app')!;
      new EnvironmentRepository().create({ projectId: project.id, name: 'production', platformBindings: {
        provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 're-1', services: { web: { serviceId: 's-1' } },
      } });
      mockObserved({ provider: 'fixture-imperative', observedAt: new Date().toISOString(), projectExists: true, projectId: 'rp-1', environmentId: 're-1',
        services: [{ name: 'web', externalId: 's-1', workloadKind: 'web', customDomains: [], config: {}, envVarKeys: [], envVarHashes: {}, status: 'running' }],
        databases: [], partial: false, warnings: [],
      });
      for (const command of ['hv_plan', 'hv_status']) {
        const result = await t.call(command, { project: project.name, env: 'production' });
        expect(result.ok).toBe(true);
        expect(result.data.webhookReadiness).toMatchObject({ status: 'needs_attention', applicationVerification: 'not_verified' });
        const report = JSON.stringify(result.data.webhookReadiness);
        expect(report).not.toContain('private-hook');
        expect(report).not.toContain('private-signer');
      }
    } finally { await t.close(); }
  });

  it('tells agents to connect Cloudflare before planning domain DNS drift', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'domain-status-missing-connection-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'hlspropertycare.com',
            dns: { provider: 'cloudflare', zone: { id: 'zone-1', name: 'hlspropertycare.com', accountId: 'acc-1' } },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('domain-status-missing-connection-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-1', url: 'https://web-production.up.railway.app' } },
      },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web',
        externalId: 'svc-1',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: [],
        envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', { project: 'domain-status-missing-connection-app', env: 'production' });
    expect(status.ok).toBe(true);
    expect(status.data.domainSecurity).toMatchObject({
      status: 'unknown', dnssec: 'unknown', caa: { status: 'unknown' },
    });
    expect(status.data.blocked).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'hlspropertycare.com',
    }));
    expect(status.data.drift).toContainEqual(expect.objectContaining({
      id: 'domain:hlspropertycare.com',
      type: 'update',
    }));
    expectActionableConnectionSetup(status.data.connectionSetup, {
      provider: 'cloudflare',
      project: 'domain-status-missing-connection-app',
      scope: 'hlspropertycare.com',
    });
    expect(status.hint).toContain('connectionSetup');
    expect(status.next).toEqual(['hv_connections']);
    await t.close();
  });

  it('reports declared queues as drift when the provider cannot converge them', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'queue-status-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            database: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' }, jobs: { workloadKind: 'worker' } },
            queues: { 'email-jobs': {} },
            envVars: { NODE_ENV: 'staging' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('queue-status-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', projectId: 'rp-1', services: { web: { serviceId: 's-1' } } },
    });
    mockObserved({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      services: [{
        name: 'web',
        externalId: 's-1',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        envVarKeys: ['NODE_ENV'],
        envVarHashes: { NODE_ENV: hashEnvValue('staging') },
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    });

    const status = await t.call('hv_status', { project: 'queue-status-app', env: 'staging' });
    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(false);
    expect(status.data.drift).toContainEqual(expect.objectContaining({
      id: 'queue:email-jobs',
      type: 'update',
      verified: false,
      metadata: expect.objectContaining({
        unsupported: true,
        blockedReason: 'queue_observation_unavailable',
      }),
    }));
    expect(status.warnings).toContainEqual(expect.stringContaining('does not support queues'));
    await t.close();
  });

  it('reports restart_required when a synced CI service still runs its pre-configuration deployment', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-status-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-status-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: {},
            email: { enabled: false },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyConnection('fixture-imperative', { apiToken: 'fixture-imperative-token' });
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const { ProjectRepository } = await import('../../adapters/db/repositories/project.repository.js');
    const project = new ProjectRepository().findByName('ci-status-app')!;
    const envRepo = new EnvironmentRepository();
    envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-web' } },
      },
    });
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const target = targets.find((candidate) => candidate.environmentName === 'production')!;
    const migration = migrationFor(target);
    const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
    const environment = envRepo.findByProjectAndName(project.id, 'production')!;
    envRepo.updatePlatformBindings(environment.id, {
      ...(environment.platformBindings as Record<string, unknown>),
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: sha256(workflow.content),
            inputHash: githubActionsWorkflowInputHash({
              provider: 'fixture-imperative',
              target,
              migration,
            }),
            syncedEnvironmentSecrets: ['FIXTURE_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'],
            syncedEnvironmentSecretHashes: {
              FIXTURE_API_TOKEN: sha256('fixture-imperative-token'),
              IMAGE_REGISTRY_USERNAME: sha256('davejohnson'),
              IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
            },
          },
        },
      },
      runtimeRollouts: [{
        service: 'web',
        provider: 'fixture-imperative',
        serviceExternalId: 'svc-web',
        baselineDeployment: { state: 'present', id: 'deployment-before-config' },
        requiredAt: '2026-08-20T20:25:00.000Z',
        applyRunId: 'apply-secret-sync',
        actionIds: ['secret:ANTHROPIC_API_KEY'],
      }],
    });
    mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(),
      projectExists: true, projectId: 'rp-1', environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 'svc-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start', public: false },
        envVarKeys: [], envVarHashes: {},
        status: 'running',
        maintenance: {
          state: 'running',
          deploymentId: 'deployment-before-config',
          deploymentStatus: 'SUCCESS',
        },
      }],
      databases: [], partial: false, warnings: [],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: environmentDeploymentContractHash(new SpecStore().get(project)!.spec, 'production'),
    });

    const status = await t.call('hv_status', { project: 'ci-status-app', env: 'production' });

    expect(status.ok).toBe(true);
    expect(status.data.deploySource.pushToDeploy).toBe(false);
    expect(status.data.deploySource.ci).toMatchObject({
      provider: 'github-actions',
      setup: 'in-sync',
      workflow: {
        path: '.github/workflows/deploy-fixture-imperative-production.yml',
        branch: 'main',
        autoDeployOnPush: false,
      },
    });
    expect(status.data.inSync).toBe(false);
    expect(status.data.restartRequired).toBe(true);
    expect(status.data.runtimeConfiguration).toMatchObject({
      status: 'restart_required',
      services: [{
        service: 'web',
        provider: 'fixture-imperative',
        actionIds: ['secret:ANTHROPIC_API_KEY'],
      }],
    });
    expect(status.hint).toContain('.github/workflows/deploy-fixture-imperative-production.yml');
    expect(status.hint).toContain('hv_ci_trigger');
    expect(status.next).toEqual(['hv_ci_trigger', 'hv_ci_status', 'hv_status']);
    await t.close();
  });

  it('reports stale GitHub Actions applied deployment contract in hv_status even when workflow and hosting are synced', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-stale-hash-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-stale-hash-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: {},
            email: { enabled: false },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyConnection('fixture-imperative', { apiToken: 'fixture-imperative-token' });
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-stale-hash-app')!;
    const envRepo = new EnvironmentRepository();
    envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-web' } },
      },
    });
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const target = targets.find((candidate) => candidate.environmentName === 'production')!;
    const migration = migrationFor(target);
    const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
    const environment = envRepo.findByProjectAndName(project.id, 'production')!;
    envRepo.updatePlatformBindings(environment.id, {
      ...(environment.platformBindings as Record<string, unknown>),
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: sha256(workflow.content),
            inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target, migration }),
            syncedEnvironmentSecrets: ['FIXTURE_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'],
            syncedEnvironmentSecretHashes: {
              FIXTURE_API_TOKEN: sha256('fixture-imperative-token'),
              IMAGE_REGISTRY_USERNAME: sha256('davejohnson'),
              IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
            },
          },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(),
      projectExists: true, projectId: 'rp-1', environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 'svc-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start', public: false },
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
      databases: [], partial: false, warnings: [],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: '0'.repeat(64),
    });

    const status = await t.call('hv_status', { project: 'ci-stale-hash-app', env: 'production' });

    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(false);
    expect(status.data.drift).toContainEqual(expect.objectContaining({
      id: 'ci:github-actions:production:applied-spec-hash',
      type: 'update',
      verified: true,
    }));
    expect(status.data.deploySource.ci).toMatchObject({
      provider: 'github-actions',
      setup: 'needs-sync',
      appliedContract: 'needs-sync',
    });
    expect(status.hint).toContain('hv_plan');
    expect(status.hint).toContain('hv_apply');
    expect(status.next).toEqual(['hv_plan', 'hv_apply']);
    await t.close();
  });

  it('unblocks hv_ci_trigger and hv_status after following the hv_plan and hv_apply recovery instructions', async () => {
    const t = await makeClient();
    const specDoc = {
      version: 1 as const,
      project: 'ci-stale-hash-recovery-app',
      gitRemoteUrl: 'git@github.com:davejohnson/ci-stale-hash-recovery-app.git',
      github: { enabled: false },
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { startCommand: 'npm start' } },
          envVars: {},
          email: { enabled: false },
          deploy: { strategy: 'branch' as const, trigger: 'ci' as const, branch: 'main' },
        },
      },
    };
    await t.call('hv_spec', { spec: specDoc });
    verifyConnection('fixture-imperative', { apiToken: 'fixture-imperative-token' });
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-stale-hash-recovery-app')!;
    const envRepo = new EnvironmentRepository();
    envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-web' } },
      },
    });
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const target = targets.find((candidate) => candidate.environmentName === 'production')!;
    const migration = migrationFor(target);
    const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
    const environment = envRepo.findByProjectAndName(project.id, 'production')!;
    envRepo.updatePlatformBindings(environment.id, {
      ...(environment.platformBindings as Record<string, unknown>),
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: sha256(workflow.content),
            inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target, migration }),
            syncedEnvironmentSecrets: ['FIXTURE_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'],
            syncedEnvironmentSecretHashes: {
              FIXTURE_API_TOKEN: sha256('fixture-imperative-token'),
              IMAGE_REGISTRY_USERNAME: sha256('davejohnson'),
              IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
            },
          },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(),
      projectExists: true, projectId: 'rp-1', environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 'svc-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start', public: false },
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
      databases: [], partial: false, warnings: [],
    });

    let liveAppliedHash = '0'.repeat(64);
    const storedSpec = new SpecStore().get(project)!.spec;
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === '.hypervibe/spec.json') return JSON.stringify(storedSpec);
      return workflow.content;
    });
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockImplementation(async () => ({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: liveAppliedHash,
    }));
    vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentVariable').mockImplementation(async (_owner, _repo, _env, _name, value) => {
      liveAppliedHash = value;
    });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true, login: 'davejohnson', scopes: ['repo', 'workflow'],
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    // 1. Trigger is blocked before dispatch when the applied hash is stale.
    const blocked = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: workflow.path,
      ref: 'main',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error.code).toBe('VALIDATION');
    expect(blocked.hint).toContain('hv_plan');
    expect(blocked.hint).toContain('hv_apply');
    expect(trigger).not.toHaveBeenCalled();

    // 2. Follow the exact recovery instruction: hv_plan + hv_apply.
    const plan = await t.call('hv_plan', { project: project.name, env: 'production' });
    expect(plan.ok).toBe(true);
    const apply = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(true);

    // 3. hv_status now shows inSync and hv_ci_trigger succeeds.
    const status = await t.call('hv_status', { project: project.name, env: 'production' });
    expect(status.ok).toBe(true);
    expect(status.data.inSync).toBe(true);
    expect(status.data.deploySource.ci.appliedContract).toBe('in-sync');

    const dispatched = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: workflow.path,
      ref: 'main',
    });
    expect(dispatched.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it('tells the user to run hv_plan and hv_apply after merging a managed-CI workflow pull request', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-pr-followup-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-pr-followup-app.git',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-pr-followup-app')!;
    bindObservedRailwayWeb(project);
    mockPendingGitHubPublication(project.name, 799);

    const plan = await t.call('hv_plan', { project: project.name, env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('managed-ci-publication');

    const apply = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.hint).toMatch(/merge.*pull request/i);
    expect(apply.hint).toContain('hv_plan');
    expect(apply.hint).toContain('hv_apply');
    expect(apply.hint).toContain('production');
    expect(apply.hint).toMatch(/applied deployment contract/i);
    expect(apply.next).toEqual(['hv_plan']);
    await t.close();
  });

  it('warns after hv_apply on staging when production has an older recorded deployment contract', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'ci-cross-env-stale-app',
        gitRemoteUrl: 'git@github.com:davejohnson/ci-cross-env-stale-app.git',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: { MODE: 'new' },
            email: { enabled: false },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: { MODE: 'new' },
            email: { enabled: false },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    verifyConnection('github', { apiToken: 'gh-token', login: 'davejohnson', packageReadToken: 'gh-package-token' });
    const project = new ProjectRepository().findByName('ci-cross-env-stale-app')!;
    const envRepo = new EnvironmentRepository();
    envRepo.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 'rail-stg',
        services: { web: { serviceId: 'svc-stg-web' } },
      },
    });
    envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 'rail-prod',
        services: { web: { serviceId: 'svc-prod-web' } },
        ci: {
          appliedSpecHash: {
            hash: 'a'.repeat(64),
            variableName: 'HYPERVIBE_APPLIED_SPEC_HASH',
            updatedAt: '2026-10-23T16:32:40Z',
          },
        },
      },
    });
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const stagingTarget = targets.find((candidate) => candidate.environmentName === 'staging')!;
    const migration = migrationFor(stagingTarget);
    const stagingWorkflow = buildBranchDeployWorkflow('fixture-imperative', stagingTarget, migration);
    const stagingEnv = envRepo.findByProjectAndName(project.id, 'staging')!;
    envRepo.updatePlatformBindings(stagingEnv.id, {
      ...(stagingEnv.platformBindings as Record<string, unknown>),
      ci: {
        deployBranch: {
          [stagingWorkflow.path]: {
            contentHash: sha256(stagingWorkflow.content),
            inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target: stagingTarget, migration }),
            syncedEnvironmentSecrets: ['FIXTURE_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'],
            syncedEnvironmentSecretHashes: {
              FIXTURE_API_TOKEN: sha256('fixture-imperative-token'),
              IMAGE_REGISTRY_USERNAME: sha256('davejohnson'),
              IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
            },
          },
        },
      },
    });
    mockObserved({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(),
      projectExists: true, projectId: 'rp-1', environmentId: 'rail-stg',
      services: [{
        name: 'web', externalId: 'svc-stg-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start', public: false },
        envVarKeys: ['MODE'], envVarHashes: { MODE: hashEnvValue('new') }, status: 'running',
      }],
      databases: [], partial: false, warnings: [],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(stagingWorkflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: 'b'.repeat(64),
    });
    vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentVariable').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
      success: true, login: 'davejohnson', scopes: ['repo', 'workflow'],
    });

    const plan = await t.call('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(true);
    const apply = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(apply.data.applied).toBe(true);
    expect(apply.warnings).toContainEqual(expect.stringMatching(/production.*deployment contract.*hv_plan.*hv_apply/i));
    await t.close();
  });

  it('handles AWS engineCi status safely without crashing on ineligible branch config and warns on stale appliedContractHash', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'aws-engine-ci-status-app',
        environments: {
          production: {
            hosting: { provider: 'aws' },
            services: { web: { workloadKind: 'web', public: false } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    const project = new ProjectRepository().findByName('aws-engine-ci-status-app')!;
    const envRepo = new EnvironmentRepository();
    const env = envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: { provider: 'aws' },
    });

    // 1. Ineligible branch config (no gitRemoteUrl, private web) must not crash hv_status.
    const safeStatus = await t.call('hv_status', { project: project.name, env: 'production' });
    expect(safeStatus.ok).toBe(true);

    // 2. Valid branch config with stale engineCi.appliedContractHash emits a warning.
    await t.call('hv_spec', {
      project: project.name,
      spec: {
        gitRemoteUrl: 'https://github.com/davejohnson/aws-engine-ci-status-app.git',
        environments: {
          production: {
            hosting: { provider: 'aws' },
            services: { web: { workloadKind: 'web', public: true } },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    envRepo.updatePlatformBindings(env.id, {
      provider: 'aws',
      engineCi: {
        version: 1,
        provider: 'aws',
        repository: 'davejohnson/aws-engine-ci-status-app',
        branch: 'main',
        environmentName: 'production',
        production: true,
        environmentId: env.id,
        appliedContractHash: '0'.repeat(64),
        region: 'us-west-2',
        prefix: 'hv-app-prod',
        services: {
          web: {
            serviceId: 'arn:aws:ecs:us-west-2:123456789012:service/hv-app-prod/hv-app-prod-web',
            workloadKind: 'web',
            resourceType: 'ecs-express',
            region: 'us-west-2',
          },
        },
        aws: {
          accountId: '123456789012',
          roleArn: 'arn:aws:iam::123456789012:role/hypervibe/app/hv-app-prod-ci',
          buildProjectArn: 'arn:aws:codebuild:us-west-2:123456789012:project/hv-app-prod-images',
          sourceBucket: 'hv-app-prod-build-123456789012',
          repositoryUrl: '123456789012.dkr.ecr.us-west-2.amazonaws.com/hv-app-prod',
        },
      },
    });

    const staleStatus = await t.call('hv_status', { project: project.name, env: 'production' });
    expect(staleStatus.ok).toBe(true);
    expect(staleStatus.warnings).toContainEqual(expect.stringMatching(/CI deployment contract for production is out of date.*hv_plan.*hv_apply/i));
    await t.close();
  });

  it('keeps a reviewed plan usable when hv_spec saves the same settings again', async () => {
    const t = await makeClient();
    const spec = { project: 'same-settings', environments: { production: {
      hosting: { provider: 'fixture-imperative' }, services: { web: { startCommand: 'npm start' } },
    } } };
    const saved = await t.call('hv_spec', { spec });
    expect(saved.ok).toBe(true);
    verifyRailwayConnection();
    bindObservedRailwayWeb(new ProjectRepository().findByName(spec.project)!);
    const plan = await t.call('hv_plan', { project: spec.project, env: 'production' });
    expect(plan).toMatchObject({ ok: true, data: { pendingActionCount: 0 } });
    const repeated = await t.call('hv_spec', { project: spec.project, spec: {} });
    expect(repeated.ok).toBe(true);
    const applied = await t.call('hv_apply', { project: spec.project, planId: plan.data.planId });
    expect(applied.ok, JSON.stringify(applied.error)).toBe(true);
    expect(repeated.data.revision).toBe(saved.data.revision);
    await t.close();
  });

  it('keeps the same review when a full replacement only reorders variable names', async () => {
    const t = await makeClient();
    const save = (envVars: Record<string, string>) => t.call('hv_spec', { project: 'variable-order', replace: true, spec: {
      primaryEnvironment: 'staging', projectCare: { alarms: true, backups: true },
      environments: { staging: { hosting: { provider: 'fixture-imperative' }, services: { web: {} }, envVars } },
    } });
    const initial = await save({ APPLE: 'red', BERRY: 'blue' });
    expect(initial.ok).toBe(true);
    verifyRailwayConnection();
    mockObserved(null);
    expect((await t.call('hv_plan', { project: 'variable-order', env: 'staging' })).ok).toBe(true);
    const repeated = await save({ BERRY: 'blue', APPLE: 'red' });
    expect(repeated, JSON.stringify(repeated.error)).toMatchObject({ ok: true, data: { changed: { fields: [], environments: [] } } });
    expect(repeated.data.revision).toBe(initial.data.revision);
    await t.close();
  });

  it('keeps the earlier approval stale when a settings change is reverted', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();
    mockObserved(null);
    const plan = await t.call('hv_plan', { project: SPEC.project, env: 'staging' });
    expect(plan.ok).toBe(true);
    for (const command of ['npm run changed', 'npm start']) {
      const changed = await t.call('hv_spec', {
        project: SPEC.project, spec: { environments: { staging: { services: { web: { startCommand: command } } } } },
      });
      expect(changed.ok).toBe(true);
    }
    const applied = await t.call('hv_apply', { project: SPEC.project, planId: plan.data.planId });
    expect(applied).toMatchObject({ ok: false, error: { message: expect.stringContaining('Re-run hv_plan') } });
    await t.close();
  });

  it('rejects hv_apply when the spec changed after planning', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();
    mockObserved(null);

    const plan = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });
    expect(plan.ok).toBe(true);

    // Supersede the spec
    await t.call('hv_spec', {
      project: 'core-spec-app',
      spec: { environments: { staging: { envVars: { EXTRA: '1' } } } },
    });

    const apply = await t.call('hv_apply', { project: 'core-spec-app', planId: plan.data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error.message).toContain('Re-run hv_plan');
    await t.close();
  });

  it('refuses to apply without verified connections', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    mockObserved(null);
    const plan = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });

    const apply = await t.call('hv_apply', { project: 'core-spec-app', planId: plan.data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error.code).toBe('MISSING_CONNECTION');
    expect(apply.hint).toContain('https://fixture.example.test/tokens');
    expectActionableConnectionSetup(apply.error.details.connectionSetup, {
      provider: 'fixture-imperative',
      project: 'core-spec-app',
    });
    expect(apply.agentInstruction.message).toContain('Never use browser automation');
    expect(apply.agentInstruction.message).toContain('complete credentialExample');
    expect(apply.next).toEqual(['hv_connections', 'hv_plan', 'hv_apply']);
    await t.close();
  });

  it.each([false, true])('applies a confirmed tombstone through the hosting adapter, service scoped=%s', async serviceScoped => {
    const target = serviceScoped ? 'worker' : 'web';
    const t = await makeClient();
    const written = await t.call('hv_spec', {
      spec: {
        project: 'env-retirement-app',
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' }, ...(serviceScoped ? {
              worker: { workloadKind: 'worker', startCommand: 'npm start', removeEnvVars: ['OLD_API_TOKEN'] },
            } : {}) },
            envVars: { NODE_ENV: 'staging', ...(serviceScoped ? { OLD_API_TOKEN: 'keep-on-web' } : {}) },
            ...(!serviceScoped ? { removeEnvVars: ['OLD_API_TOKEN'] } : {}),
          },
        },
      },
    });
    expect(written).toMatchObject({ ok: true });
    verifyRailwayConnection();

    const project = new ProjectRepository().findByName('env-retirement-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 's-web' }, ...(serviceScoped ? { worker: { serviceId: 's-worker' } } : {}) },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { startCommand: 'npm start' },
    });

    if (serviceScoped) new ServiceRepository().create({ projectId: project.id, name: 'worker', buildConfig: { startCommand: 'npm start', workloadKind: 'worker' } });
    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web',
        externalId: 's-web',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        sourceState: 'disconnected',
        envVarKeys: ['NODE_ENV', 'OLD_API_TOKEN'],
        envVarHashes: { NODE_ENV: hashEnvValue('staging'), OLD_API_TOKEN: hashEnvValue('keep-on-web') },
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    };
    if (serviceScoped) observedState.services.push({ ...observedState.services[0]!, name: 'worker', externalId: 's-worker', workloadKind: 'worker' });
    const deleteEnvVars = vi.fn(async () => ({
      success: true,
      message: 'removed',
      data: { deletedKeys: ['OLD_API_TOKEN'], variableCount: 1 },
    }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => { throw new Error('unused'); },
      deploy: async () => { throw new Error('hosting deploy should not run for env removal'); },
      setEnvVars: async () => ({ success: true, message: 'ok' }),
      deleteEnvVars,
      observe: async () => observedState,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter } as any);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as any);

    const input = { project: 'env-retirement-app', env: 'staging', ...(serviceScoped ? { services: [target] } : {}) };
    const plan = await t.call('hv_plan', input);
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: `service:${target}:env-remove`,
      requiresConfirm: true,
    }));

    if (serviceScoped) {
      const repeated = await t.call('hv_spec', { project: input.project, spec: { environments: { staging: { envVars: { NODE_ENV: 'staging' } } } } });
      expect(repeated).toMatchObject({ ok: true, data: { revision: written.data.revision } });
      expect(deleteEnvVars).not.toHaveBeenCalled();
    }
    const apply = await t.call('hv_apply', {
      project: 'env-retirement-app',
      planId: plan.data.planId,
      confirmActions: [`service:${target}:env-remove`],
    });
    expect(apply.ok).toBe(true);
    expect(deleteEnvVars).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'staging' }),
      expect.objectContaining({ name: target }),
      ['OLD_API_TOKEN']
    );
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: `service:${target}:env-remove`,
      status: 'succeeded',
    }));
    if (serviceScoped) {
      expect(deleteEnvVars).toHaveBeenCalledTimes(1);
      observedState.services[1]!.envVarKeys = ['NODE_ENV'];
      delete observedState.services[1]!.envVarHashes!.OLD_API_TOKEN;
      const converged = await t.call('hv_plan', input);
      expect(converged).toMatchObject({ ok: true, data: { pendingActionCount: 0 } });
      expect(observedState.services[0]!.envVarKeys).toContain('OLD_API_TOKEN');
    }
    await t.close();
  });

  it('destroys a locally managed provider service that was removed from the spec', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();

    const { ProjectRepository } = await import('../../adapters/db/repositories/project.repository.js');
    const { ServiceRepository } = await import('../../adapters/db/repositories/service.repository.js');
    const project = new ProjectRepository().findByName('core-spec-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: {
          web: { serviceId: 's-web' },
          daily: { serviceId: 's-daily' },
        },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'daily',
      buildConfig: { workloadKind: 'cron', cronSchedule: '0 8 * * *' },
    });

    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [
        {
          name: 'web', externalId: 's-web', workloadKind: 'web', customDomains: [],
          config: { startCommand: 'npm start' },
          sourceState: 'disconnected',
          envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('staging') },
          status: 'running',
        },
        {
          name: 'daily', externalId: 's-daily', workloadKind: 'cron', customDomains: [],
          config: { startCommand: 'npm run cron', cronSchedule: '0 8 * * *' },
          sourceState: 'disconnected',
          envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('staging') },
          status: 'running',
        },
      ],
      databases: [],
      completeness: { services: 'complete' },
      partial: false,
      warnings: [],
    };
    const deleteService = vi.fn(async () => ({ success: true }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => { throw new Error('unused'); },
      deploy: async () => { throw new Error('hosting deploy should not run for service destroy'); },
      setEnvVars: async () => ({ success: true, message: 'ok' }),
      observe: async () => observedState,
      deleteService,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter } as any);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as any);

    const plan = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: 'service:daily:destroy',
      type: 'destroy',
      requiresConfirm: true,
    }));
    expect(storedPlanAction(plan.data.planId, 'service:daily:destroy')?.metadata)
      .toEqual({
        operation: 'hostingServiceDestroy',
        externalId: 's-daily',
        deleteScope: 'environment',
        providerScope: { projectId: 'rp-1', environmentId: 'rail-env-1' },
        bindingsFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    expect(plan.data.unmanaged).not.toContainEqual(expect.objectContaining({ kind: 'service', name: 'daily' }));

    const apply = await t.call('hv_apply', {
      project: 'core-spec-app',
      planId: plan.data.planId,
      confirmActions: ['service:daily:destroy'],
    });
    expect(apply.ok).toBe(true);
    expect(deleteService).toHaveBeenCalledWith(
      's-daily',
      { scope: 'environment', projectId: 'rp-1', environmentId: 'rail-env-1' },
      { allowMutation: true }
    );
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:daily:destroy',
      status: 'succeeded',
    }));

    const updatedEnvironment = new EnvironmentRepository().findById(environment.id)!;
    const services = updatedEnvironment.platformBindings.services as Record<string, unknown>;
    expect(services).toMatchObject({ web: { serviceId: 's-web' } });
    expect(services.daily).toBeUndefined();
    expect(new ServiceRepository().findByProjectAndName(project.id, 'daily')).toBeNull();
    await t.close();
  });

  it('clears a removed service binding without deleting a provider-confirmed absent service', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: SPEC });
    verifyRailwayConnection();

    const project = new ProjectRepository().findByName('core-spec-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: {
          web: { serviceId: 's-web' },
          daily: { serviceId: 's-daily' },
        },
      },
    });
    const productionEnvironment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-production',
        services: { daily: { serviceId: 's-daily' } },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'daily',
      buildConfig: { workloadKind: 'cron', cronSchedule: '0 8 * * *' },
    });

    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 's-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' },
        sourceState: 'disconnected',
        envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('staging') },
        status: 'running',
      }],
      databases: [],
      completeness: { services: 'complete' },
      partial: false,
      warnings: [],
    };
    const deleteService = vi.fn(async () => ({ success: true, alreadyAbsent: true }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => { throw new Error('unused'); },
      deploy: async () => { throw new Error('hosting deploy should not run for service binding cleanup'); },
      setEnvVars: async () => ({ success: true, message: 'ok' }),
      observe: async () => observedState,
      deleteService,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter } as any);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as any);

    const plan = await t.call('hv_plan', { project: 'core-spec-app', env: 'staging' });
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: 'service:daily:destroy',
      type: 'destroy',
      verified: true,
      requiresConfirm: true,
      reason: expect.stringContaining('absent from the target provider scope'),
    }));

    const apply = await t.call('hv_apply', {
      project: 'core-spec-app',
      planId: plan.data.planId,
      confirmActions: ['service:daily:destroy'],
    });
    expect(apply.ok).toBe(true);
    expect(deleteService).toHaveBeenCalledWith(
      's-daily',
      { scope: 'environment', projectId: 'rp-1', environmentId: 'rail-env-1' },
      { allowMutation: false }
    );
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:daily:destroy',
      status: 'succeeded',
      message: expect.stringContaining('removed only the staging binding'),
    }));

    const updatedEnvironment = new EnvironmentRepository().findById(environment.id)!;
    const services = updatedEnvironment.platformBindings.services as Record<string, unknown>;
    expect(services).toMatchObject({ web: { serviceId: 's-web' } });
    expect(services.daily).toBeUndefined();
    expect(new EnvironmentRepository().findById(productionEnvironment.id)?.platformBindings.services)
      .toMatchObject({ daily: { serviceId: 's-daily' } });
    expect(new ServiceRepository().findByProjectAndName(project.id, 'daily')).not.toBeNull();
    await t.close();
  });

  it('deletes leftover Hypervibe task services without requiring a local binding', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'task-cleanup-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            envVars: { NODE_ENV: 'production' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('task-cleanup-app')!;
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: {
          web: { serviceId: 's-web' },
        },
      },
    });

    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [
        {
          name: 'web', externalId: 's-web', workloadKind: 'web', customDomains: [],
          config: { startCommand: 'npm start' },
          sourceState: 'disconnected',
          envVarKeys: ['NODE_ENV'], envVarHashes: { NODE_ENV: hashEnvValue('production') },
          status: 'running',
        },
        {
          name: 'hv-task-123', externalId: 'task-svc-1', workloadKind: 'worker', customDomains: [],
          config: {},
          sourceState: 'disconnected',
          envVarKeys: [], envVarHashes: {},
          status: 'unknown',
        },
      ],
      databases: [],
      completeness: { services: 'complete' },
      partial: false,
      warnings: [],
    };
    const deleteService = vi.fn(async () => ({ success: true }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => { throw new Error('unused'); },
      deploy: async () => { throw new Error('hosting deploy should not run for task cleanup'); },
      setEnvVars: async () => ({ success: true, message: 'ok' }),
      observe: async () => observedState,
      deleteService,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter } as any);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as any);

    const plan = await t.call('hv_plan', { project: 'task-cleanup-app', env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data.unmanaged).not.toContainEqual(expect.objectContaining({ kind: 'service', name: 'hv-task-123' }));
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: 'service:hv-task-123:destroy',
      type: 'destroy',
    }));
    expect(storedPlanAction(plan.data.planId, 'service:hv-task-123:destroy')?.metadata).toEqual({
      operation: 'taskServiceCleanup',
      externalId: 'task-svc-1',
      deleteScope: 'environment',
      providerScope: { projectId: 'rp-1', environmentId: 'rail-env-1' },
      bindingsFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    const apply = await t.call('hv_apply', { project: 'task-cleanup-app', planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    expect(deleteService).toHaveBeenCalledWith(
      'task-svc-1',
      { scope: 'environment', projectId: 'rp-1', environmentId: 'rail-env-1' },
      { allowMutation: true }
    );
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:hv-task-123:destroy',
      status: 'succeeded',
    }));
    await t.close();
  });

  it('plans a declarative seedCommand without backup setup and records one seed action completion', async () => {
    const t = await makeClient();
    const command = 'true';
    await t.call('hv_spec', {
      spec: {
        project: 'seed-apply-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            database: { provider: 'fixture-imperative', seedCommand: command },
            envVars: { NODE_ENV: 'production' },
          },
        },
      },
    });
    verifyRailwayConnection();

    const { ComponentRepository } = await import('../../adapters/db/repositories/component.repository.js');
    const project = new ProjectRepository().findByName('seed-apply-app')!;
    const service = new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web' },
      envVarSpec: {},
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { web: { serviceId: 's-1' } },
      },
    });
    new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: 'db-1',
      bindings: {
        provider: 'fixture-imperative',
        serviceId: 'db-1',
        providerScope: { projectId: 'rp-1', environmentId: 're-1' },
        connectionString: 'postgres://seed:secret@db.example.com/app',
      },
    });
    // Created databases record their committed primary identity.
    new EnvironmentRepository().updatePlatformBindings(environment.id, { databaseTopology: { primary: { provider: 'fixture-imperative', externalId: 'db-1' }, replicas: {} } });
    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 're-1',
      services: [{
        name: 'web',
        externalId: 's-1',
        workloadKind: 'web',
        customDomains: [],
        config: { startCommand: 'npm start' },
        sourceState: 'disconnected',
        envVarKeys: ['NODE_ENV'],
        envVarHashes: { NODE_ENV: hashEnvValue('production') },
        status: 'running',
      }],
      databases: [{ provider: 'fixture-imperative', engine: 'postgres', externalId: 'db-1', status: 'running',
        providerScope: { projectId: 'rp-1', environmentId: 're-1' } }],
      partial: false,
      warnings: [],
    };
    mockObserved(observedState);

    // Explicit seed intent remains actionable without optional backup setup;
    // omitting backup intent makes no claim that a provider backup was verified.
    const plan = await t.call('hv_plan', { project: 'seed-apply-app', env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data).not.toHaveProperty('backupCoverage');
    expect(plan.data).not.toHaveProperty('backupReadiness');
    expect(plan.data.actions).toContainEqual(expect.objectContaining({
      id: 'database:fixture-imperative:seed',
      type: 'update',
    }));

    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: {
          supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
          supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
          supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
          supportsObserve: true,
        },
        connect: async () => {}, verify: async () => ({ success: true }),
        observe: async () => ({
          ...observedState,
          services: observedState.services.map((entry) => ({
            ...entry,
            sourceState: entry.sourceState ?? 'disconnected',
          })),
        }),
        runJob: async (_environment: unknown, taskService: { name: string }, taskCommand: string) => ({
          jobId: 'job-1',
          status: 'completed',
          output: 'seeded',
          receipt: {
            success: true,
            message: 'seed completed',
            data: { service: taskService.name, command: taskCommand },
          },
        }),
      },
    } as any);
    const seedResult = await applyDatabaseSeed(createToolContext(), project, 'production', {
      id: 'database:fixture-imperative:seed',
      type: 'update',
      resource: { kind: 'database', name: 'seed', provider: 'fixture-imperative' },
      verified: true,
      reason: 'test',
      metadata: {
        operation: 'databaseSeed',
        command,
        commandHash: sha256(command),
      },
    });
    expect(seedResult.success).toBe(true);
    expect(seedResult.data).toMatchObject({
      service: service.name,
      status: 'completed',
    });

    const component = new ComponentRepository().findByEnvironmentAndType(environment.id, 'postgres')!;
    const seedRecord = component.bindings.seed as Record<string, unknown>;
    expect(seedRecord).toMatchObject({
      commandHash: sha256(command),
      source: 'hv_apply',
    });
    expect(seedRecord.seededAt).toEqual(expect.any(String));

    const nextPlan = await t.call('hv_plan', { project: 'seed-apply-app', env: 'production' });
    expect(nextPlan.data.actions).not.toContainEqual(expect.objectContaining({
      id: 'database:fixture-imperative:seed',
    }));
    expect(storedPlanAction(nextPlan.data.planId, 'database:fixture-imperative:seed')).toMatchObject({
      id: 'database:fixture-imperative:seed',
      type: 'noop',
    });
    await t.close();
  });

  it('leaves the seedCommand pending (not failed) when no image is deployed yet', async () => {
    const { ComponentRepository } = await import('../../adapters/db/repositories/component.repository.js');
    const command = 'npm run db:seed';
    const project = new ProjectRepository().create({ name: 'seed-pending-app', defaultPlatform: 'fixture-imperative' });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web' },
      envVarSpec: {},
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 're-1',
        services: { web: { serviceId: 's-1' } },
      },
    });
    const component = new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: 'db-1',
      bindings: { provider: 'fixture-imperative' },
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        runJob: async () => ({
          jobId: '',
          status: 'failed',
          runner: 'railway-temp-service',
          receipt: {
            success: false,
            message: 'Railway environment task requires a deployed image for service web',
            error: 'The service has no image source yet.',
            data: { pendingDeploy: true },
          },
        }),
      },
    } as any);

    const result = await applyDatabaseSeed(createToolContext(), project, 'production', {
      id: 'database:fixture-imperative:seed',
      type: 'update',
      resource: { kind: 'database', name: 'seed', provider: 'fixture-imperative' },
      verified: true,
      reason: 'test',
      metadata: { operation: 'databaseSeed', command, commandHash: sha256(command) },
    });

    // The apply is not failed and seededAt is NOT stamped: the seed action
    // stays in the next plan until a deploy exists and it actually runs.
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ pendingDeploy: true });
    const after = new ComponentRepository().findById(component.id)!;
    expect(after.bindings.seed).toBeUndefined();
  });

  it('tears down abandoned-provider services only when confirmed and prunes the previousHosting stash', async () => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'previous-teardown-app',
        gitRemoteUrl: 'https://github.com/davejohnson/previous-teardown-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            database: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
            domain: 'previous-teardown.example.com',
            email: { enabled: true },
            payments: {
              stripe: {
                catalog: {
                  products: {
                    starter: {
                      name: 'Starter',
                      prices: {
                        monthly: {
                          unitAmount: 1000,
                          currency: 'usd',
                          interval: 'month',
                          envVar: 'STRIPE_STARTER_PRICE_ID',
                        },
                      },
                    },
                  },
                },
              },
            },
            deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
          },
        },
      },
    });
    verifyRailwayConnection();
    const fixtureHostingConnection = new ConnectionRepository().create({
      provider: 'fixture-hosting',
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: 'gcp-project',
        region: 'us-central1',
        credentials: '{}',
      }),
    });
    new ConnectionRepository().updateStatus(fixtureHostingConnection.id, 'verified');
    const project = new ProjectRepository().findByName('previous-teardown-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rp-1',
        environmentId: 'rail-env-1',
        services: { web: { serviceId: 'svc-1' } },
        previousHosting: {
          provider: 'fixture-hosting',
          projectId: 'gcp-project',
          services: { web: { serviceId: 'gcp-project-web' } },
        },
      },
    });
    // Deliberately leave the current Railway service drifted. A retained-cleanup
    // plan must still authorize only the abandoned Cloud Run teardown.
    const observedState: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rp-1',
      environmentId: 'rail-env-1',
      services: [{
        name: 'web', externalId: 'svc-1', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm run stale-start' },
        sourceState: 'disconnected',
        envVarKeys: [], envVarHashes: {},
        status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    };
    const railwayAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: ['postgres'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => { throw new Error('unused'); },
      deploy: async () => { throw new Error('hosting deploy should not run for previous-provider teardown'); },
      setEnvVars: async () => ({ success: true, message: 'ok' }),
      observe: async () => observedState,
    };
    const deleteService = vi.fn(async () => ({ success: true }));
    const fixtureHostingAdapter = {
      name: 'fixture-hosting',
      capabilities: {
        supportedBuilders: ['dockerfile'], supportedComponents: [],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: false, managedTls: true,
        supportsObserve: true,
      },
      deleteService,
    };
    // The teardown must resolve the PREVIOUS provider's adapter, so dispatch
    // on the provider name instead of returning a single adapter.
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async (provider: string) => (
      provider === 'fixture-hosting'
        ? { success: true, adapter: fixtureHostingAdapter }
        : { success: true, adapter: railwayAdapter }
    ) as any);

    const plan = await t.call('hv_plan', {
      project: 'previous-teardown-app',
      env: 'production',
      scope: 'retained-cleanup',
    });
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('retained-cleanup');
    expect(plan.data.blocked).toEqual([]);
    expect(plan.data.actions).toEqual([expect.objectContaining({
      id: 'service:web:previous-destroy',
      type: 'destroy',
      requiresConfirm: true,
      resource: { kind: 'service', name: 'web', provider: 'fixture-hosting' },
    })]);
    const persistedPlan = new RunRepository().findById(plan.data.planId)?.plan;
    expect(persistedPlan).toMatchObject({ scope: 'retained-cleanup' });
    expect(persistedPlan).not.toHaveProperty('integrationFingerprints');
    expect(persistedPlan).not.toHaveProperty('overrides');

    const unconfirmed = await t.call('hv_apply', { project: 'previous-teardown-app', planId: plan.data.planId });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:web:previous-destroy',
      status: 'skipped_requires_confirm',
    }));
    expect(deleteService).not.toHaveBeenCalled();

    // Plans are single-use: re-plan before the confirmed apply.
    const plan2 = await t.call('hv_plan', {
      project: 'previous-teardown-app',
      env: 'production',
      scope: 'retained-cleanup',
    });
    expect(plan2.ok).toBe(true);
    observedState.services[0]!.config = { startCommand: 'npm run changed-after-cleanup-plan' };
    const stale = await t.call('hv_apply', {
      project: 'previous-teardown-app',
      planId: plan2.data.planId,
      confirmActions: ['service:web:previous-destroy'],
    });
    expect(stale.ok).toBe(false);
    expect(stale.error.message).toContain('Live infrastructure changed since this plan was created');
    expect(deleteService).not.toHaveBeenCalled();

    const plan3 = await t.call('hv_plan', {
      project: 'previous-teardown-app',
      env: 'production',
      scope: 'retained-cleanup',
    });
    expect(plan3.ok).toBe(true);
    const confirmed = await t.call('hv_apply', {
      project: 'previous-teardown-app',
      planId: plan3.data.planId,
      confirmActions: ['service:web:previous-destroy'],
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:web:previous-destroy',
      status: 'succeeded',
    }));
    expect(deleteService).toHaveBeenCalledWith(
      'gcp-project-web',
      { scope: 'project', projectId: 'gcp-project' },
      { allowMutation: true }
    );

    const updated = new EnvironmentRepository().findById(environment.id)!;
    expect((updated.platformBindings as Record<string, unknown>).previousHosting ?? null).toBeNull();
    await t.close();
  });

  it('deletes an exact retained database only through isolated confirmed plan/apply and clears the binding after absence', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: {
      project: 'retained-database-apply-app',
      environments: { production: {
        hosting: { provider: 'fixture-imperative' },
        services: { web: { startCommand: 'npm start' } },
      } },
    } });
    verifyRailwayConnection();
    verifyConnection('fixture-database', { projectId: 'gcp-project', credentials: '{}' });
    const project = new ProjectRepository().findByName('retained-database-apply-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'railway-project',
        environmentId: 'railway-environment',
        services: { web: { serviceId: 'railway-web' } },
        previousDatabase: {
          provider: 'fixture-database',
          externalId: 'legacy-production-db',
          engine: 'postgres',
          name: 'legacy-production-db',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        },
      },
    });
    const unresolved = new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: null,
      bindings: {
        provider: 'fixture-database',
        providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        provisioningIncomplete: true,
        unresolvedMutation: {
          resourceKind: 'database',
          operation: 'create',
          resourceName: 'legacy-production-db',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        },
      },
    });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const hostingObserved: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'railway-project',
      environmentId: 'railway-environment',
      services: [{
        name: 'web', externalId: 'railway-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' }, sourceState: 'disconnected',
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
      databases: [],
      partial: false,
      warnings: [],
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: {
          supportedBuilders: ['nixpacks'], supportedComponents: [], supportsAutoWiring: true,
          supportsHealthChecks: true, supportsCronSchedule: true, supportsReleaseCommand: false,
          supportsMultiEnvironment: true, managedTls: true, supportsObserve: true,
        },
        configureTarget: async () => {},
        observe: async () => hostingObserved,
      },
    } as any);
    let databasePresent = true;
    const destroy = vi.fn(async (component: { externalId: string | null; bindings: Record<string, unknown> }) => {
      expect(component.externalId).toBe('legacy-production-db');
      expect(component.bindings).toMatchObject({
        retainedCleanup: true,
        providerScope: { projectId: 'gcp-project', region: 'us-west1' },
      });
      databasePresent = false;
      return { success: true, message: 'deleted' };
    });
    vi.spyOn(adapterFactory, 'getDatabaseAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-database',
        capabilities: {
          supportedDatabases: ['postgres'], supportsPooling: false, supportsReadReplicas: false,
          supportsPointInTimeRecovery: false, serverlessOptimized: false,
        },
        connect: async () => {}, verify: async () => ({ success: true }), disconnect: async () => {},
        provision: async () => { throw new Error('unused'); }, getConnectionUrl: async () => null,
        observeDatabase: async () => databasePresent ? ({
          provider: 'fixture-database', engine: 'postgres', externalId: 'legacy-production-db', status: 'running',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        }) : null,
        destroy,
      },
    });

    const plan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toEqual([expect.objectContaining({
      id: 'database:fixture-database:retained-destroy',
      dataBearing: true,
      requiresConfirm: true,
    })]);

    const unconfirmed = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'database:fixture-database:retained-destroy',
      status: 'skipped_requires_confirm',
    }));
    expect(destroy).not.toHaveBeenCalled();

    const confirmedPlan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    const confirmed = await t.call('hv_apply', {
      project: project.name,
      planId: confirmedPlan.data.planId,
      confirmActions: ['database:fixture-database:retained-destroy'],
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'database:fixture-database:retained-destroy',
      status: 'succeeded',
    }));
    expect(destroy).toHaveBeenCalledOnce();
    expect(new EnvironmentRepository().findById(environment.id)!.platformBindings.previousDatabase).toBeUndefined();
    expect(new ComponentRepository().findById(unresolved.id)).toBeNull();
    await t.close();
  });

  it('deletes an exact retained cache only through isolated confirmed plan/apply and clears the matching unresolved marker', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: {
      project: 'retained-cache-apply-app',
      environments: { production: {
        hosting: { provider: 'fixture-imperative' },
        services: { web: { startCommand: 'npm start' } },
      } },
    } });
    verifyRailwayConnection();
    verifyConnection('fixture-cache', { projectId: 'gcp-project', credentials: '{}' });
    const project = new ProjectRepository().findByName('retained-cache-apply-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'railway-project',
        environmentId: 'railway-environment',
        services: { web: { serviceId: 'railway-web' } },
        previousCache: {
          provider: 'fixture-cache',
          externalId: 'projects/gcp-project/locations/us-west1/instances/legacy-cache',
          engine: 'redis',
          providerEngine: 'redis',
          name: 'legacy-production-cache',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        },
      },
    });
    const unresolved = new ComponentRepository().create({
      environmentId: environment.id,
      type: 'redis',
      externalId: null,
      bindings: {
        provider: 'fixture-cache',
        providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        provisioningIncomplete: true,
        unresolvedMutation: {
          resourceKind: 'cache',
          operation: 'create',
          resourceName: 'legacy-production-cache',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        },
      },
    });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const hostingObserved: ObservedState = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'railway-project',
      environmentId: 'railway-environment',
      services: [{
        name: 'web', externalId: 'railway-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' }, sourceState: 'disconnected',
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
      databases: [],
      caches: [],
      partial: false,
      warnings: [],
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: {
          supportedBuilders: ['nixpacks'], supportedComponents: [], supportsAutoWiring: true,
          supportsHealthChecks: true, supportsCronSchedule: true, supportsReleaseCommand: false,
          supportsMultiEnvironment: true, managedTls: true, supportsObserve: true,
        },
        configureTarget: async () => {},
        observe: async () => hostingObserved,
      },
    } as any);
    let cachePresent = true;
    const destroy = vi.fn(async (component: { externalId: string | null; bindings: Record<string, unknown> }) => {
      expect(component.externalId).toBe('projects/gcp-project/locations/us-west1/instances/legacy-cache');
      expect(component.bindings).toMatchObject({
        retainedCleanup: true,
        providerScope: { projectId: 'gcp-project', region: 'us-west1' },
      });
      cachePresent = false;
      return { success: true, message: 'deleted' };
    });
    vi.spyOn(adapterFactory, 'getCacheAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-cache',
        capabilities: {
          supportedCaches: ['redis'], supportsTls: true, supportsHighAvailability: true,
          supportsPersistence: true, serverlessOptimized: false,
        },
        connect: async () => {}, verify: async () => ({ success: true }), disconnect: async () => {},
        provision: async () => { throw new Error('unused'); }, getConnectionUrl: async () => null,
        observeCache: async () => cachePresent ? ({
          provider: 'fixture-cache', engine: 'redis',
          externalId: 'projects/gcp-project/locations/us-west1/instances/legacy-cache',
          name: 'legacy-production-cache', status: 'running',
          providerScope: { projectId: 'gcp-project', region: 'us-west1' },
        }) : null,
        destroy,
      },
    });

    const plan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toEqual([expect.objectContaining({
      id: 'cache:fixture-cache:retained-destroy',
      dataBearing: true,
      requiresConfirm: true,
    })]);

    const unconfirmed = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'cache:fixture-cache:retained-destroy',
      status: 'skipped_requires_confirm',
    }));
    expect(destroy).not.toHaveBeenCalled();

    const confirmedPlan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    const confirmed = await t.call('hv_apply', {
      project: project.name,
      planId: confirmedPlan.data.planId,
      confirmActions: ['cache:fixture-cache:retained-destroy'],
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'cache:fixture-cache:retained-destroy',
      status: 'succeeded',
    }));
    expect(destroy).toHaveBeenCalledOnce();
    expect(new EnvironmentRepository().findById(environment.id)!.platformBindings.previousCache).toBeUndefined();
    expect(new ComponentRepository().findById(unresolved.id)).toBeNull();
    await t.close();
  });

  it('deletes an exact retained provider resource only through isolated confirmed plan/apply', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: {
      project: 'retained-backup-apply-app',
      environments: { production: {
        hosting: { provider: 'fixture-imperative' },
        services: { web: { startCommand: 'npm start' } },
      } },
    } });
    verifyRailwayConnection();
    verifyConnection('fixture-database', { projectId: 'gcp-project', credentials: '{}' });
    const project = new ProjectRepository().findByName('retained-backup-apply-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'railway-project',
        environmentId: 'railway-environment',
        services: { web: { serviceId: 'railway-web' } },
        previousResource: {
          provider: 'fixture-database',
          resource: 'backup',
          externalId: 'projects/gcp-project/backups/backup-123',
          name: 'backup-123',
          providerScope: { projectId: 'gcp-project' },
        },
      },
    });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const hostingObserved: ObservedState = {
      provider: 'fixture-imperative', observedAt: new Date().toISOString(), projectExists: true,
      projectId: 'railway-project', environmentId: 'railway-environment',
      services: [{
        name: 'web', externalId: 'railway-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' }, sourceState: 'disconnected',
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
      databases: [], partial: false, warnings: [],
    };
    let backupPresent = true;
    const destroy = vi.fn(async () => {
      backupPresent = false;
      return { success: true, message: 'deleted' };
    });
    const cleanupAdapter = {
      disconnect: async () => {},
      inspectBackupResources: async () => ({
        observation: backupPresent ? 'present' : 'absent',
        resource: 'backup',
        backups: backupPresent ? [{
          id: 'projects/gcp-project/backups/backup-123',
          name: 'backup-123',
          providerScope: { projectId: 'gcp-project' },
        }] : [],
        partial: false,
        truncated: false,
      }),
      destroyRetainedBackup: destroy,
    };
    const hostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportedComponents: [], supportsAutoWiring: true,
        supportsHealthChecks: true, supportsCronSchedule: true, supportsReleaseCommand: false,
        supportsMultiEnvironment: true, managedTls: true, supportsObserve: true,
      },
      configureTarget: async () => {},
      observe: async () => hostingObserved,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async (provider) => ({
      success: true,
      adapter: provider === 'fixture-database' ? cleanupAdapter : hostingAdapter,
    } as any));

    const plan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    expect(plan.ok).toBe(true);
    expect(plan.data.actions).toEqual([expect.objectContaining({
      id: 'retained-resource:fixture-database:backup:destroy',
      dataBearing: true,
      requiresConfirm: true,
    })]);

    const unconfirmed = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'retained-resource:fixture-database:backup:destroy',
      status: 'skipped_requires_confirm',
    }));
    expect(destroy).not.toHaveBeenCalled();

    const confirmedPlan = await t.call('hv_plan', {
      project: project.name,
      env: environment.name,
      scope: 'retained-cleanup',
    });
    const confirmed = await t.call('hv_apply', {
      project: project.name,
      planId: confirmedPlan.data.planId,
      confirmActions: ['retained-resource:fixture-database:backup:destroy'],
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'retained-resource:fixture-database:backup:destroy',
      status: 'succeeded',
    }));
    expect(destroy).toHaveBeenCalledOnce();
    expect(new EnvironmentRepository().findById(environment.id)!.platformBindings.previousResource).toBeUndefined();
    await t.close();
  });

  it('uses an exact environment boundary for abandoned shared-project hosting', async () => {
    const t = await makeClient();
    await t.call('hv_spec', { spec: {
      project: 'previous-railway-environment-app',
      environments: { production: {
        hosting: { provider: 'fixture-hosting' },
        services: { web: { startCommand: 'npm start' } },
      } },
    } });
    verifyConnection('fixture-hosting', { projectId: 'gcp-project', credentials: '{}' });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('previous-railway-environment-app')!;
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-hosting', projectId: 'gcp-project', environmentId: 'us-central1',
        services: { web: { serviceId: 'gcp-web' } },
        previousHosting: {
          provider: 'fixture-imperative', projectId: 'railway-project', environmentId: 'railway-production',
          services: { web: { serviceId: 'shared-railway-web' }, postgres: { serviceId: 'shared-railway-postgres' } },
        },
      },
    });

    const observedState: ObservedState = {
      provider: 'fixture-hosting', observedAt: new Date().toISOString(), projectExists: true,
      projectId: 'gcp-project', environmentId: 'us-central1', databases: [], partial: false, warnings: [],
      services: [{
        name: 'web', externalId: 'gcp-web', workloadKind: 'web', customDomains: [],
        config: { startCommand: 'npm start' }, sourceState: 'disconnected',
        envVarKeys: [], envVarHashes: {}, status: 'running',
      }],
    };

    const deleteEnvironment = vi.fn()
      .mockResolvedValueOnce({ success: false, error: 'absence could not be verified' })
      .mockResolvedValueOnce({ success: true });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async (provider: string) => provider === 'fixture-imperative'
      ? { success: true, adapter: { name: 'fixture-imperative', deleteEnvironment } } as any
      : { success: true, adapter: { name: 'fixture-hosting', capabilities: { supportsObserve: true }, observe: async () => observedState } } as any);

    const plan = await t.call('hv_plan', { project: project.name, env: 'production' });
    const cleanupId = 'environment:production:fixture-imperative:previous-destroy';
    expect(plan.data.actions.filter((action: PlanAction) => action.id.endsWith(':previous-destroy')))
      .toEqual([expect.objectContaining({ id: cleanupId, resource: { kind: 'environment', name: 'production', provider: 'fixture-imperative' } })]);

    const failed = await t.call('hv_apply', { project: project.name, planId: plan.data.planId, confirmActions: [cleanupId] });
    expect(failed.data.receipts).toContainEqual(expect.objectContaining({ actionId: cleanupId, status: 'failed' }));
    expect(failed.next).toEqual(['hv_plan']);
    expect((new EnvironmentRepository().findById(environment.id)!.platformBindings as any).previousHosting)
      .toMatchObject({ provider: 'fixture-imperative', environmentId: 'railway-production' });

    const retryPlan = await t.call('hv_plan', { project: project.name, env: 'production' });
    await t.call('hv_apply', { project: project.name, planId: retryPlan.data.planId, confirmActions: [cleanupId] });
    expect(deleteEnvironment).toHaveBeenNthCalledWith(2, 'railway-project', 'railway-production');
    expect((new EnvironmentRepository().findById(environment.id)!.platformBindings as any).previousHosting ?? null).toBeNull();
    await t.close();
  });

  it.each([false, true])('retains previousHosting through a provider switch and namespace retry=%s', async (retryNamespace) => {
    const t = await makeClient();
    await t.call('hv_spec', {
      spec: {
        project: 'provider-switch-stash-app',
        environments: {
          production: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: { startCommand: 'npm start' } },
          },
        },
      },
    });
    verifyRailwayConnection();
    const project = new ProjectRepository().findByName('provider-switch-stash-app')!;
    const previousConnection = new ConnectionRepository().create({
      provider: 'fixture-hosting',
      credentialsEncrypted: getSecretStore().encryptObject({ projectId: 'gcp-project', credentials: '{}' }),
    });
    new ConnectionRepository().updateStatus(previousConnection.id, 'verified');
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-hosting',
        projectId: 'gcp-project',
        services: { web: { serviceId: 'gcp-project-web' } },
      },
    });
    // Confirmed target absence authorizes only the new namespace. Workload
    // authority requires a fresh observation after its durable IDs are bound.
    let namespaceExists = false;
    const observe = vi.fn(async () => ({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: namespaceExists,
      ...(namespaceExists ? { projectId: 'rail-project', environmentId: 'rail-env' } : {}),
      services: [],
      databases: [],
      completeness: {
        project: 'complete',
        environment: 'complete',
        services: 'complete',
        databases: 'complete',
        storage: 'complete',
      },
      partial: false,
      warnings: [],
    }));
    let namespaceAttempts = 0;
    const ensureProject = vi.fn(async () => {
      if (retryNamespace && namespaceAttempts++ === 0) {
        return { success: false, message: 'Namespace creation rejected', error: 'No namespace was created' };
      }
      namespaceExists = true;
      return { success: true, message: 'ok', data: { projectId: 'rail-project', environmentId: 'rail-env' } };
    });
    const deploy = vi.fn(async (_service: unknown, target: { platformBindings: Record<string, unknown> }) => {
      expect(target.platformBindings).toMatchObject({
        provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'rail-env', services: {},
      });
      return {
        serviceId: 'web',
        externalId: 'rail-web',
        url: 'https://web-production.up.railway.app',
        status: 'deployed',
        receipt: { success: true, message: 'deployed' },
      };
    });
    const setEnvVars = vi.fn(async () => ({ success: true, message: 'ok' }));
    const fakeRailway = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportsAutoWiring: true, supportsHealthChecks: true, supportsCronSchedule: true,
        supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true,
        supportsObserve: true,
      },
      connect: async () => {},
      verify: async () => ({ success: true }),
      ensureProject,
      deploy,
      setEnvVars,
      observe,
      getDeployStatus: async () => ({ status: 'deployed', url: 'https://web-production.up.railway.app' }),
    };
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter: fakeRailway } as any);
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async provider => {
      expect(provider).toBe('fixture-imperative');
      return { success: true, adapter: fakeRailway } as any;
    });

    const plan = await t.call('hv_plan', { project: 'provider-switch-stash-app', env: 'production' });
    expect(plan.ok).toBe(true);
    expect(plan.data.scope).toBe('hosting-bindings');
    expect(plan.data.actions).toEqual([expect.objectContaining({ id: 'project:fixture-imperative', type: 'create' })]);

    let apply = await t.call('hv_apply', { project: 'provider-switch-stash-app', planId: plan.data.planId });
    expect(apply.ok).toBe(true);
    const previousHosting = {
      provider: 'fixture-hosting',
      projectId: 'gcp-project',
      services: { web: { serviceId: 'gcp-project-web' } },
    };
    if (retryNamespace) {
      expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: 'project:fixture-imperative', status: 'failed' }));
      expect(new EnvironmentRepository().findById(environment.id)!.platformBindings).toEqual({
        provider: 'fixture-imperative', services: {}, previousHosting,
      });
      expect(deploy).not.toHaveBeenCalled();
      expect(setEnvVars).not.toHaveBeenCalled();
      const retryPlan = await t.call('hv_plan', { project: 'provider-switch-stash-app', env: 'production' });
      expect(retryPlan.ok).toBe(true);
      expect(retryPlan.data.scope).toBe('hosting-bindings');
      expect(retryPlan.data.actions).toEqual([expect.objectContaining({ id: 'project:fixture-imperative', type: 'create' })]);
      apply = await t.call('hv_apply', { project: 'provider-switch-stash-app', planId: retryPlan.data.planId });
      expect(apply.ok).toBe(true);
    }
    expect(apply.data.receipts).toContainEqual(expect.objectContaining({ actionId: 'project:fixture-imperative', status: 'succeeded' }));
    expect(ensureProject).toHaveBeenCalledTimes(retryNamespace ? 2 : 1);
    expect(deploy).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();
    const updated = new EnvironmentRepository().findById(environment.id)!;
    expect(updated.platformBindings).toMatchObject({
      provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'rail-env',
      services: {}, previousHosting,
    });

    const observationsBeforeReplan = observe.mock.calls.length;
    const servicePlan = await t.call('hv_plan', { project: 'provider-switch-stash-app', env: 'production' });
    expect(servicePlan.ok).toBe(true);
    expect(observe.mock.calls.length).toBeGreaterThan(observationsBeforeReplan);
    expect(servicePlan.data.scope).toBe('full');
    // The old service remains in its cleanup scope. This is a new Railway
    // workload, not an attempt to reuse the Cloud Run service ID.
    expect(servicePlan.data.actions).toContainEqual(expect.objectContaining({ id: 'service:web', type: 'create' }));
    expect(servicePlan.data.actions).toContainEqual(expect.objectContaining({
      id: 'service:web:previous-destroy', type: 'destroy', requiresConfirm: true,
      resource: { kind: 'service', name: 'web', provider: 'fixture-hosting' },
    }));
    const persistedServicePlan = new RunRepository().findById(servicePlan.data.planId)!.plan as { actions: PlanAction[] };
    expect(persistedServicePlan.actions.find(action => action.id === 'service:web:previous-destroy')?.metadata)
      .toMatchObject({ serviceId: 'gcp-project-web', previousProvider: 'fixture-hosting' });
    const serviceApply = await t.call('hv_apply', { project: 'provider-switch-stash-app', planId: servicePlan.data.planId });
    expect(serviceApply.error).toBeUndefined();
    expect(serviceApply).toMatchObject({ ok: true });
    // Whole-plan confirmation still applies: until the separately retained
    // cleanup is authorized, neither it nor the new workload may mutate.
    expect(serviceApply.data.receipts).toContainEqual(expect.objectContaining({ actionId: 'service:web', status: 'aborted' }));
    expect(serviceApply.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:web:previous-destroy', status: 'skipped_requires_confirm',
    }));
    expect(deploy).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();
    expect(new EnvironmentRepository().findById(environment.id)!.platformBindings).toMatchObject({
      provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'rail-env',
      services: {}, previousHosting,
    });
    await t.close();
  });
});
