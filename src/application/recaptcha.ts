import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { hasCreateAttempt } from '../adapters/engine/opentofu/create-attempt.js';
import { GoogleRecaptcha, RecaptchaServiceDisabled } from '../adapters/providers/gcp/recaptcha.client.js';
import { readGcpProjectLifecycle } from '../adapters/providers/gcp/gcp-project-removal.client.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import {
  keyAddress, keyConverged, recaptchaConfiguration, recaptchaState, reviewRecaptchaPlan, type GoogleKeyIntent,
} from '../adapters/providers/gcp/tofu/recaptcha-key.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import { recaptchaAction, recaptchaActionType, type RecaptchaDecision } from '../domain/plan/recaptcha.contract.js';
import type { EngineActionSegment, EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { gcpEnvironmentBindingConflict } from '../domain/services/gcp-environment-target.js';
import { googleHostingRegion } from '../domain/services/scaling-availability.service.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import { recaptchaApiSetupGuidance, type RecaptchaSpec, type RecaptchaValues } from '../domain/spec/recaptcha.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { openTofuEngine } from './engine-shared.js';
import { resolveRecaptchaConnection } from './recaptcha-connection.js';
import { engineGcpAdapter } from './infrastructure-engine.js';
import { currentLocalReviewOrigin, localReviewUrl } from './local-review-service.js';
import { applyRecaptchaDelivery, previewRecaptchaDelivery } from './recaptcha-delivery.js';

type Segment = Omit<EngineActionSegment, 'addresses'>;
type PrivateReview = {
  environmentId: string; projectId: string; specRevision: number; decision: RecaptchaDecision;
  projectNumber: string; intent: GoogleKeyIntent; artifact?: { planId: string; segment: Segment };
  delivery?: { pair: RecaptchaValues; evidence: string };
};
type Target = EnginePlanParams;
type Scope = 'recaptcha' | 'recaptcha-install';

class KeyBlocked extends Error {}
const stop = (reason: string): never => { throw new KeyBlocked(reason); };
function blocked(error: unknown, target: Target): string {
  if (error instanceof KeyBlocked) return error.message;
  if (error instanceof RecaptchaServiceDisabled) return error.message + ' ' +
    recaptchaApiSetupGuidance(target.project.name, { environment: target.environmentName });
  return 'Unable to verify the Google reCAPTCHA key and its private state. Check the selected project, the enabled reCAPTCHA Enterprise API, and the connected identity’s key permissions.';
}

async function access(ctx: CommandContext, target: Target) {
  const { project, spec, environmentName } = target;
  const selected = spec.environments[environmentName]?.recaptcha;
  if (!selected) return stop('Declare the Google project, allowed domains and website key setting in this environment’s recaptcha settings.');
  const repository = parseGitHubRepoFromRemote(spec.gitRemoteUrl ?? project.gitRemoteUrl);
  const recorded = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (recorded && recorded.toLowerCase() !== repository?.toLowerCase()) return stop('The declared repository differs from this app’s saved repository. Verify the project identity before using its Google access.');
  if (!repository) return stop('Select this app’s repository before managing its reCAPTCHA key.');
  const remoteProject = { ...project, gitRemoteUrl: spec.gitRemoteUrl ?? project.gitRemoteUrl };
  const connection = await resolveRecaptchaConnection(ctx, remoteProject, selected.googleProjectId);
  if (connection && 'blocked' in connection) return stop(connection.blocked);
  const adapter = connection ? undefined : await engineGcpAdapter(remoteProject, selected.googleProjectId);
  const token = connection?.token ?? (adapter?.engineConnection().projectId === selected.googleProjectId ? await adapter.engineAccessToken() : undefined);
  if (!token) return stop(`Connect Google key access with hv_connections provider="google-recaptcha" action="add" project=${JSON.stringify(project.name)} environment=${JSON.stringify(environmentName)}, then review again.`);
  const quota = connection?.quotaProject;
  if (quota && quota !== selected.googleProjectId) return stop('The Google quota project differs from the selected reCAPTCHA project.');
  const googleFetch: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    if (quota) headers.set('x-goog-user-project', quota);
    return fetch(url, { ...init, headers, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(30_000) });
  };
  const lifecycle = await readGcpProjectLifecycle(googleFetch, token, selected.googleProjectId);
  if (lifecycle.state !== 'active') return stop('The selected Google project and its immutable project number must be verified as active.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) return stop('The pinned infrastructure engine is unavailable.');
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName)
    ?? ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const state: EngineStateIdentity = { provider: 'google-recaptcha', projectId: project.id, environmentId: environment.id, partition: 'environment' };
  const auth = { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: selected.googleProjectId,
    ...(quota && { GOOGLE_BILLING_PROJECT: quota, GOOGLE_USER_PROJECT_OVERRIDE: 'true' }) }, redact: [token] };
  const common = { state, auth, backend: gcpEngineBackend };
  const ownerFor = (slug: string) => canonicalJsonSha256([slug.toLowerCase(), environmentName]).slice(0, 48);
  const bindings = environment.platformBindings;
  const binding = projectStateBindingSchema.safeParse(bindings?.projectState);
  // The original repository can identify a duplicate even while a transfer is incomplete.
  const previousOwner = binding.success && binding.data.repository !== repository.toLowerCase()
    && binding.data.store.provider === 'gcp' && binding.data.store.project === selected.googleProjectId
    ? ownerFor(binding.data.repository) : undefined;
  const verifiedTransfer = () => {
    const desired = spec.environments[environmentName];
    if (!recorded || bindings?.githubTransfer === undefined || !binding.success || binding.data.stage !== 'active'
      || desired?.hosting.provider !== 'cloudrun' || desired.hosting.managementState !== 'project') return false;
    const region = googleHostingRegion(desired);
    const declared = gcpEnvironmentProject(spec, environmentName,
      name => ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings);
    if ((declared && declared !== selected.googleProjectId) || gcpEnvironmentBindingConflict(bindings, selected.googleProjectId, region)) return false;
    withProjectState({ env: {}, redact: [] }, environment, recorded, { provider: 'gcp', project: selected.googleProjectId, region }, project.name);
    return true;
  };
  const projectNumber = lifecycle.projectNumber;
  const google = new GoogleRecaptcha(selected.googleProjectId, projectNumber, token, googleFetch);
  const inspect = async () => {
    const observed = await engine.inspectState({ ...common, configuration: { files: {}, resources: {} },
      project: value => recaptchaState(value, selected.googleProjectId) });
    if (!observed.ok) return stop('The private Google key state is unreadable or belongs to another project. Restore it before continuing.');
    return observed.present ? observed.value : undefined;
  };
  return { common, engine, inspect, google, projectNumber, selected, owner: ownerFor(repository), previousOwner, verifiedTransfer, environment };
}

type Source = Awaited<ReturnType<typeof access>>;
async function keyIntent(source: Source, target: Target): Promise<GoogleKeyIntent> {
  const { selected, google } = source;
  const managed = await source.inspect();
  const parent = selected.existingKey?.split('/')[1];
  if (parent && parent !== selected.googleProjectId && parent !== source.projectNumber) {
    return stop('The selected key resource name belongs to a different Google project. Use the key name returned by the selected project.');
  }
  const explicit = selected.existingKey?.split('/').at(-1);
  if (managed && explicit && explicit !== managed) return stop('This environment already manages a different key. Changing the declared ID cannot rotate or replace it.');
  const interrupted = !managed && hasCreateAttempt(engineStatePaths(source.common.state).root, keyAddress);
  if (interrupted && !explicit) return stop('An earlier create may have allocated a Google key. Verify the key with this environment’s ownership label in the selected Google project, then set existingKey to its full native resource name for recovery.');
  const id = managed ?? explicit;
  const before = id ? await google.read(id) : undefined;
  // A transfer preserves the label only for the exact key already held in private state.
  const owner = managed && before?.owner && before.owner === source.previousOwner && source.verifiedTransfer()
    ? before.owner : source.owner;
  // Build names locally so cloud-returned display names can never enter a review as free text.
  const display = `Hypervibe ${target.environmentName.slice(0, 28)} ${owner.slice(0, 12)}`.replace(/[^a-zA-Z0-9 -]/g, '-');
  const intent = { project: selected.googleProjectId, owner, display, domains: [...selected.allowedDomains].sort() };
  if (before) {
    if (interrupted && before.owner !== owner) return stop('The selected key does not carry the ownership label of the interrupted create.');
    if (!before.websiteScore || before.owner && before.owner !== owner) {
      return stop('Select a website SCORE key for this app environment. Test keys, WAF keys, and keys owned by another environment cannot be adopted.');
    }
    return { ...intent, stage: managed ? 'manage' : 'adopt', before };
  }
  const existing = await google.list();
  if (source.previousOwner && existing.some(key => key.owner === source.previousOwner)) {
    return stop('A key still has this environment’s previous repository label. Restore its private Google key state before continuing.');
  }
  if (existing.some(key => key.owner === owner || key.displayName === display || !key.owner && key.domains.some(domain => intent.domains.includes(domain)))) {
    return stop('An existing key has this owner, name or allowed hostname. Select the intended key by its full Google resource name before continuing.');
  }
  return { ...intent, stage: 'create' };
}

function reasonFor(decision: RecaptchaDecision, target: Target, selected: RecaptchaSpec, intent: GoogleKeyIntent, changed?: string[]): string {
  const context = `${target.environmentName} in Google project ${intent.project}`;
  const domains = intent.domains.join(', ');
  const identified = intent.before ? ' (key fingerprint ' + canonicalJsonSha256(intent.before.siteKey).slice(0, 12) + ')' : '';
  switch (decision) {
    case 'create': return `Create a website SCORE key for ${context}. Require domain validation for ${domains} and their subdomains. Google assessment usage can incur charges.`;
    case 'adopt': return `Adopt the selected website SCORE key for ${context}${identified} in private state. Its Google settings and live traffic stay as they are during adoption.`;
    case 'manage': return `Manage the selected website SCORE key for ${context}${identified}. Require domain validation and set its complete allowed hostname list to ${domains} (including their subdomains). Record this environment as its owner. Prior domain rule: ${intent.before?.allowAll ? 'all domains' : (intent.before?.domains.join(', ') || 'none')}.`;
    case 'verified': return `Google verified the website SCORE key for ${context}${identified} and its allowed domains: ${domains}.`;
    case 'prepare': return `Privately read the selected website key and its legacy secret for ${context}${identified} to prepare a separate runtime installation review for ${selected.siteKeySlot} and ${selected.legacySecretSlot}. Runtime settings stay as they are during this read.`;
    case 'matched': return `The ${selected.siteKeySlot} setting already matches the verified website key for ${context}${identified}. No changes are needed.`;
    case 'install':
      if (!selected.legacySecretSlot) return `Save the verified website key for ${context}${identified} as ${selected.siteKeySlot}. This leaves any legacy secret untouched and does not deploy the app.`;
      return `Install the approved Google reCAPTCHA values in the declared ${target.spec.environments[target.environmentName]!.hosting.provider} runtime secret store for ${target.environmentName}. Update ${changed!.join(', ')}. Release activation is separate.`;
  }
}

function save(ctx: CommandContext, target: Target, review: PrivateReview, changed?: string[]) {
  const { decision, intent } = review;
  const scope: Scope = ['prepare', 'install', 'matched'].includes(decision) ? 'recaptcha-install' : 'recaptcha';
  const encrypted = ctx.secretStore.encryptObject(review);
  const reviewDigest = canonicalJsonSha256(encrypted);
  const type = recaptchaActionType(decision);
  const action = recaptchaAction.parse({ id: `recaptcha:${decision}:${reviewDigest}`, verified: true,
    type, requiresConfirm: type !== 'noop',
    resource: { kind: 'environment', provider: 'google-recaptcha', name: target.environmentName },
    metadata: { operation: 'googleRecaptcha', decision, environmentId: review.environmentId, reviewDigest },
    reason: reasonFor(decision, target, target.spec.environments[target.environmentName]!.recaptcha!, intent, changed) });
  const confirmActions = action.requiresConfirm ? [action.id] : [];
  const run = ctx.repos.runs.create({ projectId: target.project.id, environmentId: review.environmentId, type: 'plan', plan: {
    kind: 'hv_plan', scope, environmentName: target.environmentName, specRevision: target.specRevision,
    observedFingerprint: null, actions: [action], reviewConfirmActions: confirmActions, recaptchaEncrypted: encrypted } });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planId: run.id, confirmActions, actions: [{ id: action.id, type: action.type, change: action.reason }] };
}

export async function planRecaptcha(ctx: CommandContext, target: Target, scope: Scope) {
  try {
    const source = await access(ctx, target);
    const intent = await keyIntent(source, target);
    const base = { projectId: target.project.id, environmentId: source.environment.id, specRevision: target.specRevision,
      projectNumber: source.projectNumber, intent };
    if (scope === 'recaptcha-install') {
      if (intent.stage !== 'manage' || !intent.before || !keyConverged(intent.before, source.selected, intent.owner)) {
        return { blocked: 'First review and apply scope="recaptcha" until Google verifies the selected key, its owner and its allowed domains.' };
      }
      if (source.selected.legacySecretSlot) return save(ctx, target, { ...base, decision: 'prepare' });
      // Google already returned the public site key. No private retrieval or separate read approval is needed.
      const pair = { siteKey: intent.before.siteKey };
      const result = await previewRecaptchaDelivery(ctx, target, source.selected, pair);
      if (result.kind === 'blocked') return { blocked: result.message };
      if (result.kind === 'railway') {
        const { planId, confirmActions, actions } = result;
        return { planId, confirmActions, actions };
      }
      if (!result.changedSlots.length) return save(ctx, target, { ...base, decision: 'matched' });
      return save(ctx, target, { ...base, decision: 'install', delivery: { pair, evidence: result.evidence } }, result.changedSlots);
    }
    const planId = randomUUID();
    const native = await source.engine.plan({ ...source.common, planId, configuration: recaptchaConfiguration(intent),
      verifyPlannedChanges: shown => reviewRecaptchaPlan(shown, intent) });
    if (!native.ok || native.blockers.length || native.unmanagedDeletes.length || native.actions.length !== 1) {
      return { blocked: 'The pinned Google provider could not prepare the exact website key change. Check access and recover any conflicting state before retrying.' };
    }
    const decision = native.actions[0]!.type === 'noop' ? 'verified' : intent.stage;
    if (decision === 'verified' && (!intent.before || intent.stage !== 'manage' || !keyConverged(intent.before, source.selected, intent.owner))) {
      return { blocked: 'Google does not yet confirm the expected key, owner and allowed domains. Review again after convergence.' };
    }
    return save(ctx, target, { ...base, decision, artifact: { planId, segment: native.segment } });
  } catch (error) { return { blocked: blocked(error, target) }; }
}

async function verifiedValues(source: Source, intent: GoogleKeyIntent): Promise<RecaptchaValues> {
  if (intent.stage !== 'manage' || !intent.before || !keyConverged(intent.before, source.selected, intent.owner)) {
    return stop('The source key or its allowed domains changed. Review the Google key again.');
  }
  if (!source.selected.legacySecretSlot) return { siteKey: intent.before.siteKey };
  return source.google.pair(intent.before.siteKey);
}

export async function verifyRecaptchaInstallSource(ctx: CommandContext, target: Target, pair: RecaptchaValues): Promise<boolean> {
  try {
    const source = await access(ctx, target);
    const fresh = await verifiedValues(source, await keyIntent(source, target));
    return fresh.siteKey === pair.siteKey && fresh.legacySecret === pair.legacySecret;
  } catch { return false; }
}

async function execute(ctx: CommandContext, target: Target, review: PrivateReview): Promise<ActionResult> {
  try {
    const source = await access(ctx, target);
    const fresh = await keyIntent(source, target);
    if (source.environment.id !== review.environmentId || target.project.id !== review.projectId || target.specRevision !== review.specRevision
      || source.projectNumber !== review.projectNumber || canonicalJsonSha256(fresh) !== canonicalJsonSha256(review.intent)) {
      return stop('The reviewed Google project, key settings, or environment changed. Prepare a fresh review.');
    }
    const slots = { siteKeySlot: source.selected.siteKeySlot, legacySecretSlot: source.selected.legacySecretSlot };
    if (review.decision === 'prepare' || review.decision === 'install') {
      if (review.decision === 'prepare' && !slots.legacySecretSlot) return stop('The legacy secret setting changed. Review the website key again.');
      const pair = await verifiedValues(source, fresh);
      if (review.decision === 'install') {
        const frozen = review.delivery;
        if (!frozen || frozen.pair.siteKey !== pair.siteKey || frozen.pair.legacySecret !== pair.legacySecret) return stop('The Google values changed. Prepare a new installation review.');
        return applyRecaptchaDelivery(ctx, target, slots, pair, frozen.evidence);
      }
      const result = await previewRecaptchaDelivery(ctx, target, slots, pair);
      if (result.kind === 'blocked') return stop(result.message);
      if (!result.changedSlots.length) return { success: true, message: 'The declared runtime secret slots already match the verified Google pair.' };
      const next = result.kind === 'railway' ? result : save(ctx, target,
        { ...review, decision: 'install', delivery: { pair, evidence: result.evidence } }, result.changedSlots);
      const origin = await currentLocalReviewOrigin().catch(() => undefined);
      return { success: true, message: 'The private read completed. Open the destination plan with hv_runs and review its exact slot changes before approving the installation.',
        data: { destinationPlanId: next.planId, ...(origin && { reviewUrl: localReviewUrl(origin,next.planId) }), confirmActions: next.confirmActions, ...ctx.repos.runs.planReport(next.planId), changedSlots: result.changedSlots } };
    }
    if (review.decision !== fresh.stage || !review.artifact) return stop('The saved operation does not match the current Google key.');
    const { planId, segment } = review.artifact;
    const result = await source.engine.apply({ ...source.common, planId, segment: { ...segment, addresses: [keyAddress] },
      approvedAddresses: [keyAddress], guardCreateAddress: keyAddress, verifySavedPlan: shown => reviewRecaptchaPlan(shown, fresh) });
    if (result.outcomes[keyAddress] !== 'succeeded' || result.diagnostics.length) {
      if (fresh.stage === 'create' && hasCreateAttempt(engineStatePaths(source.common.state).root, keyAddress)) {
        return stop('Google could not confirm whether it allocated a key. Preserve the private state and inspect the selected Google project for the environment’s owner label. An identified key can be recovered with existingKey. An unresolved allocation requires operator investigation before another create.');
      }
      return stop('The Google key operation failed or could not be verified. Check the selected project and identity’s permission for this action, then review the environment again.');
    }
    const id = await source.inspect();
    if (!id || fresh.before && id !== fresh.before.siteKey) return stop('The applied key identity could not be verified from private state.');
    const current = await source.google.read(id);
    if (fresh.stage === 'adopt' ? canonicalJsonSha256(current) !== canonicalJsonSha256(fresh.before) :
      !keyConverged(current, source.selected, fresh.owner) || fresh.before && fresh.before.preservedFingerprint !== current.preservedFingerprint) {
      return stop('Google has not confirmed the exact reviewed key and settings. Review the environment again.');
    }
    return { success: true, message: fresh.stage === 'adopt' ? 'The selected key was imported in place. Run scope="recaptcha" again to review its settings.'
      : 'Google verified the environment’s website key and allowed domains. Use scope="recaptcha-install" to prepare private runtime delivery.' };
  } catch (error) { return { success: false, status: 'blocked', message: blocked(error, target) }; }
}

export async function applyRecaptcha(ctx: CommandContext, target: Target, planId: string, confirmActions: string[]) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(planId);
  const invalid = { success: false, error: 'This Google key review does not belong to the selected project and environment.', receipts: [] };
  if ('error' in loaded || loaded.run.projectId !== target.project.id || loaded.document.environmentName !== target.environmentName
    || !['recaptcha','recaptcha-install'].includes(loaded.document.scope ?? '')) return invalid;
  const parsed = recaptchaAction.safeParse(loaded.document.actions[0]);
  const encrypted = z.string().safeParse(loaded.document.recaptchaEncrypted);
  if (!parsed.success || !encrypted.success || loaded.run.environmentId !== parsed.data.metadata.environmentId
    || canonicalJsonSha256(encrypted.data) !== parsed.data.metadata.reviewDigest) return invalid;
  return executor.execute({ planRunId: planId, currentSpecRevision: target.specRevision, confirmActions,
    handler: async action => {
      if (action.id !== parsed.data.id || !confirmActions.includes(action.id)) return { success: false, status: 'blocked', message: 'This exact Google key action needs confirmation.' };
      try {
        const review = ctx.secretStore.decryptObject<PrivateReview>(encrypted.data);
        if (review.decision !== parsed.data.metadata.decision || review.environmentId !== loaded.run.environmentId) throw new Error();
        return await execute(ctx, target, review);
      } catch { return { success: false, status: 'blocked', message: 'The private Google key review is unreadable. Prepare a fresh plan.' }; }
    } });
}
