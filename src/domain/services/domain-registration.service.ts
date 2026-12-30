import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import {
  cloudflareTokenKind,
  isDefiniteRegistrarRejection,
  isPluginInactiveError,
  missingCloudflarePluginMessage,
} from '../plan/cloudflare-plugin.contract.js';
import {
  hasActiveCloudflareIntegration,
  resolveCloudflareRegistrarTransportThroughRegistry,
  type CloudflareRegistrarDomainCandidate as RegistrarDomainCandidate,
  type CloudflareRegistrarResolution,
  type CloudflareRegistrarWorkflowStatus as RegistrarWorkflowStatus,
} from '../registry/cloudflare-integration.registry.js';
import { cloudflareScopeHintsForDomain } from './domain-scope.js';
import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import type { EnvironmentSpec } from '../spec/spec.schema.js';
import type { PlanAction } from '../plan/plan.types.js';
import type { ActionResult } from '../plan/converge.executor.js';
import { cloudflareTokenForm, formatConnectionGuidance } from './connection-guidance.js';

const OPERATION = 'cloudflareRegistrarRegistration';
const timestamp = z.iso.datetime({ offset: true });

interface DomainRegistrationBinding {
  attemptId?: string;
  provider?: string;
  accountId?: string;
  state?: string;
  completed?: boolean;
  workflowCreatedAt?: string;
  previousWorkflowCreatedAt?: string;
}

// Compare provider times without losing distinctions below millisecond precision.
function workflowTimestamp(value: unknown): string | undefined {
  const parsed = timestamp.safeParse(value);
  if (!parsed.success) return undefined;
  const time = Date.parse(parsed.data);
  if (!Number.isFinite(time)) return undefined;
  const second = new Date(time).toISOString().slice(0, 19);
  const fraction = parsed.data.match(/\.(\d+)/)?.[1]?.replace(/0+$/, '');
  return `${second}${fraction ? '.' + fraction : ''}Z`;
}

function laterWorkflowTime(current: string, previous: string): boolean {
  // The normalized UTC seconds and fractional digits sort in time order.
  return current.slice(0, -1) > previous.slice(0, -1);
}

function normalizeDomain(domain: string): string {
  return domain.trim().replace(/\.$/, '').toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function summarizeRegistrarDomain(domain: RegistrarDomainCandidate) {
  return {
    name: normalizeDomain(domain.name),
    registrable: domain.registrable,
    tier: domain.tier ?? null,
    reason: null,
    pricing: domain.pricing
      ? {
        currency: domain.pricing.currency,
        registrationCost: domain.pricing.registration_cost,
        renewalCost: domain.pricing.renewal_cost,
      }
      : null,
  };
}

function exactCandidate(checked: RegistrarDomainCandidate[], domain: string): RegistrarDomainCandidate | undefined {
  const matches = checked.filter(entry => typeof entry.name === 'string' && normalizeDomain(entry.name) === domain);
  return matches.length === 1 ? matches[0] : undefined;
}

function hasStandardQuote(candidate: RegistrarDomainCandidate): boolean {
  const price = candidate.pricing;
  return candidate.tier === 'standard' && !!price && /^[A-Z]{3}$/.test(price.currency)
    && /^\d+(?:\.\d+)?$/.test(price.registration_cost) && /^\d+(?:\.\d+)?$/.test(price.renewal_cost);
}

function registrationOptions(environmentSpec: EnvironmentSpec): Record<string, unknown> {
  const spec = environmentSpec.domainRegistration;
  return {
    years: spec?.years ?? 1,
    autoRenew: spec?.autoRenew ?? false,
    privacyMode: spec?.privacyMode ?? 'redaction',
  };
}

function safeState(value: unknown): string {
  return typeof value === 'string' && ['submitted', 'pending', 'in_progress', 'action_required', 'blocked', 'succeeded', 'failed'].includes(value)
    ? value : 'unknown';
}

function registrationBinding(environment: Environment | null, domain: string): DomainRegistrationBinding | null {
  const registrations = asRecord(environment?.platformBindings?.domainRegistrations);
  const binding = asRecord(registrations?.[domain]);
  if (registrations && Object.hasOwn(registrations, domain) && !binding) return { state: 'unknown' };
  if (!binding) return null;
  const state = safeState(binding.state);
  const attemptId = typeof binding.attemptId === 'string' && /^[a-f0-9-]{36}$/.test(binding.attemptId) ? binding.attemptId : undefined;
  const failureConfirmed = state === 'failed' && binding.failureConfirmed === true && !!attemptId;
  return {
    attemptId, provider: 'cloudflare', accountId: typeof binding.accountId === 'string' ? binding.accountId : undefined,
    state, completed: binding.completed === true && (state === 'succeeded' || failureConfirmed),
    workflowCreatedAt: workflowTimestamp(binding.workflowCreatedAt),
    previousWorkflowCreatedAt: workflowTimestamp(binding.previousWorkflowCreatedAt),
  };
}

export interface CloudflareRegistrarCredentialRequirement {
  reason: string;
  requiredCredentialKeys: Array<'apiToken' | 'accountId' | 'registrarApiToken'>;
}

/**
 * Return the value-free credential roles needed to replace a Cloudflare
 * connection without dropping the already-working DNS identity. Connection
 * adds replace the complete credential object, so a Registrar-only map is not
 * executable even though registrarApiToken is the newly missing role.
 */
export function cloudflareRegistrarCredentialRequirement(
  domain: string
): CloudflareRegistrarCredentialRequirement | null {
  const connection = new ConnectionRepository().findBestVerifiedMatchFromHints(
    'cloudflare',
    cloudflareScopeHintsForDomain(domain)
  );
  if (!connection) return null;

  const credentials = getSecretStore().decryptObject<{
    apiToken?: string;
    apiTokenKind?: 'user' | 'account' | 'unknown';
    accountId?: string;
    registrarApiToken?: string;
  }>(connection.credentialsEncrypted);
  const apiTokenIsAccountOwned = Boolean(credentials.apiToken) && (
    cloudflareTokenKind(credentials.apiToken!) === 'account'
    || credentials.apiTokenKind === 'account'
  );
  const requiredCredentialKeys: CloudflareRegistrarCredentialRequirement['requiredCredentialKeys'] = [
    'apiToken',
    ...(apiTokenIsAccountOwned && credentials.accountId?.trim() ? ['accountId' as const] : []),
    'registrarApiToken',
  ];
  const registrarToken = credentials.registrarApiToken?.trim();
  const form = cloudflareTokenForm('user', { scope: domain, accountId: credentials.accountId });
  const setup = `${form}. Narrow it to the target account/zone and add Registrar write permissions before creating it. Then either use it as apiToken/CLOUDFLARE_API_TOKEN for a single-token setup, or keep the Account API Token as apiToken and store the User API Token as registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN.`;
  if (registrarToken) {
    if (cloudflareTokenKind(registrarToken) === 'account') {
      return {
        reason: `Cloudflare domain registration for ${domain} requires a Cloudflare User API Token (usually cfut_), but the stored registrarApiToken is an Account API Token (usually cfat_). ${setup}`,
        requiredCredentialKeys,
      };
    }
    return null;
  }

  if (apiTokenIsAccountOwned) {
    return {
      reason: `Cloudflare domain registration for ${domain} cannot use the stored apiToken because it is an Account API Token (usually cfat_). Account API Tokens are correct for durable DNS/custom-domain/email automation, but Cloudflare Registrar requires a User API Token (usually cfut_). ${setup}`,
      requiredCredentialKeys,
    };
  }

  return null;
}

export function cloudflareRegistrarCredentialProblem(domain: string): string | null {
  return cloudflareRegistrarCredentialRequirement(domain)?.reason ?? null;
}

type WorkflowOutcome = Pick<RegistrarWorkflowStatus, 'state' | 'completed'>;

function workflowOutcome(workflow: RegistrarWorkflowStatus): WorkflowOutcome {
  const state = safeState(workflow.state);
  const terminal = state === 'succeeded' || state === 'failed';
  if (workflow.completed !== terminal || state === 'submitted' || state === 'unknown') {
    return { state: 'unknown', completed: false };
  }
  return { state, completed: terminal };
}

function workflowActionResult(domain: string, workflow: WorkflowOutcome, action: 'started' | 'polled'): ActionResult {
  const state = safeState(workflow.state);
  const data = { workflow: { state, completed: workflow.completed === true } };
  if (state === 'succeeded' && workflow.completed === true) {
    return { success: true, message: `Cloudflare registration for ${domain} succeeded`, data };
  }
  if (state === 'failed') {
    return {
      success: false,
      message: `Cloudflare registration for ${domain} failed`,
      error: `Registration workflow reached terminal state ${state}.`,
      data,
    };
  }
  if (state === 'action_required') {
    return {
      success: false,
      status: 'blocked',
      message: `Cloudflare registration for ${domain} requires user action`,
      error: 'Cloudflare paused the registration workflow and requires user action before Hypervibe can continue.',
      data,
    };
  }

  const verb = action === 'started' ? 'started and is' : 'is';
  const extra = state === 'blocked'
    ? 'Cloudflare says progress is blocked by a third party such as the registry; re-run hv_plan/hv_apply later to poll it.'
    : 'Re-run hv_plan/hv_apply later to poll it.';
  return {
    success: false,
    status: 'pending',
    message: `Cloudflare registration for ${domain} ${verb} ${state}. ${extra}`,
    data,
  };
}

function registrationAction(params: {
  domain: string;
  accountId: string;
  type: 'create' | 'update';
  reason: string;
  candidate?: RegistrarDomainCandidate;
  binding?: DomainRegistrationBinding;
  environmentSpec: EnvironmentSpec;
}): PlanAction {
  return {
    id: `domain:${params.domain}:register`,
    type: params.type,
    resource: { kind: 'domain', name: params.domain, provider: 'cloudflare' },
    verified: true,
    reason: params.reason,
    ...(params.type === 'create' ? { billable: true, requiresConfirm: true } : {}),
    metadata: {
      operation: OPERATION,
      accountId: params.accountId,
      registration: registrationOptions(params.environmentSpec),
      ...(params.type === 'create' && params.binding ? { previousAttempt: params.binding.attemptId ?? 'legacy-failed' } : {}),
      ...(params.candidate ? { candidate: summarizeRegistrarDomain(params.candidate) } : {}),
      ...(params.binding ? { workflow: params.binding } : {}),
    },
  };
}

export function isCloudflareDomainRegistrationAction(action: PlanAction): boolean {
  return action.metadata?.operation === OPERATION;
}

export function addDomainRegistrationDependency(actions: PlanAction[], registrationActionId: string): PlanAction[] {
  return actions.map((action) => {
    if (action.id === registrationActionId || action.type === 'noop') {
      return action;
    }
    if (!['project', 'environment', 'service', 'domain'].includes(action.resource.kind)) {
      return action;
    }
    const dependsOn = Array.from(new Set([...(action.dependsOn ?? []), registrationActionId]));
    return { ...action, dependsOn };
  });
}

/**
 * Produce a host-owned, credential-free message for any registrar transport
 * resolution failure so raw plugin errors or secrets never enter plans or receipts.
 */
function safeRegistrarResolutionError(
  resolved: Exclude<CloudflareRegistrarResolution, { transport: unknown }> | null,
  domain: string
): { error: string; pluginMissing?: true } {
  if (resolved?.pluginMissing) {
    return { error: missingCloudflarePluginMessage('Cloudflare domain registration'), pluginMissing: true };
  }
  if (resolved?.connectionMissing) {
    return { error: `No Cloudflare connection found. ${formatConnectionGuidance('cloudflare', { scope: domain })}` };
  }
  if (resolved?.unreadable) {
    return { error: `Saved Cloudflare connection for ${domain} could not be decrypted. Reconnect it before continuing.` };
  }
  return { error: `The Cloudflare registrar integration for ${domain} could not be initialized. Check the verified Cloudflare connection and retry.` };
}

async function resolveSafeRegistrarTransport(domain: string) {
  try {
    const resolved = await resolveCloudflareRegistrarTransportThroughRegistry(domain);
    if ('error' in resolved) {
      return safeRegistrarResolutionError(resolved, domain);
    }
    return resolved;
  } catch (error) {
    if (isPluginInactiveError(error)) {
      return { error: missingCloudflarePluginMessage('Cloudflare domain registration'), pluginMissing: true as const };
    }
    return safeRegistrarResolutionError(null, domain);
  }
}

export async function planCloudflareDomainRegistration(params: {
  environmentSpec: EnvironmentSpec;
  environment: Environment | null;
}): Promise<{ action?: PlanAction; warnings: string[] }> {
  const { environmentSpec, environment } = params;
  const warnings: string[] = [];
  const registrationSpec = environmentSpec.domainRegistration;
  if (!registrationSpec?.register || !environmentSpec.domain) {
    return { warnings };
  }

  const domain = normalizeDomain(environmentSpec.domain);
  const resolved = await resolveSafeRegistrarTransport(domain);
  if ('error' in resolved) {
    warnings.push(resolved.pluginMissing ? resolved.error : `Cannot plan Cloudflare Registrar for ${domain}: ${resolved.error}`);
    return { warnings };
  }
  const { transport } = resolved;

  let accountId: string;
  try {
    const rawAccountId = await transport.resolveAccountId(registrationSpec.accountId);
    if (typeof rawAccountId !== 'string' || !rawAccountId.trim()) {
      throw new Error('Registrar returned an invalid account identifier.');
    }
    accountId = rawAccountId.trim();
  } catch {
    warnings.push(`Cannot resolve the Cloudflare registrar account for ${domain}. Check the verified registrar connection.`);
    return { warnings };
  }
  const requestedAccountId = registrationSpec.accountId?.trim();
  if (requestedAccountId && accountId !== requestedAccountId) {
    warnings.push(`Cloudflare registrar resolved account ${accountId}, which does not match the declared accountId ${requestedAccountId} for ${domain}. Check the Cloudflare connection before continuing.`);
    return { warnings };
  }

  const binding = registrationBinding(environment, domain);
  if (binding && binding.accountId !== accountId) {
    return { warnings: [`The registration for ${domain} belongs to a different or unknown Cloudflare account. Check the registrar connection before continuing.`] };
  }
  if (binding?.completed && binding.state === 'succeeded') {
    return { warnings };
  }
  if (binding && !(binding.state === 'failed' && binding.completed === true)) {
    return {
      action: registrationAction({
        domain,
        accountId: binding.accountId ?? accountId,
        type: 'update',
        reason: `Cloudflare registration workflow for ${domain} is ${binding.state}; apply will poll it before continuing.`,
        binding,
        environmentSpec,
      }),
      warnings,
    };
  }

  let candidate: RegistrarDomainCandidate | undefined;
  try {
    const checked = await transport.checkDomains(accountId, [domain]);
    if (!Array.isArray(checked)) {
      throw new Error('Registrar availability response was not an array.');
    }
    candidate = exactCandidate(checked, domain);
  } catch {
    warnings.push(`Cloudflare could not confirm availability for ${domain}. Check the verified registrar connection and try again.`);
    return { warnings };
  }

  if (!candidate) {
    warnings.push(`Cloudflare did not return an availability result for ${domain}; domain registration cannot be planned.`);
    return { warnings };
  }
  if (candidate.registrable !== true) {
    warnings.push(`Cloudflare reports ${domain} is not registrable through the Registrar API.`);
    return { warnings };
  }
  if (candidate.tier === 'premium') {
    warnings.push(`Cloudflare reports ${domain} is premium priced; Registrar API registration is not supported for premium domains.`);
    return { warnings };
  }

  if (!hasStandardQuote(candidate)) {
    return { warnings: [`Cloudflare did not return complete standard registration and renewal prices for ${domain}. Check again before purchasing.`] };
  }
  const price = candidate.pricing!;
  const years = registrationSpec.years ?? 1;
  const renewal = registrationSpec.autoRenew ? 'on' : 'off';
  // Cloudflare quotes the first year and each further year separately.
  const terms = `${years} ${years === 1 ? 'year' : 'years'}, ${price.currency} ${price.registration_cost} for year one and ${price.currency} ${price.renewal_cost} per additional year or annual renewal`;
  return {
    action: registrationAction({
      domain,
      accountId,
      type: 'create',
      reason: `Register ${domain} on Cloudflare account ${accountId} for ${terms}, auto-renew ${renewal}, privacy ${registrationSpec.privacyMode ?? 'redaction'}. Successful purchases are non-refundable.`,
      candidate,
      binding: binding ?? undefined,
      environmentSpec,
    }),
    warnings,
  };
}

export async function applyCloudflareDomainRegistration(params: {
  project: Project;
  envName: string;
  environmentSpec: EnvironmentSpec;
  action: PlanAction;
}): Promise<ActionResult> {
  const { project, envName, environmentSpec, action } = params;
  const domain = normalizeDomain(action.resource.name);
  const registrationSpec = environmentSpec.domainRegistration;
  if (!registrationSpec?.register) {
    return { success: true, message: `No registration requested for ${domain}` };
  }

  const resolved = await resolveSafeRegistrarTransport(domain);
  if ('error' in resolved) {
    return {
      success: false,
      ...(resolved.pluginMissing ? { status: 'blocked' as const } : {}),
      message: resolved.pluginMissing ? 'Cloudflare plugin required' : 'Cloudflare adapter unavailable',
      error: resolved.error,
    };
  }
  const { transport } = resolved;

  let accountId: string;
  try {
    const rawAccountId = await transport.resolveAccountId(registrationSpec.accountId);
    if (typeof rawAccountId !== 'string' || !rawAccountId.trim()) {
      throw new Error('Registrar returned an invalid account identifier.');
    }
    accountId = rawAccountId.trim();
  } catch {
    return {
      success: false,
      message: 'Cloudflare account could not be resolved',
      error: 'The registrar could not confirm the requested information. Check the connection and retry the status read.',
    };
  }
  const requestedAccountId = registrationSpec.accountId?.trim();
  if (requestedAccountId && accountId !== requestedAccountId) {
    return {
      success: false,
      status: 'blocked',
      message: `Cloudflare registration action for ${domain} resolved the wrong account`,
      error: `The spec requires Cloudflare account ${requestedAccountId}, but the registrar connection resolved ${accountId}. Check the connection and re-run hv_plan.`,
    };
  }

  const envRepo = new EnvironmentRepository();
  const environment = envRepo.findByProjectAndName(project.id, envName);
  const binding = registrationBinding(environment, domain);
  const plannedAccountId = typeof action.metadata?.accountId === 'string'
    ? action.metadata.accountId
    : undefined;
  if (!plannedAccountId || plannedAccountId !== accountId || (binding && binding.accountId !== accountId)) {
    return {
      success: false,
      status: 'blocked',
      message: `Cloudflare registration action for ${domain} has stale account authority`,
      error: `The reviewed account is ${plannedAccountId ?? 'missing'}, but the current registration target is ${accountId}. Re-run hv_plan.`,
    };
  }

  if (binding?.completed && binding.state === 'succeeded') {
    return { success: true, message: `The registration for ${domain} already completed.` };
  }
  if (binding && !(binding.state === 'failed' && binding.completed === true)) {
    try {
      const workflow = await transport.getRegistrationStatus(accountId, domain);
      if (!workflow || typeof workflow !== 'object') {
        throw new Error('Registrar returned an invalid workflow status.');
      }
      const outcome = workflowOutcome(workflow);
      const createdAt = workflowTimestamp(workflow.created_at);
      // The status URL is shared by every attempt for the same account/domain.
      // Only a timestamp from the purchase response can identify its workflow.
      const matches = createdAt && createdAt === binding.workflowCreatedAt
        && (!binding.previousWorkflowCreatedAt || laterWorkflowTime(createdAt, binding.previousWorkflowCreatedAt));
      if (!matches) {
        const active = outcome.state === 'succeeded' && (await transport.hasActiveRegistration(accountId, domain)) === true;
        if (!active) return { success: false, status: 'pending',
          message: `Cloudflare has not confirmed the outcome of this purchase for ${domain}. The status could belong to another attempt. Check the registration on this account before continuing.` };
        persistWorkflow(envRepo, project, envName, domain, accountId, binding.attemptId, outcome);
        return { success: true, message: `Cloudflare confirms that ${domain} is actively registered on this account.` };
      }
      persistWorkflow(envRepo, project, envName, domain, accountId, binding.attemptId, outcome);
      return workflowActionResult(domain, outcome, 'polled');
    } catch {
      return {
        success: false,
        status: 'pending',
        message: `Cloudflare could not confirm the status of the existing registration for ${domain}. Check the connection and run hv_plan and hv_apply to check this request again.`,
      };
    }
  }

  if (action.type === 'create' && (action.metadata?.previousAttempt ?? null) !== (binding ? binding.attemptId ?? 'legacy-failed' : null)) {
    return { success: false, status: 'blocked', message: 'A purchase attempt occurred after this review. Run hv_plan to review its outcome before buying again.' };
  }
  if (action.type !== 'create' || !action.requiresConfirm || !action.billable) {
    return { success: false, status: 'blocked', message: 'This status check cannot start a registration. Run hv_plan to review current terms.' };
  }

  let candidate: RegistrarDomainCandidate | undefined;
  try {
    const checked = await transport.checkDomains(accountId, [domain]);
    if (!Array.isArray(checked)) {
      throw new Error('Registrar availability response was not an array.');
    }
    candidate = exactCandidate(checked, domain);
  } catch {
    return {
      success: false,
      message: `Cloudflare availability check failed for ${domain}`,
      error: 'The registrar could not confirm the requested information. Check the connection and retry the status read.',
    };
  }
  if (candidate?.registrable !== true) {
    return {
      success: false,
      message: `${domain} is not registrable through Cloudflare Registrar API`,
      error: 'No registrable availability result returned',

    };
  }
  if (candidate.tier === 'premium') {
    return {
      success: false,
      message: `${domain} is premium priced`,
      error: 'Cloudflare Registrar API does not support premium domain registration.',
    };
  }

  const reviewedCandidate = asRecord(action.metadata?.candidate);
  const reviewedRegistration = asRecord(action.metadata?.registration);
  const currentCandidate = summarizeRegistrarDomain(candidate);
  const currentRegistration = registrationOptions(environmentSpec);
  if (
    !hasStandardQuote(candidate)
    || !reviewedCandidate
    || !reviewedRegistration
    || JSON.stringify(reviewedCandidate) !== JSON.stringify(currentCandidate)
    || JSON.stringify(reviewedRegistration) !== JSON.stringify(currentRegistration)
  ) {
    return {
      success: false,
      status: 'blocked',
      message: `Cloudflare registration terms for ${domain} changed after planning`,
      error: 'Availability, pricing, tier, or registration options no longer match the explicitly confirmed plan. Re-run hv_plan and review the new billable action.',
      ...(hasStandardQuote(candidate) ? { data: { candidate: currentCandidate } } : {}),
    };
  }

  // Recheck plugin liveness right before persisting the submitted attempt so a plugin
  // removed during the availability check never leaves an unsent purchase pending.
  if (!hasActiveCloudflareIntegration()) {
    return {
      success: false,
      status: 'blocked',
      message: 'Cloudflare plugin required',
      error: missingCloudflarePluginMessage('Cloudflare domain registration'),
    };
  }

  // Save the attempt before the billable POST. A lost acknowledgement must only
  // lead to a status read for this account and domain, even after a restart.
  const target = environment ?? envRepo.create({ projectId: project.id, name: envName });
  const registrations = asRecord(target.platformBindings.domainRegistrations) ?? {};
  const attemptId = randomUUID();
  // Keep the latest earlier workflow across immediate HTTP declines, which have
  // no workflow of their own. Equal or older times cannot identify a new attempt.
  let previousWorkflowCreatedAt = binding?.previousWorkflowCreatedAt;
  if (binding?.workflowCreatedAt && (!previousWorkflowCreatedAt || laterWorkflowTime(binding.workflowCreatedAt, previousWorkflowCreatedAt))) {
    previousWorkflowCreatedAt = binding.workflowCreatedAt;
  }
  const submitted = { ...target.platformBindings, domainRegistrations: {
    ...registrations, [domain]: { provider: 'cloudflare', accountId, attemptId, state: 'submitted', completed: false,
      ...(previousWorkflowCreatedAt ? { previousWorkflowCreatedAt } : {}) },
  } };
  if (!envRepo.replacePlatformBindingsIfUnchanged(target, submitted)) {
    return { success: false, status: 'blocked', message: 'The environment changed while preparing the purchase. Run hv_plan again.' };
  }
  try {
    envRepo.syncRepoBindingsForId(target.id);
  } catch {
    // This process has not dispatched the purchase. Undo only its exact local write.
    const restored = envRepo.replacePlatformBindingsIfUnchanged({ ...target, platformBindings: submitted }, target.platformBindings);
    return { success: false, status: 'blocked', message: restored
      ? 'The purchase was not sent because the registration record could not be saved. Restore access to repository bindings and review a new plan.'
      : 'The purchase was not sent by this attempt. The registration record changed. Reconcile its current status before continuing.' };
  }
  const recordPurchaseDeclined = (httpStatus: number): ActionResult => {
    try {
      persistWorkflow(envRepo, project, envName, domain, accountId, attemptId, { state: 'failed', completed: true });
    } catch {
      return { success: false, status: 'blocked', message: `Cloudflare declined the purchase for ${domain}, but Hypervibe could not save that result. Check the registration record and local repository access before reviewing another purchase.` };
    }
    const next = httpStatus === 402 ? 'Check the payment method on your Cloudflare account.'
      : httpStatus === 401 || httpStatus === 403 ? 'Check the registrar permissions on your Cloudflare connection.'
      : 'Check the registrant contact and registration details on your Cloudflare account.';
    return { success: false, message: `Cloudflare declined the registration for ${domain}. ${next} Run hv_plan to review and confirm a new purchase.` };
  };

  try {
    const result = await transport.createRegistration(accountId, domain, {
      autoRenew: registrationSpec.autoRenew ?? false,
      privacyMode: registrationSpec.privacyMode ?? 'redaction',
      years: registrationSpec.years ?? 1,
    });
    if (isDefiniteRegistrarRejection(result)) {
      return recordPurchaseDeclined(result.httpStatus);
    }
    if (!result || typeof result !== 'object' || '__hypervibeCloudflareRejection' in result) {
      return {
        success: false, status: 'pending',
        message: `The registration outcome for ${domain} is unknown. Run hv_plan and hv_apply to check the existing request.`,
      };
    }
    const createdAt = workflowTimestamp(result.created_at);
    const newWorkflow = createdAt && (!previousWorkflowCreatedAt || laterWorkflowTime(createdAt, previousWorkflowCreatedAt));
    const outcome = newWorkflow ? workflowOutcome(result) : { state: 'unknown', completed: false };
    persistWorkflow(envRepo, project, envName, domain, accountId, attemptId, outcome,
      outcome.state !== 'unknown' ? createdAt : undefined);
    return workflowActionResult(domain, outcome, 'started');
  } catch (error) {
    if (isPluginInactiveError(error)) {
      // The host transport guard rejected the call strictly BEFORE invoking the plugin,
      // so the purchase POST was never dispatched; safely undo only our exact local write.
      const restored = envRepo.replacePlatformBindingsIfUnchanged({ ...target, platformBindings: submitted }, target.platformBindings);
      if (restored) {
        try { envRepo.syncRepoBindingsForId(target.id); } catch { /* best-effort repo binding sync */ }
      }
      return {
        success: false,
        status: 'blocked',
        message: restored
          ? 'The purchase was not sent because the Cloudflare plugin was removed.'
          : 'The purchase was not sent by this attempt. The registration record changed. Reconcile its current status before continuing.',
        error: missingCloudflarePluginMessage('Cloudflare domain registration'),
      };
    }
    if (isDefiniteRegistrarRejection(error)) {
      return recordPurchaseDeclined(error.httpStatus);
    }
    return {
      success: false, status: 'pending',
      message: `The registration outcome for ${domain} is unknown. Run hv_plan and hv_apply to check the existing request.`,
    };
  }
}

function persistWorkflow(
  envRepo: EnvironmentRepository,
  project: Project,
  envName: string,
  domain: string,
  accountId: string,
  attemptId: string | undefined,
  workflow: WorkflowOutcome,
  acknowledgedCreatedAt?: string,
): void {
  const environment = envRepo.findByProjectAndName(project.id, envName);
  const saved = registrationBinding(environment, domain);
  if (!environment || !saved || saved.attemptId !== attemptId || saved.accountId !== accountId || saved.completed) {
    throw new Error('Registration changed while waiting for Cloudflare. Review its current status.');
  }
  const existing = asRecord(environment.platformBindings.domainRegistrations) ?? {};
  const updated = envRepo.replacePlatformBindingsIfUnchanged(environment, {
    ...environment.platformBindings,
    domainRegistrations: {
      ...existing,
      [domain]: {
        provider: 'cloudflare',
        accountId,
        attemptId,
        workflowCreatedAt: acknowledgedCreatedAt ?? saved.workflowCreatedAt,
        previousWorkflowCreatedAt: saved.previousWorkflowCreatedAt,
        failureConfirmed: workflow.state === 'failed' && workflow.completed,
        state: safeState(workflow.state),
        completed: workflow.completed === true,
        updatedAt: new Date().toISOString(),
      },
    },
  });
  if (!updated) throw new Error('Registration changed while saving the response. Review its current status.');
  envRepo.syncRepoBindingsForId(environment.id);
}
