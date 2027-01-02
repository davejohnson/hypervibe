import { localReviewProfile } from './browser-approved-run.js';
import { currentLocalReviewOrigin, ensureLocalReviewOrigin, localReviewUrl } from './local-review-service.js';
import { LocalReviewCatalog } from '../adapters/storage/local-review-catalog.js';
import type { CommandEnvelope } from './results.js';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

/** Only resolve identifiers returned by commands that own these saved records. */
function reviewId(command: string, data: Fields) {
  if (command === 'hv_apply' || command === 'hv_deploy') return data.applyRunId ?? fields(data.applyConflict)?.runId ?? data.planId;
  if (command === 'hv_runs') return data.planId ?? fields(data.run)?.id;
  if (command === 'hv_connections') return data.planId;
  if (command === 'hv_launch' || command === 'hv_migrate') return data.resultRunId ?? data.planId ?? fields(data.grants)?.planId;
  if (command === 'hv_plan') return data.planId;
}

/**
 * What the agent is told once a saved plan can be approved. A person may approve
 * where they are reading: in chat, by saying yes to the plan the agent showed
 * them, or on the review page. Both lead to the same saved plan and the same
 * checks. Google Cloud setup, access checks and a test MX using an externally
 * managed route require the saved review page.
 */
export function approvalGuidance(command: string, id: string, data: Fields, input: Fields, approval: { digest: string; approvedAt?: string }, options: { bootstrapConnection?: boolean; browserOnly?: boolean } = {}):
  { hint: string; agentInstruction: { action: 'continue'; message: string } } | undefined {
  let browser: string;
  let chat: string | undefined;
  const confirmActions = Array.isArray(data.confirmActions) ? data.confirmActions.filter((entry): entry is string => typeof entry === 'string') : [];
  const exactly = confirmActions.length ? ' and confirmActions exactly ' + JSON.stringify(confirmActions) : '';
  if (id.startsWith('setup-') || id.startsWith('probe-')) {
    if ((command === 'hv_launch' || command === 'hv_migrate') && typeof data.accessId === 'string') {
      if (data.accessId === 'gcp-setup' && !options.bootstrapConnection) return undefined;
      browser = 'Continue ' + command + ' with browserAccess=' + data.accessId + ' and gcpSetupPlanId ' + id + ', omitting approveAccess.';
    } else if (command === 'hv_plan' && input.scope === 'dns-zone') {
      browser = 'Use hv_apply with the same project and env, planId ' + id + ' and useBrowserApproval=true.';
    } else if (command === 'hv_connections') {
      if (input.action === 'bootstrap' && !options.bootstrapConnection) return undefined;
      browser = 'Continue the same hv_connections call with gcpSetupPlanId ' + id + ', omitting confirm and recoverProjectState.';
      if (input.frontendAccess === 'armorPreview') {
        if (typeof data.expiresAt !== 'string' || input.gcpSetupPlanId) return undefined;
        browser += ' Include cloudArmorExpiresAt=' + JSON.stringify(data.expiresAt) + ' from this saved review.';
      }
      if (input.action === 'prepare' && input.provider === 'cloudrun' && !input.frontendAccess && !input.recaptchaAccess && !input.iapAccess) browser += ' Use adminAuth="default" to use the existing Google login.';
    } else {
      browser = 'Resume the original setup or access-check command with gcpSetupPlanId ' + id + ' and its original scope.';
    }
  } else if (command === 'hv_launch' || command === 'hv_migrate') {
    browser = 'Continue ' + command + ' with planId ' + id + ', omitting confirmActions.';
    chat = 'Continue ' + command + ' with planId ' + id + exactly + '.';
  } else {
    browser = 'Call hv_apply with planId ' + id + ' and useBrowserApproval=true.';
    chat = 'Call hv_apply with planId ' + id + exactly + '.';
  }
  const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
  if (approval.approvedAt) return { hint: browser, agentInstruction: { action: 'continue', message: 'The browser approval is recorded. ' + browser } };
  const wait = 'Call hv_review_wait with the returned waitForApproval fields and follow its instruction. Stop if the user declines. ';
  if (!chat || options.browserOnly) {
    return { hint: 'After browser approval, ' + lower(browser),
      agentInstruction: { action: 'continue', message: 'Share the review link so the user can approve this plan in their browser. Name the cloud target (Google project, AWS account, or Azure subscription) and signed-in cloud account from the result. '
        + wait + 'When approved, ' + lower(browser) } };
  }
  const isPaidOneTimeQuery = command === 'hv_plan' && input.scope === 'spend';
  const targetAccountPrompt = 'Name the cloud target (Google project, AWS account, or Azure subscription) and signed-in cloud account from the result. ';
  const summaryPrompt = command === 'hv_plan' && input.scope === 'database-import'
    ? 'Confirm the trusted backup, destination database and project. ' + targetAccountPrompt + 'Explain that the backup can run SQL as the app owner. '
    : isPaidOneTimeQuery
    ? 'Show the user this plan in chat. ' + targetAccountPrompt + 'Explain what it reads, its maximum query cost, and what needs their OK. '
    : 'Show the user this plan in chat. ' + targetAccountPrompt + 'Explain what it adds, changes and deletes, any meaningful monthly spend (compute, databases, caches, load balancers — skip asking separately about pennies or sub-dollar plumbing like secret versions, KMS keys, state storage, or build cents), and what needs their OK. ';
  return {
    hint: 'The user can approve in chat or on the review page. After chat approval, ' + lower(chat) + ' After browser approval, ' + lower(browser),
    agentInstruction: { action: 'continue', message: summaryPrompt
      + (data.accessChanges ? 'Explain the planned access changes and any changes in declared secret recipients before asking for approval. ' : '')
      + 'Also share the review link, which shows the same plan. They can approve in either place. '
      + 'Skip the wait if the user already approved this exact plan in chat. Only while undecided, call hv_review_wait with waitForApproval. '
      + 'Stop waiting on a chat decision. Stop work if they decline. If they say yes in chat, ' + lower(chat)
      + ' If they approve on the review page instead, ' + lower(browser) },
  };
}

export async function withCommandReview(command: string, input: Fields, result: CommandEnvelope): Promise<CommandEnvelope> {
  const data = fields(result.ok ? result.data : result.error?.details);
  if (!data) return result;
  const id = reviewId(command, data);
  if (typeof id !== 'string') return result;
  try {
    const profile = localReviewProfile();
    if (!profile) return result;
    const externalServer = process.env.VITEST || process.env.CI;
    const running = externalServer ? await currentLocalReviewOrigin() : undefined;
    if (externalServer && !running) return result;
    const catalog = new LocalReviewCatalog(profile);
    let artifact = catalog.get(id);
    const fallback = command === 'hv_apply' && result.ok ? input.planId : command === 'hv_deploy' ? data.planId : undefined;
    if (!artifact && typeof fallback === 'string' && fallback !== id) artifact = catalog.get(fallback);
    if (id.startsWith('probe-') && command === 'hv_connections' && input.gcpSetupPlanId === id) {
      artifact = catalog.get(id + '-result') ?? artifact;
    }
    if (!artifact) return result;
    let origin: string;
    try {
      origin = running ?? await ensureLocalReviewOrigin();
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Local review server unavailable.';
      const reviewError = `Could not open the local review page (${detail}). Run "hypervibe reviews serve" to inspect it.`;
      const warnings = [...(result.warnings ?? []), reviewError];
      const withError = { ...data, reviewError };
      return result.ok
        ? { ...result, data: withError, warnings }
        : { ...result, error: { ...result.error!, details: withError }, warnings };
    }
    const reviewUrl = localReviewUrl(origin, artifact.id);
    const shown = { ...data, reviewUrl, reviewStatus: artifact.status,
      ...(!data.cloudTarget && artifact.report?.cloudTarget && { cloudTarget: artifact.report.cloudTarget }),
      ...(command === 'hv_runs' && artifact.kind === 'plan' && artifact.approval && artifact.report && {
        confirmActions: artifact.report.actions.filter(action => action.requiresConfirm).map(action => action.id),
      }) };
    if (!result.ok) return { ...result, error: { ...result.error!, details: shown } };
    const response = { ...result, data: shown };
    if (!artifact.approval || data.status === 'pending' || command === 'hv_apply' || command === 'hv_deploy') return response;

    const guidance = approvalGuidance(command, id, shown, input, artifact.approval, {
      bootstrapConnection: Boolean(artifact.report?.bootstrapConnection || artifact.report?.setupPurpose === 'google-project-rename'),
    });
    if (!guidance) return response;
    const waitForApproval = { planId: artifact.id, reviewDigest: artifact.approval.digest,
      waitUntil: new Date(Date.now() + 5 * 60_000).toISOString() };
    return { ...response, ...guidance, ...(!artifact.approval.approvedAt && { data: { ...shown, waitForApproval }, next: ['hv_review_wait'] }) };
  } catch {
    // A local viewer failure cannot invalidate the saved plan or hide its original command result.
    return result;
  }
}
