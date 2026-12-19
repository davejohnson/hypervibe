import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import {
  evaluateOrgPolicyPreflight,
  type OrgPolicyFinding,
  type OrgPolicyPreflightReport,
} from '../../../domain/ports/org-policy.port.js';

export interface AzureOrgPreflightParams {
  subscriptionId: string;
  location: string;
  armToken: string;
  graphToken?: string;
  fetchImpl?: typeof fetch;
}

interface AzurePolicyAssignment {
  name?: string;
  properties?: {
    displayName?: string;
    enforcementMode?: string;
    notScopes?: string[];
    parameters?: Record<string, { value?: unknown }>;
  };
}

function normalizeAzureLocation(location: string): string {
  return location.trim().toLowerCase().replace(/\s+/g, '');
}

/**
 * Read-only Azure Policy and Microsoft Entra ID pre-flight scanner.
 * Inspects subscription-level policy assignments ($filter=atScope(), honoring notScopes)
 * for Allowed Locations and Entra authorizationPolicy for app-creation restrictions.
 */
export async function probeAzureOrgPolicies(params: AzureOrgPreflightParams): Promise<OrgPolicyPreflightReport> {
  const fetchImpl = params.fetchImpl ?? fetchWithRetry;
  const findings: OrgPolicyFinding[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];

  const subScope = `/subscriptions/${params.subscriptionId}`.toLowerCase();

  const checkPolicyAssignments = async (): Promise<void> => {
    const MAX_PAGES = 10;
    const allAssignments: AzurePolicyAssignment[] = [];
    let nextUrl: string | undefined = `https://management.azure.com/subscriptions/${encodeURIComponent(params.subscriptionId)}/providers/Microsoft.Authorization/policyAssignments?api-version=2022-06-01&%24filter=atScope()`;
    let complete = false;

    try {
      for (let page = 0; page < MAX_PAGES && nextUrl; page += 1) {
        if (!nextUrl.startsWith('https://management.azure.com/')) {
          unchecked.push('azure-policy-assignments');
          return;
        }
        const response = await fetchImpl(nextUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${params.armToken}` },
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          unchecked.push('azure-policy-assignments');
          return;
        }
        const body = (await response.json()) as { value?: AzurePolicyAssignment[]; nextLink?: string };
        allAssignments.push(...(body.value ?? []));
        nextUrl = typeof body.nextLink === 'string' && body.nextLink.trim() ? body.nextLink.trim() : undefined;
        if (!nextUrl) {
          complete = true;
          break;
        }
      }
    } catch {
      unchecked.push('azure-policy-assignments');
      return;
    }

    const targetLocation = normalizeAzureLocation(params.location);
    for (const assignment of allAssignments) {
      const props = assignment.properties;
      if (!props || props.enforcementMode === 'DoNotEnforce') continue;
      const excluded = (props.notScopes ?? []).some((scope) => scope.trim().toLowerCase() === subScope);
      if (excluded) continue;
      // Skip audit-only or disabled policy assignments so they are never reported as deployment blockers.
      const effectValue = props.parameters?.effect?.value;
      if (typeof effectValue === 'string' && /^(?:audit|auditifnotexists|disabled)$/i.test(effectValue.trim())) {
        continue;
      }

      const allowedParam = props.parameters?.listOfAllowedLocations?.value;
      if (Array.isArray(allowedParam) && allowedParam.length > 0) {
        const allowedRaw = allowedParam.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        const allowedNormalized = allowedRaw.map(normalizeAzureLocation);
        if (allowedNormalized.length > 0 && !allowedNormalized.includes(targetLocation)) {
          findings.push({
            code: 'azure_policy_location_restricted',
            provider: 'azure',
            policy: props.displayName ?? assignment.name ?? 'Allowed locations',
            severity: 'warning',
            summary: `Azure Policy "${props.displayName ?? assignment.name ?? 'Allowed locations'}" blocks location "${params.location}". Allowed locations: ${allowedRaw.join(', ')}.`,
            remediation: `Change hosting.region in .hypervibe/spec.json to one of the permitted Azure locations (${allowedRaw.join(', ')}) or request a policy exemption in Azure Portal.`,
            allowedLocations: allowedRaw,
            consoleUrl: 'https://portal.azure.com/#view/Microsoft_Azure_Policy/PolicyMenuBlade/~/Assignments',
          });
        }
      }
    }

    if (complete) {
      checked.push('azure-policy-assignments');
    } else {
      // Truncated pagination: keep any findings already discovered, and mark incomplete as unchecked.
      unchecked.push('azure-policy-assignments');
    }
  };

  const checkEntraAppCreation = async (): Promise<void> => {
    if (!params.graphToken) {
      unchecked.push('azure-entra-authorization-policy');
      return;
    }
    try {
      const response = await fetchImpl('https://graph.microsoft.com/v1.0/policies/authorizationPolicy', {
        method: 'GET',
        headers: { Authorization: `Bearer ${params.graphToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        unchecked.push('azure-entra-authorization-policy');
        return;
      }
      checked.push('azure-entra-authorization-policy');
      const body = (await response.json()) as {
        defaultUserRolePermissions?: { allowedToCreateApps?: boolean };
      };
      if (body.defaultUserRolePermissions?.allowedToCreateApps === false) {
        findings.push({
          code: 'azure_entra_app_creation_restricted',
          provider: 'azure',
          policy: 'Entra ID defaultUserRolePermissions.allowedToCreateApps',
          severity: 'warning',
          summary: 'Microsoft Entra ID tenant policy restricts default users from registering new applications.',
          remediation: 'Confirm your Microsoft account holds Cloud Application Administrator or Application Developer in Entra ID (or ask a tenant admin to allow app registrations) before setting up Hypervibe.',
          consoleUrl: 'https://entra.microsoft.com/#view/Microsoft_AAD_UsersAndTenants/UserManagementMenuBlade/~/UserSettings',
        });
      }
    } catch {
      unchecked.push('azure-entra-authorization-policy');
    }
  };

  await Promise.all([checkPolicyAssignments(), checkEntraAppCreation()]);

  return evaluateOrgPolicyPreflight({ provider: 'azure', checked, findings, unchecked });
}
