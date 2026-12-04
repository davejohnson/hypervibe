import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { executePlanApply } from '../../../application/apply-plan.js';
import { createToolContext } from '../../../application/context.js';
import { commandEnvironment } from '../../../application/command-environment.js';
import { PlanService } from '../../plan/plan.service.js';
import { SpecStore } from '../../spec/spec.store.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { GitHubAdapter } from '../../../adapters/providers/github/github.adapter.js';
import { projectSpecSchema, type ProjectSpec } from '../../spec/spec.schema.js';
import {
  applyGitHubCollaboration,
  githubCollaborationConnectionBlock,
  githubCollaborationPermissionProblem,
  planGitHubCollaboration,
  shouldPlanGitHubCollaboration,
} from '../repo-collaboration.service.js';

const REPO = 'davejohnson/billforge';

function seedGitHubConnection(): void {
  const connectionRepo = new ConnectionRepository();
  const connection = connectionRepo.create({
    provider: 'github',
    scope: REPO,
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'gh-token' }),
  });
  connectionRepo.updateStatus(connection.id, 'verified');
}

function seedProjectAndSpec(specPatch: Partial<ProjectSpec> = {}) {
  const project = new ProjectRepository().create({
    name: 'billforge',
    defaultPlatform: 'railway',
    gitRemoteUrl: `https://github.com/${REPO}`,
  });
  const spec = projectSpecSchema.parse({
    version: 1,
    project: project.name,
    collaboration: {
      canonicalEnvironment: 'production',
      collaborators: [{ username: 'teammate', permission: 'push' }],
    },
    environments: {
      staging: { hosting: { provider: 'railway' }, services: { web: {} } },
      production: { hosting: { provider: 'railway' }, services: { web: {} } },
    },
    ...specPatch,
  });
  return { project, spec };
}

describe('repo-collaboration.service', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-repo-collab-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('uses the saved collaboration owner independently of the primary site', () => {
    const { spec } = seedProjectAndSpec({ primaryEnvironment: 'staging' });
    expect(shouldPlanGitHubCollaboration(spec, 'production')).toBe(true);
    expect(shouldPlanGitHubCollaboration(spec, 'staging')).toBe(false);
  });

  it.each([
    { scope: 'full', owner: 'repository' },
    { scope: 'repository', owner: 'repository' },
    { scope: 'repository', owner: 'two' },
  ] as const)('plans and applies collaboration in its own $owner environment under $scope scope', async ({scope, owner}) => {
    seedGitHubConnection();
    const { project } = seedProjectAndSpec();
    const app = { hosting: { provider: 'railway' } };
    const independentlyOwned = owner === 'two';
    const stored = new SpecStore().replace(project, { version: 1, project: project.name,
      ...(independentlyOwned && { devops: { code: { provider: 'github', scope: REPO }, canonicalEnvironment: 'one' } }),
      collaboration: { repository: REPO, ...(independentlyOwned && { canonicalEnvironment: 'two' }) },
      environments: { one: app, two: app } });
    expect(stored.spec.collaboration?.canonicalEnvironment).toBe(owner);
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'davejohnson', scopes: ['repo'] });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockResolvedValue({ created: true, updated: false });
    vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateLabel').mockResolvedValue({ created: true, updated: false });
    const protect = vi.spyOn(GitHubAdapter.prototype, 'updateBranchProtection').mockResolvedValue();
    const environment = scope === 'repository' ? commandEnvironment(stored.spec, undefined, scope) : owner;
    const plan = await new PlanService().plan(project, environment, { scope });
    expect(plan).toMatchObject({ environmentName: owner, scope, actions: [{ id: 'repo:github-collaboration' }] });
    if ('error' in plan) throw new Error(plan.error);
    const result = await executePlanApply(createToolContext(), { project, spec: stored.spec,
      specRevision: stored.revision, planId: plan.planRunId, confirmActions: [plan.actions[0]!.id] });
    expect(result).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(protect).toHaveBeenCalledOnce();
  });

  it('reports a GitHub connection block that points to the browser sign-in', () => {
    const { project, spec } = seedProjectAndSpec();
    const block = githubCollaborationConnectionBlock({ project, spec, environmentName: 'production' });
    expect(block).toMatchObject({ provider: 'github', scope: REPO });
    expect(block?.reason).toContain('issue templates, labels, pull request templates, and branch protection');
    expect(block?.reason).toContain(`hv_connections provider="github" scope="${REPO}" action="connect"`);
    expect(block?.reason).not.toContain('github.com/settings/');
  });

  it('plans templates, labels, and branch protection drift', async () => {
    seedGitHubConnection();
    const { project, spec } = seedProjectAndSpec();
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);

    const result = await planGitHubCollaboration({ project, spec, environmentName: 'production' });

    expect(result.action).toMatchObject({
      id: 'repo:github-collaboration',
      type: 'update',
      resource: { kind: 'repo', name: REPO, provider: 'github' },
      verified: true,
    });
    expect(result.action?.diff).toEqual(expect.arrayContaining([
      { field: 'template:.github/ISSUE_TEMPLATE/task.yml', from: 'drift', to: 'desired' },
      { field: 'label:agent-ready', from: 'drift', to: 'desired' },
      { field: 'branch:branchProtection', from: 'drift', to: 'desired' },
    ]));
    expect(result.warnings[0]).toContain('collaborator invitations are manual');
  });

  it('refuses to apply settings that changed after the plan was reviewed', async () => {
    seedGitHubConnection();
    const { project, spec } = seedProjectAndSpec();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'davejohnson', scopes: ['repo'] });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);
    const writeFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockResolvedValue({ created: true, updated: false });
    const writeLabel = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateLabel').mockResolvedValue({ created: true, updated: false });
    const protect = vi.spyOn(GitHubAdapter.prototype, 'updateBranchProtection').mockResolvedValue();
    const reviewed = (await planGitHubCollaboration({ project, spec, environmentName: 'production' })).action!;

    // Each edit changes a GitHub write the reviewed plan did not describe.
    const edits: Array<(collaboration: NonNullable<ProjectSpec['collaboration']>) => void> = [
      (collaboration) => { collaboration.pullRequests.enforceAdmins = !collaboration.pullRequests.enforceAdmins; },
      (collaboration) => { collaboration.pullRequests.requireReview = true; collaboration.pullRequests.requiredReviewers = 3; },
      (collaboration) => { collaboration.pullRequests.targetBranch = 'release'; },
      (collaboration) => { collaboration.issues.labels = [{ name: 'agent-ready', color: 'ff0000', description: 'changed' }]; },
    ];
    for (const edit of edits) {
      const edited = structuredClone(spec);
      edit(edited.collaboration!);
      const result = await applyGitHubCollaboration({ project, spec: edited, environmentName: 'production', action: reviewed });
      expect(result.success).toBe(false);
      expect(result.error).toContain('hv_plan');
    }
    expect(writeFile).not.toHaveBeenCalled();
    expect(writeLabel).not.toHaveBeenCalled();
    expect(protect).not.toHaveBeenCalled();

    const unchanged = await applyGitHubCollaboration({ project, spec, environmentName: 'production', action: reviewed });
    expect(unchanged.success).toBe(true);
    expect(protect).toHaveBeenCalledTimes(1);
  });

  it('applies collaboration setup without inviting collaborators', async () => {
    seedGitHubConnection();
    const { project, spec } = seedProjectAndSpec();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'davejohnson', scopes: ['repo'] });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    const writeFile = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockResolvedValue({ created: true, updated: false });
    const writeLabel = vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateLabel').mockResolvedValue({ created: true, updated: false });
    const protect = vi.spyOn(GitHubAdapter.prototype, 'updateBranchProtection').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);
    const action = (await planGitHubCollaboration({ project, spec, environmentName: 'production' })).action!;

    const result = await applyGitHubCollaboration({ project, spec, environmentName: 'production', action });

    expect(result.success).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(
      'davejohnson',
      'billforge',
      '.github/ISSUE_TEMPLATE/task.yml',
      expect.stringContaining('name: Task'),
      'Sync Hypervibe collaboration file .github/ISSUE_TEMPLATE/task.yml'
    );
    expect(writeLabel).toHaveBeenCalledWith('davejohnson', 'billforge', expect.objectContaining({ name: 'agent-ready' }));
    expect(protect).toHaveBeenCalledWith('davejohnson', 'billforge', 'main', expect.objectContaining({
      requireReviews: false,
      requiredReviewers: 1,
      preserveStatusChecks: true,
    }));
    expect(result.data).toMatchObject({
      repository: REPO,
      manualCollaborators: [{ username: 'teammate', permission: 'push' }],
    });
  });

  it('sends an older pasted key that cannot manage collaboration to the sign-in', () => {
    const problem = githubCollaborationPermissionProblem({ scopes: ['read:packages'] }, { connectionScope: REPO });
    expect(problem?.missingScopes).toEqual(['repo']);
    expect(problem?.hint).toContain('it lacks repo');
    expect(problem?.hint).toContain('Sign in instead with hv_connections provider="github" action="connect".');
    expect(problem?.hint).not.toContain('github.com/settings/');
  });

  it('tells the person to remove the owner-wide key that matched, not a repository key that does not exist', async () => {
    // Only an owner-wide key is saved; it is the one Hypervibe uses for this repository.
    const connections = new ConnectionRepository();
    connections.updateStatus(connections.create({ provider: 'github', scope: 'davejohnson/*',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'gh-owner-token' }) }).id, 'verified');
    const { project, spec } = seedProjectAndSpec();
    const verify = vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'davejohnson', scopes: ['repo'] });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(null);
    vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);
    const action = (await planGitHubCollaboration({ project, spec, environmentName: 'production' })).action!;
    verify.mockResolvedValue({ success: true, login: 'davejohnson', scopes: ['read:packages'] });

    const result = await applyGitHubCollaboration({ project, spec, environmentName: 'production', action });

    expect(result.success).toBe(false);
    expect(result.error).toContain('hv_connections provider="github" scope="davejohnson/*" action="remove"');
    expect(result.error).not.toContain(`scope="${REPO}"`);
    expect(result.error).toContain('every davejohnson repository that has no key of its own');
  });
});
