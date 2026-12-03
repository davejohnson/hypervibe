import { mockManagedPublication } from './managed-publication.test-utils.js';
import { AuditRepository } from '../../../adapters/db/repositories/audit.repository.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../application/devops-providers.js';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { ComponentRepository } from '../../../adapters/db/repositories/component.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { RunRepository } from '../../../adapters/db/repositories/run.repository.js';
import '../../../adapters/providers/gcp/cloudsql.adapter.js';
import {
  GitHubAdapter,
  type GitHubPullRequestSummary,
} from '../../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { executePlanApply } from '../../../application/apply-plan.js';
import { createToolContext } from '../../../application/context.js';
import type { Project } from '../../entities/project.entity.js';
import { PlanService } from '../../plan/plan.service.js';
import type { PlanAction } from '../../plan/plan.types.js';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { initialGitHubSettings } from '../../spec/initial-github-settings.js';
import { SpecStore } from '../../spec/spec.store.js';
import {
  applyGitHubInfrastructure,
  applyGitHubDelegatedSecret,
  compileManagedGitHubFiles,
  applyGitHubNativeSetting,
  GITHUB_INFRASTRUCTURE_ACTION_ID,
  GITHUB_INFRASTRUCTURE_BRANCH,
  GITHUB_INFRASTRUCTURE_MANIFEST,
  GITHUB_INFRASTRUCTURE_PR_BODY_MARKER,
  GITHUB_INFRASTRUCTURE_PR_TITLE,
  githubInfrastructureConnectionBlock,
  planGitHubInfrastructure,
  proposeGitHubInfrastructureFiles,
} from '../github-infrastructure.service.js';

import * as managedBackups from '../managed-backup-workflows.service.js';
import { compileBackupWorkflow } from '../backup-workflow.service.js';
import { managedBackupTargetHash } from '../managed-backup-target.service.js';

const REPOSITORY = 'owner/example';
const project = {
  id: 'project-1',
  name: 'example',
  defaultPlatform: 'railway',
  gitRemoteUrl: `https://github.com/${REPOSITORY}.git`,
} as Project;

function spec() {
  return projectSpecSchema.parse({
    version: 1,
    project: 'example',
    runtime: { kind: 'node', version: '22', installCommand: 'npm ci' },
    github: {
      actions: {
        tests: { kind: 'check', category: 'test', runtime: { kind: 'node' }, commands: ['npm test'] },
        fix: { kind: 'autofix', sources: ['tests'] },
      },
      dependencies: { alerts: true, securityUpdates: true },
      security: { secretScanning: true, pushProtection: true, codeScanning: true },
    },
    environments: { production: { hosting: { provider: 'railway' }, services: {} } },
  });
}

function seedGitHub(): void {
  const repo = new ConnectionRepository();
  const connection = repo.create({
    provider: 'github',
    scope: REPOSITORY,
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'github-token' }),
  });
  repo.updateStatus(connection.id, 'verified');
}

function infrastructureAction(): PlanAction {
  const desiredSpec = spec();
  return {
    id: GITHUB_INFRASTRUCTURE_ACTION_ID,
    type: 'update',
    resource: { kind: 'repo', name: REPOSITORY, provider: 'github' },
    verified: true,
    reason: 'drift',
    metadata: {
      operation: 'githubInfrastructurePullRequest',
      repository: REPOSITORY,
      desiredFiles: compileManagedGitHubFiles(desiredSpec.github!, desiredSpec.runtime),
    },
  };
}

function infrastructurePull(
  overrides: Partial<GitHubPullRequestSummary> = {}
): GitHubPullRequestSummary {
  return {
    number: 56,
    html_url: 'https://github.com/owner/example/pull/56',
    title: GITHUB_INFRASTRUCTURE_PR_TITLE,
    body: `${GITHUB_INFRASTRUCTURE_PR_BODY_MARKER}\n\nReview and merge it.`,
    state: 'closed',
    merged_at: '2026-07-28T01:42:56Z',
    head: {
      ref: GITHUB_INFRASTRUCTURE_BRANCH,
      sha: 'merged-head',
    },
    base: {
      ref: 'main',
      sha: 'base-at-open',
    },
    ...overrides,
  };
}

describe('GitHub infrastructure plan/apply', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-github-infra-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    seedGitHub();
  });

  afterEach(() => {
    delete process.env.REPOSITORY_CI_TOKEN;
    vi.restoreAllMocks();
    vi.useRealTimers();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function newGitHubProject() {
    return projectSpecSchema.parse(initialGitHubSettings({ version: 1, project: 'example',
      environments: { production: { hosting: { provider: 'railway' }, services: {} } } }, project.gitRemoteUrl, null));
  }

  it('preserves a repository-owned Dependabot file and proposes the managed workflows, reviewer and tracking file', async () => {
    const spec = newGitHubProject();
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, path) =>
      path === '.github/dependabot.yml' ? 'version: 2\n# existing repository schedule' : null);
    const plan = await planGitHubInfrastructure({ project, spec, environmentName: 'production' });
    const publication = plan.actions.find(action => action.id === GITHUB_INFRASTRUCTURE_ACTION_ID)!;
    expect(publication).toMatchObject({ type: 'update', verified: true, requiresConfirm: true, billable: true });
    expect(publication.metadata?.blockedReason).toBeUndefined();
    const files = publication.metadata?.desiredFiles as Array<{path: string; content: string}>;
    const paths = ['.github/hyperteam/backlog-review.mjs', '.github/workflows/hyperteam-backlog.yml', '.github/workflows/hypervibe-dependabot-patches.yml'];
    expect(files.map(file => file.path)).toEqual([...paths, '.github/hypervibe/manifest.json'].sort());
    expect(JSON.parse(files.find(file => file.path === '.github/hypervibe/manifest.json')!.content).files).toEqual(paths);
    expect(plan.warnings.join(' ')).toMatch(/existing Dependabot/);
  });

  it.each([false, true])('reconciles eligible settings for private=%s and verifies the reviewed changes', async privateRepo => {
    const spec = newGitHubProject();
    const github = GitHubAdapter.prototype;
    const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], REPOSITORY);
    vi.spyOn(github, 'getFileContent').mockImplementation(async (_owner, _repo, file) => files.find(f => f.path === file)?.content ?? null);
    vi.spyOn(github, 'listLabels').mockResolvedValue([]);
    const state = { default_branch: 'main', private: privateRepo, visibility: privateRepo ? 'private' as const : 'public' as const, delete_branch_on_merge: false, security_and_analysis: {
      secret_scanning: { status: 'disabled' as 'disabled' | 'enabled' },
      secret_scanning_push_protection: { status: 'disabled' as 'disabled' | 'enabled' },
      dependabot_security_updates: { status: 'disabled' as 'disabled' | 'enabled' },
    } };
    vi.spyOn(github, 'getRepository').mockImplementation(async () => structuredClone(state));
    let alerts = false;
    vi.spyOn(github, 'getVulnerabilityAlertsEnabled').mockImplementation(async () => alerts);
    vi.spyOn(github, 'enableVulnerabilityAlerts').mockImplementation(async () => { alerts = true; });
    vi.spyOn(github, 'enableSecurityUpdates').mockImplementation(async () => { state.security_and_analysis.dependabot_security_updates.status = 'enabled'; });
    vi.spyOn(github, 'getSecurityUpdatesEnabled').mockImplementation(async () => state.security_and_analysis.dependabot_security_updates.status === 'enabled');
    vi.spyOn(github, 'enableMergedBranchCleanup').mockImplementation(async () => { state.delete_branch_on_merge = true; });
    const scan = vi.spyOn(github, 'updateRepositorySecurity').mockImplementation(async () => {
      state.security_and_analysis.secret_scanning.status = 'enabled';
      state.security_and_analysis.secret_scanning_push_protection.status = 'enabled';
    });
    const setup = vi.spyOn(github, 'getCodeScanningDefaultSetup').mockResolvedValue({ state: 'not-configured' });
    const existingAnalysis = vi.spyOn(github, 'hasCodeQLAnalysis').mockResolvedValue(false);
    vi.spyOn(github, 'listWorkflows').mockResolvedValue({ total_count: 0, workflows: [] });
    const plan = () => planGitHubInfrastructure({ project, spec, environmentName: 'production' });
    const first = await plan();
    for (const op of ['githubSecuritySettings', 'githubBranchCleanup']) {
      const action = first.actions.find(a => a.metadata?.operation === op)!;
      expect(action).toMatchObject({ type: 'update', verified: true });
      expect(await applyGitHubNativeSetting({ action })).toMatchObject({ success: true });
    }
    if (privateRepo) {
      expect(scan).not.toHaveBeenCalled();
      expect(setup).not.toHaveBeenCalled();
      expect(first.actions.some(a => a.metadata?.operation === 'githubCodeScanning')).toBe(false);
    } else {
      expect(scan).toHaveBeenCalledWith('owner', 'example', { secretScanning: true, pushProtection: true });
      const action = first.actions.find(a => a.metadata?.operation === 'githubCodeScanning')!;
      expect(action).toMatchObject({ type: 'update', metadata: { whenAvailable: true } });
      existingAnalysis.mockResolvedValue(true);
      const configure = vi.spyOn(github, 'enableCodeScanningDefaultSetup');
      expect(await applyGitHubNativeSetting({ action })).toMatchObject({ success: false, status: 'blocked' });
      expect(configure).not.toHaveBeenCalled();
    }
    expect((await plan()).actions.every(action => action.type === 'noop')).toBe(true);
  });

  it('honors explicitly confirmed private secret scanning alongside automatic push protection', async () => {
    const spec = newGitHubProject();
    spec.github!.security.secretScanning = true;
    const github = GitHubAdapter.prototype;
    const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], REPOSITORY);
    vi.spyOn(github, 'getFileContent').mockImplementation(async (_owner, _repo, name) => files.find(f => f.path === name)?.content ?? null);
    let enabled = false;
    vi.spyOn(github, 'getRepository').mockImplementation(async () => ({
      default_branch: 'main', private: true, visibility: 'private', delete_branch_on_merge: true,
      security_and_analysis: { secret_scanning: { status: enabled ? 'enabled' : 'disabled' },
        secret_scanning_push_protection: { status: 'disabled' }, dependabot_security_updates: { status: 'enabled' } },
    }));
    vi.spyOn(github, 'listLabels').mockResolvedValue([]);
    vi.spyOn(github, 'getVulnerabilityAlertsEnabled').mockResolvedValue(true);
    const update = vi.spyOn(github, 'updateRepositorySecurity').mockImplementation(async () => { enabled = true; });
    const planned = await planGitHubInfrastructure({ project, spec, environmentName: 'production' });
    const action = planned.actions.find(a => a.metadata?.operation === 'githubSecuritySettings')!;
    expect(action).toMatchObject({ type: 'update', billable: true, requiresConfirm: true, metadata: { secretScanning: true, pushProtection: false } });
    expect(await applyGitHubNativeSetting({action})).toMatchObject({success: true});
    expect(update).toHaveBeenCalledExactlyOnceWith('owner', 'example', {secretScanning: true, pushProtection: false});
  });

  it('runs private CodeQL only within an enabled product and confirms the configured state', async () => {
    const spec = newGitHubProject();
    const github = GitHubAdapter.prototype;
    const files = compileManagedGitHubFiles(spec.github!, spec.runtime, [], REPOSITORY);
    vi.spyOn(github, 'getFileContent').mockImplementation(async (_owner, _repo, name) => files.find(f => f.path === name)?.content ?? null);
    vi.spyOn(github, 'getRepository').mockResolvedValue({ default_branch: 'main', private: true, visibility: 'private', delete_branch_on_merge: true,
      security_and_analysis: { code_security: { status: 'enabled' }, dependabot_security_updates: { status: 'enabled' } } });
    vi.spyOn(github, 'listLabels').mockResolvedValue([]);
    vi.spyOn(github, 'getVulnerabilityAlertsEnabled').mockResolvedValue(true);
    vi.spyOn(github, 'hasCodeQLAnalysis').mockResolvedValue(false);
    vi.spyOn(github, 'listWorkflows').mockResolvedValue({ total_count: 0, workflows: [] });
    let configured = false;
    vi.spyOn(github, 'getCodeScanningDefaultSetup').mockImplementation(async () => ({state: configured ? 'configured' : 'not-configured'}));
    vi.spyOn(github, 'enableCodeScanningDefaultSetup').mockImplementation(async () => { configured = true; });
    const changeProduct = vi.spyOn(github, 'updateRepositorySecurity');
    const plan = () => planGitHubInfrastructure({ project, spec, environmentName: 'production' });
    const action = (await plan()).actions.find(action => action.metadata?.operation === 'githubCodeScanning')!;
    expect(action).toMatchObject({ type: 'update', billable: true, requiresConfirm: true, metadata: { whenAvailable: true } });
    expect(await applyGitHubNativeSetting({action})).toMatchObject({success: true});
    expect(changeProduct).not.toHaveBeenCalled();
    expect((await plan()).actions.every(action => action.type === 'noop')).toBe(true);
  });

  it('binds repository publication to the observed managed bytes and refuses a later change', async () => {
    const declared = spec();
    const files = compileManagedGitHubFiles(declared.github!, declared.runtime);
    const selected = files.find(f => f.path.includes('/workflows/'))!;
    const live = new Map(files.map(file => [file.path, file.content]));
    live.set(selected.path, selected.content.replace('hv_spec;', 'hv_spec_set;'));
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, path) => live.get(path) ?? null);
    const planned = await planGitHubInfrastructure({project, spec: declared, environmentName: 'production'});
    const action = planned.actions.find(a => a.id === GITHUB_INFRASTRUCTURE_ACTION_ID)!;
    // Isolate the repository proposal from unrelated GitHub settings in this fixture.
    expect(action.diff?.find(diff => diff.field === 'file:' + selected.path)?.to).toContain('generator header');
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({success: true});
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({default_branch: 'main'});
    vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({ref: 'refs/heads/main', object: {sha: 'a'.repeat(40)}});
    const create = vi.spyOn(GitHubAdapter.prototype, 'createRef');
    live.set(selected.path, 'another contributor changed this workflow');
    const result = await applyGitHubInfrastructure({action});
    expect(result.status).toBe('blocked');
    expect(create).not.toHaveBeenCalled();
  });

  it('marks actual backup workflow file drift as confirmed billable publication work', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(managedBackups, 'compileManagedBackupFiles').mockResolvedValue({ files: [{
      path: '.github/workflows/hypervibe-backup-production.yml', content: 'name: managed backup\n', hash: 'a'.repeat(64),
    }], issues: [], requiredSecrets: [] });
    const desired = spec();
    desired.environments.production.backups = { mode: 'daily' };
    const result = await planGitHubInfrastructure({ project, spec: desired, environmentName: 'production', backupEnvironment: 'production' });
    const action = result.actions.find(action => action.metadata?.operation === 'githubInfrastructurePullRequest');
    expect(action).toMatchObject({ type: 'update', billable: true, requiresConfirm: true,
      metadata: { backupWorkflowPublicationRequired: true } });
    expect(action?.metadata?.desiredFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '.github/workflows/hypervibe-backup-production.yml' }),
    ]));
  });

  it('refuses to publish a proposal when its branch is the repository default', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: GITHUB_INFRASTRUCTURE_BRANCH });
    const ref = vi.spyOn(GitHubAdapter.prototype, 'getRef').mockRejectedValue(new Error('Unexpected branch reconciliation'));
    const write = vi.spyOn(GitHubAdapter.prototype, 'deleteFile');
    const result = await proposeGitHubInfrastructureFiles({ repository: REPOSITORY, desiredFiles: [],
      managedPathScope: ['.github/workflows/hypervibe-backup-production.yml', '.github/hypervibe/backups-production.json'],
      requireDefaultTarget: true });
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/proposal branch/) });
    expect(ref).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('blocks unsafe reconciliation until an external autofix source declares its artifact pattern', async () => {
    const legacySpec = projectSpecSchema.parse({
      version: 1,
      project: 'example',
      github: {
        actions: {
          fix: { kind: 'autofix', sources: ['staging-deploy'] },
        },
        externalWorkflows: {
          'staging-deploy': {
            workflowName: 'Deploy Railway (staging)',
            failureArtifacts: ['hypervibe-deploy-failure.log'],
          },
        },
      },
      environments: { production: { hosting: { provider: 'railway' }, services: {} } },
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);

    const result = await planGitHubInfrastructure({
      project,
      spec: legacySpec,
      environmentName: 'production',
    });

    expect(result.actions[0]).toMatchObject({
      id: GITHUB_INFRASTRUCTURE_ACTION_ID,
      type: 'update',
      metadata: { blockedReason: 'github_autofix_artifact_contract_incomplete' },
    });
    expect(result.warnings).toContain(
      'GitHub autofix fix source staging-deploy must declare github.externalWorkflows.staging-deploy.failureArtifactPattern before reconciliation.'
    );
    const workflow = (result.actions[0].metadata?.desiredFiles as Array<{ path: string; content: string }>).find(
      (file) => file.path.endsWith('hypervibe-fix.yml')
    )?.content;
    expect(workflow).toContain('hypervibe-no-evidence-artifact-match');
  });

  it('blocks Cloud SQL restore-drill publication until engine support exists', async () => {
    const drillProject = new ProjectRepository().create({
      name: 'restore-drill-example',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: `https://github.com/${REPOSITORY}.git`,
    });
    const environment = new EnvironmentRepository().create({
      projectId: drillProject.id,
      name: 'production',
    });
    new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: 'production-postgres',
      bindings: {
        provider: 'cloudsql',
        instanceId: 'production-postgres',
        connectionName: 'gcp-project:us-central1:production-postgres',
        database: 'app',
      },
    });
    const drillSpec = projectSpecSchema.parse({
      version: 1,
      project: 'restore-drill-example',
      github: {},
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          database: {
            provider: 'cloudsql',
            resilience: {
              backups: { retainedBackups: 8, pitrRetentionDays: 7 },
              restoreDrill: { schedule: { cron: '0 4 * * 1' } },
            },
          },
        },
      },
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    const secrets = vi.spyOn(GitHubAdapter.prototype, 'listRepositorySecrets').mockResolvedValue([]);

    const result = await planGitHubInfrastructure({
      project: drillProject,
      spec: drillSpec,
      environmentName: 'production',
    });

    expect(result.actions[0]).toMatchObject({
      id: GITHUB_INFRASTRUCTURE_ACTION_ID,
      type: 'update',
      metadata: { blockedReason: 'database_restore_drill_unsupported' },
    });
    const desiredFiles = result.actions[0].metadata?.desiredFiles as Array<{ path: string }>;
    expect(desiredFiles.some((file) => file.path.includes('restore-drill'))).toBe(false);
    expect(result.warnings).toContainEqual(expect.stringContaining('does not compile managed database restore drills'));

    secrets.mockResolvedValue(['HYPERVIBE_CLOUDSQL_DRILL_CREDENTIALS']);
    const ready = await planGitHubInfrastructure({
      project: drillProject,
      spec: drillSpec,
      environmentName: 'production',
    });
    expect(ready.actions[0]).toMatchObject({
      id: GITHUB_INFRASTRUCTURE_ACTION_ID,
      type: 'update',
      metadata: { blockedReason: 'database_restore_drill_unsupported' },
    });
    expect(secrets).not.toHaveBeenCalled();
  });

  it('plans and applies a declared Actions secret through the repository-only lifecycle', async () => {
    const secretValue = 'repository-plan-secret-value';
    process.env.REPOSITORY_CI_TOKEN = secretValue;
    const repositoryProject = new ProjectRepository().create({
      name: 'repository-delegated-secret',
      gitRemoteUrl: `https://github.com/${REPOSITORY}.git`,
    });
    const desiredSpec = projectSpecSchema.parse({
      version: 1,
      project: repositoryProject.name,
      gitRemoteUrl: repositoryProject.gitRemoteUrl,
      github: {
        repository: REPOSITORY,
        canonicalEnvironment: 'repository',
        collaboration: {
          issues: { enabled: false, templates: false },
          pullRequests: { requirePr: false },
        },
      },
      secrets: {
        CI_TOKEN: {
          principal: 'github:owner',
          githubActions: { repository: true },
        },
      },
      environments: {},
    });
    const stored = new SpecStore().replace(repositoryProject, desiredSpec);
    const desiredFiles = new Map(
      compileManagedGitHubFiles(desiredSpec.github!).map((file) => [file.path, file.content])
    );
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
      .mockImplementation(async (_owner, _repo, filePath) => desiredFiles.get(filePath) ?? null);
    let repositorySecrets: string[] = [];
    vi.spyOn(GitHubAdapter.prototype, 'listRepositorySecrets')
      .mockImplementation(async () => repositorySecrets);
    const setSecret = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret')
      .mockImplementation(async (_owner, _repo, name) => {
        repositorySecrets = [...new Set([...repositorySecrets, name])];
      });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({
      default_branch: 'main',
      private: false,
    });
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);

    const planned = await new PlanService().plan(repositoryProject, 'repository', {
      secretRefs: { CI_TOKEN: 'env:REPOSITORY_CI_TOKEN' },
    });
    expect(planned).not.toHaveProperty('error');
    const plan = planned as Exclude<typeof planned, { error: string }>;
    expect(plan.inputRequired).toEqual([]);
    expect(plan.actions.find((action) => action.id === 'secret:github:repository:CI_TOKEN')).toMatchObject({
      type: 'update',
      resource: { kind: 'secret', name: 'CI_TOKEN', provider: 'github' },
      metadata: {
        operation: 'githubDelegatedSecretSync',
        repository: REPOSITORY,
        inputProvided: true,
      },
    });
    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    expect(JSON.stringify(document)).not.toContain(secretValue);
    expect(JSON.stringify(document)).not.toContain('REPOSITORY_CI_TOKEN');
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.delegatedSecretKeys).toEqual(['CI_TOKEN']);
    expect(getSecretStore().decryptObject(overrides.delegatedSecretVarsEncrypted as string)).toEqual({
      CI_TOKEN: secretValue,
    });

    const outcome = await executePlanApply(createToolContext(), {
      project: repositoryProject,
      spec: stored.spec,
      specRevision: stored.revision,
      planId: plan.planRunId,
      confirmActions: [],
    });

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: true,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: 'secret:github:repository:CI_TOKEN',
            status: 'succeeded',
          }),
        ]),
      },
    });
    expect(setSecret).toHaveBeenCalledWith('owner', 'example', 'CI_TOKEN', secretValue);
    expect(JSON.stringify(outcome)).not.toContain(secretValue);
    const environment = new EnvironmentRepository()
      .findByProjectAndName(repositoryProject.id, 'repository')!;
    expect(environment.platformBindings.github).toMatchObject({
      delegatedActionsBindings: [expect.objectContaining({
        name: 'CI_TOKEN',
        target: 'repository',
        principal: 'github:owner',
      })],
    });
    expect(JSON.stringify(environment.platformBindings)).not.toContain(secretValue);
  });

  it('plans and applies declared GitHub Actions secrets from encrypted plan input', async () => {
    const storedProject = new ProjectRepository().create({
      name: 'declared-secret-example',
      defaultPlatform: 'railway',
      gitRemoteUrl: `https://github.com/${REPOSITORY}.git`,
    });
    new EnvironmentRepository().create({ projectId: storedProject.id, name: 'production' });
    const declared = projectSpecSchema.parse({
      version: 1,
      project: storedProject.name,
      github: {},
      secrets: {
        CI_TOKEN: {
          principal: 'github:owner',
          githubActions: { repository: true },
        },
      },
      environments: {
        production: { hosting: { provider: 'railway' }, services: {} },
      },
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    const list = vi.spyOn(GitHubAdapter.prototype, 'listRepositorySecrets')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['CI_TOKEN']);
    const set = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret').mockResolvedValue();
    const planned = await planGitHubInfrastructure({
      project: storedProject,
      spec: declared,
      environmentName: 'production',
      suppliedSecretValues: { CI_TOKEN: 'never-return-this-value' },
    });
    const action = planned.actions.find((candidate) => candidate.resource.name === 'CI_TOKEN')!;
    expect(action).toMatchObject({
      type: 'update',
      resource: { kind: 'secret', provider: 'github' },
      metadata: { operation: 'githubDelegatedSecretSync', inputProvided: true },
    });
    expect(planned.inputRequired).toEqual([]);

    const applied = await applyGitHubDelegatedSecret({
      project: storedProject,
      spec: declared,
      environmentName: 'production',
      action,
      value: 'never-return-this-value',
    });
    expect(applied.success).toBe(true);
    expect(set).toHaveBeenCalledWith('owner', 'example', 'CI_TOKEN', 'never-return-this-value');
    expect(JSON.stringify(applied)).not.toContain('never-return-this-value');
    expect(list).toHaveBeenCalledTimes(2);
    const environment = new EnvironmentRepository().findByProjectAndName(storedProject.id, 'production')!;
    expect(JSON.stringify(environment.platformBindings)).not.toContain('never-return-this-value');
    expect(environment.platformBindings.github).toMatchObject({
      delegatedActionsBindings: [expect.objectContaining({ name: 'CI_TOKEN', target: 'repository' })],
    });
  });

  it('plans and applies canonical DevOps Actions secrets without legacy GitHub infrastructure', async () => {
    process.env.REPOSITORY_CI_TOKEN = 'canonical-secret-value';
    const storedProject = new ProjectRepository().create({
      name: 'canonical-actions-secret',
      defaultPlatform: 'railway',
    });
    const declared = projectSpecSchema.parse({
      version: 1,
      project: storedProject.name,
      devops: {
        code: { provider: 'github', scope: REPOSITORY },
        ci: { provider: 'github-actions' },
        canonicalEnvironment: 'repository',
      },
      secrets: {
        CI_TOKEN: {
          principal: 'github:owner',
          githubActions: { repository: true },
        },
      },
      environments: {},
    });
    const stored = new SpecStore().replace(storedProject, declared);
    let repositorySecrets: string[] = [];
    vi.spyOn(GitHubAdapter.prototype, 'listRepositorySecrets')
      .mockImplementation(async () => repositorySecrets);
    const set = vi.spyOn(GitHubAdapter.prototype, 'setRepositorySecret')
      .mockImplementation(async (_owner, _repo, name) => {
        repositorySecrets = [...new Set([...repositorySecrets, name])];
      });

    const result = await new PlanService().plan(storedProject, 'repository', {
      secretRefs: { CI_TOKEN: 'env:REPOSITORY_CI_TOKEN' },
    });
    expect(result).not.toHaveProperty('error');
    const planned = result as Exclude<typeof result, { error: string }>;

    const secretAction = planned.actions.find((action) => action.id === 'secret:github:repository:CI_TOKEN');
    expect(secretAction).toMatchObject({
      id: 'secret:github:repository:CI_TOKEN',
      type: 'update',
      metadata: { operation: 'githubDelegatedSecretSync', repository: REPOSITORY },
    });
    expect(planned.actions.find((action) => action.id === GITHUB_INFRASTRUCTURE_ACTION_ID)).toBeUndefined();

    const applied = await executePlanApply(createToolContext(), {
      project: storedProject,
      spec: stored.spec,
      specRevision: stored.revision,
      planId: planned.planRunId,
      confirmActions: [],
    });

    expect(applied).toMatchObject({
      kind: 'executed',
      result: {
        success: true,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: 'secret:github:repository:CI_TOKEN',
            status: 'succeeded',
          }),
        ]),
      },
    });
    expect(set).toHaveBeenCalledWith('owner', 'example', 'CI_TOKEN', 'canonical-secret-value');
    expect(JSON.stringify(applied)).not.toContain('canonical-secret-value');
  });

  it('scopes a missing GitHub connection block to canonical DevOps secret actions', async () => {
    const missingRepository = 'owner/unconnected';
    const storedProject = new ProjectRepository().create({
      name: 'canonical-actions-unconnected',
      defaultPlatform: 'railway',
      gitRemoteUrl: `https://github.com/${missingRepository}.git`,
    });
    new EnvironmentRepository().create({ projectId: storedProject.id, name: 'production' });
    const declared = projectSpecSchema.parse({
      version: 1,
      project: storedProject.name,
      gitRemoteUrl: storedProject.gitRemoteUrl,
      devops: {
        code: { provider: 'github', scope: missingRepository },
        ci: { provider: 'github-actions' },
      },
      secrets: {
        CI_TOKEN: {
          principal: 'github:owner',
          githubActions: { repository: true },
        },
      },
      environments: {
        production: { hosting: { provider: 'railway' }, services: {} },
      },
    });

    const planned = await planGitHubInfrastructure({
      project: storedProject,
      spec: declared,
      environmentName: 'production',
      suppliedSecretValues: { CI_TOKEN: 'unavailable-secret-value' },
    });
    expect(planned.actions).toContainEqual(expect.objectContaining({
      id: 'secret:github:repository:CI_TOKEN',
      type: 'update',
      metadata: expect.objectContaining({ blockedReason: 'github_connection_unavailable' }),
    }));
    expect(githubInfrastructureConnectionBlock({
      project: storedProject,
      spec: declared,
      environmentName: 'production',
    })).toMatchObject({
      provider: 'github',
      policy: 'action-scoped-if-independent-actions',
      actionIds: ['secret:github:repository:CI_TOKEN'],
    });

    const applied = await applyGitHubDelegatedSecret({
      project: storedProject,
      spec: declared,
      environmentName: 'production',
      action: planned.actions[0],
      value: 'unavailable-secret-value',
    });
    expect(applied).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub connection is unavailable',
    });
    expect(JSON.stringify(applied)).not.toContain('unavailable-secret-value');
  });

  it.each([
    {merged: true, multiple: false, retained: true},
    {merged: false, multiple: false, retained: true},
    {merged: true, multiple: true, retained: true},
    {merged: true, multiple: true, retained: false},
    {merged: false, multiple: true, retained: false},
  ])('starts a fresh managed publication after closed legacy PRs and reuses it after lost acknowledgments ($merged, $multiple, $retained)', async ({merged, multiple, retained}) => {
    const branch = 'hypervibe/managed-ci-staging-e919a753';
    const base = 'b'.repeat(40), oldHead = 'c'.repeat(40), nextHead = 'd'.repeat(40);
    const refs = new Map([['heads/main', base]]);
    if (retained) refs.set('heads/' + branch, oldHead);
    const repos = {full_name: REPOSITORY};
    const old = infrastructurePull({number: 237, title: 'Renamed by reviewer', body: 'Superseded',
      state: 'closed', merged_at: merged ? '2026-10-30T10:00:00Z' : null, head: {ref: branch, sha: oldHead, repo: repos}, base: {ref: 'main', sha: base, repo: repos}});
    const pulls: GitHubPullRequestSummary[] = multiple ? [
      {...old, number: 152, merged_at: '2026-09-30T10:00:00Z', head: {...old.head, sha: '1'.repeat(40)}},
      old,
      {...old, number: 93, head: {...old.head, sha: '2'.repeat(40)}},
    ] : [old];
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({success: true});
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({default_branch: 'main'});
    vi.spyOn(GitHubAdapter.prototype, 'getRef').mockImplementation(async (_o, _r, ref) => refs.has(ref) ? {ref: 'refs/' + ref, object: {sha: refs.get(ref)!}} : null);
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockImplementation(async (_o, _r, filter) =>
      pulls.filter(p => 'owner:' + p.head.ref === filter?.head && (filter?.state === 'all' || filter?.state === p.state)));
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({status: 'diverged', ahead_by: 1, behind_by: 2});
    const update = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    vi.spyOn(GitHubAdapter.prototype, 'createRef').mockImplementation(async (_o, _r, ref, sha) => {
      expect(refs.has(ref.slice(5))).toBe(false); refs.set(ref.slice(5), sha); throw new Error('Lost response');
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue('old');
    const createCommit = vi.spyOn(GitHubAdapter.prototype, 'createPublicationCommit').mockResolvedValue(nextHead);
    const createPull = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockImplementation(async (_o, _r, input) => {
      const number = Math.max(...pulls.map(pull => pull.number)) + 1;
      pulls.push(infrastructurePull({number, title: input.title, html_url: 'https://github.com/owner/example/pull/' + number, state: 'open', merged_at: null,
        head: {repo: repos, ref: input.head, sha: nextHead}, base: {repo: repos, ref: 'main', sha: base}}));
      throw new Error('Lost response');
    });
    const proposal = {repository: REPOSITORY, targetBranch: 'main', proposalBranch: branch, requireDefaultTarget: true, publicationAudit: new AuditRepository(),
      desiredFiles: [{path: '.github/workflows/deploy.yml', content: 'reviewed content', hash: 'a'.repeat(64)}]};
    expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'pending', data: {
      branch: branch + '-after-237', previousPullRequestNumber: 237, pullRequestNumber: 238, head: nextHead,
    }});
    const created = pulls.at(-1)!;
    created.title = 'Edited after publication'; created.body = null;
    expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'pending', data: {pullRequestNumber: 238}});
    expect(createPull).toHaveBeenCalledTimes(1);
    expect(createCommit).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(createCommit).toHaveBeenCalledWith('owner', 'example', base, expect.any(String), expect.any(Array));
    expect(refs.get('heads/' + branch)).toBe(retained ? oldHead : undefined);
    if (!retained) {
      // An older publisher reused the deleted legacy branch while our successor PR was open.
      pulls.push({...old, number: 242, head: {...old.head, sha: '4'.repeat(40)}});
      expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'pending', data: {
        branch: created.head.ref, previousPullRequestNumber: 237, pullRequestNumber: 238,
      }});
      expect(createPull).toHaveBeenCalledTimes(1);
    }
    refs.set('heads/' + created.head.ref, 'e'.repeat(40));
    expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'blocked'});
    expect(createPull).toHaveBeenCalledTimes(1);
    if (!retained) {
      refs.set('heads/' + created.head.ref, nextHead);
      created.state = 'closed';
      const unfinished = 'heads/' + branch + '-after-238';
      refs.set(unfinished, '5'.repeat(40));
      expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'blocked'});
      expect(createPull).toHaveBeenCalledTimes(1);
      refs.delete(unfinished);
      expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject({status: 'pending', data: {
        branch: branch + '-after-242', previousPullRequestNumber: 242, pullRequestNumber: 243,
      }});
      expect(createPull).toHaveBeenCalledTimes(2);
    }
  });

  it('keeps the v2 proposal when the first legacy PR closes between retries', async () => {
    const {pulls, createPull, write} = mockManagedPublication(18);
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({success: true});
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    const branch = 'hypervibe/managed-ci-legacy';
    const proposal = {repository: REPOSITORY, targetBranch: 'main', proposalBranch: branch, requireDefaultTarget: true,
      publicationAudit: new AuditRepository(), desiredFiles: [{path: '.github/workflows/deploy.yml', content: 'reviewed', hash: 'a'.repeat(64)}]};
    const original = {status: 'pending', data: {branch: branch + '-v2', pullRequestNumber: 18}};
    expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject(original);
    const repository = {full_name: REPOSITORY};
    pulls.push(infrastructurePull({number: 19, base: {ref: 'main', sha: 'a'.repeat(40), repo: repository},
      head: {ref: branch, sha: 'c'.repeat(40), repo: repository}}));
    expect(await proposeGitHubInfrastructureFiles(proposal)).toMatchObject(original);
    expect(createPull).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  describe('ambiguous legacy publication history', () => {
    const branch = 'hypervibe/managed-ci-legacy';
    const repository = {full_name: REPOSITORY};
    const base = 'a'.repeat(40);
    const older = infrastructurePull({number: 12, head: {ref: branch, sha: '1'.repeat(40), repo: repository},
      base: {ref: 'main', sha: base, repo: repository}});
    const latest = {...older, number: 19, head: {...older.head, sha: '2'.repeat(40)}};

    it.each([
      {reason: 'an older PR is still open', history: [{...older, state: 'open' as const, merged_at: null}, latest]},
      {reason: 'an older PR targets another branch', history: [{...older, base: {...older.base, ref: 'release'}}, latest]},
      {reason: 'an older PR targets another repository', history: [{...older, base: {...older.base, repo: {full_name: 'other/example'}}}, latest]},
      {reason: 'an older head belongs to another branch', history: [{...older, head: {...older.head, ref: 'unrelated'}}, latest]},
      {reason: 'an older head belongs to another repository', history: [{...older, head: {...older.head, repo: {full_name: 'fork/example'}}}, latest]},
      {reason: 'a PR number appears twice', history: [latest, latest]},
      {reason: 'the list fills the GitHub response page', history: Array.from({length: 100}, (_, i) => ({...older, number: i + 1}))},
      {reason: 'the legacy ref points to an older PR', history: [older, latest], ref: {ref: 'refs/heads/' + branch, object: {sha: older.head.sha}}},
      {reason: 'the legacy ref has unpublished work', history: [older, latest], ref: {ref: 'refs/heads/' + branch, object: {sha: '3'.repeat(40)}}},
      {reason: 'GitHub returned another ref', history: [older, latest], ref: {ref: 'refs/heads/unrelated', object: {sha: latest.head.sha}}},
    ])('blocks before writing when $reason', async ({history, ref}) => {
      vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({success: true});
      vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({default_branch: 'main'});
      vi.spyOn(GitHubAdapter.prototype, 'getRef').mockImplementation(async (_owner, _repo, name) =>
        name === 'heads/main' ? {ref: 'refs/heads/main', object: {sha: base}} : ref ?? null);
      const list = vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue(history);
      vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
      const createCommit = vi.spyOn(GitHubAdapter.prototype, 'createPublicationCommit').mockResolvedValue('c'.repeat(40));
      const createRef = vi.spyOn(GitHubAdapter.prototype, 'createRef').mockResolvedValue();
      const createPull = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockRejectedValue(new Error('Unexpected PR'));
      const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef').mockResolvedValue();

      const proposal = await proposeGitHubInfrastructureFiles({repository: REPOSITORY, targetBranch: 'main',
        proposalBranch: branch, requireDefaultTarget: true, publicationAudit: new AuditRepository(),
        desiredFiles: [{path: '.github/workflows/deploy.yml', content: 'reviewed content', hash: 'a'.repeat(64)}]});
      expect(proposal.status).toBe('blocked');
      expect(list.mock.calls).toEqual([['owner', 'example', {head: 'owner:' + branch, state: 'all'}]]);
      expect(createCommit).not.toHaveBeenCalled();
      expect(createRef).not.toHaveBeenCalled();
      expect(createPull).not.toHaveBeenCalled();
      expect(updateRef).not.toHaveBeenCalled();
    });
  });

  it('creates a deterministic infrastructure branch and returns a pending PR receipt', async () => {
    const action = infrastructureAction();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    const createRef = vi.spyOn(GitHubAdapter.prototype, 'createRef').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({ number: 42, html_url: 'https://github.com/owner/example/pull/42' });

    const result = await applyGitHubInfrastructure({ action });

    expect(result).toMatchObject({
      success: false,
      status: 'pending',
      data: { pullRequestNumber: 42, pullRequestUrl: 'https://github.com/owner/example/pull/42' },
    });
    expect(createRef).toHaveBeenCalledWith('owner', 'example', `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, 'base-sha');
    expect(write).toHaveBeenCalledWith(
      'owner', 'example', expect.any(String), expect.any(String), expect.any(String), GITHUB_INFRASTRUCTURE_BRANCH
    );
  });

  it('retries branch observation when a newly created infrastructure branch is not immediately visible', async () => {
    vi.useFakeTimers();
    const action = infrastructureAction();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'createRef').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({
      number: 58,
      html_url: 'https://github.com/owner/example/pull/58',
    });

    const resultPromise = applyGitHubInfrastructure({ action });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result).toMatchObject({
      success: false,
      status: 'pending',
      data: { pullRequestNumber: 58 },
    });
    expect(write).toHaveBeenCalled();
  });

  it('recycles a squash-merged managed branch and proposes the next infrastructure PR', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([infrastructurePull()]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({
      number: 57,
      html_url: 'https://github.com/owner/example/pull/57',
    });

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'pending',
      data: {
        pullRequestNumber: 57,
        branchRecycled: true,
        recycledPullRequestNumber: 56,
        recycledPullRequestUrl: 'https://github.com/owner/example/pull/56',
        recycledFromSha: 'merged-head',
        recycledToSha: 'base-sha',
      },
    });
    expect(updateRef).toHaveBeenCalledWith(
      'owner',
      'example',
      `heads/${GITHUB_INFRASTRUCTURE_BRANCH}`,
      'base-sha',
      { force: true }
    );
    expect(write).toHaveBeenCalled();
  });

  it('keeps merge-commit branch reuse on the non-forced fast-forward path', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'behind',
      ahead_by: 0,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({
      number: 57,
      html_url: 'https://github.com/owner/example/pull/57',
    });

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({ success: false, status: 'pending' });
    expect(updateRef).toHaveBeenCalledWith(
      'owner',
      'example',
      `heads/${GITHUB_INFRASTRUCTURE_BRANCH}`,
      'base-sha'
    );
    expect(updateRef).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      { force: true }
    );
  });

  it.each([
    ['closed without merge', infrastructurePull({ merged_at: null })],
    ['wrong title', infrastructurePull({ title: 'Repository-owned change' })],
    ['wrong body', infrastructurePull({ body: 'Not generated by Hypervibe' })],
    ['different head commit', infrastructurePull({
      head: { ref: GITHUB_INFRASTRUCTURE_BRANCH, sha: 'different-head' },
    })],
    ['different base branch', infrastructurePull({
      base: { ref: 'release', sha: 'base-at-open' },
    })],
  ])('blocks a divergent branch with %s provenance without mutations', async (_label, closedPull) => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([closedPull]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');
    const createPullRequest = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub infrastructure branch has unowned work',
    });
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(createPullRequest).not.toHaveBeenCalled();
  });

  it('blocks duplicate open managed pull requests without branch mutations', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'managed-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([
      infrastructurePull({ number: 60, state: 'open', merged_at: null }),
      infrastructurePull({ number: 61, state: 'open', merged_at: null }),
    ]);
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'Multiple GitHub infrastructure pull requests are open',
    });
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('identifies a superseded open backup proposal and can publish after its owner preserves work and removes it', async () => {
    const fixture = new URL('./fixtures/backup-program-v0.1.52/', import.meta.url);
    const contractPath = '.github/hypervibe/backups-production.json';
    const workflowPath = '.github/workflows/hypervibe-backup-production.yml';
    const proposed = new Map([contractPath, workflowPath].map(file => [
      file, fs.readFileSync(new URL(path.basename(file), fixture), 'utf8'),
    ]));
    const target = { ...JSON.parse(proposed.get(contractPath)!), runnerImage: 'ghcr.io/example/backup@sha256:' + 'b'.repeat(64) };
    const files = compileBackupWorkflow({ project: target.project, environment: target.environment, contractHash: managedBackupTargetHash(target),
      runnerImage: target.runnerImage, providerCredentialNames: ['RAILWAY_API_TOKEN'], contract: target });
    vi.spyOn(managedBackups, 'compileManagedBackupFiles').mockResolvedValue({ files, issues: [], requiredSecrets: [] });
    const desired = spec();
    desired.environments.production.backups = { mode: 'daily', runnerImage: target.runnerImage };
    const plan = () => planGitHubInfrastructure({ project: { ...project, name: target.project }, spec: desired,
      environmentName: 'production', backupEnvironment: 'production' });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    const baseSha = 'a'.repeat(40);
    let branchSha: string | null = 'c'.repeat(40);
    const pull = infrastructurePull({ state: 'open', merged_at: null, head: { ref: GITHUB_INFRASTRUCTURE_BRANCH, sha: branchSha } });
    let open = true;
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockImplementation(async () => open ? [pull] : []);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({ status: 'ahead', ahead_by: 1, behind_by: 0 });
    vi.spyOn(GitHubAdapter.prototype, 'getRef').mockImplementation(async (_owner, _repo, ref) => {
      const sha = ref === 'heads/main' ? baseSha : branchSha;
      return sha ? { ref: 'refs/' + ref, object: { sha } } : null;
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, file, ref) =>
      ref === GITHUB_INFRASTRUCTURE_BRANCH ? proposed.get(file) ?? null : null);
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    const createBranch = vi.spyOn(GitHubAdapter.prototype, 'createRef').mockImplementation(async (_owner, _repo, _ref, sha) => { branchSha = sha; });
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockResolvedValue({ created: true, updated: false });
    const createPull = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({ number: 57, html_url: 'https://github.com/owner/example/pull/57' });

    const result = await applyGitHubInfrastructure({ action: (await plan()).actions[0] });
    expect(result).toMatchObject({ success: false, status: 'blocked', data: { pullRequestUrl: pull.html_url } });
    expect(result.message).toContain(pull.html_url);
    expect(result.message).toMatch(/close.*delete.*branch.*hv_plan scope="backups"/i);
    expect(createBranch).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled(); expect(createPull).not.toHaveBeenCalled();

    open = false; branchSha = null; proposed.clear();
    const retry = await applyGitHubInfrastructure({ action: (await plan()).actions[0] });
    expect(retry).toMatchObject({ status: 'pending', data: { pullRequestNumber: 57 } });
    expect(write.mock.calls.map(call => call[2]).sort()).toEqual([contractPath, workflowPath, GITHUB_INFRASTRUCTURE_MANIFEST].sort());
  });

  it('continues the single canonical open infrastructure pull request', async () => {
    const openPull = infrastructurePull({
      state: 'open',
      merged_at: null,
      head: { ref: GITHUB_INFRASTRUCTURE_BRANCH, sha: 'open-head' },
    });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'open-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([openPull]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: true, updated: false });
    const createPullRequest = vi.spyOn(GitHubAdapter.prototype, 'createPullRequest');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'pending',
      data: {
        pullRequestNumber: openPull.number,
        pullRequestUrl: openPull.html_url,
      },
    });
    expect(write).toHaveBeenCalled();
    expect(createPullRequest).not.toHaveBeenCalled();
  });

  it('blocks a diverged open pull request without resetting or writing its branch', async () => {
    const openPull = infrastructurePull({
      state: 'open',
      merged_at: null,
      head: { ref: GITHUB_INFRASTRUCTURE_BRANCH, sha: 'open-head' },
    });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'open-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([openPull]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub infrastructure branch diverged from its base',
      data: { pullRequestUrl: openPull.html_url },
    });
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('blocks an open pull request whose canonical provenance was changed', async () => {
    const openPull = infrastructurePull({
      state: 'open',
      merged_at: null,
      title: 'Renamed infrastructure work',
      head: { ref: GITHUB_INFRASTRUCTURE_BRANCH, sha: 'open-head' },
    });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'open-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([openPull]);
    const compareCommits = vi.spyOn(GitHubAdapter.prototype, 'compareCommits');
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'Open GitHub infrastructure pull request has unexpected provenance',
      data: { pullRequestUrl: openPull.html_url },
    });
    expect(compareCommits).not.toHaveBeenCalled();
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('blocks when the managed branch changes after merged-PR provenance is verified', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'new-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([infrastructurePull()]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub infrastructure branch changed during apply',
    });
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('stops before file writes when the provider rejects a forced recycle', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([infrastructurePull()]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    vi.spyOn(GitHubAdapter.prototype, 'updateRef')
      .mockRejectedValue(new Error('Protected branch update rejected'));
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub infrastructure branch reconciliation failed',
      error: 'Protected branch update rejected',
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('stops before file writes when a forced recycle cannot be verified', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'new-base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([infrastructurePull()]);
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef').mockResolvedValue();
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'Recycled GitHub infrastructure branch could not be verified',
    });
    expect(updateRef).toHaveBeenCalledWith(
      'owner',
      'example',
      `heads/${GITHUB_INFRASTRUCTURE_BRANCH}`,
      'base-sha',
      { force: true }
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('retries safely after a recycle already moved the branch to the base head', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([]);
    const compareCommits = vi.spyOn(GitHubAdapter.prototype, 'compareCommits');
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({
      number: 57,
      html_url: 'https://github.com/owner/example/pull/57',
    });

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({ success: false, status: 'pending' });
    expect(compareCommits).not.toHaveBeenCalled();
    expect(updateRef).not.toHaveBeenCalled();
  });

  it('preserves the branch and stops when closed-PR observation fails', async () => {
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'merged-head' } });
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests')
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('GitHub rate limit'));
    vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
      status: 'diverged',
      ahead_by: 1,
      behind_by: 1,
    });
    const updateRef = vi.spyOn(GitHubAdapter.prototype, 'updateRef');
    const write = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile');

    const result = await applyGitHubInfrastructure({ action: infrastructureAction() });

    expect(result).toMatchObject({
      success: false,
      status: 'blocked',
      message: 'GitHub infrastructure branch reconciliation failed',
      error: 'GitHub rate limit',
    });
    expect(updateRef).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('replaces the canonical pull-request template and removes the retired uppercase path', async () => {
    const github = projectSpecSchema.parse({
      version: 1,
      project: 'example',
      github: {
        collaboration: {
          issues: { enabled: false, templates: false },
          pullRequests: { requirePr: true },
        },
      },
      environments: { production: { hosting: { provider: 'railway' }, services: {} } },
    }).github!;
    const action: PlanAction = {
      id: GITHUB_INFRASTRUCTURE_ACTION_ID,
      type: 'update',
      resource: { kind: 'repo', name: REPOSITORY, provider: 'github' },
      verified: true,
      reason: 'release template ownership',
      metadata: {
        operation: 'githubInfrastructurePullRequest',
        repository: REPOSITORY,
        desiredFiles: compileManagedGitHubFiles(github),
      },
    };
    const oldManifest = JSON.stringify({
      version: 1,
      managedBy: 'hypervibe',
      files: ['.github/PULL_REQUEST_TEMPLATE.md'],
    });
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, scopes: ['repo', 'workflow'] });
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
    vi.spyOn(GitHubAdapter.prototype, 'getRef')
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { sha: 'base-sha' } })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ref: `refs/heads/${GITHUB_INFRASTRUCTURE_BRANCH}`, object: { sha: 'base-sha' } });
    vi.spyOn(GitHubAdapter.prototype, 'createRef').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'listPullRequests').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getFile').mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === GITHUB_INFRASTRUCTURE_MANIFEST) {
        return { sha: 'manifest-sha', content: oldManifest };
      }
      if (filePath === '.github/pull_request_template.md') {
        return { sha: 'lowercase-template-sha', content: 'repository-owned template' };
      }
      if (filePath === '.github/PULL_REQUEST_TEMPLATE.md') {
        return { sha: 'uppercase-template-sha', content: 'old Hypervibe template' };
      }
      return null;
    });
    const createOrUpdateFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile')
      .mockResolvedValue({ created: false, updated: true });
    const deleteFile = vi.spyOn(GitHubAdapter.prototype, 'deleteFile').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'createPullRequest').mockResolvedValue({
      number: 43,
      html_url: 'https://github.com/owner/example/pull/43',
    });

    const result = await applyGitHubInfrastructure({ action });

    expect(result).toMatchObject({ success: false, status: 'pending' });
    expect(createOrUpdateFile).toHaveBeenCalledWith(
      'owner',
      'example',
      '.github/pull_request_template.md',
      expect.stringMatching(/## Summary[\s\S]+### Assumption challenged/),
      expect.any(String),
      GITHUB_INFRASTRUCTURE_BRANCH
    );
    expect(deleteFile).toHaveBeenCalledWith(
      'owner',
      'example',
      '.github/PULL_REQUEST_TEMPLATE.md',
      'uppercase-template-sha',
      expect.any(String),
      GITHUB_INFRASTRUCTURE_BRANCH
    );
  });
});
