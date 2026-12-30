import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { hasCreateAttempt } from '../adapters/engine/opentofu/create-attempt.js';
import {
  reviewTurnstilePlan, turnstileConfiguration, turnstileEngineBackend, turnstileState, widgetAddress, widgetConverged,
  type TurnstileWidgetIntent,
} from '../adapters/providers/cloudflare/tofu/turnstile-widget.js';
import { missingCloudflarePluginMessage } from '../domain/plan/cloudflare-plugin.contract.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import { turnstileAction, type TurnstileDecision } from '../domain/plan/turnstile.contract.js';
import type { EngineActionSegment, EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { getActiveCloudflareIntegration } from '../domain/registry/cloudflare-integration.registry.js';
import { isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import {
  ownedTurnstileWidgetOwner,
  turnstileProvider,
  turnstileSiteKeyPattern,
  turnstileWidgetName,
  type CloudflareTurnstileWidget,
  type TurnstileSpec,
} from '../domain/spec/turnstile.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { openTofuEngine } from './engine-shared.js';
import { currentLocalReviewOrigin, localReviewUrl } from './local-review-service.js';
import { applyRecaptchaDelivery, previewRecaptchaDelivery } from './recaptcha-delivery.js';

type Pair = { siteKey: string; secret: string };
type Segment = Omit<EngineActionSegment, 'addresses'>;
type PrivateReview = {
  environmentId: string; projectId: string; specRevision: number; decision: TurnstileDecision;
  intent: TurnstileWidgetIntent; artifact?: { planId: string; segment: Segment };
  delivery?: { pair: Pair; evidence: string };
};
type Target = EnginePlanParams;
type Scope = 'turnstile' | 'turnstile-install';

class WidgetBlocked extends Error {}
const stop = (reason: string): never => { throw new WidgetBlocked(reason); };
function blocked(error: unknown): string {
  if (error instanceof WidgetBlocked) return error.message;
  return 'Unable to verify the Cloudflare Turnstile widget and its private state. Check the selected account and that the connected token includes Account > Turnstile > Edit.';
}

/** Only a verified Cloudflare connection saved for one of the widget's own hostnames can operate it. */
function connectedToken(ctx: CommandContext, selected: TurnstileSpec): string {
  for (const domain of selected.allowedDomains) {
    const connection = ctx.repos.connections.findByProviderAndScope('cloudflare', domain);
    if (!connection) continue;
    if (connection.status !== 'verified') return stop(`Verify the saved Cloudflare connection for ${domain} with hv_connections.`);
    let credentials: { apiToken?: string; accountId?: string };
    try { credentials = ctx.secretStore.decryptObject<{ apiToken?: string; accountId?: string }>(connection.credentialsEncrypted); }
    catch { return stop(`The saved Cloudflare connection for ${domain} is unreadable. Reconnect it with hv_connections.`); }
    if (credentials.accountId && credentials.accountId.trim() !== selected.cloudflareAccountId) {
      return stop('The Cloudflare connection belongs to a different account than the one declared for Turnstile.');
    }
    if (!credentials.apiToken) break;
    return credentials.apiToken;
  }
  return stop(`Connect Cloudflare for one of the widget’s hostnames with hv_connections provider="cloudflare" action="connect" scope="${selected.allowedDomains[0]}". The token needs Account > Turnstile > Edit.`);
}

async function access(ctx: CommandContext, target: Target) {
  const { project, spec, environmentName } = target;
  const selected = spec.environments[environmentName]?.turnstile;
  if (!selected) return stop('Declare the Cloudflare account, allowed domains and two delegated runtime secret slots in this environment’s turnstile settings.');
  // Its keys can only be installed in a cloud secret store, so a widget is not set up where they could not be delivered.
  if (!isEngineManaged(spec.environments[environmentName])) return stop('Turnstile setup is available for Google Cloud, AWS and Azure environments. This environment’s hosting is not supported.');
  const repository = parseGitHubRepoFromRemote(spec.gitRemoteUrl ?? project.gitRemoteUrl);
  const recorded = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (recorded && recorded.toLowerCase() !== repository?.toLowerCase()) return stop('The declared repository differs from this app’s saved repository. Verify the project identity before using its Cloudflare access.');
  if (!repository) return stop('Select this app’s repository before managing its Turnstile widget.');
  const turnstileTransport = getActiveCloudflareIntegration()?.turnstile;
  if (!turnstileTransport) return stop(missingCloudflarePluginMessage('Cloudflare Turnstile'));
  const token = connectedToken(ctx, selected);
  const engine = await openTofuEngine();
  if ('blocked' in engine) return stop('The pinned infrastructure engine is unavailable.');
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName)
    ?? ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const state: EngineStateIdentity = { provider: turnstileProvider, projectId: project.id, environmentId: environment.id, partition: 'environment' };
  const common = { state, auth: { env: { CLOUDFLARE_API_TOKEN: token }, redact: [token] }, backend: turnstileEngineBackend };
  const owner = canonicalJsonSha256([repository.toLowerCase(), environmentName]).slice(0, 48);
  const normalizeWidgets = (widgets: unknown): CloudflareTurnstileWidget[] => {
    if (!Array.isArray(widgets)) throw new Error('Invalid Turnstile widget list.');
    // Always derive Hypervibe ownership in core from the widget name so a plugin
    // cannot bypass foreign-widget adoption checks by omitting or forging `owner`.
    return widgets.map((row) => ({
      ...(row as CloudflareTurnstileWidget),
      owner: ownedTurnstileWidgetOwner((row as CloudflareTurnstileWidget).name),
    }));
  };
  const cloudflare = {
    list: async (): Promise<CloudflareTurnstileWidget[]> =>
      normalizeWidgets(await turnstileTransport.listWidgets(selected.cloudflareAccountId, token)),
    read: async (id: string): Promise<CloudflareTurnstileWidget> => {
      if (!turnstileSiteKeyPattern.test(id)) throw new Error('Invalid Turnstile site key.');
      const found = normalizeWidgets(await turnstileTransport.listWidgets(selected.cloudflareAccountId, token))
        .filter((row) => row.siteKey === id);
      if (found.length !== 1) throw new Error('Expected one matching Turnstile widget.');
      return found[0]!;
    },
    pair: async (id: string): Promise<Pair> => {
      if (!turnstileSiteKeyPattern.test(id)) throw new Error('Invalid Turnstile site key.');
      const result = await turnstileTransport.getWidgetPair(selected.cloudflareAccountId, id, token);
      if (!result || typeof result !== 'object' || result.siteKey !== id || typeof result.secret !== 'string' || !result.secret) {
        throw new Error('Invalid Turnstile widget pair response.');
      }
      return { siteKey: result.siteKey, secret: result.secret };
    },
  };
  const inspect = async () => {
    const observed = await engine.inspectState({ ...common, configuration: { files: {}, resources: {} },
      project: value => turnstileState(value, selected.cloudflareAccountId) });
    if (!observed.ok) return stop('The private Turnstile widget state is unreadable or belongs to another account. Restore it before continuing.');
    return observed.present ? observed.value : undefined;
  };
  return { common, engine, inspect, cloudflare, selected, owner, environment };
}

type Source = Awaited<ReturnType<typeof access>>;
async function widgetIntent(source: Source, target: Target): Promise<TurnstileWidgetIntent> {
  const { selected, owner, cloudflare } = source;
  const managed = await source.inspect();
  const explicit = selected.existingWidget;
  if (managed && explicit && explicit !== managed) return stop('This environment already manages a different widget. Changing the declared site key cannot rotate or replace it.');
  const name = turnstileWidgetName(target.environmentName, owner);
  const intent = { account: selected.cloudflareAccountId, owner, name, domains: [...selected.allowedDomains].sort(), mode: selected.mode };
  const interrupted = !managed && hasCreateAttempt(engineStatePaths(source.common.state).root, widgetAddress);
  if (interrupted && !explicit) return stop(`An earlier create may have made a widget. Look in the selected Cloudflare account for a widget named "${name}", then set existingWidget to its site key for recovery.`);
  const existing = await cloudflare.list();
  const id = managed ?? explicit;
  if (id) {
    const before = existing.find(row => row.siteKey === id);
    if (!before) return stop('Cloudflare does not list the selected widget in the declared account.');
    if (before.unsupported) return stop('The selected widget has a hostname or mode Hypervibe cannot manage. Correct it in Cloudflare or select another widget.');
    if (interrupted && before.name !== name) return stop('The selected widget does not carry the name of the interrupted create.');
    if (before.owner && before.owner !== owner.slice(0, 24)) return stop('The selected widget belongs to another app environment and cannot be adopted.');
    return { ...intent, stage: managed ? 'manage' : 'adopt', before };
  }
  if (existing.some(row => row.name === name || row.owner === owner.slice(0, 24) || !row.owner && row.domains.some(domain => intent.domains.includes(domain)))) {
    return stop('An existing widget has this name or an allowed hostname. Select the intended widget by its site key with existingWidget before continuing.');
  }
  return { ...intent, stage: 'create' };
}

function reasonFor(decision: TurnstileDecision, target: Target, selected: TurnstileSpec, intent: TurnstileWidgetIntent, changed?: string[]): string {
  const context = `${target.environmentName} in Cloudflare account ${intent.account}`;
  const domains = intent.domains.join(', ');
  const identified = intent.before ? ' (site key fingerprint ' + canonicalJsonSha256(intent.before.siteKey).slice(0, 12) + ')' : '';
  switch (decision) {
    case 'create': return `Create a ${intent.mode} Turnstile widget for ${context}, allowed on ${domains} and their subdomains. Widgets are free on Cloudflare’s standard plan.`;
    case 'adopt': return `Adopt the selected Turnstile widget for ${context}${identified} in private state. Its Cloudflare settings and live traffic stay as they are during adoption.`;
    case 'manage': return `Manage the selected Turnstile widget for ${context}${identified}. Name it for this environment, set its mode to ${intent.mode} and its complete hostname list to ${domains}. Prior mode: ${intent.before?.mode ?? 'unknown'}. Prior hostnames: ${intent.before?.domains.join(', ') || 'none'}.`;
    case 'verified': return `Cloudflare verified the Turnstile widget for ${context}${identified}, its ${intent.mode} mode and its hostnames: ${domains}.`;
    case 'prepare': return `Privately read the selected widget’s site key and secret for ${context}${identified} to prepare a separate runtime installation review for ${selected.siteKeySlot} and ${selected.secretKeySlot}. Runtime settings stay as they are during this read.`;
    case 'install': return `Install the approved Cloudflare Turnstile values in the declared ${target.spec.environments[target.environmentName]!.hosting.provider} runtime secret store for ${target.environmentName}. Update ${changed!.join(', ')}; release activation is separate.`;
  }
}

function save(ctx: CommandContext, target: Target, review: PrivateReview, changed?: string[]) {
  const { decision, intent } = review;
  const scope: Scope = decision === 'prepare' || decision === 'install' ? 'turnstile-install' : 'turnstile';
  const encrypted = ctx.secretStore.encryptObject(review);
  const reviewDigest = canonicalJsonSha256(encrypted);
  const action = turnstileAction.parse({ id: `turnstile:${decision}:${reviewDigest}`, verified: true,
    type: decision === 'create' ? 'create' : decision === 'verified' ? 'noop' : 'update', requiresConfirm: decision !== 'verified',
    resource: { kind: 'environment', provider: turnstileProvider, name: target.environmentName },
    metadata: { operation: 'cloudflareTurnstile', decision, environmentId: review.environmentId, reviewDigest },
    reason: reasonFor(decision, target, target.spec.environments[target.environmentName]!.turnstile!, intent, changed) });
  const confirmActions = action.requiresConfirm ? [action.id] : [];
  const run = ctx.repos.runs.create({ projectId: target.project.id, environmentId: review.environmentId, type: 'plan', plan: {
    kind: 'hv_plan', scope, environmentName: target.environmentName, specRevision: target.specRevision,
    observedFingerprint: null, actions: [action], reviewConfirmActions: confirmActions, turnstileEncrypted: encrypted } });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planId: run.id, confirmActions, actions: [{ id: action.id, type: action.type, change: action.reason }] };
}

const converged = (intent: TurnstileWidgetIntent) => intent.stage === 'manage' && !!intent.before && widgetConverged(intent.before, intent);

export async function planTurnstile(ctx: CommandContext, target: Target, scope: Scope) {
  try {
    const source = await access(ctx, target);
    const intent = await widgetIntent(source, target);
    const base = { projectId: target.project.id, environmentId: source.environment.id, specRevision: target.specRevision, intent };
    if (scope === 'turnstile-install') {
      if (!converged(intent)) return { blocked: 'First review and apply scope="turnstile" until Cloudflare verifies the selected widget, its mode and its allowed domains.' };
      return save(ctx, target, { ...base, decision: 'prepare' });
    }
    const planId = randomUUID();
    const native = await source.engine.plan({ ...source.common, planId, configuration: turnstileConfiguration(intent),
      verifyPlannedChanges: shown => reviewTurnstilePlan(shown, intent) });
    if (!native.ok || native.blockers.length || native.unmanagedDeletes.length || native.actions.length !== 1) {
      return { blocked: 'The pinned Cloudflare provider could not prepare the exact widget change. Check access and recover any conflicting state before retrying.' };
    }
    const decision = native.actions[0]!.type === 'noop' ? 'verified' : intent.stage;
    if (decision === 'verified' && !converged(intent)) {
      return { blocked: 'Cloudflare does not yet confirm the expected widget, mode and allowed domains. Review again after convergence.' };
    }
    return save(ctx, target, { ...base, decision, artifact: { planId, segment: native.segment } });
  } catch (error) { return { blocked: blocked(error) }; }
}

async function verifiedPair(source: Source, intent: TurnstileWidgetIntent): Promise<Pair> {
  if (!converged(intent)) return stop('The source widget or its allowed domains changed. Review the Turnstile widget again.');
  return source.cloudflare.pair(intent.before!.siteKey);
}

async function execute(ctx: CommandContext, target: Target, review: PrivateReview): Promise<ActionResult> {
  try {
    const source = await access(ctx, target);
    const fresh = await widgetIntent(source, target);
    if (source.environment.id !== review.environmentId || target.project.id !== review.projectId || target.specRevision !== review.specRevision
      || canonicalJsonSha256(fresh) !== canonicalJsonSha256(review.intent)) {
      return stop('The reviewed Cloudflare account, widget settings, or environment changed. Prepare a fresh review.');
    }
    // The shared installer names its second slot for the server-side secret.
    const slots = { siteKeySlot: source.selected.siteKeySlot, legacySecretSlot: source.selected.secretKeySlot };
    if (review.decision === 'prepare' || review.decision === 'install') {
      const issued = await verifiedPair(source, fresh);
      const pair = { siteKey: issued.siteKey, legacySecret: issued.secret };
      if (review.decision === 'install') {
        const frozen = review.delivery;
        if (!frozen || frozen.pair.siteKey !== issued.siteKey || frozen.pair.secret !== issued.secret) return stop('The Cloudflare values changed. Prepare a new installation review.');
        return applyRecaptchaDelivery(ctx, target, slots, pair, frozen.evidence, 'turnstile');
      }
      const result = await previewRecaptchaDelivery(ctx, target, slots, pair, 'turnstile');
      if (result.kind === 'blocked') return stop(result.message);
      if (!result.changedSlots.length) return { success: true, message: 'The declared runtime secret slots already match the verified Cloudflare pair.' };
      if (result.kind !== 'engine') return stop('Turnstile installation is available for Google Cloud, AWS and Azure environments.');
      const next = save(ctx, target, { ...review, decision: 'install', delivery: { pair: issued, evidence: result.evidence } }, result.changedSlots);
      const origin = await currentLocalReviewOrigin().catch(() => undefined);
      return { success: true, message: 'The private read completed. Open the destination plan with hv_runs and review its exact slot changes before approving the installation.',
        data: { destinationPlanId: next.planId, ...(origin && { reviewUrl: localReviewUrl(origin, next.planId) }), confirmActions: next.confirmActions, ...ctx.repos.runs.planReport(next.planId), changedSlots: result.changedSlots } };
    }
    if (review.decision !== fresh.stage || !review.artifact) return stop('The saved operation does not match the current Turnstile widget.');
    const { planId, segment } = review.artifact;
    const result = await source.engine.apply({ ...source.common, planId, segment: { ...segment, addresses: [widgetAddress] },
      approvedAddresses: [widgetAddress], guardCreateAddress: widgetAddress, verifySavedPlan: shown => reviewTurnstilePlan(shown, fresh) });
    if (result.outcomes[widgetAddress] !== 'succeeded' || result.diagnostics.length) {
      if (fresh.stage === 'create' && hasCreateAttempt(engineStatePaths(source.common.state).root, widgetAddress)) {
        return stop(`Cloudflare could not confirm whether it made a widget. Preserve the private state and look in the selected account for a widget named "${fresh.name}". An identified widget can be recovered with existingWidget. An unresolved create requires operator investigation before another create.`);
      }
      return stop('The Turnstile widget operation failed or could not be verified. Check the selected account and the token’s Turnstile permission, then review the environment again.');
    }
    const id = await source.inspect();
    if (!id || fresh.before && id !== fresh.before.siteKey) return stop('The applied widget identity could not be verified from private state.');
    const current = await source.cloudflare.read(id);
    if (fresh.stage === 'adopt' ? canonicalJsonSha256(current) !== canonicalJsonSha256(fresh.before) :
      !widgetConverged(current, fresh) || fresh.before && fresh.before.preservedFingerprint !== current.preservedFingerprint) {
      return stop('Cloudflare has not confirmed the exact reviewed widget and settings. Review the environment again.');
    }
    // The provider sends a create again after a server error, so one approved create can leave an extra widget.
    const extras = fresh.stage === 'create' ? (await source.cloudflare.list()).filter(row => row.name === fresh.name && row.siteKey !== id).length : 0;
    return { success: true, message: fresh.stage === 'adopt' ? 'The selected widget was imported in place. Run scope="turnstile" again to review its settings.'
      : 'Cloudflare verified the environment’s widget and allowed domains. Use scope="turnstile-install" to prepare private runtime delivery.'
        + (extras ? ` Cloudflare also lists ${extras} other widget${extras === 1 ? '' : 's'} named "${fresh.name}", left by a repeated create request. This environment uses the newest. Delete the other${extras === 1 ? '' : 's'} in Cloudflare.` : '') };
  } catch (error) { return { success: false, status: 'blocked', message: blocked(error) }; }
}

export async function applyTurnstile(ctx: CommandContext, target: Target, planId: string, confirmActions: string[]) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(planId);
  const invalid = { success: false, error: 'This Turnstile widget review does not belong to the selected project and environment.', receipts: [] };
  if ('error' in loaded || loaded.run.projectId !== target.project.id || loaded.document.environmentName !== target.environmentName
    || !['turnstile', 'turnstile-install'].includes(loaded.document.scope ?? '')) return invalid;
  const parsed = turnstileAction.safeParse(loaded.document.actions[0]);
  const encrypted = z.string().safeParse(loaded.document.turnstileEncrypted);
  if (!parsed.success || !encrypted.success || loaded.run.environmentId !== parsed.data.metadata.environmentId
    || canonicalJsonSha256(encrypted.data) !== parsed.data.metadata.reviewDigest) return invalid;
  return executor.execute({ planRunId: planId, currentSpecRevision: target.specRevision, confirmActions,
    handler: async action => {
      if (action.id !== parsed.data.id || !confirmActions.includes(action.id)) return { success: false, status: 'blocked', message: 'This exact Turnstile widget action needs confirmation.' };
      try {
        const review = ctx.secretStore.decryptObject<PrivateReview>(encrypted.data);
        if (review.decision !== parsed.data.metadata.decision || review.environmentId !== loaded.run.environmentId) throw new Error();
        return await execute(ctx, target, review);
      } catch { return { success: false, status: 'blocked', message: 'The private Turnstile widget review is unreadable. Prepare a fresh plan.' }; }
    } });
}
