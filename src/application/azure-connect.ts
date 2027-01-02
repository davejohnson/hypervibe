import { azureProjectEnvironments } from '../domain/services/infrastructure-engine-selection.js';
import { setupRegion } from '../domain/services/scaling-availability.service.js';
import type { EngineConnectStep } from './cloud-engines.js';
import { AzureEngineCredentialsSchema, inspectAzureCredential, verifyAzureDeployAccess } from '../adapters/providers/azure/azure-engine.adapter.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { OrgPolicyPreflightReport } from '../domain/ports/org-policy.port.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { saveConnection, verifyConnection } from '../domain/services/connection-ops.service.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { signInToAzure, type AzureSignInSession } from './azure-sign-in.js';
import { browserAccessPreview, reviewChatSetup, runReviewedAccess } from '../adapters/storage/review-authorization.js';
import { escapeHtml } from './local-paste-page.js';
import { monitorsEnvironment } from '../domain/spec/runtime-observation.js';
import { applyAzureSetup, listAzureSubscriptions, planAzureSetup, type AzureSetupChange, type AzureSetupPlan, type AzureSubscription } from '../adapters/providers/azure/azure-setup.client.js';
import { redactExactValues } from '../utils/redact-exact-values.js';

export type AzureConnectResult =
  | { status: 'waiting'; url: string; message: string }
  | { status: 'failed'; message: string }
  | { status: 'needs_subscription'; subscriptions: AzureSubscription[]; message: string }
  | { status: 'needs_approval'; setupPreviewId: string; subscriptionId: string; subscriptionName: string; location: string; signedInAs: string; cloudTarget: { provider: 'azure'; subscriptionId: string; tenantId: string }; changes: Array<Pick<AzureSetupChange, 'id' | 'change' | 'state'>>; orgPolicyPreflight?: OrgPolicyPreflightReport; message: string }
  | { status: 'connected'; subscriptionId: string; location: string; resourceGroup: string; message: string };

function accessDisplay(project: Project, session: AzureSignInSession, plan: AzureSetupPlan, visible: AzureSetupChange[], appRegion?: string) {
  const display = redactExactValues({
    project: project.name, subscriptionName: plan.subscriptionName, subscriptionId: plan.subscriptionId,
    note: appRegion && appRegion !== plan.location
      ? `Setup stays in ${plan.location}. The app is configured for ${appRegion}. This approval does not move the app.`
      : `Setup region: ${plan.location}`,
    region: plan.location, signedInAs: plan.signedInAs, changes: visible.map(({ id, change, state }) => ({ id, change, state })),
  }, [session.accessToken, session.refreshToken].filter(Boolean));
  return { ...display, target: `Azure subscription ${display.subscriptionName} (${display.subscriptionId})` };
}

/**
 * One-time Azure setup for a project: sign in once, preview the exact access
 * Hypervibe will create, and (with the approved subscription) create it, store
 * the client secret encrypted and verify the deploy identity works.
 */
export async function connectAzure(params: {
  project: Project;
  spec?: ProjectSpec;
  /** The exact subscription: chosen by the person when they have several, and repeated to approve a chat preview. */
  subscriptionId?: string;
  /** True only after the person approved the preview in chat. */
  approved?: boolean;
  setupPreviewId?: string;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}): Promise<AzureConnectResult> {
  const location = setupRegion('azure', params.spec);
  if (typeof location !== 'string') return { status: 'failed', message: location.blocked };
  if (!AzureEngineCredentialsSchema.shape.location.safeParse(location).success) return { status: 'failed', message: 'Choose a valid Azure region in hosting.region.' };
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl ?? params.spec?.gitRemoteUrl) ?? undefined;
  const environments = params.spec ? azureProjectEnvironments(params.spec) : [];
  const members = environments.map(name => params.spec!.environments[name]!);
  const appRegion = members.find(env => env.hosting.region)?.hosting.region;
  const choose = async (session: AzureSignInSession): Promise<AzureSubscription | AzureConnectResult> => {
    const { subscriptions, unreachable } = await listAzureSubscriptions(session);
    if (params.subscriptionId) {
      const chosen = subscriptions.find((subscription) => subscription.subscriptionId === params.subscriptionId);
      return chosen ?? { status: 'failed', message: `Subscription ${params.subscriptionId} is not enabled or not visible to ${session.username}.` };
    }
    if (subscriptions.length === 1) return subscriptions[0]!;
    if (!subscriptions.length) {
      return { status: 'failed', message: `${session.username} has no enabled Azure subscription${unreachable.length ? ` Hypervibe could reach (${unreachable.join('; ')})` : ''}. Create one at https://portal.azure.com/#create/Microsoft.Subscription, then connect again.` };
    }
    // Which subscription pays is the person's decision, never a default.
    return { status: 'needs_subscription', subscriptions, message: `${session.username} has ${subscriptions.length} Azure subscriptions. Which one should ${params.project.name} run in (and be billed to)?` };
  };
  const planFor = async (session: AzureSignInSession, subscription: AzureSubscription) => {
    const plan = await planAzureSetup(session, { subscription, project: params.project.name, location, environments, ...(repository ? { repository } : {}),
      ...(repository && members.some(env => env.hosting.managementState === 'project') ? { projectState: true } : {}),
      ...(members.some(monitorsEnvironment) ? { monitoringResourceProviders: true } : {}),
      ...(members.some(env => Object.values(env.storage ?? {}).some(storage => storage.automatedBackups)) ? { bucketBackupReader: true } : {}) });

    if (plan.changes.some(c => c.state === 'create' && (c.id === 'key-vault' || c.id === 'state-resource-group'))
      && members.some(({ hosting }) => hosting.allowedRegions && !hosting.allowedRegions.includes(plan.location))) {
      throw new Error(`The existing Azure setup is in ${plan.location}, outside hosting.allowedRegions. No new vault or project state was created.`);
    }
    return plan;
  };

  let finished: AzureConnectResult | undefined;
  let early: AzureConnectResult | undefined;
  const signedIn = await signInToAzure({
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}), ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    context: { project: params.project.name, ...(repository ? { repository } : {}), purpose: `set up Hypervibe on your Azure subscription for ${params.project.name}` },
    // One sign-in, one click: with a single subscription the person approves the exact changes right after signing in.
    review: async (session) => {
      const subscription = await choose(session);
      if ('status' in subscription) { early = subscription; return undefined; }
      const plan = await planFor(session, subscription);
      const pending = plan.changes.filter((change) => change.state !== 'ok');
      const display = accessDisplay(params.project, session, plan, pending, appRegion);
      const reviewId = browserAccessPreview('azure', display);
      return {
        titleHtml: `Set up Hypervibe for ${escapeHtml(display.project)}`,
        leadHtml: `Hypervibe creates its own limited access in your Azure subscription <span title="Subscription ${escapeHtml(display.subscriptionId)}">${escapeHtml(display.subscriptionName)}</span> and stops using this sign-in. Setup costs nothing. `
          + `<span>${escapeHtml(display.note)}</span>`,
        items: [
          ...(plan.orgPolicyPreflight?.findings ?? []).map((f) => escapeHtml(`Pre-flight warning (${f.policy}): ${f.summary} ${f.remediation}`)),
          ...display.changes.map((change) => escapeHtml(change.change)),
        ],
        approveLabel: `Approve and set up (${pending.length} change${pending.length === 1 ? '' : 's'})`,
        apply: async () => {
          try {
            finished = await runReviewedAccess('browser', reviewId, () => finishSetup(params.project, session, plan));
          } catch (error) {
            const message = redactExactValues(error instanceof Error ? error.message : 'Azure setup failed.', [session.accessToken, session.refreshToken].filter(Boolean));
            finished = { status: 'failed', message };
          }
          return { ok: finished.status === 'connected', message: finished.message };
        },
      };
    },
  });
  if (signedIn.status !== 'signed_in') return signedIn;
  if (finished) return finished;
  if (signedIn.applied && !signedIn.applied.ok) {
    return { status: 'failed', message: redactExactValues(signedIn.applied.message, [signedIn.session.accessToken, signedIn.session.refreshToken].filter(Boolean)) };
  }
  const subscription = early ?? await choose(signedIn.session);
  if ('status' in subscription) return subscription;
  const plan = await planFor(signedIn.session, subscription);
  const display = accessDisplay(params.project, signedIn.session, plan, plan.changes, appRegion);
  // Exclude advisory pre-flight state from the approval fingerprint so transient API/order shifts never block confirmation.
  const { orgPolicyPreflight: _preflight, ...approvalPlan } = plan;
  const approval = reviewChatSetup(params.project, 'azure', approvalPlan, display, params.approved && params.subscriptionId === subscription.subscriptionId ? params.setupPreviewId : undefined);
  if (approval.approved) return runReviewedAccess('chat', approval.setupPreviewId, () => finishSetup(params.project, signedIn.session, plan));
  return {
    status: 'needs_approval', setupPreviewId: approval.setupPreviewId, subscriptionId: display.subscriptionId, subscriptionName: display.subscriptionName, location: display.region, signedInAs: display.signedInAs,
    cloudTarget: { provider: 'azure', subscriptionId: display.subscriptionId, tenantId: plan.tenantId },
    changes: display.changes,
    ...(plan.orgPolicyPreflight ? { orgPolicyPreflight: plan.orgPolicyPreflight } : {}),
    message: (params.approved ? 'Please review the current setup before approving it. ' : '') + `Signed in to Azure as ${display.signedInAs}. ${display.note} Approve these ${plan.changes.filter((change) => change.state !== 'ok').length} changes in ${display.subscriptionName} to set up Hypervibe's access (they cost nothing).`,
  };
}

async function finishSetup(project: Project, session: AzureSignInSession, plan: AzureSetupPlan): Promise<AzureConnectResult> {
  const scope = (plan.stateOperator ? plan.repository : undefined) ?? parseGitHubRepoFromRemote(project.gitRemoteUrl ?? undefined) ?? project.name;
  // Reuse this computer's secret for the same deploy identity while it is valid for another month.
  const secretStore = getSecretStore();
  const connections = new ConnectionRepository().findAllByProvider('azure').flatMap(connection => {
    try { return [{ scope: connection.scope, credentials: AzureEngineCredentialsSchema.parse(secretStore.decryptObject(connection.credentialsEncrypted)) }]; }
    catch { return []; }
  });
  const recorded = connections.find(c => c.scope?.toLowerCase() === scope.toLowerCase() && c.credentials.tenantId === plan.tenantId &&
    c.credentials.subscriptionId === plan.subscriptionId && c.credentials.resourceGroup === plan.resourceGroup)?.credentials;
  const reusableUntil = Date.now() + 30 * 24 * 3600_000;
  const expected = plan.operatorEnrollment ?? plan.workloadIdentity;
  const matchesIdentity = expected && recorded?.clientId === expected.clientId && recorded.deployPrincipalId === expected.principalId;
  const candidate = plan.stateOperator ? (matchesIdentity ? recorded : undefined) : recorded ?? connections.find(c =>
    c.credentials.tenantId === plan.tenantId && c.credentials.subscriptionId === plan.subscriptionId && c.credentials.resourceGroup === plan.resourceGroup)?.credentials;
  let stored;
  if (candidate && Date.parse(candidate.clientSecretExpiresAt) > reusableUntil) {
    const status = await inspectAzureCredential(candidate);
    if (status === 'unknown') return { status: 'failed', message: 'Azure could not verify this computer’s existing deployment credential. Check the connection and retry.' };
    if (status === 'verified') stored = candidate;
  }
  const applied = await applyAzureSetup(session, plan, { createSecret: !stored, ...(plan.stateOperator && recorded?.projectStateAccess && { storedOperator: recorded.projectStateAccess }) });
  let persisted = false;
  try {
    const secret = applied.secret ? { clientSecret: applied.secret.value, clientSecretExpiresAt: applied.secret.expiresAt }
      : stored && stored.clientId === applied.clientId && (!plan.stateOperator || stored.deployPrincipalId === applied.servicePrincipalId) ? { clientSecret: stored.clientSecret, clientSecretExpiresAt: stored.clientSecretExpiresAt } : undefined;
    if (!secret) return { status: 'failed', message: 'Hypervibe could not create or find its Azure client secret. Run setup again.' };
    const operator = applied.projectStateAccess ?? (recorded?.clientId === applied.clientId && recorded.deployPrincipalId === applied.servicePrincipalId ? recorded.projectStateAccess : undefined);
    const credentials = {
      ...(plan.monitoringResourceProviders || stored?.monitoringResourceProviders ? { monitoringResourceProviders: true } : {}),
      ...(operator && { projectStateAccess: operator }), tenantId: plan.tenantId, subscriptionId: plan.subscriptionId, clientId: applied.clientId,
      deployPrincipalId: applied.servicePrincipalId, ...secret, resourceGroup: plan.resourceGroup, location: plan.location,
    };
    if (plan.stateOperator && (!applied.projectStateAccess || !(await verifyAzureDeployAccess(credentials)).ok)) {
      return { status: 'failed', message: 'Azure could not verify both identities. Review the project connection and retry.' };
    }
    const saved = await saveConnection('azure', credentials, scope, { credentialsSource: 'azure-setup' });
    if (!saved.success) return { status: 'failed', message: 'Azure access was created, but Hypervibe could not save it on this computer. Run setup again; it reuses what exists.' };
    persisted = true;
  } finally {
    if (!persisted) await applied.cleanup?.();
  }
  const verified = await verifyConnection('azure', scope);
  if (verified.kind !== 'verified') return { status: 'failed', message: 'Azure access was created and saved, but the deploy identity could not be used yet. Run setup again in a few minutes.' };
  return { status: 'connected', subscriptionId: plan.subscriptionId, location: plan.location, resourceGroup: plan.resourceGroup,
    message: `Hypervibe can now deploy ${project.name} to Azure (${plan.subscriptionName}, ${plan.location}). The sign-in is no longer used.` };
}

/** Azure's guided connection as one engine step; `input.azureSubscriptionId` chooses and `input.azureApproved` approves. */
export async function connectAzureStep(params: { project: Project; spec?: ProjectSpec; input: Record<string, unknown> }): Promise<EngineConnectStep> {
  const subscriptionId = typeof params.input.azureSubscriptionId === 'string' ? params.input.azureSubscriptionId : undefined;
  const approved = params.input.azureApproved === true;
  if (approved && !subscriptionId) return { status: 'invalid', result: {}, message: 'azureApproved needs the azureSubscriptionId from the preview.' };
  const setupPreviewId = typeof params.input.setupPreviewId === 'string' ? params.input.setupPreviewId : undefined;
  const result = await connectAzure({ project: params.project, ...(setupPreviewId && { setupPreviewId }), ...(params.spec ? { spec: params.spec } : {}),
    ...(subscriptionId ? { subscriptionId } : {}), ...(approved ? { approved: true } : {}) });
  if (result.status === 'needs_subscription') {
    return { status: 'needs_choice', result,
      hint: 'Ask the user which subscription to use (it is billed for the app); list each by name. Then call again with azureSubscriptionId set to their choice.',
      ask: 'Ask the user which Azure subscription the app should run in and be billed to.' };
  }
  if (result.status === 'needs_approval') {
    return { status: 'needs_approval', result,
      hint: 'Show the user the subscription, region and each change in one short list, then ask them to approve. On approval call again with azureApproved=true and the azureSubscriptionId and setupPreviewId from this preview.',
      ask: `Ask the user to approve setting up Hypervibe in Azure subscription ${result.subscriptionName}.` };
  }
  if (result.status === 'waiting') {
    return { status: 'waiting', result, hint: 'Share the Azure sign-in link in chat so the user can sign in and review the setup. Call action="connect" again after they finish.',
      ask: `Share the Azure sign-in link for ${params.project.name} so the user can sign in and approve the setup, then continue.` };
  }
  return result.status === 'connected' ? { status: 'connected', result, next: ['hv_spec'] } : { status: 'failed', result, message: result.message };
}
