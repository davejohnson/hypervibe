import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import { parseHostingBindings, type NativeCommitReleaseRequest, type NativeCommitReleaseResult } from '../domain/ports/hosting.port.js';
import { adapterFactory } from '../domain/services/adapter.factory.js';
import { pendingCredentialUpdate } from '../domain/services/credential-lifecycle.service.js';
import { parseEnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { readNativeReleaseSource } from './native-release-source.js';
import { commandError, commandSuccess } from './results.js';

/** A manual release uses existing runtime settings and has its own environment-locked apply receipts. */
export async function releaseNativeServices(ctx: CommandContext, params: {
  project: Project; environment: Environment; spec: ProjectSpec; specRevision: number; services?: string[]; checkout?: string;
}) {
  const { project, environment, spec, specRevision } = params;
  const env = spec.environments[environment.name]!;
  const provider = env.hosting.provider;
  const names = [...new Set(params.services?.length ? params.services : Object.keys(env.services))];
  const readSource = () => readNativeReleaseSource(project, spec, environment.name, params.checkout);
  const safetyIssue = (current: Environment) => {
    const pending = pendingCredentialUpdate(project.id);
    if (pending) return `Finish the credential update with hv_apply planId="${pending}" before deploying.`;
    if (env.maintenance?.enabled || parseEnvironmentMaintenanceBinding(current)?.state) return 'Finish maintenance for this environment before deploying.';
  };
  const issue = safetyIssue(environment);
  if (issue) return commandError('VALIDATION', issue);
  const targets = parseHostingBindings(environment);
  if (targets.provider !== provider || !targets.projectId || !targets.environmentId || !names.length
    || names.some(name => !Object.hasOwn(env.services, name) || !targets.services?.[name]?.serviceId)) {
    return commandError('VALIDATION', 'The release requires a recorded project, environment and existing service ID for every selected service.', { next: ['hv_status'] });
  }
  const source = await readSource();
  const requests = new Map<string, NativeCommitReleaseRequest>();
  for (const name of names) {
    const serviceId = targets.services![name]!.serviceId!;
    if (Object.values(targets.services!).filter(service => service.serviceId === serviceId).length !== 1) {
      return commandError('VALIDATION', `Multiple service names identify the same release target as ${name}.`);
    }
    requests.set(name, { projectId: targets.projectId, environmentId: targets.environmentId, serviceId, ...source });
  }
  const connection = await adapterFactory.getHostingAdapterByName(provider, project);
  if (!connection.success || !connection.adapter) return commandError('MISSING_CONNECTION', connection.error ?? 'A verified hosting connection is required.', { next: ['hv_connections'] });
  const adapter = connection.adapter;
  if (adapter.name !== provider || !adapter.releaseNativeCommit || !adapter.observeNativeCommitRelease || !adapter.verifyNativeCommitTarget) {
    return commandError('UNSUPPORTED', 'This hosting connection cannot release an exact commit from its linked repository.');
  }

  const runs = ctx.repos.runs;
  const step = (name: string) => `native-release:${name}`;
  const pending = names.filter(name => runs.latestNativeReleaseReceipt(environment.id, step(name))?.status === 'pending');
  const ordered = [...pending, ...names.filter(name => !pending.includes(name))];
  const selectionFingerprint = canonicalJsonSha256(Object.fromEntries(requests));
  const actions = ordered.map(name => ({ id: step(name), type: 'update' as const, verified: true,
    resource: { kind: 'service' as const, name, provider }, reason: `Release ${source.commitSha} from ${source.branch} to ${name}.`,
    metadata: { operation: 'releaseNativeCommit', ...requests.get(name)! } }));
  const plan = runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    kind: 'hv_plan', scope: 'native-commit-release', environmentName: environment.name, specRevision, sourceCommitSha: source.commitSha,
    actions, observedFingerprint: null, warnings: [], unmanaged: [],
  } });
  runs.updateStatus(plan.id, 'succeeded');
  const results: Array<NativeCommitReleaseResult & { service: string; commitSha: string }> = [];
  let checkedTargets = false;
  const execution = await new ConvergeExecutor().execute({
    planRunId: plan.id, currentSpecRevision: specRevision, freshObservedFingerprint: null,
    handler: async (action, { applyRunId }) => {
      const service = action.resource.name;
      const request = requests.get(service)!;
      const previous = runs.latestNativeReleaseReceipt(environment.id, action.id);
      if (service === ordered[0] && names.some(name => pending.includes(name)
          !== (runs.latestNativeReleaseReceipt(environment.id, step(name))?.status === 'pending'))) {
        return { success: false, status: 'blocked', message: 'Another release changed the pending deployments. Run hv_deploy again to observe them.' };
      }
      // Resume completed siblings of the same partial release without submitting their builds twice.
      const completedSibling = pending.length > 0 && previous?.status === 'success' && previous.result?.releaseFingerprint === selectionFingerprint;
      const prior = previous?.status === 'pending' || completedSibling ? previous.result : undefined;
      const releaseFingerprint = typeof prior?.releaseFingerprint === 'string' ? prior.releaseFingerprint : selectionFingerprint;
      const checkpoint = (record: NativeCommitReleaseRequest, status: 'pending' | 'success' | 'failure', deploymentId?: string) => {
        const saved = runs.addReceipt(applyRunId, { step: action.id, status, timestamp: new Date().toISOString(), result: {
          ...record, releaseFingerprint, ...(deploymentId && { deploymentId }),
        } });
        if (!saved) throw new Error('The native release receipt could not be saved.');
      };
      let record = request;
      let result: NativeCommitReleaseResult;
      if (prior) {
        // A timeout can follow a successful submission. Only observe its acknowledged native ID.
        const sameTarget = (['projectId', 'environmentId', 'serviceId', 'repo', 'branch'] as const).every(key => prior[key] === request[key]);
        if (!sameTarget || typeof prior.commitSha !== 'string' || !/^[0-9a-f]{40}$/.test(prior.commitSha)) {
          return { success: false, status: 'blocked', message: 'An earlier release with an uncertain outcome belongs to a different target. Inspect its receipts with hv_runs.' };
        }
        record = { ...request, commitSha: prior.commitSha };
        const id = typeof prior.deploymentId === 'string' && prior.deploymentId ? prior.deploymentId : undefined;
        result = id
          ? await adapter.observeNativeCommitRelease!({ ...record, deploymentId: id }).catch((): NativeCommitReleaseResult =>
            ({ status: 'unknown', deploymentId: id, message: 'The earlier deployment could not be observed.' }))
          : { status: 'unknown', message: 'An earlier submission may have reached the hosting provider before a deployment ID was recorded. Inspect the service deployment history before starting another release.' };
        if (id && (result.status === 'blocked' || result.deploymentId !== id)) {
          result = { status: 'unknown', deploymentId: id, message: 'The earlier deployment has no verified outcome.' };
        }
        if (record.commitSha !== request.commitSha && (result.status === 'released' || result.status === 'failed')) {
          checkpoint(record, result.status === 'released' ? 'success' : 'failure', id);
          return { success: false, status: 'blocked', message: `The earlier deployment of ${record.commitSha} finished. Run hv_deploy again to release the current branch head.` };
        }
      } else {
        // Recheck the published head and the exact targets under the environment lock before any submission.
        const latest = ctx.repos.environments.findById(environment.id);
        const bound = latest && parseHostingBindings(latest);
        const paused = latest && safetyIssue(latest);
        if (!bound || bound.provider !== provider || bound.projectId !== request.projectId || bound.environmentId !== request.environmentId
          || names.some(name => bound.services?.[name]?.serviceId !== requests.get(name)!.serviceId)
          || new SpecStore().get(project)?.revision !== specRevision || paused) {
          return { success: false, status: 'blocked', message: paused ?? 'The release settings or bound services changed. Run hv_deploy again with the current setup.' };
        }
        try {
          if (!checkedTargets) {
            for (const target of requests.values()) {
              const issue = await adapter.verifyNativeCommitTarget!(target);
              if (issue) return { success: false, status: 'blocked', message: issue };
            }
            checkedTargets = true;
          }
          if ((await readSource()).commitSha !== request.commitSha) {
            return { success: false, status: 'blocked', message: 'The configured branch advanced during release preparation. Run hv_deploy again to review its current commit.' };
          }
        } catch {
          return { success: false, status: 'blocked', message: 'The published release branch or its target could not be verified again before submission.' };
        }
        // Persist the intent before dispatch, then the provider ID before its first status poll.
        checkpoint(record, 'pending');
        let accepted: string | undefined;
        try {
          result = await adapter.releaseNativeCommit!(request, id => { accepted = id; checkpoint(record, 'pending', id); });
        } catch {
          result = { status: 'unknown', message: 'The hosting connection closed during submission or observation.' };
        }
        if (accepted && !result.deploymentId) result = { ...result, deploymentId: accepted };
        if ((result.status === 'released' && !result.deploymentId) || (accepted && result.deploymentId !== accepted)) {
          result = { status: 'unknown', deploymentId: accepted, message: 'The release response did not identify the exact submitted deployment.' };
        }
      }
      results.push({ service, ...result, commitSha: record.commitSha });
      return { success: result.status === 'released', message: result.message,
        ...(result.status === 'unknown' && { status: 'pending' as const }), ...(result.status === 'blocked' && { status: 'blocked' as const }),
        data: { ...record, releaseFingerprint, deploymentId: result.deploymentId, url: result.url } };
    },
  });
  const details = { planId: plan.id, applyRunId: execution.applyRunId, environment: environment.name, source, results, receipts: execution.receipts };
  if (execution.success && results.length === names.length && results.every(result => result.status === 'released')) {
    return commandSuccess({ ...details, status: 'succeeded' }, { next: ['hv_health'] });
  }
  const problem = execution.receipts.find(receipt => ['failed', 'blocked', 'pending'].includes(receipt.status));
  const status = problem?.status === 'pending' ? 'unknown' : problem?.status === 'failed' ? 'failed' : 'blocked';
  const unknown = results.find(result => result.status === 'unknown');
  const hint = unknown && (unknown.deploymentId ? 'Run hv_deploy again to observe the saved deployment ID.'
    : 'The provider may have accepted the submission. Inspect its deployment history. Hypervibe holds further submissions because it has no deployment ID to verify.');
  return commandError(status === 'blocked' ? 'VALIDATION' : 'PROVIDER_ERROR', problem?.message ?? problem?.error ?? execution.error ?? 'The release did not complete.',
    { details: { ...details, status }, ...(hint && { hint }), next: ['hv_runs', 'hv_status'] });
}
