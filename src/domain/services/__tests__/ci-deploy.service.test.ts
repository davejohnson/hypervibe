import { AuditRepository } from '../../../adapters/db/repositories/audit.repository.js';
import { mockManagedPublication } from './managed-publication.test-utils.js';
import '../../../application/providers.js';
import * as githubCredentialActivation from '../../../adapters/providers/github/github-credential-activation.js';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../../test/imperative-fixture-provider.js';
import { createHash } from 'crypto';
import { gunzipSync } from 'node:zlib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parse, stringify } from 'yaml';
import { makePlanReport } from '../../plan/plan-report.js';
import { renderPlanReportHtml } from '../../../presentation/plan-report-html.js';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import '../../../adapters/providers/gcp/cloudrun.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { ComponentRepository } from '../../../adapters/db/repositories/component.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { GitHubAdapter } from '../../../adapters/providers/github/github.adapter.js';
import { AdapterFactory } from '../adapter.factory.js';
import { SpecStore } from '../../spec/spec.store.js';
import { providerRegistry } from '../../registry/provider.registry.js';
import { environmentSpecSchema } from '../../spec/spec.schema.js';
import { buildBranchDeployWorkflow, resolveBranchDeployTargets } from '../github-ops.service.js';
import type { Project } from '../../entities/project.entity.js';
import {
  applyGitHubActionsAppliedSpecHash,
  applyGitHubActionsDeploy as applyDeploy,
  applyGitHubActionsRelease,
  environmentUsesGitHubActionsDeploy,
  githubActionsWorkflowInputHash,
  githubCiDeployPermissionProblem,
  observeManagedWorkflowFiles,
  resolveManagedWorkflowContract,
  managedWorkflowPublicationBranch,
  missingProviderSecretsMessage,
  planGitHubActionsAppliedSpecHash,
  planGitHubActionsDeploy,
  planGitHubActionsRelease,
  providerSecretsForGitHubActions,
  requiredProviderSecretNamesForGitHubActions,
  workflowFiles,
  workflowFilesContentHash,
} from '../ci-deploy.service.js';
import {
  environmentDeploymentContractHash,
  legacyEnvironmentDeploymentContractHash,
} from '../deployment-contract.service.js';
import {
  IOS_RELEASE_REQUIRED_SECRETS,
  MATCH_SIGNING_REQUIRED_SECRETS,
} from '../ios-release-workflow.service.js';
import {
  loadAppStorePluginModule,
  registerAppStorePluginForTest,
  unregisterAppStorePluginForTest,
} from '../../../test/appstore-plugin-fixture.js';
import type { PlanAction } from '../../plan/plan.types.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const appStorePluginMod = await loadAppStorePluginModule();

// Synthetic hosting isolates orchestration safety from removed cloud resource CRUD.
const fixtureHostingMetadata = providerRegistry.getMetadata('cloudrun')!;
const fixtureCiSteps = (target: Parameters<NonNullable<NonNullable<typeof fixtureHostingMetadata.orchestration>['ci']>['buildGitHubActionsSteps']>[0]) => ({
  steps: `      - name: Deploy fixture\n        id: deploy\n        run: echo deploy ${target.environmentName}\n`,
  requiredSecrets: ['FIXTURE_CREDENTIALS', 'FIXTURE_PROJECT'],
  requiredVariables: [],
  releaseImageUri: 'ghcr.io/example/app@sha256:fixture',
});
providerRegistry.register({
  metadata: {
    ...fixtureHostingMetadata, name: 'fixture-hosting', displayName: 'Fixture hosting',
    credentialsSchema: providerRegistry.getMetadata('cloudrun')!.credentialsSchema,
    credentials: {},
    lifecycle: { hosting: { workloadKinds: ['web', 'worker', 'cron'], customDomains: 'unsupported', teardownBoundary: 'services' } },
    maturity: { lifecycle: { hosting: { status: 'ready-for-live' } } },
    orchestration: { ...fixtureHostingMetadata.orchestration, ci: {
      displayName: 'Fixture hosting',
      requiredSecrets: ['FIXTURE_CREDENTIALS', 'FIXTURE_PROJECT'],
      secretCredentialKeys: { FIXTURE_CREDENTIALS: 'credentials', FIXTURE_PROJECT: 'projectId' },
      buildGitHubActionsSteps: fixtureCiSteps,
    } },
  },
  factory: () => ({}),
  inspection: providerRegistry.get('cloudrun')!.inspection,
});


function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// Captured from the named historical Git revisions, not the current renderer.
// The accepted workflow envelope below is reconstructed; the gate artifacts and
// input-contract revisions stay frozen so removing the gate cannot erase RED.
const historicalBackupGates = JSON.parse(fs.readFileSync(
  new URL('./fixtures/historical-backup-deploy-gates.json', import.meta.url), 'utf8'
)) as {
  backupPolicy: { mode: 'daily'; runnerImage: string; credentialNames: string[] };
  fixtures: Array<{ rendererRevision: number; sourceCommit: string; step: { name: string; run: string } }>;
};

const CI_ENVIRONMENT_SPEC = {
  hosting: { provider: 'fixture-imperative' },
  services: { web: {} },
  deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
};
const MANAGED_WORKFLOW_BRANCH = managedWorkflowPublicationBranch('production');
const IOS_ENVIRONMENT_SPEC = environmentSpecSchema.parse({
  ...CI_ENVIRONMENT_SPEC,
  ios: {
    bundleId: 'com.example.billforge',
    testflight: { groups: { beta: {} } },
    release: {
      services: ['web'],
      build: {
        workingDirectory: 'apps/ios',
        command: 'make ipa',
        ipaPath: 'build/Billforge.ipa',
      },
      signing: { provider: 'match' },
      testflight: { groups: ['beta'] },
    },
  },
});
const APP_STORE_CREDENTIALS = {
  keyId: 'KEY1',
  issuerId: 'ISSUER1',
  privateKey: 'private-material-super-secret',
};

function seedProjectWithSpec(): {
  project: Project;
  projectRepo: ProjectRepository;
  envRepo: EnvironmentRepository;
  environmentId: string;
} {
  const projectRepo = new ProjectRepository();
  const envRepo = new EnvironmentRepository();
  const project = projectRepo.create({
    name: 'billforge',
    defaultPlatform: 'fixture-imperative',
    gitRemoteUrl: 'https://github.com/davejohnson/billforge',
  });
  const environment = envRepo.create({
    projectId: project.id,
    name: 'production',
    platformBindings: {
      provider: 'fixture-imperative',
      projectId: 'rail-project',
      environmentId: 'rail-env',
      services: { web: { serviceId: 'rail-web' } },
    },
  });
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    environments: { production: CI_ENVIRONMENT_SPEC },
  });
  return { project: projectRepo.findById(project.id)!, projectRepo, envRepo, environmentId: environment.id };
}

function seedVerifiedConnections(options: { github?: boolean } = {}): void {
  const connectionRepo = new ConnectionRepository();
  const secretStore = getSecretStore();
  const railway = connectionRepo.create({
    provider: 'fixture-imperative',
    credentialsEncrypted: secretStore.encryptObject({ apiToken: 'railway-token' }),
  });
  connectionRepo.updateStatus(railway.id, 'verified');
  if (options.github !== false) {
    const github = connectionRepo.create({
      provider: 'github',
      credentialsEncrypted: secretStore.encryptObject({
        apiToken: 'gh-token',
        login: 'davejohnson',
        packageReadToken: 'pkg-token',
      }),
    });
    connectionRepo.updateStatus(github.id, 'verified');
  }
}

function expectedWorkflow(project: Project) {
  const { targets, migrationFor } = resolveBranchDeployTargets(project);
  const migration = migrationFor(targets[0]!);
  return buildBranchDeployWorkflow('fixture-imperative', targets[0], migration);
}

function expectedWorkflowInputHash(project: Project): string {
  const { targets, migrationFor } = resolveBranchDeployTargets(project);
  const migration = migrationFor(targets[0]!);
  return githubActionsWorkflowInputHash({
    provider: 'fixture-imperative',
    target: targets[0],
    migration,
  });
}

function reviewedDeployAction(
  project: Project,
  environmentSpec: ReturnType<typeof environmentSpecSchema.parse>,
  publicationOnly: boolean,
  additionalSecretValues: Record<string, string> = {}
): PlanAction {
  const { targets, migrationFor } = resolveBranchDeployTargets(project);
  const target = targets.find((candidate) => candidate.environmentName === 'production')!;
  const migration = migrationFor(target);
  const workflow = buildBranchDeployWorkflow(
    environmentSpec.hosting.provider,
    target,
    migration,
    environmentSpec.ios
  );
  const secretValues = {
    FIXTURE_API_TOKEN: 'railway-token',
    IMAGE_REGISTRY_USERNAME: 'davejohnson',
    IMAGE_REGISTRY_TOKEN: 'pkg-token',
    ...additionalSecretValues,
  };
  return {
    id: 'ci:github-actions:production:deploy-branch',
    type: 'update',
    resource: { kind: 'ci', name: 'deploy-branch:production', provider: 'github' },
    verified: true,
    reason: 'test reviewed action',
    metadata: {
      operation: 'githubActionsDeployBranch',
      ...(publicationOnly ? { workflowPublicationRequired: true } : {}),
      ...(!publicationOnly
        ? {
            desiredEnvironmentSecretHashes: Object.fromEntries(
              Object.entries(secretValues).map(([name, value]) => [name, sha256(value)])
            ),
            reviewedEnvironmentSecrets: [...new Set([
              ...Object.keys(secretValues),
              ...(workflow.requiredSecrets.includes('DATABASE_URL') ? ['DATABASE_URL'] : []),
            ])].sort(),
          }
        : {}),
      workflow: {
        path: workflow.path,
        inputHash: githubActionsWorkflowInputHash({
          provider: environmentSpec.hosting.provider,
          target,
          migration,
          ios: environmentSpec.ios,
        }),
        aggregateContentHash: workflowFilesContentHash(workflowFiles(workflow)),
        observedHashes: Object.fromEntries(workflowFiles(workflow).map(file => [file.path, null])),
        retiredPaths: [],
      },
    },
  };
}

function syncedBinding(
  project: Project,
  workflowContent: string,
  additionalSecrets: Record<string, string> = {}
) {
  const secretValues = {
    FIXTURE_API_TOKEN: 'railway-token',
    IMAGE_REGISTRY_USERNAME: 'davejohnson',
    IMAGE_REGISTRY_TOKEN: 'pkg-token',
    ...additionalSecrets,
  };
  return {
    contentHash: sha256(workflowContent),
    inputHash: expectedWorkflowInputHash(project),
    managedPaths: [expectedWorkflow(project).path],
    syncedEnvironmentSecrets: Object.keys(secretValues),
    syncedEnvironmentSecretHashes: Object.fromEntries(
      Object.entries(secretValues).map(([name, value]) => [name, sha256(value)])
    ),
  };
}

function configureIosRelease(project: Project) {
  // Register synchronously using preloaded plugin module
  void appStorePluginMod;
  const environmentSpec = IOS_ENVIRONMENT_SPEC;
  const ios = environmentSpec.ios!;
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    environments: { production: environmentSpec },
  });
  const connections = new ConnectionRepository();
  const appStore = connections.create({
    provider: 'appstoreconnect',
    scope: ios.bundleId,
    credentialsEncrypted: getSecretStore().encryptObject(APP_STORE_CREDENTIALS),
  });
  connections.updateStatus(appStore.id, 'verified');

  const { targets, migrationFor } = resolveBranchDeployTargets(project);
  const target = targets.find((candidate) => candidate.environmentName === 'production')!;
  const migration = migrationFor(target);
  const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration, ios);
  const files = workflowFiles(workflow);
  return {
    appStoreConnectionId: appStore.id,
    environmentSpec,
    workflow,
    binding: {
      ...syncedBinding(project, workflow.content),
      contentHash: workflowFilesContentHash(files),
      inputHash: githubActionsWorkflowInputHash({
        provider: 'fixture-imperative',
        target,
        migration,
        ios,
      }),
      managedPaths: files.map((file) => file.path),
    },
  };
}

function mockLiveWorkflowFiles(workflow: ReturnType<typeof expectedWorkflow>) {
  const files = new Map<string, string | null>(
    workflowFiles(workflow).map((file) => [file.path, file.content])
  );
  const read = vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
    .mockImplementation(async (_owner, _repo, filePath) => files.get(filePath) ?? null);
  return { files, read };
}

function acceptWorkflow(
  project: Project,
  envRepo: EnvironmentRepository,
  environmentId: string,
  workflow: ReturnType<typeof expectedWorkflow>,
  options: {
    acceptedContent?: string;
    liveContent?: string;
    binding?: Partial<ReturnType<typeof syncedBinding>>;
  } = {}
): void {
  const acceptedContent = options.acceptedContent ?? workflow.content;
  envRepo.updatePlatformBindings(environmentId, {
    ci: {
      deployBranch: {
        [workflow.path]: options.binding ?? syncedBinding(project, acceptedContent),
      },
    },
  });
  vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
    .mockResolvedValue(options.liveContent ?? acceptedContent);
}

function seedAcceptedRelease(options: {
  environmentSpec?: ReturnType<typeof environmentSpecSchema.parse>;
  liveContent?: (workflow: ReturnType<typeof expectedWorkflow>) => string;
} = {}) {
  const seeded = seedProjectWithSpec();
  seedVerifiedConnections();
  if (options.environmentSpec) {
    new SpecStore().replace(seeded.project, {
      version: 1,
      project: seeded.project.name,
      environments: { production: options.environmentSpec },
    });
  }
  const spec = new SpecStore().get(seeded.project)!.spec;
  const workflow = expectedWorkflow(seeded.project);
  acceptWorkflow(seeded.project, seeded.envRepo, seeded.environmentId, workflow, {
    liveContent: options.liveContent?.(workflow),
  });
  return {
    ...seeded,
    spec,
    workflow,
    workflowInputHash: expectedWorkflowInputHash(seeded.project),
    workflowContentHash: workflowFilesContentHash(workflowFiles(workflow)),
  };
}

function reviewedReleaseParams(
  release: ReturnType<typeof seedAcceptedRelease>,
  overrides: Partial<Parameters<typeof applyGitHubActionsRelease>[0]> = {}
): Parameters<typeof applyGitHubActionsRelease>[0] {
  return {
    project: release.project,
    environmentName: 'production',
    environmentSpec: release.spec.environments.production,
    workflow: release.workflow.path,
    ref: release.workflow.branch,
    targetSha: 'b'.repeat(40),
    workflowInputHash: release.workflowInputHash,
    workflowContentHash: release.workflowContentHash,
    ...overrides,
  };
}

function mockVerifiedGitHub(): void {
  vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
    success: true,
    login: 'davejohnson',
    scopes: ['repo', 'workflow'],
  });
}

function configureToolMigrations(project: Project) {
  const environmentSpec = environmentSpecSchema.parse({
    ...CI_ENVIRONMENT_SPEC,
    database: { provider: 'fixture-imperative', engine: 'postgres' },
    migrations: { mode: 'tool', runInDeploy: true, command: 'npm run migrate' },
  });
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    runtime: { kind: 'node', version: '24', installCommand: 'npm ci --omit=dev' },
    environments: { production: environmentSpec },
  });
  return environmentSpec;
}

const applyGitHubActionsDeploy = (params: Parameters<typeof applyDeploy>[0]) =>
  applyDeploy(params, new AuditRepository());

describe('ci-deploy.service', () => {
  let tempDir: string;

  beforeEach(async () => {
    await registerAppStorePluginForTest();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-ci-deploy-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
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
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('renders only the selected environment’s migration, regardless of declaration order', async () => {
    const { project, envRepo, environmentId } = seedProjectWithSpec();
    envRepo.create({ projectId: project.id, name: 'staging', platformBindings: {
      provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'stage-env', services: { web: { serviceId: 'stage-web' } },
    } });
    const compile = (stagingFirst: boolean, productionCommand?: string, stagingCommand = 'npm run stage') => {
      const production = environmentSpecSchema.parse({ ...CI_ENVIRONMENT_SPEC, production: true,
        migrations: productionCommand ? { mode: 'tool', command: productionCommand } : { mode: 'none' } });
      const staging = environmentSpecSchema.parse({ ...CI_ENVIRONMENT_SPEC, production: false,
        migrations: { mode: 'tool', command: stagingCommand } });
      new SpecStore().replace(project, { version: 1, project: project.name,
        runtime: { kind: 'node', version: '24', installCommand: 'npm ci' },
        environments: stagingFirst ? { staging, production } : { production, staging } });
      const contract = resolveManagedWorkflowContract({ project, environmentName: 'production', environmentSpec: production }, 'publish');
      if (!contract.ok) throw new Error(contract.error);
      const steps = parse(contract.workflow.content).jobs.deploy.steps as { name?: string; run?: string }[];
      return { workflow: contract.workflow, commands: steps.filter(step => step.name === 'Run migrations').map(step => step.run),
        needsDatabase: contract.workflow.requiredSecrets.includes('DATABASE_URL'), program: contract.target.programFingerprint,
        input: contract.inputHash, content: contract.renderedContentHash };
    };
    const disabled = compile(true);
    expect(disabled).toMatchObject({ commands: [], needsDatabase: false });
    expect(compile(false, undefined, 'npm run different')).toEqual(disabled);
    const enabled = compile(true, 'npm run production');
    expect(enabled).toMatchObject({ commands: ['npm run production'], needsDatabase: true });
    expect(compile(false, 'npm run production')).toEqual(enabled);
    expect(enabled.program).not.toEqual(disabled.program);

    // Recreate the old selection on an installation that accepted staging's command for production.
    seedVerifiedConnections();
    const wrong = compile(true, 'npm run stage');
    const previous = wrong.workflow;
    acceptWorkflow(project, envRepo, environmentId, previous, {
      binding: { inputHash: wrong.input, contentHash: wrong.content, managedPaths: [previous.path] },
    });
    compile(true);
    const environmentSpec = new SpecStore().get(project)!.spec.environments.production!;
    const plan = await planGitHubActionsDeploy({ project, environmentName: 'production', environmentSpec, environment: envRepo.findById(environmentId) });
    expect(plan.action?.metadata?.workflowPublicationRequired).toBe(true);
  });

  describe('requiredProviderSecretNamesForGitHubActions', () => {
    it('returns Railway API token plus GHCR pull credentials for railway', () => {
      expect(requiredProviderSecretNamesForGitHubActions('fixture-imperative')).toEqual([
        'FIXTURE_API_TOKEN',
        'IMAGE_REGISTRY_USERNAME',
        'IMAGE_REGISTRY_TOKEN',
      ]);
    });

    it('returns no secrets for unknown providers', () => {
      expect(requiredProviderSecretNamesForGitHubActions('vercel')).toEqual([]);
    });
  });

  describe('providerSecretsForGitHubActions', () => {
    it('uses only the exact repository-scoped cloud connection ahead of global fallback', () => {
      const connectionRepo = new ConnectionRepository();
      const secretStore = getSecretStore();
      const add = (scope: string | undefined, projectId: string) => {
        const connection = connectionRepo.create({
          provider: "fixture-hosting",
          scope,
          credentialsEncrypted: secretStore.encryptObject({
            credentials: `credentials-for-${projectId}`,
            projectId,
          }),
        });
        connectionRepo.updateStatus(connection.id, 'verified');
      };
      add(undefined, 'global-project');
      add('davejohnson/other-app', 'other-project');
      add('davejohnson/billforge', 'billforge-project');

      expect(providerSecretsForGitHubActions("fixture-hosting", {
        githubRepo: 'davejohnson/billforge',
      })).toEqual([
        { name: "FIXTURE_CREDENTIALS", value: 'credentials-for-billforge-project' },
        { name: "FIXTURE_PROJECT", value: 'billforge-project' },
      ]);
    });

    it('does not use credentials scoped to a different repository', () => {
      const connectionRepo = new ConnectionRepository();
      const secretStore = getSecretStore();
      const connection = connectionRepo.create({
        provider: "fixture-hosting",
        scope: 'davejohnson/other-app',
        credentialsEncrypted: secretStore.encryptObject({
          credentials: 'other-credentials',
          projectId: 'other-project',
        }),
      });
      connectionRepo.updateStatus(connection.id, 'verified');

      expect(providerSecretsForGitHubActions("fixture-hosting", {
        githubRepo: 'davejohnson/billforge',
      })).toEqual([]);
    });
  });

  describe('missingProviderSecretsMessage', () => {
    it('includes connection guidance when provider API secrets are missing', () => {
      const message = missingProviderSecretsMessage('fixture-imperative', ['FIXTURE_API_TOKEN']);
      expect(message).toContain('Missing provider secrets: FIXTURE_API_TOKEN.');
      expect(message).toContain('Connect and verify fixture-imperative');
      expect(message).toContain('Fixture Hosting API token');
      expect(message).not.toContain('GHCR');
    });

    it('asks an app needing private package pulls to sign in to GitHub first, then for the one pasted image key', () => {
      const message = missingProviderSecretsMessage('fixture-imperative', ['IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'], { scope: 'acme/storefront' });
      expect(message).toContain('Missing provider secrets: IMAGE_REGISTRY_USERNAME, IMAGE_REGISTRY_TOKEN.');
      expect(message).toContain('Sign in to GitHub with hv_connections provider="github" scope="acme/storefront" action="connect".');
      expect(message).toContain('Fixture Hosting then needs one pasted GitHub key (read:packages) to pull the app\'s private image');
      expect(message).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|scopes=repo|combined/);
      expect(message).not.toContain('Connect and verify fixture-imperative');
    });

    it('includes both guidance blocks when API and registry secrets are missing', () => {
      const message = missingProviderSecretsMessage('fixture-imperative', ['FIXTURE_API_TOKEN', 'IMAGE_REGISTRY_TOKEN']);
      expect(message).toContain('Connect and verify fixture-imperative');
      expect(message).toContain('Fixture Hosting then needs one pasted GitHub key (read:packages)');
    });

  });

  describe('githubCiDeployPermissionProblem', () => {
    it('returns null when no scopes are reported', () => {
      expect(githubCiDeployPermissionProblem({}, { connectionScope: null })).toBeNull();
      expect(githubCiDeployPermissionProblem({ scopes: [] }, { connectionScope: null })).toBeNull();
    });

    it('sends an older pasted key that lacks access to the sign-in instead of asking for another key', () => {
      const problem = githubCiDeployPermissionProblem(
        { scopes: ['read:packages'] },
        { connectionScope: 'davejohnson/billforge' }
      );
      expect(problem).not.toBeNull();
      expect(problem!.missingScopes).toEqual(['repo', 'workflow']);
      expect(problem!.hint).toContain('cannot set up deploys (it lacks repo, workflow)');
      expect(problem!.hint).toContain('Sign in instead with hv_connections provider="github" action="connect".');
      expect(problem!.hint).toContain('hv_connections provider="github" scope="davejohnson/billforge" action="remove"');
      expect(problem!.hint).not.toContain('github.com/settings/');
    });

    it('names the saved key that actually matched, and what removing it affects', () => {
      // An owner-wide key is the one in use for acme/shop; nothing is saved under acme/shop itself.
      const ownerWide = githubCiDeployPermissionProblem({ scopes: ['read:packages'] }, { connectionScope: 'acme/*' })!.hint;
      expect(ownerWide).toContain('hv_connections provider="github" scope="acme/*" action="remove"');
      expect(ownerWide).not.toContain('scope="acme/shop"');
      expect(ownerWide).toContain('every acme repository');

      const unscoped = githubCiDeployPermissionProblem({ scopes: ['read:packages'] }, { connectionScope: null })!.hint;
      expect(unscoped).toContain('Signing in replaces it');
      expect(unscoped).not.toContain('action="remove"');
    });

    it('returns null when repo and workflow scopes are both present', () => {
      expect(githubCiDeployPermissionProblem({ scopes: ['repo', 'workflow', 'read:packages'] }, { connectionScope: null })).toBeNull();
    });
  });

  describe('environmentUsesGitHubActionsDeploy', () => {
    it('is true for branch strategy with trigger unset (defaults to ci)', () => {
      const spec = environmentSpecSchema.parse({
        hosting: { provider: 'fixture-imperative' },
        deploy: { strategy: 'branch' },
      });
      expect(environmentUsesGitHubActionsDeploy(spec)).toBe(true);
    });

    it('is true for branch strategy with trigger ci', () => {
      const spec = environmentSpecSchema.parse({
        hosting: { provider: 'fixture-imperative' },
        deploy: { strategy: 'branch', trigger: 'ci' },
      });
      expect(environmentUsesGitHubActionsDeploy(spec)).toBe(true);
    });

    it('is false for branch strategy with trigger native', () => {
      const spec = environmentSpecSchema.parse({
        hosting: { provider: 'fixture-imperative' },
        deploy: { strategy: 'branch', trigger: 'native' },
      });
      expect(environmentUsesGitHubActionsDeploy(spec)).toBe(false);
    });

    it('is false for manual strategy and for specs without deploy', () => {
      const manual = environmentSpecSchema.parse({
        hosting: { provider: 'fixture-imperative' },
        deploy: { strategy: 'manual' },
      });
      expect(environmentUsesGitHubActionsDeploy(manual)).toBe(false);
      const noDeploy = environmentSpecSchema.parse({ hosting: { provider: 'fixture-imperative' } });
      expect(environmentUsesGitHubActionsDeploy(noDeploy)).toBe(false);
    });
  });

  describe('planGitHubActionsDeploy', () => {
    const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);

    it('explains the loss of push deployments before approving a regenerated workflow', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const migration = migrationFor(targets[0]!);
      const preview = { ...targets[0]!, kind: 'development' as const, autoDeployOnPush: true };
      const previous = buildBranchDeployWorkflow('fixture-imperative', preview, migration);
      acceptWorkflow(project, envRepo, environmentId, previous, { binding: {
        contentHash: sha256(previous.content), inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target: preview, migration }),
      } });
      const changedSpec = environmentSpecSchema.parse({ ...CI_ENVIRONMENT_SPEC, services: { web: { startCommand: 'npm run serve' } } });
      new SpecStore().replace(project, { version: 1, project: project.name, environments: { production: changedSpec } });
      const params = { project, environmentName: 'production', environmentSpec: changedSpec, environment: envRepo.findById(environmentId) };
      const plan = await planGitHubActionsDeploy(params);
      expect(plan.action?.metadata?.workflowPublicationRequired).toBe(true);
      const report = makePlanReport({ planId: 'test', project: 'example', environment: 'production', scope: 'full', actions: [plan.action] });
      const overview = renderPlanReportHtml(report).split('id="action-')[0];
      expect(overview).toMatch(/<span role="listitem">[^<]*production[^<]*<\/span>/);
      expect(overview).toContain('deploy.autoDeploy=true');
      expect(plan.action?.reason).toContain('deploy.autoDeploy=true');
      expect(plan.action?.reason).toContain('production=false');
      mockVerifiedGitHub();
      const { createPull } = mockManagedPublication(1);
      vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue({ sha: 'previous', content: previous.content });
      await applyGitHubActionsDeploy({ ...params, action: plan.action!, authority: 'publication-only' });
      expect(createPull.mock.calls[0]?.[2].body).toContain('pushing code will no longer deploy to “production”');
      expect(createPull.mock.calls[0]?.[2].body).toContain('deploy.autoDeploy=true');

      // Following either spec instruction (deploy.autoDeploy=true or production=false) preserves push deploys and clears the notice.
      for (const keepPushSpec of [
        environmentSpecSchema.parse({ ...changedSpec, deploy: { ...changedSpec.deploy, autoDeploy: true } }),
        environmentSpecSchema.parse({ ...changedSpec, production: false }),
      ]) {
        new SpecStore().replace(project, { version: 1, project: project.name, environments: { production: keepPushSpec } });
        const kept = await planGitHubActionsDeploy({ ...params, environmentSpec: keepPushSpec });
        expect(kept.action?.reason).not.toContain('no longer deploy');
        expect((kept.action?.metadata?.workflow as { autoDeployOnPush?: boolean } | undefined)?.autoDeployOnPush).toBe(true);
      }
    });

    it('returns no action when the environment does not use GitHub Actions deploys', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      const manualSpec = environmentSpecSchema.parse({
        hosting: { provider: 'fixture-imperative' },
        deploy: { strategy: 'manual' },
      });
      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: manualSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(result.action).toBeUndefined();
      expect(result.warnings).toEqual([]);
    });

    it('warns without an action when the hosting provider is unsupported', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      const unsupportedSpec = environmentSpecSchema.parse({
        hosting: { provider: 'vercel' },
        deploy: { strategy: 'branch', trigger: 'ci' },
      });
      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: unsupportedSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(result.action).toBeUndefined();
      expect(result.warnings).toEqual([
        'GitHub Actions branch deploys are not supported for provider "vercel".',
      ]);
    });

    it('warns without an action when the project has no GitHub remote', async () => {
      const projectRepo = new ProjectRepository();
      const project = projectRepo.create({ name: 'no-remote-project', defaultPlatform: 'fixture-imperative' });
      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: null,
      });
      expect(result.action).toBeUndefined();
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('no GitHub remote');
    });

    it('plans a create action when the workflow file does not exist on GitHub', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
        dependsOn: ['service:web'],
      });

      expect(result.warnings).toEqual([]);
      expect(result.action).toMatchObject({
        id: 'ci:github-actions:production:deploy-branch',
        type: 'create',
        resource: { kind: 'ci', name: 'deploy-branch:production', provider: 'github' },
        verified: true,
        reason: `GitHub Actions deploy workflow ${workflow.path} is missing`,
        dependsOn: ['service:web'],
      });
      expect(result.action?.metadata).toMatchObject({
        operation: 'githubActionsDeployBranch',
        repository: 'davejohnson/billforge',
        provider: 'fixture-imperative',
      });
      expect(result.action?.metadata?.missingProviderSecrets).toBeUndefined();
      expect((result.action?.metadata?.workflow as { aggregateContentHash: string }).aggregateContentHash)
        .toBe(workflowFilesContentHash(workflowFiles(workflow)));
    });

    it('blocks planning before workflow or secret observation when the deploy branch is not the repository default', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const nonDefaultSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        deploy: { ...CI_ENVIRONMENT_SPEC.deploy, branch: 'release' },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: nonDefaultSpec },
      });
      const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent');

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: nonDefaultSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        verified: false,
        metadata: { workflowPublicationRequired: true },
      });
      expect(result.warnings.join('\n')).toContain(
        'deploy branch "release" must match repository default branch "main"'
      );
      expect(getFileContent).not.toHaveBeenCalled();
      expect(GitHubAdapter.prototype.listEnvironmentSecrets).not.toHaveBeenCalled();
    });

    it('does not require beta workflows or Apple/build credentials for a promotion-only target', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse({...IOS_ENVIRONMENT_SPEC,
        ios: {...IOS_ENVIRONMENT_SPEC.ios, release: {...IOS_ENVIRONMENT_SPEC.ios!.release, trigger: 'manual', promoteFrom: 'staging'}}});
      new SpecStore().replace(project, {version: 1, project: project.name,
        environments: {production: environmentSpec, staging: IOS_ENVIRONMENT_SPEC}});
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const target = targets.find(value => value.environmentName === 'production')!;
      const migration = migrationFor(target);
      const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration, environmentSpec.ios);
      expect(workflow.companionFiles ?? []).toEqual([]);
      expect(workflow.requiredSecrets).not.toContain('APP_STORE_CONNECT_PRIVATE_KEY');
      expect(workflow.requiredSecrets).not.toContain('MATCH_PASSWORD');
      acceptWorkflow(project, envRepo, environmentId, workflow, {binding: {...syncedBinding(project, workflow.content),
        managedPaths: [workflow.path], inputHash: githubActionsWorkflowInputHash({provider: 'fixture-imperative', target, migration, ios: environmentSpec.ios})}});
      mockVerifiedGitHub();
      const result = await planGitHubActionsDeploy({project, environmentName: 'production', environmentSpec,
        environment: envRepo.findById(environmentId)});
      expect(result.action?.type).toBe('noop');
      expect(result.warnings.join(' ')).not.toMatch(/App Store|MATCH_PASSWORD|APP_STORE/);
    });

    it('plans managed iOS companion files before resolving environment secrets', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { environmentSpec } = configureIosRelease(project);
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
      const listEnvironmentSecrets = vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets')
        .mockResolvedValue([]);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'create',
        metadata: {
          workflow: {
            companionPaths: [
              '.github/workflows/hypervibe-ios-release-production.yml',
            ],
          },
        },
      });
      expect(result.action?.reason).toContain('managed GitHub Actions release files');
      expect(listEnvironmentSecrets).not.toHaveBeenCalled();
      expect(JSON.stringify(result.action)).not.toContain('private-material-super-secret');
    });

    it.each([
      ['modified', '# modified iOS companion\n', 'update', 'differs from desired content'],
      ['missing', null, 'create', 'managed GitHub Actions release files are missing'],
    ] as const)('publishes when the primary workflow is unchanged but the iOS companion is %s', async (
      _case,
      companionContent,
      expectedType,
      expectedReason
    ) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { environmentSpec, workflow, binding } = configureIosRelease(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      const companion = workflow.companionFiles![0]!;
      const live = mockLiveWorkflowFiles(workflow);
      live.files.set(companion.path, companionContent);
      const listEnvironmentSecrets = vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets');

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: expectedType,
        verified: true,
        metadata: { workflowPublicationRequired: true },
      });
      expect(result.action?.reason).toContain(expectedReason);
      expect(live.read).toHaveBeenCalledWith(
        'davejohnson',
        'billforge',
        workflow.path,
        'main'
      );
      expect(listEnvironmentSecrets).not.toHaveBeenCalled();
    });

    it('recovers the exact installed preview trigger from accepted inputs for an unmarked environment', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const migration = migrationFor(targets[0]!);
      const preview = { ...targets[0]!, kind: 'development' as const, autoDeployOnPush: true };
      const workflow = buildBranchDeployWorkflow('fixture-imperative', preview, migration);
      const inputHash = githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target: preview, migration });
      acceptWorkflow(project, envRepo, environmentId, workflow, { binding: { inputHash, contentHash: sha256(workflow.content) } });
      const select = { project, environmentName: 'production', environmentSpec, environment: envRepo.findById(environmentId) };
      for (const intent of ['use-installed', 'publish', 'rollback'] as const) {
        const contract = resolveManagedWorkflowContract(select, intent);
        if (!contract.ok) throw new Error(contract.error);
        expect(contract.target.autoDeployOnPush).toBe(true);
        expect(contract.workflow.content).toEqual(workflow.content);
        const observed = await observeManagedWorkflowFiles({ adapter: new GitHubAdapter(), owner: 'example', repo: 'app', contract });
        expect(observed.acceptance).not.toBe('drift');
      }
      new SpecStore().replace(project, { version: 1, project: project.name, environments: { production: { ...CI_ENVIRONMENT_SPEC, production: true } } });
      const guarded = resolveManagedWorkflowContract({ ...select, environmentSpec: { ...environmentSpec, production: true } });
      if (!guarded.ok) throw new Error(guarded.error);
      expect(guarded.target.autoDeployOnPush).toBe(false);
      expect(guarded.workflow.content).toContain('Verify production branch head');
    });

    it.each(['implicit staging', 'explicit staging', 'explicit qa'])('accepts the published %s promotion for rollback while its upgrade is reviewed', async mode => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const source = mode === 'explicit qa' ? 'qa' : 'staging';
      const explicit = mode !== 'implicit staging';
      const production = explicit ? { ...CI_ENVIRONMENT_SPEC, deploy: { ...CI_ENVIRONMENT_SPEC.deploy, promoteFrom: source } } : CI_ENVIRONMENT_SPEC;
      new SpecStore().replace(project, {
        version: 1, project: project.name,
        environments: { production, [source]: CI_ENVIRONMENT_SPEC },
      });
      envRepo.create({ projectId: project.id, name: source, platformBindings: {
        provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'stage-env', services: { web: { serviceId: 'stage-web' } },
      } });
      // Archived output and accepted input hash from 9a2c3f88, with this unchanged spec.
      const archivedStaging = gunzipSync(fs.readFileSync(new URL('./fixtures/published-staging-promotion.yml.gz', import.meta.url))).toString();
      // The same historical renderer changed only these source references and its native bindings fingerprint for qa.
      const acceptedContent = source === 'staging' ? archivedStaging : archivedStaging.replaceAll('staging', 'qa')
        .replace('d3c5b62156a19cb15f861b4cf7c6b4aa1df047f742b46db762b71f0e10f2c717', '35bd5be6d7a12a719827ea4f29da93d36233f234faed572e06ce971dfebf0340');
      if (source === 'qa') expect(sha256(acceptedContent)).toBe('1ba68f177e6cc2c2f51531a15336382c24f41b68f3c2f320d5e1b96f8c9a94b2');
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const target = targets.find(target => target.environmentName === 'production')!;
      const migration = migrationFor(target);
      const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
      const historical = resolveBranchDeployTargets(project, { target: 'production', source }, 'production');
      const promoted = historical.targets.find(candidate => candidate.environmentName === 'production')!;
      const oldHash = githubActionsWorkflowInputHash({
        provider: 'fixture-imperative',
        target: promoted,
        migration: historical.migrationFor(promoted),
      }, 0, 9);
      acceptWorkflow(project, envRepo, environmentId, workflow, { acceptedContent,
        binding: { contentHash: sha256(acceptedContent), inputHash: oldHash, managedPaths: [workflow.path] } });
      const params = { project, environmentName: 'production', environmentSpec, environment: envRepo.findById(environmentId) };
      expect(workflow.content.includes('Verify promotion release evidence')).toBe(explicit);
      const installed = resolveManagedWorkflowContract(params, 'rollback');
      if (!installed.ok) throw new Error(installed.error);
      expect(installed.inputHash).toBe(oldHash);
      expect(installed.workflow.promoteFromEnvironment).toBe(source);
      const observed = await observeManagedWorkflowFiles({ adapter: new GitHubAdapter(), owner: 'example', repo: 'app', contract: installed });
      expect(observed.acceptance).toBe('pinned');
      // This installation predates the branch-head check required for a new production release.
      const release = await planGitHubActionsRelease(params);
      expect(release.action?.metadata?.blockedReason).toBe('github_release_workflow_drift');

      const plan = await planGitHubActionsDeploy(params);
      expect(plan.action).toMatchObject({ type: 'update', verified: true,
        metadata: { workflowPublicationRequired: true } });
      mockVerifiedGitHub();
      const { write, createPull } = mockManagedPublication(73);
      vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue({ sha: 'accepted-file', content: acceptedContent });
      const dispatch = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow');
      const publication = await applyGitHubActionsDeploy({ ...params, action: plan.action!, authority: 'publication-only' });
      expect(publication).toMatchObject({ success: false, status: 'pending' });
      expect(write.mock.calls[0][4]).toEqual([{path: workflow.path, content: workflow.content}]);
      expect(createPull.mock.calls[0][2]).toMatchObject({ base: 'main' });
      if (!explicit) {
        expect(plan.action!.reason).toContain('staging release');
        expect(createPull.mock.calls[0][2].body).toContain('staging release');
      }
      expect(dispatch).not.toHaveBeenCalled();

      vi.mocked(GitHubAdapter.prototype.getFileContent).mockResolvedValue(acceptedContent + '\n# edit');
      const edited = await observeManagedWorkflowFiles({ adapter: new GitHubAdapter(), owner: 'example', repo: 'app', contract: installed });
      expect(edited.acceptance).toBe('drift');

      acceptWorkflow(project, envRepo, environmentId, workflow, { acceptedContent,
        binding: { contentHash: sha256(acceptedContent), inputHash: 'a'.repeat(64), managedPaths: [workflow.path] } });
      const wrongBinding = resolveManagedWorkflowContract({ ...params, environment: envRepo.findById(environmentId) }, 'rollback');
      if (!wrongBinding.ok) throw new Error(wrongBinding.error);
      const unrecognized = await observeManagedWorkflowFiles({ adapter: new GitHubAdapter(), owner: 'example', repo: 'app', contract: wrongBinding });
      expect(unrecognized.acceptance).toBe('drift');
    });

    it.each([false, true])('keeps an exact installed promotion available during reviewed removal, including a source with an upstream release (%s)', async (hasUpstream) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      const store = new SpecStore();
      const staging = hasUpstream ? { ...CI_ENVIRONMENT_SPEC,
        deploy: { ...CI_ENVIRONMENT_SPEC.deploy, promoteFrom: 'review', autoDeploy: false } } : CI_ENVIRONMENT_SPEC;
      const spec = { version: 1, project: project.name, environments: {
        production: CI_ENVIRONMENT_SPEC, staging, ...(hasUpstream ? { review: CI_ENVIRONMENT_SPEC } : {}),
      } };
      const protectedProduction = { ...CI_ENVIRONMENT_SPEC, deploy: { ...CI_ENVIRONMENT_SPEC.deploy, promoteFrom: 'staging' } };
      store.replace(project, { ...spec, environments: { ...spec.environments, production: protectedProduction } });
      // Explicit promotion has the same execution inputs as the historical default. Use current versions of all other guards.
      const selection = { project, environmentName: 'production', environmentSpec };
      const protectedContract = resolveManagedWorkflowContract(selection);
      if (!protectedContract.ok) throw new Error(protectedContract.error);
      store.replace(project, spec);
      const desired = resolveManagedWorkflowContract(selection);
      if (!desired.ok) throw new Error(desired.error);
      const protectedTarget = { ...protectedContract.target, deploymentContractFingerprint: desired.target.deploymentContractFingerprint };
      const acceptedWorkflow = buildBranchDeployWorkflow('fixture-imperative', protectedTarget, { includeStep: false });
      const binding = { contentHash: sha256(acceptedWorkflow.content), inputHash: protectedContract.inputHash, managedPaths: [acceptedWorkflow.path] };
      acceptWorkflow(project, envRepo, environmentId, acceptedWorkflow, { binding });
      const inspect = async () => {
        const contract = resolveManagedWorkflowContract(selection);
        if (!contract.ok) throw new Error(contract.error);
        const observed = await observeManagedWorkflowFiles({ adapter: new GitHubAdapter(), owner: 'example', repo: 'app', contract });
        return { supported: contract.workflow.supportsImmutableRollback, inputHash: contract.inputHash, acceptance: observed.acceptance };
      };
      expect(await inspect()).toEqual({ supported: true, inputHash: protectedContract.inputHash, acceptance: 'pinned' });
      vi.mocked(GitHubAdapter.prototype.getFileContent).mockResolvedValue(acceptedWorkflow.content + '\n# unreviewed edit');
      expect((await inspect()).acceptance).toBe('drift');
      acceptWorkflow(project, envRepo, environmentId, acceptedWorkflow, { binding: { ...binding, inputHash: 'a'.repeat(64) } });
      expect((await inspect()).acceptance).toBe('drift');
      // A newly explicit opposite direction is valid. Trying the historical default would create a cycle.
      store.replace(project, { ...spec, environments: { ...spec.environments, staging: {
        ...CI_ENVIRONMENT_SPEC, deploy: { ...CI_ENVIRONMENT_SPEC.deploy, autoDeploy: false, promoteFrom: 'production' },
      } } });
      expect((await inspect()).acceptance).toBe('drift');
    });

    it.each([
      ['accepts current rendered bytes', 'rendered', 'noop', 'GitHub Actions deploy workflow is in sync'],
      ['keeps reviewed bytes pinned across renderer changes', 'pinned', 'noop', 'GitHub Actions deploy workflow is in sync with its reviewed inputs'],
      ['repairs a stale accepted-content binding', 'stale-binding', 'update', 'Record the accepted GitHub Actions workflow content contract'],
      ['replaces legacy bindings missing inputHash', 'legacy', 'update', null],
      ['replaces live byte drift', 'live-drift', 'update', null],
    ] as const)('%s', async (_name, scenario, expectedType, fixedReason) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      const acceptedContent = scenario === 'pinned' || scenario === 'legacy'
        ? workflow.content.replace('actions/checkout@v7', 'actions/checkout@v6')
        : workflow.content;
      const binding: Partial<ReturnType<typeof syncedBinding>> = syncedBinding(project, acceptedContent);
      if (scenario === 'stale-binding') binding.contentHash = sha256('# stale accepted content');
      if (scenario === 'legacy') delete binding.inputHash;
      const liveContent = scenario === 'live-drift' ? '# stale workflow' : acceptedContent;
      acceptWorkflow(project, envRepo, environmentId, workflow, { acceptedContent, liveContent, binding });

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
        ...(scenario === 'rendered' ? { dependsOn: ['service:web'] } : {}),
      });

      expect(result.warnings).toEqual([]);
      expect(result.action).toMatchObject({
        type: expectedType,
        verified: true,
        reason: fixedReason ?? `GitHub Actions deploy workflow ${workflow.path} differs from desired content`,
      });
      if (scenario === 'rendered') {
        expect(result.action?.dependsOn).toBeUndefined();
        expect(result.action?.metadata?.staleProviderSecrets).toBeUndefined();
      }
      if (scenario === 'pinned') {
        expect(acceptedContent).not.toBe(workflow.content);
        expect(result.action?.metadata?.workflow).toMatchObject({ inputHash: expectedWorkflowInputHash(project) });
      }
      if (scenario === 'stale-binding') expect(binding.contentHash).not.toBe(sha256(acceptedContent));
      if (scenario === 'legacy') expect(result.action?.metadata?.workflowPublicationRequired).toBe(true);
      if (scenario === 'live-drift') expect(liveContent).not.toBe(acceptedContent);
    });

    it('requires review for a revision 9 promotion gate that cannot verify newer shared-secret evidence', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const production = { ...CI_ENVIRONMENT_SPEC, deploy: { ...CI_ENVIRONMENT_SPEC.deploy, promoteFrom: 'staging' } };
      const store = new SpecStore();
      store.replace(project, { version: 1, project: project.name,
        secrets: { SHARED: { ownership: 'delegated', principal: 'owner', environments: ['production', 'staging'] } },
        environments: { production, staging: CI_ENVIRONMENT_SPEC } });
      envRepo.create({ projectId: project.id, name: 'staging', platformBindings: {
        provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'stage-env', services: { web: { serviceId: 'stage-web' } },
      } });
      const spec = store.get(project)!.spec;
      expect(legacyEnvironmentDeploymentContractHash(spec, 'staging')).not.toBe(environmentDeploymentContractHash(spec, 'staging'));
      const { targets } = resolveBranchDeployTargets(project);
      const migration = { includeStep: false };
      const target = targets.find(t => t.environmentName === 'production')!;
      const workflow = buildBranchDeployWorkflow('fixture-imperative', target, migration);
      const inputHash = githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target, migration }, 1, 9);
      const acceptedContent = gunzipSync(fs.readFileSync(new URL('./fixtures/published-staging-promotion.yml.gz', import.meta.url))).toString();
      expect(acceptedContent).not.toContain('legacyDeploymentContractFingerprint');
      acceptWorkflow(project, envRepo, environmentId, workflow, { acceptedContent,
        binding: { ...syncedBinding(project, acceptedContent), inputHash } });
      const result = await planGitHubActionsDeploy({ project, environmentName: 'production', environmentSpec: spec.environments.production!,
        environment: envRepo.findById(environmentId) });
      expect(result.action?.metadata?.workflowPublicationRequired).toBe(true);
    });

    it('keeps a reviewed revision 9 workflow with current production source protection', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { targets } = resolveBranchDeployTargets(project);
      const migration = { includeStep: false };
      const workflow = expectedWorkflow(project);
      const inputHash = githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target: targets[0]!, migration }, 1, 9);
      const acceptedContent = workflow.content + '\n# previously reviewed bytes\n';
      acceptWorkflow(project, envRepo, environmentId, workflow, { acceptedContent,
        binding: { ...syncedBinding(project, acceptedContent), inputHash } });
      const result = await planGitHubActionsDeploy({ project, environmentName: 'production', environmentSpec,
        environment: envRepo.findById(environmentId) });
      expect(result.action).toMatchObject({ type: 'noop', verified: true });
    });

    it.each(historicalBackupGates.fixtures)(
      'requires reviewed gate removal from a revision-$rendererRevision workflow', async ({ rendererRevision, step }) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const protectedSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        database: { provider: 'fixture-imperative', engine: 'postgres' },
        backups: { mode: 'daily' },
      });
      new SpecStore().replace(project, {
        version: 1, project: project.name, environments: { production: protectedSpec },
      });
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const migration = migrationFor(targets[0]!);
      const target = { ...targets[0] };
      delete target.providerImageUris;
      delete target.programFingerprint;
      delete target.deploymentContractFingerprint;
      // Historical resolver 4bde0d2:managed-ci-targets.ts353-365 serialized
      // this policy into target, and therefore into the accepted input hash.
      // Removing that input requires review even without a global revision bump.
      const oldInputHash = canonicalJsonSha256({
        version: 1, rendererRevision, provider: 'fixture-imperative',
        target: { ...target, backupPolicy: historicalBackupGates.backupPolicy },
        migration: { includeStep: migration.includeStep,
          ...(migration.includeStep && migration.command ? { command: migration.command } : {}) },
      });
      const workflow = expectedWorkflow(project);
      const accepted = parse(workflow.content);
      const contractIndex = accepted.jobs.deploy.steps.findIndex((step: { id?: string }) => step.id === 'deployment_contract');
      expect(contractIndex).toBeGreaterThan(-1);
      accepted.jobs.deploy.steps.splice(contractIndex + 1, 0, structuredClone(step));
      const acceptedContent = stringify(accepted);
      expect(acceptedContent).toContain('Verify retained backup health');
      acceptWorkflow(project, envRepo, environmentId, workflow, {
        acceptedContent,
        binding: { ...syncedBinding(project, acceptedContent), inputHash: oldInputHash },
      });
      const database = vi.spyOn(AdapterFactory.prototype, 'getDatabaseAdapter');
      const listEnvironmentSecrets = vi.mocked(GitHubAdapter.prototype.listEnvironmentSecrets);
      const result = await planGitHubActionsDeploy({
        project, environmentName: 'production', environmentSpec: protectedSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(result.action).toMatchObject({
        type: 'update', verified: true,
        reason: `GitHub Actions deploy workflow inputs changed for ${workflow.path}`,
        metadata: { workflowPublicationRequired: true },
      });
      expect((result.action?.metadata?.workflow as { inputHash: string }).inputHash).not.toBe(oldInputHash);
      expect(parse(workflow.content).jobs.deploy.steps.some((step: { name?: string }) => step.name === 'Verify retained backup health')).toBe(false);
      expect(listEnvironmentSecrets).not.toHaveBeenCalled();
      expect(database).not.toHaveBeenCalled();
      mockVerifiedGitHub();
      const {write} = mockManagedPublication(72);
      vi.spyOn(GitHubAdapter.prototype, 'getFile').mockImplementation(async (_owner, _repo, filePath) =>
        filePath === workflow.path ? { sha: 'accepted-file', content: acceptedContent } : null);

      const setSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const publication = await applyGitHubActionsDeploy({ project, environmentName: 'production',
        environmentSpec: protectedSpec, action: result.action!, authority: 'publication-only' });
      expect(publication).toMatchObject({ success: false, status: 'pending' });
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][4]).toEqual([{path: workflow.path, content: workflow.content}]);
      expect(workflow.content).not.toContain('Verify retained backup health');
      expect(setSecret).not.toHaveBeenCalled();
      expect(database).not.toHaveBeenCalled();
      // Model the reviewed publication being accepted, then use the normal
      // planner again: the migrated contract converges without another PR.
      acceptWorkflow(project, envRepo, environmentId, workflow);
      const retry = await planGitHubActionsDeploy({
        project, environmentName: 'production', environmentSpec: protectedSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(retry.action).toMatchObject({ type: 'noop' });
      expect(retry.action?.metadata?.workflowPublicationRequired).toBeUndefined();
      expect(database).not.toHaveBeenCalled();
    });

    it('adopts obsolete disabled-policy metadata without replacing accepted workflow bytes', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const disabled = environmentSpecSchema.parse({ ...CI_ENVIRONMENT_SPEC,
        database: { provider: 'fixture-imperative', engine: 'postgres' },
        backups: { mode: 'disabled', reason: 'Disposable data with no managed backup program.' },
      });
      new SpecStore().replace(project, { version: 1, project: project.name, environments: { production: disabled } });
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const migration = migrationFor(targets[0]!);
      const target = { ...targets[0] };
      delete target.providerImageUris; delete target.programFingerprint; delete target.deploymentContractFingerprint;
      // The old resolver recorded this disabled metadata despite emitting no gate.
      const oldInputHash = canonicalJsonSha256({ version: 1, rendererRevision: 7, provider: 'fixture-imperative',
        target: { ...target, backupPolicy: { mode: 'disabled', credentialNames: ['FIXTURE_API_TOKEN'] } },
        migration: { includeStep: migration.includeStep },
      });
      const workflow = expectedWorkflow(project);
      expect(workflow.content).not.toContain('Verify retained backup health');
      acceptWorkflow(project, envRepo, environmentId, workflow, {
        binding: { ...syncedBinding(project, workflow.content), inputHash: oldInputHash },
      });
      const database = vi.spyOn(AdapterFactory.prototype, 'getDatabaseAdapter');
      const result = await planGitHubActionsDeploy({ project, environmentName: 'production', environmentSpec: disabled,
        environment: envRepo.findById(environmentId) });
      expect(result.action).toMatchObject({ type: 'update', reason: `Record the reviewed GitHub Actions workflow input contract for ${workflow.path}` });
      expect(result.action?.metadata?.workflowPublicationRequired).toBeUndefined();
      expect((result.action?.metadata?.workflow as { inputHash: string }).inputHash).not.toBe(oldInputHash);
      expect(database).not.toHaveBeenCalled();
    });

    it('keeps managed workflow bytes stable when only deploy-time environment values change', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const acceptedTarget = resolveBranchDeployTargets(project).targets[0]!;
      const acceptedWorkflow = expectedWorkflow(project);
      const acceptedInputHash = expectedWorkflowInputHash(project);
      acceptWorkflow(project, envRepo, environmentId, acceptedWorkflow);
      const changedEnvironmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        envVars: {
          SEED_CLIENT_TEST_DATA: 'true',
          CARE_PLAN_AI_REQUEST_TIMEOUT_MS: '30000',
        },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: changedEnvironmentSpec },
      });
      const changedTarget = resolveBranchDeployTargets(project).targets[0]!;
      expect(changedTarget.deploymentContractFingerprint)
        .not.toBe(acceptedTarget.deploymentContractFingerprint);
      expect(changedTarget.programFingerprint).toBe(acceptedTarget.programFingerprint);
      expect(expectedWorkflow(project).content).toBe(acceptedWorkflow.content);
      expect(expectedWorkflowInputHash(project)).toBe(acceptedInputHash);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: changedEnvironmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'noop',
        verified: true,
        reason: 'GitHub Actions deploy workflow is in sync',
      });
      expect(result.action?.metadata?.workflowPublicationRequired).toBeUndefined();
    });

    it('publishes a workflow update when a service start command changes', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const oldProgramFingerprint = resolveBranchDeployTargets(project).targets[0]!.programFingerprint;
      const oldWorkflow = expectedWorkflow(project);
      const oldInputHash = expectedWorkflowInputHash(project);
      acceptWorkflow(project, envRepo, environmentId, oldWorkflow);
      const changedEnvironmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        services: { web: { startCommand: 'npm run serve' } },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: changedEnvironmentSpec },
      });
      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: changedEnvironmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        verified: true,
        reason: `GitHub Actions deploy workflow inputs changed for ${oldWorkflow.path}`,
        metadata: { workflowPublicationRequired: true },
      });
      expect(resolveBranchDeployTargets(project).targets[0]!.programFingerprint)
        .not.toBe(oldProgramFingerprint);
      expect((result.action?.metadata?.workflow as { inputHash: string }).inputHash).not.toBe(oldInputHash);
    });

    it('ignores observed image URI churn in the workflow input contract', () => {
      const { project } = seedProjectWithSpec();
      const { targets, migrationFor } = resolveBranchDeployTargets(project);
      const migration = migrationFor(targets[0]!);
      const target = targets[0];
      const hash = (imageUri: string) => githubActionsWorkflowInputHash({
        provider: 'fixture-imperative',
        target: { ...target, providerImageUris: [imageUri] },
        migration,
      });
      const firstTag = 'registry.example.invalid/acme/app:sha-one';
      const nextTag = 'registry.example.invalid/acme/app:sha-two';
      expect(hash(nextTag)).toBe(hash(firstTag));
    });

    it('refuses to compile a workflow with a missing desired service binding', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      const environmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        services: {
          web: { startCommand: 'npm start' },
          worker: { workloadKind: 'worker', startCommand: 'npm run worker' },
        },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: environmentSpec },
      });

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toBeUndefined();
      expect(result.error).toContain('worker');
      expect(result.error).toContain('Reconcile hosting identities');
    });

    it.each([false, true])('migrates unsynced or legacy repository-scoped secrets (legacy=%s)', async (legacy) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: {
          deployBranch: {
            [workflow.path]: {
              contentHash: sha256(workflow.content),
              inputHash: expectedWorkflowInputHash(project),
              ...(legacy ? { syncedSecrets: ['FIXTURE_API_TOKEN'], syncedSecretHashes: { FIXTURE_API_TOKEN: sha256('railway-token') } } : {}),
            },
          },
        },
      });
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        reason: `GitHub Actions deploy workflow ${workflow.path} exists but provider secrets need syncing`,
      });
    });

    it('plans an update and reports stale secrets when a synced secret hash no longer matches', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      const binding = syncedBinding(project, workflow.content);
      binding.syncedEnvironmentSecretHashes.FIXTURE_API_TOKEN = sha256('rotated-old-token');
      acceptWorkflow(project, envRepo, environmentId, workflow, { binding });

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        reason: `GitHub Actions deploy workflow ${workflow.path} exists but provider secrets need syncing`,
      });
      expect(result.action?.metadata?.staleProviderSecrets).toEqual(['FIXTURE_API_TOKEN']);
    });

    it('plans secret resync when a bound GitHub environment secret was deleted', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow);
      vi.mocked(GitHubAdapter.prototype.listEnvironmentSecrets).mockResolvedValue([
        'IMAGE_REGISTRY_USERNAME',
        'IMAGE_REGISTRY_TOKEN',
      ]);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(GitHubAdapter.prototype.listEnvironmentSecrets).toHaveBeenCalledWith(
        'davejohnson',
        'billforge', 'production'
      );
      expect(result.action).toMatchObject({
        type: 'update',
        verified: true,
        reason: `GitHub Actions deploy workflow ${workflow.path} exists but provider secrets need syncing`,
      });
    });

    it('fails closed when GitHub environment secret names cannot be observed', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow);
      vi.mocked(GitHubAdapter.prototype.listEnvironmentSecrets)
        .mockRejectedValue(new Error('secret inventory unavailable'));

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        verified: false,
      });
      expect(result.action?.metadata?.workflowPublicationRequired).toBeUndefined();
      expect(result.warnings).toEqual([
        'Cannot observe GitHub environment secret names for production: secret inventory unavailable',
      ]);

      mockVerifiedGitHub();
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: result.action!,
        authority: 'secret-sync',
      });
      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed secret action is stale',
      });
      expect(setDeploySecret).not.toHaveBeenCalled();
    });

    it('blocks every secret write when a required environment secret appears after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow);
      vi.mocked(GitHubAdapter.prototype.listEnvironmentSecrets)
        .mockResolvedValueOnce(['IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'])
        .mockResolvedValue([
          'FIXTURE_API_TOKEN',
          'IMAGE_REGISTRY_USERNAME',
          'IMAGE_REGISTRY_TOKEN',
        ]);
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });

      mockVerifiedGitHub();
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed secret action is stale',
        error: expect.stringContaining('environment secret inventory changed'),
      });
      expect(setDeploySecret).not.toHaveBeenCalled();
    });

    it('blocks every secret write when environment secret inventory becomes unavailable after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow);
      vi.mocked(GitHubAdapter.prototype.listEnvironmentSecrets)
        .mockResolvedValueOnce(['IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'])
        .mockRejectedValueOnce(new Error('environment inventory unavailable'));
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });

      mockVerifiedGitHub();
      const setRepositorySecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret');
      const setEnvironmentSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Cannot observe GitHub environment secrets for production',
        error: 'environment inventory unavailable',
      });
      expect(setRepositorySecret).not.toHaveBeenCalled();
      expect(setEnvironmentSecret).not.toHaveBeenCalled();
    });

    it('plans managed database secret sync when tool migrations have no external database URL', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const migrationEnvironmentSpec = configureToolMigrations(project);
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow);

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: migrationEnvironmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.action).toMatchObject({
        type: 'update',
        reason: `GitHub Actions deploy workflow ${workflow.path} exists but managed database secrets need syncing`,
        metadata: { missingDatabaseSecrets: ['DATABASE_URL'] },
      });
      expect(result.action?.metadata?.missingProviderSecrets).toBeUndefined();
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('cannot sync its managed database secret');
      expect(result.warnings[0]).not.toContain('Connect and verify railway');
    });

    it('detects a rotated managed database URL by its stored secret hash', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const migrationEnvironmentSpec = configureToolMigrations(project);
      const oldUrl = 'postgresql://app:old@db.example.test:5432/app';
      const newUrl = 'postgresql://app:new@db.example.test:5432/app';
      new ComponentRepository().create({
        environmentId,
        type: 'postgres',
        bindings: { provider: 'fixture-imperative', connectionUrl: newUrl },
      });
      const workflow = expectedWorkflow(project);
      acceptWorkflow(project, envRepo, environmentId, workflow, {
        binding: syncedBinding(project, workflow.content, { DATABASE_URL: oldUrl }),
      });

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: migrationEnvironmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(result.warnings).toEqual([]);
      expect(result.action).toMatchObject({
        type: 'update',
        reason: `GitHub Actions deploy workflow ${workflow.path} exists but managed database secrets need syncing`,
        metadata: { staleDatabaseSecrets: ['DATABASE_URL'] },
      });
      expect(result.action?.metadata?.staleProviderSecrets).toBeUndefined();
    });

    it('falls back to the stored ci binding when no GitHub connection is available', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections({ github: false });
      const workflow = expectedWorkflow(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: syncedBinding(project, workflow.content) } },
      });
      const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent');

      const result = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(getFileContent).not.toHaveBeenCalled();
      expect(result.action).toMatchObject({
        type: 'update',
        verified: false,
        reason: `Cannot verify the live GitHub Actions deploy workflow ${workflow.path}`,
        metadata: { workflowPublicationRequired: true },
      });
      expect(result.action?.metadata?.missingProviderSecrets).toBeUndefined();
      expect(result.warnings).toEqual([
        expect.stringContaining('Cannot observe GitHub Actions workflow for davejohnson/billforge'),
      ]);
    });

  });

  describe('applyGitHubActionsDeploy', () => {
    it.each(['inputHash', 'aggregateContentHash'] as const)(
      'rejects a stale reviewed workflow %s before repository mutation',
      async (field) => {
        const { project } = seedProjectWithSpec();
        seedVerifiedConnections();
        const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
        const action = reviewedDeployAction(project, environmentSpec, false);
        (action.metadata!.workflow as Record<string, unknown>)[field] = 'stale-reviewed-hash';
        mockVerifiedGitHub();
        const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent');
        const updateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');
        const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');

        const result = await applyGitHubActionsDeploy({
          project,
          environmentName: 'production',
          environmentSpec,
          action,
          authority: 'secret-sync',
        });

        expect(result).toMatchObject({
          success: false,
          status: 'blocked',
          message: 'GitHub Actions deploy action is stale',
        });
        expect(getFileContent).not.toHaveBeenCalled();
        expect(updateFile).not.toHaveBeenCalled();
        expect(setDeploySecret).not.toHaveBeenCalled();
      }
    );

    it('blocks a non-default deploy branch before repository mutation', async () => {
      const { project } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        deploy: { ...CI_ENVIRONMENT_SPEC.deploy, branch: 'release' },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: environmentSpec },
      });
      mockVerifiedGitHub();
      const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent');
      const updateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const createPullRequest = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest');

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: reviewedDeployAction(project, environmentSpec, true),
        authority: 'publication-only',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: expect.stringContaining('Cannot verify GitHub Actions deploy workflow'),
        error: expect.stringContaining('deploy branch "release" must match repository default branch "main"'),
      });
      expect(getFileContent).not.toHaveBeenCalled();
      expect(updateFile).not.toHaveBeenCalled();
      expect(setDeploySecret).not.toHaveBeenCalled();
      expect(createPullRequest).not.toHaveBeenCalled();
    });

    it('publishes through an isolated workflow PR before doing secret or database work', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = configureToolMigrations(project);
      new ComponentRepository().create({
        environmentId,
        type: 'postgres',
        externalId: 'cloudsql-database',
        bindings: { provider: 'cloudsql', connectionName: 'gcp-project:us-central1:db' },
      });
      const getDatabaseAdapter = vi.spyOn(AdapterFactory.prototype, 'getDatabaseAdapter');
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
      const {createPull: createPullRequest} = mockManagedPublication(42);
      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: reviewedDeployAction(project, environmentSpec, true),
        authority: 'publication-only',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'pending',
        data: { pullRequestNumber: 42 },
      });
      expect(setDeploySecret).not.toHaveBeenCalled();
      expect(getDatabaseAdapter).not.toHaveBeenCalled();
      expect(envRepo.findById(environmentId)?.platformBindings.ci).toBeUndefined();
      expect(createPullRequest).toHaveBeenCalledWith(
        'davejohnson',
        'billforge',
        expect.objectContaining({ head: MANAGED_WORKFLOW_BRANCH + '-at-' + 'a'.repeat(40) })
      );
    });

    it('blocks workflow publication when the repository default branch changes after planning', async () => {
      const { project } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
      vi.mocked(GitHubAdapter.prototype.getRepository)
        .mockResolvedValueOnce({ default_branch: 'main' })
        .mockResolvedValueOnce({ default_branch: 'trunk' });
      const getRef = vi.spyOn(GitHubAdapter.prototype, 'getRef');
      const createRef = vi.spyOn(GitHubAdapter.prototype, 'createRef');
      const updateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');
      const createPullRequest = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest');
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: reviewedDeployAction(project, environmentSpec, true),
        authority: 'publication-only',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub default branch changed before workflow publication',
        error: expect.stringContaining('Reviewed target branch main is no longer the repository default branch trunk'),
      });
      expect(getRef).not.toHaveBeenCalled();
      expect(createRef).not.toHaveBeenCalled();
      expect(updateFile).not.toHaveBeenCalled();
      expect(createPullRequest).not.toHaveBeenCalled();
      expect(setDeploySecret).not.toHaveBeenCalled();
    });

    it('syncs secrets only after the reviewed workflow is present on the default branch', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      const workflow = expectedWorkflow(project);
      const acceptedContent = workflow.content.replace('actions/checkout@v7', 'actions/checkout@v6');
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: syncedBinding(project, acceptedContent) } },
      });
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(acceptedContent);
      const createOrUpdateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: reviewedDeployAction(project, environmentSpec, false),
        authority: 'secret-sync',
      });

      expect(result.success).toBe(true);
      expect(createOrUpdateFile).not.toHaveBeenCalled();
      expect(setDeploySecret).toHaveBeenCalledTimes(3);
      const binding = (
        envRepo.findById(environmentId)?.platformBindings.ci as {
          deployBranch: Record<string, { contentHash: string; inputHash: string }>;
        }
      ).deployBranch[workflow.path];
      expect(binding).toMatchObject({
        contentHash: sha256(acceptedContent),
        inputHash: expectedWorkflowInputHash(project),
      });
    });

    it('blocks a reviewed secret sync when the iOS companion drifts before apply', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { environmentSpec, workflow, binding } = configureIosRelease(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      const live = mockLiveWorkflowFiles(workflow);
      vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets').mockResolvedValue([
        ...MATCH_SIGNING_REQUIRED_SECRETS,
        ...IOS_RELEASE_REQUIRED_SECRETS,
      ]);
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });
      expect(plan.action?.metadata?.workflowPublicationRequired).toBeUndefined();

      live.files.set(workflow.companionFiles![0]!.path, '# changed after hv_plan\n');
      mockVerifiedGitHub();
      const setRepositorySecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret')
        .mockResolvedValue();
      const setEnvironmentSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret')
        .mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions secret sync action is stale',
      });
      expect(setRepositorySecret).not.toHaveBeenCalled();
      expect(setEnvironmentSecret).not.toHaveBeenCalled();
    });

    it('blocks every secret write when App Store credentials rotate after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const {
        appStoreConnectionId,
        environmentSpec,
        workflow,
        binding,
      } = configureIosRelease(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      mockLiveWorkflowFiles(workflow);
      vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets').mockResolvedValue([
        ...MATCH_SIGNING_REQUIRED_SECRETS,
        ...IOS_RELEASE_REQUIRED_SECRETS,
      ]);
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });
      expect(plan.action?.metadata?.workflowPublicationRequired).toBeUndefined();

      const connections = new ConnectionRepository();
      connections.updateCredentials(
        appStoreConnectionId,
        getSecretStore().encryptObject({
          ...APP_STORE_CREDENTIALS,
          keyId: 'KEY2',
          privateKey: 'rotated-private-material',
        })
      );
      connections.updateStatus(appStoreConnectionId, 'verified');
      mockVerifiedGitHub();
      const setRepositorySecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret')
        .mockResolvedValue();
      const setEnvironmentSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret')
        .mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed secret action is stale',
      });
      expect(setRepositorySecret).not.toHaveBeenCalled();
      expect(setEnvironmentSecret).not.toHaveBeenCalled();
    });

    it('blocks every secret write when a managed environment secret appears after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { environmentSpec, workflow, binding } = configureIosRelease(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      mockLiveWorkflowFiles(workflow);
      vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets')
        .mockResolvedValueOnce([
          ...MATCH_SIGNING_REQUIRED_SECRETS,
          'APP_STORE_CONNECT_ISSUER_ID',
          'APP_STORE_CONNECT_PRIVATE_KEY',
        ])
        .mockResolvedValue([
          ...MATCH_SIGNING_REQUIRED_SECRETS,
          ...IOS_RELEASE_REQUIRED_SECRETS,
        ]);
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });

      mockVerifiedGitHub();
      const setRepositorySecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret');
      const setEnvironmentSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed secret action is stale',
        error: expect.stringContaining('environment secret inventory changed'),
      });
      expect(setRepositorySecret).not.toHaveBeenCalled();
      expect(setEnvironmentSecret).not.toHaveBeenCalled();
    });

    it('blocks every secret write when environment secret inventory becomes unavailable after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const { environmentSpec, workflow, binding } = configureIosRelease(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      mockLiveWorkflowFiles(workflow);
      vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets')
        .mockResolvedValueOnce([
          ...MATCH_SIGNING_REQUIRED_SECRETS,
          'APP_STORE_CONNECT_ISSUER_ID',
          'APP_STORE_CONNECT_PRIVATE_KEY',
        ])
        .mockRejectedValueOnce(new Error('environment inventory unavailable'));
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update', verified: true });

      mockVerifiedGitHub();
      const setRepositorySecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret');
      const setEnvironmentSecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret');
      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Cannot observe GitHub environment secrets for production',
        error: 'environment inventory unavailable',
      });
      expect(setRepositorySecret).not.toHaveBeenCalled();
      expect(setEnvironmentSecret).not.toHaveBeenCalled();
    });

    it('drops deletion authority after a retired managed workflow is confirmed absent', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      const workflow = expectedWorkflow(project);
      const retiredPath = '.github/workflows/deploy-fixture-imperative-production-v1.yml';
      const legacyBinding: Partial<ReturnType<typeof syncedBinding>> = syncedBinding(
        project,
        workflow.content
      );
      delete legacyBinding.inputHash;
      legacyBinding.managedPaths = [workflow.path, retiredPath];
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: legacyBinding } },
      });
      mockVerifiedGitHub();
      const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
        .mockImplementation(async (_owner, _repo, path) => (
          path === workflow.path ? workflow.content : null
        ));

      const adoptionPlan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(adoptionPlan.action).toMatchObject({
        type: 'update',
        verified: true,
        reason: 'Record the reviewed GitHub Actions workflow input contract without replacing its accepted files',
      });
      expect(adoptionPlan.action?.metadata?.workflowPublicationRequired).toBeUndefined();
      expect(getFileContent).toHaveBeenCalledWith('davejohnson', 'billforge', retiredPath, 'main');
      vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const applied = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: adoptionPlan.action!,
        authority: 'secret-sync',
      });

      expect(applied.success).toBe(true);
      const deployBindings = (
        envRepo.findById(environmentId)?.platformBindings.ci as {
          deployBranch: Record<string, { managedPaths: string[] }>;
        }
      ).deployBranch;
      expect(Object.keys(deployBindings)).toEqual([workflow.path]);
      expect(deployBindings[workflow.path]?.managedPaths).toEqual([workflow.path]);

      getFileContent.mockClear();
      getFileContent.mockImplementation(async (_owner, _repo, path) => (
        path === workflow.path
          ? workflow.content
          : path === retiredPath
            ? '# user recreated this workflow'
            : null
      ));
      const nextPlan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(nextPlan.action).toMatchObject({ type: 'noop' });
      expect(getFileContent).not.toHaveBeenCalledWith('davejohnson', 'billforge', retiredPath, 'main');
      expect(nextPlan.action?.metadata?.workflow).not.toHaveProperty('retiredPaths');
    });

    it('blocks every secret write when a reviewed provider credential rotates after planning', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      const workflow = expectedWorkflow(project);
      const binding = syncedBinding(project, workflow.content);
      binding.syncedEnvironmentSecretHashes.FIXTURE_API_TOKEN = sha256('previous-railway-token');
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({ type: 'update' });

      const railway = new ConnectionRepository().findByProvider('fixture-imperative')!;
      new ConnectionRepository().updateCredentials(
        railway.id,
        getSecretStore().encryptObject({ apiToken: 'rotated-railway-token' })
      );
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'secret-sync',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed secret action is stale',
      });
      expect(setDeploySecret).not.toHaveBeenCalled();
    });

    it('blocks before any secret write when a reviewed migration workflow has no database URL', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const migrationEnvironmentSpec = configureToolMigrations(project);
      const workflow = expectedWorkflow(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: syncedBinding(project, workflow.content) } },
      });
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: migrationEnvironmentSpec,
        action: reviewedDeployAction(project, migrationEnvironmentSpec, false),
        authority: 'secret-sync',
      });

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        data: { syncedEnvironmentSecrets: [], missingDatabaseSecrets: ['DATABASE_URL'] },
      });
      expect(result.error).toContain('Missing managed database secret: DATABASE_URL.');
      expect(result.error).not.toContain('Connect and verify railway');
      expect(setDeploySecret).not.toHaveBeenCalled();
      expect(
        (envRepo.findById(environmentId)?.platformBindings.ci as {
          deployBranch: Record<string, { syncedEnvironmentSecrets: string[] }>;
        }).deployBranch[workflow.path].syncedEnvironmentSecrets
      ).not.toContain('DATABASE_URL');
    });

    it('syncs and records the exact hash after a managed database URL rotates', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const migrationEnvironmentSpec = configureToolMigrations(project);
      const oldUrl = 'postgresql://app:old@db.example.test:5432/app';
      const newUrl = 'postgresql://app:new@db.example.test:5432/app';
      new ComponentRepository().create({
        environmentId,
        type: 'postgres',
        bindings: { provider: 'fixture-imperative', connectionUrl: newUrl },
      });
      const workflow = expectedWorkflow(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: syncedBinding(project, workflow.content, { DATABASE_URL: oldUrl }) } },
      });
      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: migrationEnvironmentSpec,
        action: reviewedDeployAction(project, migrationEnvironmentSpec, false, { DATABASE_URL: newUrl }),
        authority: 'secret-sync',
      });

      expect(result.success).toBe(true);
      expect(setDeploySecret).toHaveBeenCalledWith(
        'davejohnson',
        'billforge', 'production',
        'DATABASE_URL',
        newUrl
      );
      const binding = (
        envRepo.findById(environmentId)?.platformBindings.ci as {
          deployBranch: Record<string, { syncedEnvironmentSecrets: string[]; syncedEnvironmentSecretHashes: Record<string, string> }>;
        }
      ).deployBranch[workflow.path];
      expect(binding.syncedEnvironmentSecrets).toContain('DATABASE_URL');
      expect(binding.syncedEnvironmentSecretHashes.DATABASE_URL).toBe(sha256(newUrl));
      expect(binding.syncedEnvironmentSecretHashes.DATABASE_URL).not.toBe(sha256(oldUrl));
    });

    it('proposes the latest renderer output when a reviewed workflow input changes', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const oldWorkflow = expectedWorkflow(project);
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [oldWorkflow.path]: syncedBinding(project, oldWorkflow.content) } },
      });
      const changedEnvironmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        services: { web: { startCommand: 'npm run serve' } },
      });
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: changedEnvironmentSpec },
      });
      const latestWorkflow = expectedWorkflow(project);
      expect(latestWorkflow.content).not.toBe(oldWorkflow.content);

      mockVerifiedGitHub();
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(oldWorkflow.content);
      const {write} = mockManagedPublication(42);
      vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
      const plan = await planGitHubActionsDeploy({project, environmentName: 'production',
        environmentSpec: changedEnvironmentSpec, environment: envRepo.findById(environmentId)});
      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec: changedEnvironmentSpec,
        action: plan.action!,
        authority: 'publication-only',
      });

      expect(result).toMatchObject({ success: false, status: 'pending' });
      expect(write.mock.calls[0][4]).toContainEqual(expect.objectContaining({path: latestWorkflow.path, content: latestWorkflow.content}));
    });

    it.each([
      ['recorded path', 'recorded'],
      ['legacy iOS credentials', 'legacy'],
      ['promotion target', 'promotion'],
    ] as const)('deletes a previously bound iOS companion workflow with %s when iOS release is disabled', async (
      _case,
      bindingKind
    ) => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const iosEnvironmentSpec = IOS_ENVIRONMENT_SPEC;
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: iosEnvironmentSpec },
      });
      const oldTargets = resolveBranchDeployTargets(project);
      const oldTarget = oldTargets.targets[0]!;
      const oldWorkflow = buildBranchDeployWorkflow(
        'fixture-imperative',
        oldTarget,
        oldTargets.migrationFor(oldTarget),
        iosEnvironmentSpec.ios
      );
      const oldFiles = workflowFiles(oldWorkflow);
      const retiredPath = oldWorkflow.companionFiles![0]!.path;
      envRepo.updatePlatformBindings(environmentId, {
        ci: {
          deployBranch: {
            [oldWorkflow.path]: {
              contentHash: workflowFilesContentHash(oldFiles),
              inputHash: githubActionsWorkflowInputHash({
                provider: 'fixture-imperative',
                target: oldTarget,
                migration: oldTargets.migrationFor(oldTarget),
                ios: iosEnvironmentSpec.ios,
              }),
              ...(bindingKind !== 'legacy'
                ? { managedPaths: oldFiles.map((file) => file.path) }
                : { syncedEnvironmentSecrets: [...IOS_RELEASE_REQUIRED_SECRETS] }),
            },
          },
        },
      });

      const environmentSpec = bindingKind === 'promotion'
        ? environmentSpecSchema.parse({...iosEnvironmentSpec, ios: {...iosEnvironmentSpec.ios, release: {...iosEnvironmentSpec.ios!.release, trigger: 'manual', promoteFrom: 'staging'}}})
        : environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      new SpecStore().replace(project, {
        version: 1,
        project: project.name,
        environments: { production: environmentSpec, ...(bindingKind === 'promotion' ? {staging: iosEnvironmentSpec} : {}) },
      });
      const next = resolveBranchDeployTargets(project);
      const nextTarget = next.targets.find(value => value.environmentName === 'production')!;
      const currentWorkflow = buildBranchDeployWorkflow('fixture-imperative', nextTarget, next.migrationFor(nextTarget), environmentSpec.ios);
      const currentFiles = new Map(workflowFiles(currentWorkflow).map((file) => [file.path, file.content]));
      const retiredContent = oldWorkflow.companionFiles![0]!.content;
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(
        async (_owner, _repo, path) => path === retiredPath ? retiredContent : currentFiles.get(path) ?? null
      );
      mockVerifiedGitHub();

      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(plan.action).toMatchObject({
        type: 'update',
        reason: 'Retired managed GitHub Actions workflow files must be removed for production',
        metadata: {
          workflowPublicationRequired: true,
          workflow: { retiredPaths: [retiredPath] },
        },
      });

      const {write} = mockManagedPublication(43);
      vi.spyOn(GitHubAdapter.prototype, 'getFile').mockImplementation(
        async (_owner, _repo, path) => path === retiredPath
          ? { content: retiredContent, sha: 'retired-ios-sha' }
          : currentFiles.has(path)
            ? { content: currentFiles.get(path)!, sha: 'current-workflow-sha' }
            : null
      );
      const updateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
        .mockResolvedValue({ created: false, updated: false });
      const deleteFile = vi.spyOn(GitHubAdapter.prototype, 'deleteFile').mockResolvedValue();
      const setDeploySecret = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockResolvedValue();

      const result = await applyGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        action: plan.action!,
        authority: 'publication-only',
      });

      expect(result).toMatchObject({ success: false, status: 'pending' });
      expect(updateFile).not.toHaveBeenCalled();
      expect(write.mock.calls[0][4]).toEqual([{path: retiredPath, content: null}]);
      expect(deleteFile).not.toHaveBeenCalled();
      expect(setDeploySecret).not.toHaveBeenCalled();
    });

    it('leaves a same-named iOS workflow alone when a legacy binding has no ownership evidence', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const environmentSpec = environmentSpecSchema.parse(CI_ENVIRONMENT_SPEC);
      const workflow = expectedWorkflow(project);
      const binding: Partial<ReturnType<typeof syncedBinding>> = syncedBinding(project, workflow.content);
      delete binding.managedPaths;
      envRepo.updatePlatformBindings(environmentId, {
        ci: { deployBranch: { [workflow.path]: binding } },
      });
      mockVerifiedGitHub();
      const userWorkflowPath = '.github/workflows/hypervibe-ios-release-production.yml';
      const getFileContent = vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
        .mockImplementation(async (_owner, _repo, path) => (
          path === userWorkflowPath ? '# user-owned workflow' : workflow.content
        ));

      const plan = await planGitHubActionsDeploy({
        project,
        environmentName: 'production',
        environmentSpec,
        environment: envRepo.findById(environmentId),
      });

      expect(plan.action).toMatchObject({
        type: 'noop',
        reason: 'GitHub Actions deploy workflow is in sync',
      });
      expect(getFileContent).not.toHaveBeenCalledWith(
        'davejohnson',
        'billforge',
        userWorkflowPath,
        'main'
      );
    });
  });

  describe('applied deployment contract hash', () => {
    it('plans the final hash update when GitHub has not recorded the desired state', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue(null);
      const spec = new SpecStore().get(project)!.spec;
      const desiredHash = environmentDeploymentContractHash(spec, 'production');

      const result = await planGitHubActionsAppliedSpecHash({
        project,
        spec,
        environmentName: 'production',
        environmentSpec: spec.environments.production,
        environment: envRepo.findById(environmentId),
        dependsOn: ['service:web', 'ci:github-actions:production:deploy-branch'],
      });

      expect(result.warnings).toEqual([]);
      expect(result.action).toMatchObject({
        id: 'ci:github-actions:production:applied-spec-hash',
        type: 'update',
        resource: { kind: 'ci', name: 'applied-spec-hash:production', provider: 'github' },
        dependsOn: ['service:web', 'ci:github-actions:production:deploy-branch'],
        metadata: {
          operation: 'githubActionsAppliedSpecHash',
          repository: 'davejohnson/billforge',
          environmentName: 'production',
          variableName: 'HYPERVIBE_APPLIED_SPEC_HASH',
          desiredHash,
        },
      });
    });

    it('plans a noop when the environment-scoped variable matches', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const spec = new SpecStore().get(project)!.spec;
      const desiredHash = environmentDeploymentContractHash(spec, 'production');
      vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
        name: 'HYPERVIBE_APPLIED_SPEC_HASH',
        value: desiredHash,
      });

      const result = await planGitHubActionsAppliedSpecHash({
        project,
        spec,
        environmentName: 'production',
        environmentSpec: spec.environments.production,
        environment: envRepo.findById(environmentId),
        dependsOn: ['service:web'],
      });

      expect(result.action).toMatchObject({
        type: 'noop',
        verified: true,
        reason: 'GitHub Actions deployment contract is reconciled',
      });
      expect(result.action?.dependsOn).toBeUndefined();
    });

    it('does not rewrite the applied marker for a DNS TTL change under a compatible gate', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const spec = new SpecStore().get(project)!.spec;
      const environmentSpec = spec.environments.production!;
      environmentSpec.dns = { provider: 'cloudflare', zone: { id: 'zone', name: 'example.org', accountId: 'account' }, ttl: 300 };
      const live = expectedWorkflow(project).content;
      const content = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(live);
      const variable = vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue(null);
      const plan = () => planGitHubActionsAppliedSpecHash({ project, spec, environmentSpec, environmentName: 'production',
        environment: envRepo.findById(environmentId) });
      const first = (await plan()).action!;
      const marker = first.metadata!.desiredHash as string;
      mockVerifiedGitHub();
      const set = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentVariable').mockResolvedValue();
      const apply = () => applyGitHubActionsAppliedSpecHash({ project, spec, environmentName: 'production',
        desiredHash: marker, gateReview: first.metadata!.gateReview });
      content.mockResolvedValueOnce(live + '# concurrent edit');
      expect((await apply()).success).toBe(false);
      variable.mockResolvedValueOnce({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: 'a'.repeat(64) });
      expect((await apply()).success).toBe(false);
      expect(set).not.toHaveBeenCalled();
      expect((await apply()).success).toBe(true);
      expect(set).toHaveBeenCalledTimes(1);
      variable.mockResolvedValue({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: marker });
      environmentSpec.dns.ttl = 600;
      expect((await plan()).action).toMatchObject({ type: 'noop', verified: true, metadata: { desiredHash: marker } });
      const old = 'const desiredHash = deploymentContractFingerprint(spec, environmentName); const old = legacyDeploymentContractFingerprint(spec, environmentName);';
      content.mockResolvedValue(old);
      expect((await plan()).action).toMatchObject({ type: 'update', metadata: { desiredHash: environmentDeploymentContractHash(spec, 'production') } });
    });

    it('preserves a pinned legacy v1 workflow on upgrade instead of writing an incompatible v2 hash (#1226)', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const baseSpec = new SpecStore().get(project)!.spec;
      const productionEnvSpec = baseSpec.environments.production!;
      const specWithSharedSecret = {
        ...baseSpec,
        secrets: {
          ...baseSpec.secrets,
          SHARED_KEY: {
            ownership: 'delegated' as const,
            principal: 'owner',
            environments: ['staging', 'production'],
            required: true,
            driftPolicy: 'preserve' as const,
          },
        },
        environments: {
          ...baseSpec.environments,
          staging: productionEnvSpec,
        },
      };
      const legacyHash = legacyEnvironmentDeploymentContractHash(specWithSharedSecret, 'production');
      const scopedHash = environmentDeploymentContractHash(specWithSharedSecret, 'production');
      expect(legacyHash).not.toBe(scopedHash);

      const pinnedV1Workflow = 'env:\n  HYPERVIBE_APPLIED_SPEC_HASH: ${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}\nconst desiredHash = deploymentContractFingerprint(spec, environmentName);\n';
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(pinnedV1Workflow);
      vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
        name: 'HYPERVIBE_APPLIED_SPEC_HASH',
        value: legacyHash,
      });

      const noopResult = await planGitHubActionsAppliedSpecHash({
        project,
        spec: specWithSharedSecret,
        environmentName: 'production',
        environmentSpec: productionEnvSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(noopResult.action).toMatchObject({
        type: 'noop',
        verified: true,
        metadata: { desiredHash: legacyHash },
      });
      expect(noopResult.warnings).toEqual([]);

      // When the legacy hash actually differs while still pinned on v1, write the matching legacy hash rather than bricking the v1 workflow.
      vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
        name: 'HYPERVIBE_APPLIED_SPEC_HASH',
        value: '0'.repeat(64),
      });
      const updateResult = await planGitHubActionsAppliedSpecHash({
        project,
        spec: specWithSharedSecret,
        environmentName: 'production',
        environmentSpec: productionEnvSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(updateResult.action).toMatchObject({
        type: 'update',
        verified: true,
        metadata: { desiredHash: legacyHash },
      });
      expect(updateResult.warnings.some((w) => w.includes('previous deployment contract check'))).toBe(true);

      // When reading the live workflow fails, mark verified: false with a warning rather than silently overwriting a pinned v1 hash.
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockRejectedValue(new Error('HTTP 503'));
      vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
        name: 'HYPERVIBE_APPLIED_SPEC_HASH',
        value: legacyHash,
      });
      const unreadableResult = await planGitHubActionsAppliedSpecHash({
        project,
        spec: specWithSharedSecret,
        environmentName: 'production',
        environmentSpec: productionEnvSpec,
        environment: envRepo.findById(environmentId),
      });
      expect(unreadableResult.action).toMatchObject({
        type: 'noop',
        verified: false,
        metadata: { desiredHash: legacyHash },
      });
      expect(unreadableResult.warnings.some((w) => w.includes('Cannot verify whether workflow'))).toBe(true);
    });

    it('sets the environment variable and records only non-secret hash metadata', async () => {
      const { project, envRepo, environmentId } = seedProjectWithSpec();
      seedVerifiedConnections();
      const spec = new SpecStore().get(project)!.spec;
      const desiredHash = environmentDeploymentContractHash(spec, 'production');
      mockVerifiedGitHub();
      const setVariable = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentVariable').mockResolvedValue();

      const result = await applyGitHubActionsAppliedSpecHash({
        project, spec,
        environmentName: 'production',
        desiredHash,
      });

      expect(result.success).toBe(true);
      expect(setVariable).toHaveBeenCalledWith(
        'davejohnson',
        'billforge',
        'production',
        'HYPERVIBE_APPLIED_SPEC_HASH',
        desiredHash
      );
      expect(envRepo.findById(environmentId)?.platformBindings).toMatchObject({
        ci: {
          appliedSpecHash: {
            hash: desiredHash,
            variableName: 'HYPERVIBE_APPLIED_SPEC_HASH',
          },
        },
      });
    });
  });

  describe('database seed release barrier', () => {
    it('plans an exact-SHA release after its reviewed prerequisites', async () => {
      const release = seedAcceptedRelease();
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
        ref: 'refs/heads/main',
        object: { sha: 'a'.repeat(40) },
      });
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
        total_count: 0,
        workflow_runs: [],
      });

      const result = await planGitHubActionsRelease({
        project: release.project,
        environmentName: 'production',
        environmentSpec: release.spec.environments.production,
        dependsOn: ['ci:github-actions:production:applied-spec-hash'],
      });

      expect(result.warnings).toEqual([]);
      expect(result.action).toMatchObject({
        id: 'ci:github-actions:production:release',
        type: 'update',
        verified: true,
        dependsOn: ['ci:github-actions:production:applied-spec-hash'],
        metadata: {
          operation: 'githubActionsRelease',
          repository: 'davejohnson/billforge',
          ref: 'main',
          targetSha: 'a'.repeat(40),
          workflowInputHash: release.workflowInputHash,
          workflowContentHash: release.workflowContentHash,
          forceRelease: true,
        },
      });
    });

    it('blocks release planning when the deploy branch is not the repository default', async () => {
      const release = seedAcceptedRelease({
        environmentSpec: environmentSpecSchema.parse({
          ...CI_ENVIRONMENT_SPEC,
          deploy: { ...CI_ENVIRONMENT_SPEC.deploy, branch: 'release' },
        }),
      });
      const getRef = vi.spyOn(GitHubAdapter.prototype, 'getRef');
      vi.mocked(GitHubAdapter.prototype.getRepository).mockResolvedValue({ default_branch: 'main' });

      const result = await planGitHubActionsRelease({
        project: release.project,
        environmentName: 'production',
        environmentSpec: release.spec.environments.production,
      });

      expect(result.action).toMatchObject({
        type: 'update',
        verified: false,
        metadata: {
          ref: 'release',
          blockedReason: 'github_release_observation_unknown',
        },
      });
      expect(result.warnings.join('\n')).toContain(
        'deploy branch "release" must match repository default branch "main"'
      );
      expect(GitHubAdapter.prototype.getFileContent).not.toHaveBeenCalled();
      expect(getRef).not.toHaveBeenCalled();
    });

    it('ignores release evidence from the pre-v4 artifact namespace', async () => {
      const release = seedAcceptedRelease();
      const sha = 'a'.repeat(40);
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
        ref: 'refs/heads/main',
        object: { sha },
      });
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
        total_count: 1,
        workflow_runs: [{
          id: 41,
          name: 'Deploy Railway (production)',
          display_title: `Deploy production ${sha}`,
          status: 'completed',
          conclusion: 'success',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          head_sha: sha,
          head_branch: 'main',
          event: 'workflow_dispatch',
          html_url: 'https://github.com/davejohnson/billforge/actions/runs/41',
        }],
      });
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({
        total_count: 1,
        artifacts: [{
          id: 98,
          name: `hypervibe-server-release-production-${sha}`,
          expired: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          workflow_run: { id: 41 } as never,
        }],
      });

      const result = await planGitHubActionsRelease({
        project: release.project,
        environmentName: 'production',
        environmentSpec: release.spec.environments.production,
      });

      expect(result.action).toMatchObject({
        type: 'update',
        reason: `Deploy and verify exact commit ${sha} before post-release work`,
      });
    });

    it('dispatches the exact commit and waits for verified release evidence', async () => {
      const release = seedAcceptedRelease();
      const credentialInputs = { commit_sha: 'b'.repeat(40), credential_operations: JSON.stringify({ web: { serviceId: 's', operationId: 'op' } }) };
      const prepare = vi.spyOn(githubCredentialActivation, 'prepareGitHubCredentialRollout').mockResolvedValue(credentialInputs);
      const observe = vi.spyOn(githubCredentialActivation, 'observeGitHubCredentialRollout').mockResolvedValue([{ service: 'web', operationId: 'op', deploymentIds: ['new'] }]);
      const sha = 'b'.repeat(40);
      const run = {
        id: 42,
        name: 'Deploy Railway (production)',
        display_title: `Deploy production ${sha}`,
        status: 'completed',
        conclusion: 'success',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        head_sha: sha,
        head_branch: 'main',
        event: 'workflow_dispatch',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/42',
      };
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns')
        .mockResolvedValueOnce({ total_count: 0, workflow_runs: [] })
        .mockResolvedValueOnce({ total_count: 1, workflow_runs: [run] });
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
        ref: 'refs/heads/main',
        object: { sha },
      });
      const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({
        total_count: 1,
        artifacts: [{
          id: 99,
          name: `hypervibe-server-release-v4-production-${sha}`,
          expired: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          workflow_run: {
            id: 42,
            repository_id: 1,
            head_repository_id: 1,
            head_branch: 'main',
            head_sha: sha,
          },
        }],
      });

      const result = await applyGitHubActionsRelease(reviewedReleaseParams(release, {
        forceRelease: true,
        pollIntervalMs: 0,
      }));

      expect(result).toMatchObject({
        success: true,
        data: { targetSha: sha, runId: 42, artifactId: 99 },
      });
      expect(prepare).toHaveBeenCalled(); expect(observe).toHaveBeenCalled();
      expect(trigger).toHaveBeenCalledWith(
        'davejohnson',
        'billforge',
        '.github/workflows/deploy-fixture-imperative-production.yml',
        'main',
        credentialInputs
      );
    });

    it('blocks direct release apply when the deploy branch is not the repository default', async () => {
      const environmentSpec = environmentSpecSchema.parse({
        ...CI_ENVIRONMENT_SPEC,
        deploy: { ...CI_ENVIRONMENT_SPEC.deploy, branch: 'release' },
      });
      const release = seedAcceptedRelease({ environmentSpec });
      const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow');
      const listRuns = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns');

      const result = await applyGitHubActionsRelease(reviewedReleaseParams(release));

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Managed release workflow could not be verified',
        error: expect.stringContaining('deploy branch "release" must match repository default branch "main"'),
      });
      expect(GitHubAdapter.prototype.getFileContent).not.toHaveBeenCalled();
      expect(listRuns).not.toHaveBeenCalled();
      expect(trigger).not.toHaveBeenCalled();
    });

    it('blocks release dispatch when the reviewed branch advances immediately before dispatch', async () => {
      const release = seedAcceptedRelease();
      const reviewedSha = 'b'.repeat(40);
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
        total_count: 0,
        workflow_runs: [],
      });
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
        ref: 'refs/heads/main',
        object: { sha: 'c'.repeat(40) },
      });
      const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

      const result = await applyGitHubActionsRelease(reviewedReleaseParams(release, {
        targetSha: reviewedSha,
        forceRelease: true,
      }));

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Managed release branch changed after planning',
      });
      expect(trigger).not.toHaveBeenCalled();
    });

    it('blocks release dispatch when the repository default branch changes immediately before dispatch', async () => {
      const release = seedAcceptedRelease();
      const reviewedSha = 'b'.repeat(40);
      vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
        total_count: 0,
        workflow_runs: [],
      });
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
        ref: 'refs/heads/main',
        object: { sha: reviewedSha },
      });
      vi.mocked(GitHubAdapter.prototype.getRepository)
        .mockResolvedValueOnce({ default_branch: 'main' })
        .mockResolvedValueOnce({ default_branch: 'trunk' });
      const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

      const result = await applyGitHubActionsRelease(reviewedReleaseParams(release, {
        targetSha: reviewedSha,
        forceRelease: true,
      }));

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Managed release default branch changed after planning',
      });
      expect(trigger).not.toHaveBeenCalled();
    });

    it('blocks release dispatch when accepted workflow bytes change after planning', async () => {
      const release = seedAcceptedRelease({
        liveContent: (workflow) => `${workflow.content}\n# changed after hv_plan\n`,
      });
      const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

      const result = await applyGitHubActionsRelease(reviewedReleaseParams(release));

      expect(result).toMatchObject({
        success: false,
        status: 'blocked',
        message: 'Managed release workflow changed after planning',
      });
      expect(trigger).not.toHaveBeenCalled();
    });
  });
  it.each(['fixture-imperative', "fixture-hosting"].flatMap(provider => [
    { provider, order: ['production', 'staging'] },
    { provider, order: ['staging', 'production'] },
  ]))('isolates $provider migration secrets applied in $order order', async ({ provider, order }) => {
    const { project, envRepo, environmentId } = seedProjectWithSpec();
    seedVerifiedConnections();
    if (provider !== 'fixture-imperative') {
      const ci = providerRegistry.getMetadata(provider)!.orchestration!.ci!;
      const credentials = Object.fromEntries(Object.values(ci.secretCredentialKeys ?? {}).map(key => [key, 'test-credential']));
      const connection = new ConnectionRepository().create({provider, credentialsEncrypted: getSecretStore().encryptObject(credentials)});
      new ConnectionRepository().updateStatus(connection.id, 'verified');
    }
    const envSpec = environmentSpecSchema.parse({
      ...configureToolMigrations(project), hosting: { provider, region: 'us-central1' },
      // Exercise secret scope without requiring every host to support promotion.
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main', autoDeploy: true },
    });
    const staging = envRepo.create({ projectId: project.id, name: 'staging' });
    for (const [name, id] of [['production', environmentId], ['staging', staging.id]]) {
      envRepo.updatePlatformBindings(id, { provider, projectId: 'provider-project', environmentId: name,
        providerScope: {projectId: 'provider-project', region: 'us-central1'},
        services: {web: {serviceId: `provider-${name}-web`}} });
      new ComponentRepository().create({environmentId: id, type: 'postgres', bindings: {
        provider: 'fixture-imperative', connectionUrl: `postgresql://app:fixture@${name}.example.test:5432/app`,
      }});
    }
    new SpecStore().replace(project, { ...new SpecStore().get(project)!.spec, environments: { production: envSpec, staging: envSpec }});
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const workflows = targets.map(target => buildBranchDeployWorkflow(provider, target, migrationFor(target)));
    mockVerifiedGitHub();
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, file) =>
      workflows.find(workflow => workflow.path === file)?.content ?? null);
    const secrets = new Map<string, Map<string, string>>();
    vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets').mockImplementation(async (_owner, _repo, env) =>
      [...(secrets.get(env)?.keys() ?? [])]);
    const write = vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentSecret').mockImplementation(async (_owner, _repo, env, key, value) => {
      if (!secrets.has(env)) secrets.set(env, new Map());
      secrets.get(env)!.set(key, value);
    });
    const repositoryWrite = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret');
    for (const name of order) {
      const planned = await planGitHubActionsDeploy({project, environmentName: name, environmentSpec: envSpec,
        environment: envRepo.findByProjectAndName(project.id, name)});
      const applied = await applyGitHubActionsDeploy({project, environmentName: name, environmentSpec: envSpec,
        action: planned.action!, authority: 'secret-sync'});
      expect(applied.success, JSON.stringify(applied)).toBe(true);
    }
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    const restartedEnvironments = new EnvironmentRepository();
    write.mockClear();
    for (const name of order) {
      expect(secrets.get(name)?.get('DATABASE_URL')).toBe(`postgresql://app:fixture@${name}.example.test:5432/app`);
      const after = await planGitHubActionsDeploy({project, environmentName: name, environmentSpec: envSpec,
        environment: restartedEnvironments.findByProjectAndName(project.id, name)});
      expect(after.action?.type).toBe('noop');
    }
    expect(write).not.toHaveBeenCalled();
    expect(repositoryWrite).not.toHaveBeenCalled();
  });

});
