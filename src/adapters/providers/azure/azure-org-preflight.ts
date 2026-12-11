import type { OrgPolicyFinding, OrgPolicyPreflightResult } from '../../../domain/ports/org-policy.port.js';

const ARM = 'https://management.azure.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';

function normalizeAzureLocation(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

interface PolicyAssignment {
  name?: string;
  properties?: {
    displayName?: string;
    enforcementMode?: string;
    notScopes?: string[];
    parameters?: Record<string, { value?: unknown }>;
  };
}

/**
 * Up-front read-only Azure Policy & Microsoft Entra ID tenant pre-flight probe (#1224).
 * Checks active Allowed locations policy assignments on the subscription and Entra
 * app-registration permissions; fails soft to `unchecked` when unpermitted or unreachable.
 */
export async function probeAzureOrgPolicies(params: {
  subscriptionId: string;
  location: string;
  armToken: string;
  graphToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<OrgPolicyPreflightResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const findings: OrgPolicyFinding[] = [];
  const unchecked: string[] = [];
  const normalizedTarget = normalizeAzureLocation(params.location);

  // 1. Check subscription-level (and inherited management-group) Azure Policy assignments via atScope().
  try {
    const subscriptionScope = `/subscriptions/${params.subscriptionId.toLowerCase()}`;
    const response = await fetchImpl(
      `${ARM}/subscriptions/${encodeURIComponent(params.subscriptionId)}/providers/Microsoft.Authorization/policyAssignments?api-version=2022-06-01&%24filter=atScope()`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${params.armToken}` },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!response.ok) {
      unchecked.push('Microsoft.Authorization/policyAssignments');
    } else {
      const body = await response.json() as { value?: PolicyAssignment[] };
      for (const assignment of body.value ?? []) {
        const props = assignment.properties;
        if (!props || props.enforcementMode === 'DoNotEnforce') continue;
        if ((props.notScopes ?? []).some((scope) => scope.toLowerCase() === subscriptionScope)) continue;
        const allowed = props.parameters?.listOfAllowedLocations?.value;
        if (Array.isArray(allowed) && allowed.length > 0) {
          const allowedNormalized = allowed
            .filter((entry): entry is string => typeof entry === 'string')
            .map(normalizeAzureLocation);
          if (allowedNormalized.length > 0 && !allowedNormalized.includes(normalizedTarget)) {
            const label = props.displayName || assignment.name || 'Allowed locations';
            findings.push({
              cloud: 'azure',
              code: 'azure_policy_location_restricted',
              constraint: `Azure Policy (${label})`,
              severity: 'warning',
              message: `Azure Policy "${label}" restricts this subscription to [${allowed.join(', ')}], which excludes "${params.location}". Choose an allowed hosting.region in .hypervibe/spec.json or request a policy exemption at https://portal.azure.com/#view/Microsoft_Azure_Policy/PolicyMenuBlade/~/Assignments.`,
            });
          }
        }
      }
    }
  } catch {
    unchecked.push('Microsoft.Authorization/policyAssignments');
  }

  // 2. Check Microsoft Entra ID tenant app-creation policy when Graph token is available.
  if (params.graphToken) {
    try {
      const response = await fetchImpl(`${GRAPH}/policies/authorizationPolicy`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${params.graphToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        unchecked.push('Microsoft Graph authorizationPolicy');
      } else {
        const body = await response.json() as {
          defaultUserRolePermissions?: { allowedToCreateApps?: boolean };
        };
        if (body.defaultUserRolePermissions?.allowedToCreateApps === false) {
          findings.push({
            cloud: 'azure',
            code: 'azure_entra_app_creation_restricted',
            constraint: 'Entra ID authorizationPolicy (allowedToCreateApps=false)',
            severity: 'warning',
            message: 'This Microsoft Entra ID tenant restricts non-admin users from registering applications (allowedToCreateApps=false). Ensure the signed-in account holds Cloud Application Administrator or Application Developer, or have a tenant admin complete Hypervibe setup.',
          });
        }
      }
    } catch {
      unchecked.push('Microsoft Graph authorizationPolicy');
    }
  }

  return { findings, unchecked };
}
