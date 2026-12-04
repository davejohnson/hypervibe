import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import { devOpsProviderRegistry } from '../registry/devops.registry.js';
import { resolveDevOpsSelection } from '../spec/devops-selection.js';
import { SpecStore } from '../spec/spec.store.js';
import {
  type CiRollbackFailure,
  type CiRollbackResult,
} from './ci-rollback.service.js';

export const DIRECT_PROVIDER_ROLLBACK_UNSUPPORTED =
  'Direct-provider deploy runs do not retain verified immutable source, image, or provider-release evidence. Hypervibe cannot prove that a historical run can be restored, so it refuses to redeploy the current spec or checkout and call that a rollback.';

/**
 * Execute an evidence-bound managed-CI rollback.
 *
 * Direct-provider deploy history records operational receipts, not an
 * immutable release identity that every hosting adapter can restore. Until a
 * provider-neutral release-evidence port exists for that path, it must fail
 * before adapter resolution or plan creation. In particular, a historical
 * `toRunId` is never authority to deploy the current checkout.
 */
export async function executeRollback(params: {
  project: Project;
  environment: Environment;
  /** Legacy compatibility selector. Direct-provider rollback fails closed. */
  toRunId?: string;
  toSha?: string;
  /** Redeploy the newest verified release instead of restoring an earlier one. */
  redeployCurrent?: boolean;
  /** Managed rollback is release-wide; direct-provider rollback is unsupported. */
  services?: string[];
}): Promise<CiRollbackFailure | CiRollbackResult> {
  const { project, environment } = params;
  const storedSpec = new SpecStore().get(project)?.spec;
  const environmentSpec = storedSpec?.environments[environment.name];
  const usesManagedCi = environmentSpec?.deploy?.strategy === 'branch'
    && (environmentSpec.deploy.trigger ?? 'ci') === 'ci';

  if (!usesManagedCi) {
    if (params.redeployCurrent) return { ok: false, reason: 'unsupported', provider: project.defaultPlatform,
      error: `Restarting the verified running image requires a managed CI release. ${environment.name} does not use managed CI.` };
    return {
      ok: false,
      reason: 'unsupported',
      provider: project.defaultPlatform,
      error: DIRECT_PROVIDER_ROLLBACK_UNSUPPORTED,
      hint: 'Use hv_deploy only when you intend to deploy the current desired state. Future rollbacks require managed CI release evidence or a provider adapter that persists and re-verifies an exact immutable release identity.',
    };
  }

  if (params.toRunId) {
    return {
      ok: false,
      reason: 'invalid_target',
      error: 'toRunId cannot identify a managed-CI release. Use an exact previously verified toSha, or omit it to select the previous verified release.',
    };
  }
  if (params.services?.length) {
    return {
      ok: false,
      reason: 'invalid_target',
      error: 'Managed CI rollback restores the complete verified release; per-service rollback is not supported.',
    };
  }

  const ciProvider = storedSpec ? resolveDevOpsSelection(storedSpec)?.ci?.provider : undefined;
  const registration = ciProvider ? devOpsProviderRegistry.ciProvider(ciProvider) : undefined;
  if (!registration) {
    if (params.redeployCurrent) return { ok: false, reason: 'unsupported', error: `Restarting the verified running image is unavailable for ${ciProvider ?? 'the selected CI provider'}.` };
    return {
      ok: false,
      reason: 'unsupported',
      error: `Managed rollback is not available for ${ciProvider ?? 'the selected CI provider'}. Inspect the exact release with hv_ci_status; Hypervibe will not dispatch an unverified rollback.`,
    };
  }
  if (params.redeployCurrent && params.toSha) {
    return { ok: false, reason: 'invalid_target', error: 'redeployCurrent selects the release already running; do not also pass toSha.' };
  }
  return registration.rollback({ project, environment, toSha: params.toSha, ...(params.redeployCurrent ? { redeployCurrent: true } : {}) });
}
