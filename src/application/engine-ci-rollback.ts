import { z } from 'zod';
import YAML from 'yaml';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { releaseSource, rollbackHistory } from '../domain/services/github-release-source.js';
import { assertCurrentReleaseAttempt, assertSameReleaseAttempt } from '../domain/services/ios-release-attempt.js';
import { admitEngineCiRelease } from '../domain/spec/engine-ci-binding.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import { wroteReleaseWorkflow } from '../domain/spec/release-workflow-record.js';
import { repoBindingsFileSchema } from '../domain/spec/repo-bindings.schema.js';
import { projectSpecSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import { taskDefinitionIdentity } from '../adapters/providers/aws/aws-task-identity.js';
import { AZURE_IMAGE_REPOSITORY } from '../adapters/providers/azure/azure-release.client.js';
import { isEngineCiReceiptProducer } from './engine-ci-workflow.js';
import { cloudRunReleaseInvocation, renderReleaseWorkflow, type ReleaseWorkflowInput } from './infrastructure-engine-ci.js';
import { gcpBoundRelease } from './launch.js';
import { immutableImage, type EngineRollbackCandidate, type RollbackWorkload } from './engine-rollback.js';

const receipt = z.object({
  version: z.literal(1), status: z.literal('released'), revision: z.string(), environment: z.string(), repository: z.string(),
  runId: z.string(), runAttempt: z.string(), baseImage: z.string().regex(immutableImage).optional(), hasDockerfile: z.boolean().optional(), results: z.array(z.object({
    service: z.string(), status: z.literal('released'), imageUri: z.string().regex(immutableImage), serviceId: z.string(), resourceCreatedAt: z.string().min(1).optional(), resourceUid: z.string().min(1).optional(),
  })).min(1),
});
const gcpBindings = z.object({ projectId: z.string(), environmentId: z.string(), engine: z.object({
  kind: z.literal('opentofu'), releaseJob: z.string().optional(), ci: z.object({
    repository: z.string(), provider: z.string(), releaseIdentity: z.string(), imageRepository: z.string().regex(/^hv-ci-[a-f0-9]{18}$/).optional(),
  }),
}), services: z.record(z.string(), z.object({ resourceUid: z.string().min(1).optional(), serviceId: z.string().optional(), jobName: z.string().optional(), workerPoolName: z.string().optional() })) });

/** The one refusal a person can act on: every other failure here means the release evidence itself is inconsistent. */
class UnrecognizedWorkflow extends Error {}

/** A recorded Cloud Run workflow embeds the workload commands it ran, independently of its committed spec. */
function matchesCloudRunWorkloads(config: ReleaseWorkflowInput, workflow: string): boolean {
  const program = YAML.parse(workflow);
  const steps = program?.jobs?.release?.steps;
  if (program?.env?.GCP_PROJECT !== config.gcpProjectId || program?.env?.GCP_REGION !== config.region || !Array.isArray(steps)) return false;
  const releases = steps.filter(step => step.id?.startsWith('release_') || step.name?.startsWith('Release '));
  const commands = releases.map(step => step.run?.trimEnd().split('\n').at(-1));
  return commands.length === config.services.length && config.services.every(service => commands.includes(cloudRunReleaseInvocation(service)));
}

/** Derive the producing workflow and exact workload/registry identities from its own commit. */
async function releaseContract(input: { rawSpec: unknown; bindings: unknown; workflow: string; repository: string; branch: string; name: string; sha: string; wasWritten: () => Promise<boolean> }) {
  const { repository, branch, name } = input;
  const spec = projectSpecSchema.parse(stripRetiredSpecFields(input.rawSpec).document);
  const env = spec.environments[name];
  if (!env || engineCiIntent(spec, name)?.repository !== repository || (env.deploy?.branch ?? 'main') !== branch)
    throw new Error('The source spec points to a different release target.');
  const expected = new Map<string, { resource: string; registry: string; resourceUid?: string; resourceCreatedAt?: string }>();
  if (env.hosting.provider === 'cloudrun') {
    const envelope = repoBindingsFileSchema.parse(input.bindings);
    const bound = gcpBindings.parse(envelope.environments[name]?.platformBindings);
    if (envelope.project !== spec.project || bound.engine.ci.repository.toLowerCase() !== repository.toLowerCase()) throw new Error('Different source repository.');
    const config = gcpBoundRelease(spec, name, bound, { gcpProjectId: bound.projectId, region: bound.environmentId }, bound.engine.ci);
    if ('blocked' in config) throw new Error(config.blocked);
    const matchesTemplate = input.workflow === renderReleaseWorkflow(config)
      || config.production === undefined && input.workflow === renderReleaseWorkflow({ ...config, production: false });
    if (!matchesTemplate && !(await input.wasWritten() && matchesCloudRunWorkloads(config, input.workflow))) {
      throw new UnrecognizedWorkflow();
    }
    for (const w of config.services) expected.set(w.name, { resource: `projects/${bound.projectId}/locations/${bound.environmentId}/${w.kind}/${w.resource}`, registry: w.image, resourceUid: bound.services[w.name]?.resourceUid });
  } else {
    const admitted = admitEngineCiRelease({ ...input, environmentName: name, ref: 'refs/heads/' + branch });
    if (admitted.status !== 'ready') throw new Error('The original CI environment is not applied.');
    const { binding } = admitted;
    if (!isEngineCiReceiptProducer(binding, input.workflow) && !await input.wasWritten()) throw new UnrecognizedWorkflow();
    const registry = binding.aws?.repositoryUrl ?? binding.azure!.registryLoginServer + '/' + AZURE_IMAGE_REPOSITORY;
    const bound = z.object({ services: z.record(z.string(), z.object({ serviceId: z.string(), resourceCreatedAt: z.string().min(1).optional() })).optional() })
      .parse(repoBindingsFileSchema.parse(input.bindings).environments[name]?.platformBindings);
    for (const [name, w] of Object.entries(binding.services)) {
      const local = bound.services?.[name];
      expected.set(name, { resource: w.serviceId, registry, resourceCreatedAt: local?.serviceId === w.serviceId ? local.resourceCreatedAt : undefined });
    }
  }
  return { spec, env, expected };
}

/**
 * A push release that is still running would finish after a rollback and put the newer image back. The rollback
 * that reads its source from GitHub already checks this; one that uses this computer's own release record did not.
 * A failed read does not stop the rollback: it is the emergency path, and only a release seen running blocks it.
 */
export async function ciReleaseInFlight(current: ProjectSpec, name: string): Promise<{ blocked: string } | undefined> {
  const intent = engineCiIntent(current, name);
  if (!intent) return;
  const github = getGitHubAdapter(intent.repository);
  if ('error' in github) return;
  const [owner, repo] = intent.repository.split('/');
  try {
    const history = await rollbackHistory(github.adapter, owner!, repo!, `.github/workflows/hypervibe-release-${name}.yml`);
    if (history.some(run => run.status !== 'completed')) return { blocked: 'A release is running or queued. Wait for it to finish before rolling back.' };
  } catch { /* unreadable history is not a running release */ }
  return;
}

/** Read workflow records only from commits verified on the environment's release branch. */
export async function ciRollbackCandidate(current: ProjectSpec, name: string, sha: string): Promise<EngineRollbackCandidate | { blocked: string }> {
  const intent = engineCiIntent(current, name);
  if (!intent) return { blocked: 'This environment has no branch release workflow.' };
  const { repository, branch } = intent;
  const github = getGitHubAdapter(repository);
  if ('error' in github) return { blocked: github.error };
  const { adapter } = github;
  const [owner, repo] = repository.split('/');
  const workflow = `.github/workflows/hypervibe-release-${name}.yml`;
  const currentEnv = current.environments[name]!;
  try {
    const history = await rollbackHistory(adapter, owner!, repo!, workflow);
    if (history.some(r => r.status !== 'completed')) return { blocked: 'A release is running or queued. Wait for it to finish before rolling back.' };
    const runSummary = history.find(r => r.head_sha === sha && r.head_branch === branch && r.conclusion === 'success');
    if (!runSummary) return { blocked: 'No successful release of that Git SHA was found in this environment’s workflow.' };
    const run = await adapter.getWorkflowRun(owner!, repo!, runSummary.id);
    const listing = await adapter.listWorkflowRunArtifacts(owner!, repo!, run.id);
    const candidates = listing.artifacts.filter(a => !a.expired && a.name === 'hypervibe-release-' + name && releaseSource.matchesReleaseProducer(run, a, repository, branch, workflow));
    if (run.head_sha !== sha || listing.total_count !== listing.artifacts.length || candidates.length !== 1)
      return { blocked: 'The release lacks a retained, unambiguous image receipt. Select a run with its original release artifact.' };
    const artifact = candidates[0]!;
    if (run.run_attempt > 1) assertCurrentReleaseAttempt(run, artifact, await adapter.listWorkflowRunAttemptJobs(owner!, repo!, run.id, run.run_attempt), 'release');
    const head = releaseSource.trustedReleaseHead(await adapter.getRef(owner!, repo!, 'heads/' + branch), branch);
    if (!await releaseSource.isCommitOnReleaseBranch(sha, head, (base, tip) => adapter.compareCommits(owner!, repo!, base, tip)))
      return { blocked: 'The source commit is outside the configured release branch.' };
    const [raw, source, bindings, program] = await Promise.all([
      adapter.readJsonArtifact(owner!, repo!, artifact.id, 'hypervibe-release.json'), adapter.getFileContent(owner!, repo!, '.hypervibe/spec.json', sha),
      adapter.getFileContent(owner!, repo!, '.hypervibe/bindings.json', sha), adapter.getFileContent(owner!, repo!, workflow, sha),
    ]);
    const released = receipt.parse(raw);
    if (released.repository !== repository || released.environment !== name || released.revision !== sha || released.runId !== String(run.id)
      || released.runAttempt !== String(run.run_attempt) || !source || !bindings || !program) throw new Error('Incomplete source receipt.');
    const envelope = repoBindingsFileSchema.parse(JSON.parse(bindings));
    const matchesRecord = (document: typeof envelope) => document.project === current.project
      && wroteReleaseWorkflow(document.environments[name]?.platformBindings ?? {}, program);
    const wasWritten = async () => {
      if (matchesRecord(envelope)) return true;
      if (head === sha) return false;
      // A later launch can record a workflow already installed on the release branch.
      const latest = await adapter.getFileContent(owner!, repo!, '.hypervibe/bindings.json', head);
      return !!latest && matchesRecord(repoBindingsFileSchema.parse(JSON.parse(latest)));
    };
    const contract = await releaseContract({ rawSpec: JSON.parse(source), bindings: envelope, workflow: program, branch, repository, sha, name, wasWritten });
    if (contract.spec.project !== current.project || contract.env.hosting.provider !== currentEnv.hosting.provider
      || contract.expected.size !== Object.keys(currentEnv.services).length || released.results.length !== contract.expected.size
      || new Set(released.results.map(r => r.service)).size !== released.results.length) throw new Error('Different release scope.');
    const workloads = released.results.map((r): RollbackWorkload => {
      const w = contract.expected.get(r.service);
      const service = currentEnv.services[r.service];
      const historical = contract.env.services[r.service];
      if (!w || !historical || !service || (r.resourceUid && w.resourceUid && r.resourceUid !== w.resourceUid)
        || (r.resourceCreatedAt && w.resourceCreatedAt && r.resourceCreatedAt !== w.resourceCreatedAt) || r.serviceId !== w.resource || r.imageUri.split('@')[0] !== w.registry
        || service.workloadKind !== historical.workloadKind || service.startCommand !== historical.startCommand || service.public !== historical.public)
        throw new Error('Different release workload.');
      const resource = currentEnv.hosting.provider === 'aws' && service.workloadKind === 'cron' ? taskDefinitionIdentity(w.resource)?.familyArn : w.resource;
      if (!resource) throw new Error('Missing task family.');
      const resourceUid = r.resourceUid ?? w.resourceUid, resourceCreatedAt = r.resourceCreatedAt ?? w.resourceCreatedAt;
      return { name: r.service, kind: service.workloadKind ?? 'web', image: r.imageUri, resource,
        ...(resourceUid ? { resourceUid } : {}), ...(resourceCreatedAt ? { resourceCreatedAt } : {}) };
    });
    const currentRun = await adapter.getWorkflowRun(owner!, repo!, run.id);
    assertSameReleaseAttempt(run, currentRun, 'refs/heads/' + branch);
    const runStartedAt = run.run_started_at === currentRun.run_started_at && Date.parse(run.run_started_at ?? '') <= Date.parse(artifact.created_at) ? run.run_started_at : undefined;
    if (released.baseImage && !workloads.every(w => w.image.split('@')[0] === released.baseImage!.split('@')[0])) throw new Error('Different base image registry.');
    return { commit: sha, sourceRunId: String(run.id), ...(runStartedAt ? { runStartedAt } : {}), workloads, baseImage: released.baseImage, hasDockerfile: released.hasDockerfile };
  } catch (error) {
    if (error instanceof UnrecognizedWorkflow) return { blocked: `The workflow that produced this release (${workflow} at ${sha.slice(0, 7)}) could not be verified against the release settings at that commit. `
      + 'Select another successful release with a retained image receipt and preview its Git SHA with hv_rollback. '
      + `To release the intended code again, publish a new commit on ${branch} with that code and its matching managed workflow. If releases are manual, run the environment’s release workflow with hv_ci_trigger.` };
    return { blocked: 'Hypervibe could not verify the original release workflow, commit, image receipt and workload identities for this SHA.' };
  }
}
