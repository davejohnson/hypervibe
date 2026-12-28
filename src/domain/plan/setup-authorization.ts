/** Exact saved Google Cloud setup plan ID format (`setup-<uuid>`). */
export const SETUP_PLAN_ID_PATTERN =
  /^setup-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isValidSetupPlanId(value: string): boolean {
  return SETUP_PLAN_ID_PATTERN.test(value);
}

/**
 * Indivisible authorization for a Google Cloud project-setup execution.
 *
 * Callers must choose one explicit mode instead of forwarding independent
 * optional booleans and plan IDs, making it impossible to accidentally apply a
 * browser-approved continuation without checking its saved approval digest.
 */
export type SetupAuthorization =
  | { readonly mode: 'preview' }
  | { readonly mode: 'browser_approval'; readonly planId: string }
  | { readonly mode: 'explicit_confirm'; readonly planId?: string };

/**
 * Authorization strength required by a specific Google Cloud setup capability:
 * - `any_confirmed`: preview, explicit confirmation, or browser approval.
 * - `plan_bound`: confirmation must bind to the exact saved preview `planId`.
 * - `browser_only`: confirmation must carry a recorded browser approval for the exact `planId`.
 */
export type SetupAuthorizationPolicy = 'any_confirmed' | 'plan_bound' | 'browser_only';

const AUTHORIZATION_POLICY_RANK: Readonly<Record<SetupAuthorizationPolicy, number>> = {
  any_confirmed: 0,
  plan_bound: 1,
  browser_only: 2,
};

export function isSetupAuthorizationPolicy(value: unknown): value is SetupAuthorizationPolicy {
  return value === 'any_confirmed' || value === 'plan_bound' || value === 'browser_only';
}

export function stricterAuthorizationPolicy(
  left: SetupAuthorizationPolicy,
  right: SetupAuthorizationPolicy
): SetupAuthorizationPolicy {
  return AUTHORIZATION_POLICY_RANK[left] >= AUTHORIZATION_POLICY_RANK[right] ? left : right;
}

export const PREVIEW_AUTHORIZATION: SetupAuthorization = Object.freeze({ mode: 'preview' });

export function isConfirmedAuthorization(
  authorization: SetupAuthorization
): authorization is Exclude<SetupAuthorization, { readonly mode: 'preview' }> {
  return authorization.mode !== 'preview';
}

export function authorizationPlanId(authorization: SetupAuthorization): string | undefined {
  return authorization.mode === 'preview' ? undefined : authorization.planId;
}

export function requiresBrowserApproval(authorization: SetupAuthorization): boolean {
  return authorization.mode === 'browser_approval';
}
