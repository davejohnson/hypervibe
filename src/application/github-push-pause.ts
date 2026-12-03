import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { GITHUB_PUSH_PAUSE, githubPushPauseAction } from '../domain/plan/github-push-pause.js';
import { branchDeployWorkflowPath, getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { ciBindings, managedWorkflowPublicationBranch } from '../domain/services/ci-deploy.service.js';
import { proposeGitHubInfrastructureFiles } from '../domain/services/github-infrastructure.service.js';
import { projectSpecSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { resolveDevOpsSelection } from '../domain/spec/devops-selection.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import type { PlanAction } from '../domain/plan/plan.types.js';

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
const receipt = z.object({ inputHash: z.string().regex(/^[a-f0-9]{64}$/), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  managedPaths: z.array(z.string()).length(1).optional() });
class PauseBlocked extends Error {}
function refuse(reason: string): never { throw new PauseBlocked(reason); }

// Restrict edits to the trigger emitted by the managed branch workflow. Keep every other byte,
// including dispatch inputs and jobs that an older release generated.
function pauseInstalled(content: string, branch: string, acceptedHash: string) {
  const dispatch = 'on:\n  workflow_dispatch:';
  const automatic = 'on:\n  push:\n    branches: [' + branch + ']\n  workflow_dispatch:';
  const workflow = parse(content);
  const events = workflow?.on;
  if (!events || typeof events !== 'object' || !Object.hasOwn(events, 'workflow_dispatch')) {
    return refuse('The accepted workflow must have a manual dispatch trigger.');
  }
  const withPush = Object.hasOwn(events, 'push');
  const expected = withPush ? automatic : dispatch;
  const offset = content.indexOf(expected);
  if (offset < 0 || (offset > 0 && content[offset - 1] !== '\n') || content.indexOf(expected, offset + 1) >= 0
    || Object.keys(events).length !== (withPush ? 2 : 1)
    || (withPush && !isDeepStrictEqual(events.push, { branches: [branch] }))) {
    return refuse('Only a managed default-branch push plus manual dispatch can be paused.');
  }
  const paused = withPush ? content.replace(automatic, dispatch) : content;
  if (withPush && !isDeepStrictEqual(parse(paused), { ...workflow, on: { workflow_dispatch: events.workflow_dispatch } })) {
    return refuse('The reviewed edit must remove only the managed push event.');
  }
  const observedHash = sha256(content);
  // After merge the accepted full-workflow receipt can still refer to the original. Reconstruct
  // its exact bytes before accepting the trigger-only successor, without adopting edited jobs.
  if (observedHash !== acceptedHash && (withPush || sha256(content.replace(dispatch, automatic)) !== acceptedHash)) {
    return refuse('The installed workflow differs from its accepted receipt. Review its ownership and current files.');
  }
  return { paused, observedHash, pausedHash: sha256(paused), withPush };
}

function manualDeployment(spec: ProjectSpec, target: EnginePlanParams) {
  const desired = spec.environments[target.environmentName];
  const deploy = desired?.deploy;
  const selected = resolveDevOpsSelection(spec);
  const repository = parseGitHubRepoFromRemote(spec.gitRemoteUrl ?? target.project.gitRemoteUrl);
  const recorded = parseGitHubRepoFromRemote(target.project.gitRemoteUrl);
  if (!desired || spec.project !== target.project.name || deploy?.strategy !== 'branch' || (deploy.trigger ?? 'ci') !== 'ci'
    || deploy.autoDeploy !== false || selected?.ci?.provider !== 'github-actions' || selected.code.provider !== 'github'
    || !repository || (target.project.gitRemoteUrl && recorded?.toLowerCase() !== repository.toLowerCase())
    || selected.code.scope.toLowerCase() !== repository.toLowerCase()) {
    return refuse('Select an existing GitHub Actions branch deployment with autoDeploy explicitly false and a matching repository.');
  }
  return { provider: desired.hosting.provider, branch: deploy.branch ?? 'main', repository };
}

async function observe(ctx: CommandContext, target: EnginePlanParams) {
  const { project, spec, environmentName } = target;
  const deployment = manualDeployment(spec, target);
  const { provider, branch, repository } = deployment;
  const path = branchDeployWorkflowPath(provider, environmentName);
  const environments = ctx.repos.environments.findByProjectId(project.id);
  const environment = environments.find(env => env.name === environmentName);
  const owners = environments.flatMap(env => Object.entries(ciBindings(env))
    .filter(([primary, binding]) => primary === path || binding.managedPaths?.includes(path))
    .map(([primary]) => ({ environmentId: env.id, primary })));
  const accepted = receipt.safeParse(environment && ciBindings(environment)[path]);
  if (!environment || environment.platformBindings.provider !== provider || owners.length !== 1 || owners[0]?.environmentId !== environment.id || owners[0].primary !== path
    || !accepted.success || (accepted.data.managedPaths && accepted.data.managedPaths[0] !== path)) {
    return refuse('The selected environment must own an accepted, single-file deployment workflow for this provider.');
  }
  const connection = getGitHubAdapter(repository);
  if ('error' in connection) return refuse(connection.error);
  const [owner, repo] = repository.split('/') as [string, string];
  const remote = await connection.adapter.getRepository(owner, repo);
  const identity = z.object({ id: z.number().int().positive(), owner: z.object({id:z.number().int().positive()}) }).safeParse(remote);
  if (!identity.success || remote.full_name?.toLowerCase() !== repository.toLowerCase() || !branch
    || branch !== remote.default_branch) return refuse('GitHub could not verify the declared repository, owner and default deployment branch.');
  const head = await connection.adapter.getRef(owner, repo, 'heads/' + branch);
  if (head?.ref !== 'refs/heads/' + branch || !/^[a-f0-9]{40}$/.test(head.object.sha)) return refuse('The deployment branch head could not be verified.');
  const [content, publishedSpec] = await Promise.all([
    connection.adapter.getFileContent(owner, repo, path, head.object.sha),
    connection.adapter.getFileContent(owner, repo, '.hypervibe/spec.json', head.object.sha),
  ]);
  if (!publishedSpec) return refuse('The deployment branch has no published Hypervibe setup.');
  const published = projectSpecSchema.safeParse(JSON.parse(publishedSpec));
  if (!published.success || !isDeepStrictEqual(manualDeployment(published.data, target), deployment)) {
    return refuse('The published environment must select this same manual GitHub deployment before pausing its workflow.');
  }
  if (!content) return refuse('GitHub could not find the accepted workflow on the default branch.');
  const { paused, observedHash, pausedHash, withPush } = pauseInstalled(content, branch, accepted.data.contentHash);
  const reason = withPush
    ? `Open a pull request to remove the push trigger from ${repository}/${path} on ${branch}. Manual dispatch and the installed jobs are preserved.`
    : `The accepted ${environmentName} workflow on ${repository}@${branch} already runs only on manual dispatch.`;
  const action = githubPushPauseAction.parse({
    id: 'ci:pause-push:' + environmentName, type: withPush ? 'update' : 'noop', verified: true,
    resource: { kind: 'ci', provider: 'github', name: environmentName }, reason, requiresConfirm: withPush,
    metadata: { operation: GITHUB_PUSH_PAUSE, projectId: project.id, environmentId: environment.id, repository,
      repositoryId: identity.data.id, ownerId: identity.data.owner.id, provider, branch, path, inputHash: accepted.data.inputHash,
      acceptedHash: accepted.data.contentHash, publishedSpecHash: sha256(publishedSpec), observedHash, pausedHash },
  });
  return { action, paused, workflowUrl: `https://github.com/${repository}/blob/${head.object.sha}/${path}` };
}

export async function reviewGitHubPushPause(ctx: CommandContext, target: EnginePlanParams) {
  try { return await observe(ctx, target); }
  catch (error) {
    return { blocked: error instanceof PauseBlocked ? error.message : 'Could not verify the installed GitHub workflow and its ownership. No changes were authorized.' };
  }
}

export async function planGitHubPushPause(ctx: CommandContext, target: EnginePlanParams) {
  const reviewed = await reviewGitHubPushPause(ctx, target);
  if ('blocked' in reviewed) return reviewed;
  const { action } = reviewed;
  const confirmActions = action.requiresConfirm ? [action.id] : [];
  const run = ctx.repos.runs.create({ projectId: target.project.id, environmentId: action.metadata.environmentId, type: 'plan', plan: {
    kind: 'hv_plan', scope: 'pause-autodeploy', environmentName: target.environmentName, specRevision: target.specRevision,
    observedFingerprint: null, actions: [action], reviewConfirmActions: confirmActions,
  } });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  const { metadata: _metadata, ...summary } = action;
  return { planId: run.id, workflowUrl: reviewed.workflowUrl, actions: action.requiresConfirm ? [summary] : [], confirmActions, unchanged: action.requiresConfirm ? 0 : 1 };
}

export async function publishGitHubPushPause(ctx: CommandContext, target: EnginePlanParams, action: PlanAction) {
  const fresh = await reviewGitHubPushPause(ctx, target);
  if ('blocked' in fresh || !isDeepStrictEqual(action, fresh.action) || fresh.action.type !== 'update') {
    return { success: false, status: 'blocked' as const,
      message: 'blocked' in fresh ? fresh.blocked : 'The reviewed workflow, branch, receipt or repository changed. Run hv_plan again.' };
  }
  const { repository, repositoryId, ownerId, branch, path, observedHash, pausedHash, publishedSpecHash } = fresh.action.metadata;
  return proposeGitHubInfrastructureFiles({
    repository, targetBranch: branch, requireDefaultTarget: true, reviewedRepository: {id: repositoryId, ownerId},
    proposalBranch: managedWorkflowPublicationBranch(target.environmentName), publicationAudit: ctx.repos.audit,
    reviewedFileHashes: { [path]: observedHash, '.hypervibe/spec.json': publishedSpecHash },
    desiredFiles: [{ path, content: fresh.paused, hash: pausedHash, review: {title: 'Pause deployment on push',
      summary: fresh.action.reason, mergeEffect: 'New pushes will no longer start this workflow. Previously started runs keep their original workflow.'} }],
  });
}
