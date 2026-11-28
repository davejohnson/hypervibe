import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { ownerLocator, registrations, type OwnerLocator } from '../adapters/db/owner-registration.js';
import type { OwnerVault } from '../domain/plan/owner-state.contract.js';
import type { CommandContext } from './context.js';
import { enrollOwner, reviewEnrollment } from './owner-workspace.js';
import { recordEnginePlan } from './engine-shared.js';
import { planOwnerVaultSetup } from './owner-vault-setup.js';

export const enrollmentDescriptor = z.object({ locator: ownerLocator, checkpointDigest: z.string().regex(/^[a-f0-9]{64}$/),
  engineEvidence:z.object({partitions:z.number().int().nonnegative(),managedResources:z.number().int().nonnegative(),identityDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  environments: z.array(z.string()), engineFiles: z.number().int().nonnegative(), runs: z.number().int().nonnegative() }).strict();

function enrollmentAction(d: z.infer<typeof enrollmentDescriptor>): PlanAction {
  const { locator } = d;
  const name = locator.vault.provider === 'azure' ? locator.vault.storageAccount + '/' + locator.vault.container : locator.vault.bucket;
  return { id: 'owner-state:enroll:' + locator.scope.project, type: 'update', verified: true, billable: true, dataBearing: true, requiresConfirm: true,
    resource: { provider: locator.scope.cloud, kind: 'storage', name },
    reason: 'Save private management records for ' + d.environments.join(', ') + ' in ' + name + ' in account ' + locator.scope.account
      + '. Includes ' + d.engineFiles + ' engine files covering ' + d.engineEvidence.managedResources + ' managed resources and ' + d.runs + ' operation records. Cloud storage, encryption key and request charges apply. Authorized devices can resume work using the same journal.' };
}

export async function planOwnerState(ctx: CommandContext, params: { project: Project; spec: ProjectSpec; specRevision: number; environmentName: string; ownerVault?: OwnerVault }) {
  const { project, spec, specRevision, environmentName } = params;
  if (!spec.ownerState?.enabled) return { blocked: 'Set ownerState.enabled to true with hv_spec before reviewing an owner vault.' };
  const existing = registrations(getDb()).find(row => row.projectId === project.id);
  if (existing && existing.status !== 'enrolling') return { blocked: 'This project already has an owner registration. Inspect it with hv_status scope="owner-state".' };
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (!environment) return { blocked: 'The source must have the original project records for this environment. Use hv_status scope="owner-state" to inspect an existing cloud checkpoint on a replacement machine.' };
  if (existing && params.ownerVault && !isDeepStrictEqual(existing.vault, params.ownerVault)) return {blocked:'The pending enrollment selected another vault. Preserve its records.'};
  let vault = params.ownerVault ?? existing?.vault;
  if (!vault) {
    const setup = await planOwnerVaultSetup(ctx, params);
    if (!('ready' in setup)) return setup;
    vault = setup.ready;
  }
  const reviewed = await reviewEnrollment(ctx, project, vault!);
  const { digest: checkpointDigest, locator, environments, engineFiles, runs, engineEvidence } = reviewed;
  const descriptor = enrollmentDescriptor.parse({ locator, checkpointDigest, environments, engineFiles, runs, engineEvidence });
  return { plan: recordEnginePlan({ projectId: project.id, environmentId: environment.id, environmentName, specRevision,
    scope: 'owner-enroll', actions: [enrollmentAction(descriptor)], warnings: [], engine: { ownerEnrollment: descriptor }, confirm: 'all' }) };
}

export async function applyOwnerEnrollment(ctx: CommandContext, params: {project: Project; spec: ProjectSpec; specRevision: number; planId: string; confirmActions: string[]}) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(params.planId);
  if ('error' in loaded) return { kind: 'blocked' as const, reason: loaded.error };
  const info = enrollmentDescriptor.safeParse((loaded.document.engine as {ownerEnrollment?:unknown})?.ownerEnrollment);
  if (!params.spec.ownerState?.enabled || !info.success || loaded.document.scope !== 'owner-enroll' || loaded.run.projectId !== params.project.id ||
    loaded.document.specRevision !== params.specRevision) return { kind: 'blocked' as const, reason: 'The vault enrollment review changed.' };
  const descriptor = info.data;
  const action = enrollmentAction(descriptor);
  if (!isDeepStrictEqual(loaded.document.actions, [action]) || !isDeepStrictEqual(params.confirmActions, [action.id]))
    return { kind: 'blocked' as const, reason: 'Confirm the exact owner vault and private-record transfer in the reviewed action.' };
  const result = await executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async () => {
      const receipt = await enrollOwner(ctx, params.project, descriptor.locator as OwnerLocator, descriptor.checkpointDigest, params.planId);
      return { success: true, message: 'The cloud returned the same private records under the enrolled revision.', ...receipt };
    } });
  return { kind: 'executed' as const, envName: loaded.document.environmentName, result };
}
