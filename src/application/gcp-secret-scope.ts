import { isDeepStrictEqual } from 'node:util';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { engineSecretId } from '../domain/services/engine-secret-id.js';
import { isConfirmedAuthorization, type SetupAuthorization } from '../domain/plan/setup-authorization.js';
import {
  GCP_SECRET_SCOPE_CONTRIBUTION, gcpSecretScopeDescriptor, gcpUnlockedSecrets,
  type GcpSecretScopeEnvironment,
} from '../domain/services/gcp-secret-scope.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import {
  buildSecretScopeConfiguration, readSecretScopeInput, secretScopeConditionAddresses, SERVICE_IDENTITY_MIRRORED_ROLES,
  type SecretScopeSetupInput,
} from '../adapters/providers/gcp/tofu/secret-scope-setup.js';
import { observeSecretScope, readAppliedWorkloads, readVerifiedSecretScope, recordVerifiedSecretScope, type VerifiedSecretScope } from '../adapters/providers/gcp/secret-scope-state.js';
import { ciReleaseIdentity } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { readGcpProjectNumber } from '../adapters/providers/gcp/gcp-data.client.js';
import { isSignInWaitingError } from '../lib/operator-login.js';

/** The release command's workload record; not a legal service name. */
export const RELEASE_WORKLOAD = '@release';

export function secretScopePrepareCall(project: Project, environmentName: string): string {
  return `hv_connections project=${JSON.stringify(project.name)} provider="cloudrun" action="prepare" environment=${JSON.stringify(environmentName)} secretScopeAccess="lifecycle"`;
}

type Repos = { repos: Pick<CommandContext['repos'], 'environments'> };

/** Cloud Run environments of this spec that live in one Google Cloud project, with local evidence of what their workloads hold. */
export function gcpSecretScopeEnvironments(ctx: Repos, project: Project, spec: ProjectSpec, gcpProjectId: string, selected?: string): GcpSecretScopeEnvironment[] {
  const defaultProjectId = getCloudPreparation(project, 'cloudrun')?.gcpProjectId;
  return Object.entries(spec.environments)
    .filter(([name, environment]) => environment.hosting.provider === 'cloudrun'
      && (name === selected || (environment.hosting.gcpProjectId ?? defaultProjectId) === gcpProjectId))
    .map(([name]) => {
      const environment = ctx.repos.environments.findByProjectAndName(project.id, name);
      const bindings = (environment?.platformBindings ?? {}) as { services?: Record<string, unknown>; engine?: { releaseJob?: string; secrets?: string[] } };
      return {
        name,
        boundWorkloads: [...Object.keys(bindings.services ?? {}), ...(bindings.engine?.releaseJob ? [RELEASE_WORKLOAD] : [])].sort(),
        applied: environment ? readAppliedWorkloads(project.id, environment.id) : {},
        // An environment with no record at all has created nothing; one with workloads but no list is unknown.
        ...(!environment ? { trackedSecretIds: [] } : Array.isArray(bindings.engine?.secrets) ? { trackedSecretIds: bindings.engine.secrets } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The setup this spec and this local evidence call for; the project number comes from Google or from the verified record. */
export function expectedSecretScopeInput(ctx: Repos, project: Project, spec: ProjectSpec, target: {
  gcpProjectId: string; projectNumber: string; runtimeServiceAccountEmail: string; deployServiceAccountEmail: string;
  environmentProjectId?: string; selectedEnvironment?: string;
}): SecretScopeSetupInput {
  const saved = getGcpProjectSetupContribution(project.id, target.gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION);
  const previous = saved ? readSecretScopeInput(saved) : undefined;
  if (saved && !previous) throw new Error('The saved service identity setup does not match what Hypervibe builds. Review the project setup before continuing.');
  const descriptor = gcpSecretScopeDescriptor({
    spec, gcpProjectId: target.gcpProjectId, runtimeServiceAccountEmail: target.runtimeServiceAccountEmail,
    environments: gcpSecretScopeEnvironments(ctx, project, spec, target.gcpProjectId, target.selectedEnvironment),
    retained: previous?.identities, previous,
  });
  const runtimeRoles = getCloudPreparation(project, 'cloudrun', target.environmentProjectId)?.runtimeRequiredRoles ?? [];
  return {
    ...descriptor, projectNumber: target.projectNumber, deployServiceAccountEmail: target.deployServiceAccountEmail,
    ...(descriptor.identities.length ? { deploymentPolicyReader: true as const } : {}),
    runtimeProjectRoles: SERVICE_IDENTITY_MIRRORED_ROLES.filter((role) => runtimeRoles.includes(role)),
    ...(getGcpProjectSetupContribution(project.id, target.gcpProjectId, 'ci-release') ? { ciReleaseServiceAccountEmail: ciReleaseIdentity(target.gcpProjectId) } : {}),
  };
}

export interface GcpSecretScopeGate {
  /** False when this Google Cloud project has no limited secret and never had service identity setup: nothing changes. */
  active: boolean;
  blocked?: string;
  unlocked?: string[];
  /** Service -> the identity it runs as. Services not listed run as the shared runtime identity. */
  identities: Record<string, string>;
  /** Include retained accounts so removing a workload can retire its grants. */
  dedicatedRuntimeAccounts?: Record<string, string>;
  warnings: string[];
}

function gcpSecretScopeBlockingProblems(
  ctx: Repos,
  project: Project,
  spec: ProjectSpec,
  environmentName: string
): { access: ReturnType<typeof resolveEnvironmentWorkloadAccess>; problems: string[] } {
  const binding = (ctx.repos.environments.findByProjectAndName(project.id, environmentName)?.platformBindings.engine ?? {}) as {
    importedSecrets?: string[];
    pendingImportedSecrets?: string[];
  };
  const access = resolveEnvironmentWorkloadAccess(spec, environmentName, {
    importedSecrets: binding.importedSecrets,
    pendingImportedSecrets: binding.pendingImportedSecrets,
    secretContainerId: engineSecretId,
  });
  const problems = access.problems
    .filter((problem) =>
      problem.code === 'mixed_gcp_grant_modes'
      || problem.code === 'on_demand_worker_isolation'
      || problem.code === 'secret_id_collision'
    )
    .map((problem) => problem.message)
    .sort();
  return { access, problems };
}

/**
 * Decides whether an environment may be planned with limited secrets.
 *
 * Planning requires current Google IAM evidence and a saved setup matching
 * the spec and recorded workload state. The comparison against the saved setup
 * covers a missing identity, a secret still readable by the shared identity
 * after services stopped holding it, and a lock that would deny a service a
 * secret the plan is about to give it.
 */
export async function gcpSecretScopeGate(ctx: Repos, project: Project, spec: ProjectSpec, environmentName: string, context: {
  gcpProjectId: string; runtimeServiceAccountEmail: string; accessToken: () => Promise<string>; runtimeSecretGrantOrigins?: Record<string, unknown>;
}): Promise<GcpSecretScopeGate> {
  const inactive: GcpSecretScopeGate = { active: false, identities: {}, warnings: [] };
  const environmentProjectId = spec.environments[environmentName]?.hosting.gcpProjectId;
  let verified: VerifiedSecretScope | undefined;
  let anyLimited: boolean;
  try {
    verified = readVerifiedSecretScope(project.id, context.gcpProjectId);
    const environments = gcpSecretScopeEnvironments(ctx, project, spec, context.gcpProjectId, environmentName);
    anyLimited = environments.some((environment) => {
      const access = resolveEnvironmentWorkloadAccess(spec, environment.name);
      return Object.keys(access.scopedStoredSecrets).length > 0 || access.dedicatedWorkloads.length > 0;
    });
    if (!anyLimited && !verified && !getGcpProjectSetupContribution(project.id, context.gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION)) return inactive;
  } catch (error) {
    return { ...inactive, active: true, blocked: error instanceof Error ? error.message : String(error) };
  }
  const stop = (blocked: string): GcpSecretScopeGate => ({ active: true, blocked, identities: {}, warnings: [] });
  const { access: envAccess, problems } = gcpSecretScopeBlockingProblems(ctx, project, spec, environmentName);
  if (problems.length) return stop(problems.join(' '));
  const limited = envAccess.scopedStoredSecrets;
  const scopedServices = envAccess.dedicatedWorkloads;
  if (!spec.environments[environmentName]?.hosting.gcpRuntimeSecretGrants
    && (Object.keys(limited).length || scopedServices.length) && Object.keys(context.runtimeSecretGrantOrigins ?? {}).length) {
    const allScopedKeys = Object.entries(spec.secrets ?? {})
      .filter(([, secret]) => secret.services && secret.environments.includes(environmentName))
      .map(([key]) => key)
      .sort();
    return stop(`${environmentName} still has per-secret grants for the shared runtime identity from gcpRuntimeSecretGrants. Apply their removal before limiting a secret to named services: remove "services" from ${allScopedKeys.join(', ')}, run hv_plan and hv_apply, then add it back.`);
  }
  const next = `Run ${secretScopePrepareCall(project, environmentName)} to preview the Google Cloud access change, then confirm it. It needs a Google Cloud administrator sign-in.`;
  const deployServiceAccountEmail = getCloudPreparation(project, 'cloudrun', environmentProjectId)?.deployServiceAccountEmail;
  if (!deployServiceAccountEmail) return stop('Google Cloud setup for this project has no recorded deployment identity. Run hv_connections provider="cloudrun" action="prepare" first.');
  if (!verified) {
    if (envAccess.isolationMode === 'gcp-per-secret' && scopedServices.some((name) => envAccess.workloads[name]?.identity.kind === 'dedicated' && envAccess.workloads[name].identity.reasons.includes('explicit'))) {
      return stop(`The dedicated service identities for ${environmentName} have no verified setup yet. ${next}`);
    }
    return stop(`Secrets limited to named services need their own service identities in Google Cloud project ${context.gcpProjectId}, and no verified setup exists yet. ${next}`);
  }
  // A confirmed setup saves its intent before applying. If that apply stopped part-way or its result was
  // never verified, the saved setup is ahead of the verification and live access is unknown.
  const saved = getGcpProjectSetupContribution(project.id, context.gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION);
  if (!saved || !isDeepStrictEqual(saved, buildSecretScopeConfiguration(verified))) {
    return stop(`The last Google Cloud access change for secrets limited to named services was not verified, so their limits are not treated as enforced. ${next}`);
  }
  let expected: SecretScopeSetupInput;
  try {
    expected = expectedSecretScopeInput(ctx, project, spec, { gcpProjectId: context.gcpProjectId, projectNumber: verified.projectNumber,
      runtimeServiceAccountEmail: context.runtimeServiceAccountEmail, deployServiceAccountEmail, environmentProjectId, selectedEnvironment: environmentName });
  } catch (error) {
    return stop(error instanceof Error ? error.message : String(error));
  }
  // Earlier approvals omitted read access. They can still plan if the deployment connection can read the live policies.
  if (!isDeepStrictEqual(buildSecretScopeConfiguration({ ...expected, deploymentPolicyReader: verified.deploymentPolicyReader }), saved)) {
    const missing = expected.identities.filter((identity) => !verified!.identities.some((known) => known.email === identity.email));
    const lock = expected.runtimeExcludedSecretIds.filter((id) => !verified!.runtimeExcludedSecretIds.includes(id));
    const reason = missing.length ? `${missing.map((identity) => `${identity.environment}/${identity.service}`).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no service identity yet.`
      : lock.length ? `${lock.join(', ')} ${lock.length === 1 ? 'is' : 'are'} no longer held by other services, but the shared runtime identity can still read ${lock.length === 1 ? 'it' : 'them'} through Secret Manager. The limit is not in force until that access is removed.`
        : 'The verified Google Cloud access no longer matches the secrets limited to named services (their services, the workloads that hold them, or the project setup changed).';
    return stop(`${reason} ${next}`);
  }
  if (anyLimited || verified.perSecret) {
    try {
      const unverified = await observeSecretScope(await context.accessToken(), verified);
      if (unverified.length) return stop(`Hypervibe could not verify the current Google Cloud access for limited secrets in ${context.gcpProjectId}. ${unverified.join(' ')} To review the service identity permissions, run ${secretScopePrepareCall(project, environmentName)}.`);
    } catch {
      return stop(`Hypervibe could not read the IAM policies for limited secrets in Google Cloud project ${context.gcpProjectId}. Retry the plan. If the deployment connection lacks read access, preview the missing permissions with ${secretScopePrepareCall(project, environmentName)}.`);
    }
  }
  const scoped = new Set(scopedServices);
  const identities = Object.fromEntries(verified.identities
    .filter((identity) => identity.environment === environmentName && scoped.has(identity.service))
    .map((identity) => [identity.service, identity.email] as const));
  const unlocked = gcpUnlockedSecrets(spec, environmentName, verified);
  const locked = Object.keys(limited).filter((key) => !unlocked.includes(key));
  const dedicatedRuntimeAccounts = verified.perSecret && Object.fromEntries(verified.identities
    .filter(i => i.environment === environmentName).map(i => [i.email, verified.accountIds![i.email]!]));
  return { active: true, identities, ...(unlocked.length && { unlocked }), ...(dedicatedRuntimeAccounts && { dedicatedRuntimeAccounts }), warnings: [
    ...(locked.length ? [`Limited to named services and enforced in Google Cloud: ${locked.map((key) => `${key} (${limited[key]!.join(', ')})`).join('; ')}. Other services of ${environmentName} cannot read ${locked.length === 1 ? 'it' : 'them'} with their runtime identity.`] : []),
    ...(unlocked.length ? [`NOT YET ENFORCED: ${unlocked.map((key) => `${key} (${limited[key]!.join(', ')})`).join('; ')}. Services that held ${unlocked.length === 1 ? 'this secret' : 'these secrets'} can still read ${unlocked.length === 1 ? 'it' : 'them'} through Secret Manager until this plan is applied and the Google Cloud access change is confirmed. After hv_apply: ${secretScopePrepareCall(project, environmentName)}. Further plans stay blocked until then.`] : []),
  ] };
}

/** Previews or confirms the service identities and Secret Accessor conditions for one Google Cloud project. */
export async function prepareGcpSecretScope(ctx: Repos, params: {
  project: Project; spec: ProjectSpec; environmentName: string; gcpProjectId: string; adminToken: () => Promise<string>; authorization: SetupAuthorization;
  /** Test seams: Google's project number, the setup engine and the live reads after apply. */
  dependencies?: {
    projectNumber?: (token: string) => Promise<string | undefined>;
    setup?: typeof runGcpProjectSetup;
    observe?: typeof observeSecretScope;
  };
}): Promise<Record<string, unknown> & { success: boolean }> {
  const { project, spec, environmentName, gcpProjectId } = params;
  const environment = spec.environments[environmentName];
  if (!environment || environment.hosting.provider !== 'cloudrun') return { success: false, error: `Environment ${environmentName} is not hosted on Cloud Run.` };
  const environmentProjectId = environment.hosting.gcpProjectId;
  const preparation = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  if (!preparation?.runtimeServiceAccountEmail || !preparation.deployServiceAccountEmail || preparation.gcpProjectId !== gcpProjectId) {
    return { success: false, error: `Google Cloud project ${gcpProjectId} has no completed base setup with a separate runtime identity. Run hv_connections provider="cloudrun" action="prepare" first.` };
  }
  const runtimeServiceAccountEmail = preparation.runtimeServiceAccountEmail;
  const environments = gcpSecretScopeEnvironments(ctx, project, spec, gcpProjectId, environmentName);
  const problems = environments.flatMap((entry) => gcpSecretScopeBlockingProblems(ctx, project, spec, entry.name).problems);
  if (problems.length) return { success: false, error: problems.join(' ') };
  try {
    const token = await params.adminToken();
    const projectNumber = await (params.dependencies?.projectNumber ?? ((value: string) => readGcpProjectNumber(value, gcpProjectId)))(token);
    if (!projectNumber) return { success: false, error: 'The Google Cloud project identity could not be verified.' };
    const input = expectedSecretScopeInput(ctx, project, spec, { gcpProjectId, projectNumber,
      runtimeServiceAccountEmail, deployServiceAccountEmail: preparation.deployServiceAccountEmail, environmentProjectId, selectedEnvironment: environmentName });
    const previous = getGcpProjectSetupContribution(project.id, gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION);
    if (!input.identities.length && !previous) {
      return { success: false, error: `No secret is limited to named services in Google Cloud project ${gcpProjectId}; there is nothing to set up.` };
    }
    const configuration = buildSecretScopeConfiguration(input);
    const summary = {
      gcpProjectId,
      serviceIdentities: input.identities.map((identity) => ({ environment: identity.environment, service: identity.service, identity: identity.email,
        cannotRead: identity.excludedSecretIds })),
      sharedRuntimeIdentity: { identity: runtimeServiceAccountEmail, cannotRead: input.runtimeExcludedSecretIds },
      notYetEnforced: environments.flatMap((entry) => gcpUnlockedSecrets(spec, entry.name, input).map((key) => `${entry.name}: ${key}`)),
    };
    const setup = await (params.dependencies?.setup ?? runGcpProjectSetup)({ projectId: project.id, projectName: project.name, gcpProjectId,
      auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: gcpProjectId }, redact: [token] },
      contribution: { id: GCP_SECRET_SCOPE_CONTRIBUTION, configuration }, authorization: params.authorization,
      allowReplaceAddresses: [...new Set([...secretScopeConditionAddresses(previous), ...secretScopeConditionAddresses(configuration)])].sort() });
    if (!setup.success) return { ...setup, summary };
    if (!isConfirmedAuthorization(params.authorization)) {
      return { ...setup, summary, requiresConfirmation: true,
        message: 'Review these exact Google Cloud identity and Secret Manager access changes, then confirm the saved preview.' };
    }
    const verified: VerifiedSecretScope = input.perSecret
      ? { ...input, accountIds: { ...readVerifiedSecretScope(project.id, gcpProjectId)?.accountIds } } : input;
    const unverified = await (params.dependencies?.observe ?? observeSecretScope)(token, verified, fetch,
      (email, id) => { verified.accountIds![email] = id; });
    if (input.perSecret && input.identities.some(i => !verified.accountIds?.[i.email])) unverified.push('A dedicated Google account ID could not be verified.');
    if (unverified.length) {
      return { success: false, summary, error: `The Google Cloud access change was applied but could not be verified: ${unverified.join(' ')} Limited secrets are not treated as enforced. Preview the setup again.` };
    }
    recordVerifiedSecretScope(project.id, verified);
    return { ...setup, success: true, summary,
      message: input.perSecret
        ? `Service accounts verified. Run hv_plan for ${environmentName} to review individual secret grants and workload changes before applying them.`
        : summary.notYetEnforced.length
        ? `Service identities are ready. NOT YET ENFORCED: ${summary.notYetEnforced.join(', ')}. Services that already hold ${summary.notYetEnforced.length === 1 ? 'this secret' : 'these secrets'} can still read ${summary.notYetEnforced.length === 1 ? 'it' : 'them'}. Do not store a new value yet. Run hv_plan and hv_apply for ${environmentName}, then run this preparation again to remove the shared identity's access.`
        : 'Service identities are ready and every limited secret is closed to the identities of other services.',
      nextSteps: ['hv_plan, then hv_apply', ...(summary.notYetEnforced.length ? [secretScopePrepareCall(project, environmentName)] : [])] };
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    return { success: false, error: error instanceof Error ? error.message : 'Service identity setup failed.' };
  }
}

/** What an operator must know about limited secrets right now, for status and for the result of an apply. */
export async function gcpSecretScopeNotes(ctx: Repos, project: Project, spec: ProjectSpec, environmentName: string,
  context: Parameters<typeof gcpSecretScopeGate>[4]): Promise<string[]> {
  const gate = await gcpSecretScopeGate(ctx, project, spec, environmentName, context);
  if (!gate.active) return [];
  return gate.blocked ? [`Secrets limited to named services: ${gate.blocked}`] : gate.warnings;
}
