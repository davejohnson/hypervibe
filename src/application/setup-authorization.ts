import {
  isValidSetupPlanId,
  PREVIEW_AUTHORIZATION,
  type SetupAuthorization,
} from '../domain/plan/setup-authorization.js';

export type SetupAuthorizationResolution =
  | { readonly ok: true; readonly authorization: SetupAuthorization }
  | { readonly ok: false; readonly error: string };

/**
 * Resolve raw `hv_connections` confirmation inputs into one indivisible
 * `SetupAuthorization` before branching to any Google Cloud setup capability.
 */
export function resolveConnectionSetupAuthorization(input: {
  provider?: string;
  action?: string;
  confirm?: boolean;
  gcpSetupPlanId?: string;
  recoverProjectState?: string;
  recaptchaApi?: boolean;
}): SetupAuthorizationResolution {
  const { provider, action, confirm, gcpSetupPlanId, recoverProjectState, recaptchaApi } = input;
  const requireBrowserApproval = gcpSetupPlanId !== undefined && confirm === undefined;
  const confirmed = requireBrowserApproval || confirm === true;

  if (requireBrowserApproval && !isValidSetupPlanId(gcpSetupPlanId)) {
    return { ok: false, error: 'Use the exact saved plan ID from the browser review.' };
  }

  if (recaptchaApi) {
    if (confirm !== undefined) {
      return { ok: false, error: 'Approve the saved reCAPTCHA API plan in the browser, then continue with its plan ID.' };
    }
    return {
      ok: true,
      authorization: gcpSetupPlanId !== undefined
        ? { mode: 'browser_approval', planId: gcpSetupPlanId }
        : PREVIEW_AUTHORIZATION,
    };
  }

  if (
    gcpSetupPlanId !== undefined
    && (!confirmed || provider !== 'cloudrun' || recoverProjectState !== undefined
      || (action !== 'bootstrap' && action !== 'prepare'))
  ) {
    return {
      ok: false,
      error: 'Use gcpSetupPlanId for a Cloud Run bootstrap or preparation plan. Omit recoverProjectState. Omit confirm to use its saved browser approval.',
    };
  }

  if (requireBrowserApproval) {
    return { ok: true, authorization: { mode: 'browser_approval', planId: gcpSetupPlanId } };
  }
  if (confirm === true) {
    return {
      ok: true,
      authorization: gcpSetupPlanId !== undefined
        ? { mode: 'explicit_confirm', planId: gcpSetupPlanId }
        : { mode: 'explicit_confirm' },
    };
  }
  return { ok: true, authorization: PREVIEW_AUTHORIZATION };
}

/**
 * Validate raw `hv_launch` / `hv_migrate` Google setup approval flags at the
 * command boundary before launching or migrating an environment.
 */
export function validateLaunchSetupAuthorizationInputs(input: {
  browserAccess?: string;
  approveAccess?: readonly string[];
  gcpSetupPlanId?: string;
  billingAccountName?: string;
  stopAfter?: string;
  disallowChatCiRelease?: boolean;
  isCiReleaseReport?: (planId: string) => boolean;
}): string | undefined {
  const { browserAccess, approveAccess, gcpSetupPlanId, billingAccountName, stopAfter, disallowChatCiRelease, isCiReleaseReport } = input;
  if (disallowChatCiRelease && approveAccess?.includes('ci-release')) {
    return 'Share the saved CI release access review with the owner and wait for their browser approval.';
  }
  if (browserAccess === 'ci-release' && stopAfter && stopAfter !== 'ci-workflow') {
    return 'This browser approval is for preparing the release workflow. Continue with stopAfter=ci-workflow.';
  }
  if (browserAccess && (!gcpSetupPlanId || approveAccess?.length)) {
    return 'Pass the exact gcpSetupPlanId with browserAccess, omitting approveAccess.';
  }
  if (browserAccess && browserAccess !== 'ci-release' && gcpSetupPlanId && isCiReleaseReport?.(gcpSetupPlanId)) {
    return 'This saved review is for CI release access. Continue with browserAccess=ci-release.';
  }
  if (gcpSetupPlanId && !browserAccess && approveAccess?.length && !approveAccess.includes('gcp-setup')) {
    return 'Pass browserAccess for a non-bootstrap saved setup plan, or include "gcp-setup" in approveAccess for a bootstrap plan.';
  }
  if (gcpSetupPlanId && (!browserAccess || browserAccess === 'gcp-setup') && !billingAccountName) {
    return 'Use gcpSetupPlanId with the billing account selected for this saved setup.';
  }
  return undefined;
}

/**
 * Resolve `hv_launch` / `hv_migrate` inputs into one `SetupAuthorization` for
 * a specific Google setup `accessId`.
 */
export function resolveLaunchSetupAuthorization(
  input: {
    browserAccess?: string;
    approveAccess?: readonly string[];
    gcpSetupPlanId?: string;
  },
  accessId: string
): SetupAuthorization {
  const approved = input.approveAccess?.includes(accessId) === true;

  if (accessId === 'gcp-setup') {
    const setupPlanId = !input.browserAccess || input.browserAccess === 'gcp-setup' ? input.gcpSetupPlanId : undefined;
    if (setupPlanId && !approved) {
      return { mode: 'browser_approval', planId: setupPlanId };
    }
    if (approved) {
      return setupPlanId !== undefined
        ? { mode: 'explicit_confirm', planId: setupPlanId }
        : { mode: 'explicit_confirm' };
    }
    return PREVIEW_AUTHORIZATION;
  }

  if (input.gcpSetupPlanId && input.browserAccess === accessId) {
    return { mode: 'browser_approval', planId: input.gcpSetupPlanId };
  }

  if (approved) {
    if (input.gcpSetupPlanId && !input.approveAccess?.includes('gcp-setup')) {
      return { mode: 'explicit_confirm', planId: input.gcpSetupPlanId };
    }
    return { mode: 'explicit_confirm' };
  }

  return PREVIEW_AUTHORIZATION;
}
