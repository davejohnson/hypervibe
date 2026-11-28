import { randomUUID } from 'node:crypto';
import { awsOwnerVaultLocation, ownerVaultMarker } from './owner-vault-locations.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { parseEnginePlan } from '../adapters/engine/opentofu/plan-mapping.js';
import { configurationDigest } from '../adapters/engine/opentofu/workspace.js';
import { AwsEngineCredentialsSchema } from '../adapters/providers/aws/aws-engine.adapter.js';
import { awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { buildAwsOwnerVault, locateAwsOwnerVault } from '../adapters/providers/aws/tofu/aws-owner-vault.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { OwnerVault } from '../domain/plan/owner-state.contract.js';
import { engineSegmentOf, type EngineAuthentication, type EngineConfiguration, type EngineStateIdentity,
  type InfrastructureEngineBackend } from '../domain/ports/infrastructure-engine.port.js';
import type { CommandContext } from './context.js';
import type { EngineApplyOutcome, EngineApplyParams, EnginePlanParams } from './cloud-engines.js';
import { openTofuEngine, recordEnginePlan } from './engine-shared.js';
import { awsOwnerAccess, resolveOwnerAuthority, verifyOwnerVault } from './owner-vault-access.js';
import { prepareGoogleOwnerVault } from './google-owner-vault-setup.js';
import { prepareAzureOwnerVault } from './azure-owner-vault-setup.js';
import { signInToAws } from './aws-sign-in.js';

type Blocked = { blocked: string };
export type PreparedOwnerVault = { backend: InfrastructureEngineBackend; configuration: EngineConfiguration; environmentId: string;
  state: EngineStateIdentity; label: string; ownerId: string; repository: string;
  verifyPlan?: (raw: unknown) => boolean; inspect: () => Promise<OwnerVault | 'absent' | 'unknown' | 'pending'>; administrator: () => Promise<EngineAuthentication | Blocked> };
const ambiguous = 'Cloud storage or key ownership could not be verified. Existing or partially created resources must be preserved.';
const changed = 'The owner storage, key, or identity changed since the preview. Request a fresh owner-state plan.';

async function prepare(ctx: CommandContext, params: EnginePlanParams): Promise<PreparedOwnerVault | Blocked> {
  const { project, spec, environmentName } = params;
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  const hosting = spec.environments[environmentName]?.hosting;
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl ?? spec.gitRemoteUrl);
  if (!environment || !hosting || !repository) return { blocked: 'Select a saved cloud environment linked to its GitHub repository.' };
  if (hosting.provider === 'cloudrun') return prepareGoogleOwnerVault(ctx, params, repository, environment.id);
  if (hosting.provider === 'azure') return prepareAzureOwnerVault(ctx, params, repository, environment.id);
  if (hosting.provider !== 'aws') return { blocked: 'Select a verified private owner vault for this cloud to enroll the project.' };
  const saved = ctx.repos.connections.findBestVerifiedMatch('aws', repository);
  if (!saved) return { blocked: 'Connect the project to AWS before setting up owner recovery.' };
  const credentials = AwsEngineCredentialsSchema.safeParse(ctx.secretStore.decryptObject(saved.credentialsEncrypted));
  if (!credentials.success) return { blocked: 'Reconnect the project to AWS before setting up owner recovery.' };
  const account = credentials.data.accountId;
  const region = hosting.region ?? credentials.data.region;
  const owner = await resolveOwnerAuthority(ctx, { project: project.name, repository, target: { provider: 'aws', account, region } });
  if ('blocked' in owner) return owner;
  const marker = ownerVaultMarker(owner.scope.repositoryId, project.name);
  const setup = awsOwnerVaultLocation(account, region, marker, owner.principal);
  const state: EngineStateIdentity = { provider: 'aws', projectId: project.id, environmentId: 'owner-' + marker, partition: 'project-shared' };
  const local = awsOwnerAccess(owner.auth).credentials;
  async function signIn() {
    const signed = await signInToAws({ region, waitMs: 1_000 });
    if (signed.status !== 'signed_in') return { blocked: signed.status === 'waiting' ? 'Finish AWS owner sign-in at ' + signed.url : signed.message } as const;
    if (signed.session.accountId !== account) return { blocked: 'The AWS owner signed in to a different account.' } as const;
    return signed.session;
  }
  let reader = local;
  if (await locateAwsOwnerVault(setup, reader) === 'unknown') {
    // The local owner has data access through the vault policy only after the vault exists.
    const signed = await signIn();
    if ('blocked' in signed) return { blocked: signed.blocked };
    reader = signed;
  }
  return { backend: awsEngineBackend, configuration: buildAwsOwnerVault(setup), environmentId: environment.id, state,
    ownerId: owner.principalId, label: setup.bucket + ' and ' + setup.alias + ' in AWS account ' + account + ' (' + region + '), accessible to ' + owner.principal,
    repository, inspect: () => locateAwsOwnerVault(setup, reader), administrator: async () => {
      const session = await signIn();
      if ('blocked' in session) return { blocked: session.blocked };
      return { env: { AWS_ACCESS_KEY_ID: session.accessKeyId, AWS_SECRET_ACCESS_KEY: session.secretAccessKey,
        AWS_SESSION_TOKEN: session.sessionToken, AWS_REGION: region }, redact: [session.accessKeyId, session.secretAccessKey, session.sessionToken] };
    } };
}

/** New setup only. Existing records are enrolled through their full native ownership and access check. */
export function exactVaultCreates(raw: unknown, configuration: EngineConfiguration): boolean {
  const parsed = parseEnginePlan(JSON.stringify(raw));
  const addresses = Object.keys(configuration.resources).sort();
  return !parsed.unsupported.length && parsed.changes.length > 0 && parsed.changes.every(change => change.action === 'create') &&
    JSON.stringify(parsed.changes.map(change => change.address).sort()) === JSON.stringify(addresses);
}

export async function planOwnerVaultSetup(ctx: CommandContext, params: EnginePlanParams) {
  const target = await prepare(ctx, params);
  if ('blocked' in target) return target;
  const found = await target.inspect();
  if (found === 'pending') return { blocked: 'The cloud is still creating the reviewed owner storage. Run the same preview after the deployment finishes.' };
  if (found === 'unknown') return { blocked: ambiguous };
  if (found !== 'absent') {
    const verified = await verifyOwnerVault(ctx, { project: params.project.name, repository: target.repository, vault: found });
    if ('blocked' in verified) return verified;
    ctx.repos.runs.confirmPendingOwnerVault(params.project.id, target.environmentId, configurationDigest(target.configuration),
      target.ownerId, verified.nativeId);
    return { ready: found };
  }
  const auth = await target.administrator();
  if ('blocked' in auth) return auth;
  const engine = await openTofuEngine();
  if ('blocked' in engine) return engine;
  const planId = randomUUID();
  const planned = await engine.plan({ ...target, auth, planId, verifyPlannedChanges: raw => exactVaultCreates(raw, target.configuration) && (target.verifyPlan?.(raw) ?? true) });
  if (!planned.ok) return { blocked: planned.error };
  if (planned.blockers.length || planned.unmanagedDeletes.length || planned.actions.length !== 1 || planned.actions[0]?.type !== 'create') return { blocked: ambiguous };
  const actions = planned.actions.map(action => ({ ...action, requiresConfirm: true, billable: true,
    reason: 'Create versioned, private owner storage and an encryption key for ' + target.label + '. The cloud bills for the key, storage and requests.' +
      (target.backend.provider === 'gcp' ? ' Google Cloud also charges for the two resource tag bindings.' : '') }));
  return { plan: recordEnginePlan({ projectId: params.project.id, environmentId: target.environmentId, environmentName: params.environmentName,
    specRevision: params.specRevision, scope: 'owner-vault', actions, warnings: [], engine: { ownerVault:
      { planId, ownerId: target.ownerId, configurationDigest: configurationDigest(target.configuration) } } }) };
}

export async function applyOwnerVaultSetup(ctx: CommandContext, params: EngineApplyParams & { environmentName?: string }): Promise<EngineApplyOutcome> {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(params.planId);
  const refuse = (reason: string) => ({ kind: 'blocked' as const, reason });
  if ('error' in loaded) return refuse(loaded.error);
  const { run, document } = loaded;
  const saved = (document.engine as Record<string, unknown> | undefined)?.ownerVault as { planId?: string; ownerId?: string; configurationDigest?: string } | undefined;
  const action = document.actions[0];
  const segment = action && engineSegmentOf(action);
  if (!params.spec.ownerState?.enabled || (params.environmentName && params.environmentName !== document.environmentName) || !saved || !segment || run.projectId !== params.project.id || document.scope !== 'owner-vault' || document.specRevision !== params.specRevision ||
    document.actions.length !== 1 || action?.id !== 'owner-state:setup-vault' || action.type !== 'create' || !action.billable ||
    (params.confirmActions.length !== 1 || params.confirmActions[0] !== action.id) || segment.id !== 'opentofu:' + saved.planId) return refuse('Preview and approve the exact owner-storage setup action.');
  const target = await prepare(ctx, { ...params, environmentName: document.environmentName });
  if ('blocked' in target) return refuse(target.blocked);
  const addresses = Object.keys(target.configuration.resources).sort();
  if (target.environmentId !== run.environmentId || saved.ownerId !== target.ownerId || configurationDigest(target.configuration) !== saved.configurationDigest ||
    saved.configurationDigest !== segment.configurationDigest || JSON.stringify([...segment.addresses].sort()) !== JSON.stringify(addresses)) return refuse(changed);
  const auth = await target.administrator();
  if ('blocked' in auth) return refuse(auth.blocked);
  const engine = await openTofuEngine();
  if ('blocked' in engine) return refuse(engine.blocked);
  const result = await executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async () => ({ success: false, message: 'Owner storage requires the reviewed engine plan.' }),
    segmentHandler: async () => {
      if (await target.inspect() !== 'absent') return {
        outcomes: Object.fromEntries(addresses.map(address => [address, 'not_started' as const])), diagnostics: [changed] };
      const applied = await engine.apply({ backend: target.backend, auth, state: target.state, segment, planId: saved.planId!,
        approvedAddresses: addresses, verifySavedPlan: raw => exactVaultCreates(raw, target.configuration) && (target.verifyPlan?.(raw) ?? true) });
      if (addresses.some(address => applied.outcomes[address] !== 'succeeded')) return applied;
      // ARM can acknowledge its deployment before nested storage and RBAC have finished. Record a pending
      // receipt until the cloud confirms the real vault, including its independently verified access policy.
      const vault = await target.inspect();
      if (typeof vault !== 'string' && !('blocked' in await verifyOwnerVault(ctx, { project: params.project.name, repository: target.repository, vault }))) return applied;
      return { outcomes: Object.fromEntries(addresses.map(address => [address, 'unknown' as const])),
        diagnostics: ['The cloud has not confirmed the new owner storage and permissions. Run the same owner-state preview before enrollment.'] };
    } });
  return { kind: 'executed', envName: document.environmentName, result };
}
