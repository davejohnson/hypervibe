import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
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

  it('reports a GitHub connection block with token URL and permissions guidance', () => {
    const { project, spec } = seedProjectAndSpec();
    const block = githubCollaborationConnectionBlock({ project, spec, environmentName: 'production' });
    expect(block).toMatchObject({ provider: 'github', scope: REPO });
    expect(block?.reason).toContain('https://github.com/settings/tokens');
    expect(block?.reason).toContain('issue templates, labels, pull request templates, and branch protection');
    expect(block?.reason).toContain('Issues read/write');
    expect(block?.reason).toContain('Administration read/write');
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

  it('rejects classic PATs that cannot manage repository collaboration', () => {
    const problem = githubCollaborationPermissionProblem({ scopes: ['read:packages'] }, { repo: REPO });
    expect(problem?.missingScopes).toEqual(['repo']);
    expect(problem?.hint).toContain('missing classic PAT scope(s): repo');
    expect(problem?.hint).toContain('https://github.com/settings/tokens');
  });
});
