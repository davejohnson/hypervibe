import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import {
  evaluateOrgPolicyPreflight,
  type OrgPolicyFinding,
  type OrgPolicyMitigation,
  type OrgPolicyPreflightReport,
} from '../../../domain/ports/org-policy.port.js';

interface OrgPolicyRule {
  allowAll?: boolean;
  denyAll?: boolean;
  enforce?: boolean;
  values?: {
    allowedValues?: string[];
    deniedValues?: string[];
  };
}

interface EffectiveOrgPolicy {
  spec?: {
    rules?: OrgPolicyRule[];
  };
}

export interface GcpOrgPreflightParams {
  accessToken: string;
  orgId?: string;
  projectId?: string;
  operatorEmail?: string | null;
  spec?: ProjectSpec;
  environmentName?: string;
  region?: string;
  useKeylessImpersonation?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Matches a concrete GCP region (e.g. "northamerica-northeast2" or "us-east1")
 * against Org Policy location values such as exact region names, `in:<region>-locations`,
 * or geographic location groups like `in:us-locations`, `in:canada-locations`, `in:eu-locations`.
 */
const GEO_LOCATION_PREFIXES: Record<string, RegExp> = {
  'us-locations': /^us-/i,
  'canada-locations': /^northamerica-northeast/i,
  'northamerica-locations': /^(?:us|northamerica)-/i,
  'southamerica-locations': /^southamerica-/i,
  'europe-locations': /^europe-/i,
  'eu-locations': /^europe-(?:west1|west3|west4|west8|west9|west10|west12|north1|central2|southwest1)$/i,
  'asia-locations': /^asia-/i,
  'australia-locations': /^australia-/i,
  'middleeast-locations': /^me-/i,
  'africa-locations': /^africa-/i,
};

function matchesLocationEntry(region: string, rawEntry: string): boolean {
  const normalized = region.trim().toLowerCase();
  const entry = rawEntry.trim().toLowerCase();
  if (entry === normalized || entry === `in:${normalized}-locations`) return true;
  if (!entry.startsWith('in:')) return false;
  const group = entry.slice(3);
  const pattern = GEO_LOCATION_PREFIXES[group];
  return pattern ? pattern.test(normalized) : false;
}

function isRegionBlockedByLocationPolicy(
  region: string,
  policy: EffectiveOrgPolicy
): { blocked: boolean; allowedLocations: string[] } {
  const rules = policy.spec?.rules ?? [];
  if (rules.length === 0) return { blocked: false, allowedLocations: [] };

  const allAllowed = [...new Set(rules.flatMap((rule) => rule.values?.allowedValues ?? []))];
  let hasExplicitAllowList = false;
  let explicitlyAllowed = false;

  for (const rule of rules) {
    if (rule.denyAll) return { blocked: true, allowedLocations: allAllowed };
    if (rule.allowAll) return { blocked: false, allowedLocations: allAllowed };

    const denied = rule.values?.deniedValues ?? [];
    if (denied.some((entry) => matchesLocationEntry(region, entry))) {
      return { blocked: true, allowedLocations: allAllowed };
    }

    const allowed = rule.values?.allowedValues ?? [];
    if (allowed.length > 0) {
      hasExplicitAllowList = true;
      if (allowed.some((entry) => matchesLocationEntry(region, entry))) {
        explicitlyAllowed = true;
      }
    }
  }

  return {
    blocked: hasExplicitAllowList && !explicitlyAllowed,
    allowedLocations: allAllowed,
  };
}

function isBooleanPolicyEnforced(policy: EffectiveOrgPolicy): boolean {
  const rules = policy.spec?.rules ?? [];
  return rules.some((rule) => rule.enforce === true);
}

function isDomainRestrictedSharingActive(policy: EffectiveOrgPolicy): boolean {
  const rules = policy.spec?.rules ?? [];
  for (const rule of rules) {
    if (rule.allowAll) return false;
    if (rule.denyAll) return true;
    const allowed = rule.values?.allowedValues ?? [];
    if (allowed.length > 0) return true;
  }
  return false;
}

/**
 * Read-only GCP organization policy and org-IAM pre-flight scanner.
 * Runs all applicable checks in parallel before the first bootstrap apply so operators
 * see every org blocker (and exact pre-filled commands / allowed regions) in one shot,
 * while failing soft to `unchecked` whenever org-policy APIs are unpermitted or unreachable.
 */
export async function probeGcpOrgPolicies(params: GcpOrgPreflightParams): Promise<OrgPolicyPreflightReport> {
  const fetchImpl = params.fetchImpl ?? fetchWithRetry;
  const findings: OrgPolicyFinding[] = [];
  const mitigations: OrgPolicyMitigation[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];

  const targetParent = params.orgId
    ? `organizations/${params.orgId}`
    : params.projectId
      ? `projects/${params.projectId}`
      : undefined;

  if (!targetParent) {
    return evaluateOrgPolicyPreflight({ provider: 'gcp', checked, findings, mitigations, unchecked });
  }

  const headers = {
    Authorization: `Bearer ${params.accessToken}`,
    'Content-Type': 'application/json',
  };

  const readEffectivePolicy = async (constraint: string): Promise<EffectiveOrgPolicy | 'unchecked'> => {
    try {
      const url = `https://orgpolicy.googleapis.com/v2/${targetParent}/policies/${constraint}:getEffectivePolicy`;
      const response = await fetchImpl(url, { method: 'GET', headers });
      if (response.status === 404) return {};
      if (!response.ok) return 'unchecked';
      return (await response.json()) as EffectiveOrgPolicy;
    } catch {
      return 'unchecked';
    }
  };

  const testIamPermissions = async (resourcePath: string, permissions: string[]): Promise<Set<string> | 'unchecked'> => {
    try {
      const url = `https://cloudresourcemanager.googleapis.com/v3/${resourcePath}:testIamPermissions`;
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ permissions }),
      });
      if (!response.ok) return 'unchecked';
      const body = (await response.json()) as { permissions?: string[] };
      return new Set(body.permissions ?? []);
    } catch {
      return 'unchecked';
    }
  };

  const targetEnvs = (() => {
    if (!params.spec) return [];
    if (params.environmentName) {
      const env = params.spec.environments[params.environmentName];
      return env && env.hosting.provider === 'cloudrun' ? [env] : [];
    }
    return Object.values(params.spec.environments).filter((e) => e.hosting.provider === 'cloudrun');
  })();

  const hasPublicWeb = targetEnvs.length === 0
    ? true
    : targetEnvs.some((env) => Object.values(env.services).some((s) => (s.workloadKind ?? 'web') === 'web' && s.public !== false));
  const needsProjectStateDeny = targetEnvs.some((env) => env.hosting.managementState === 'project');
  const regionsToCheck = new Set<string>();
  if (params.region?.trim()) regionsToCheck.add(params.region.trim());
  for (const env of targetEnvs) {
    if (env.hosting.region?.trim()) regionsToCheck.add(env.hosting.region.trim());
    for (const storage of Object.values(env.storage ?? {})) {
      if (storage.provider === 'gcs' && storage.region.trim()) regionsToCheck.add(storage.region.trim());
    }
  }

  const [domainPolicy, keyCreationPolicy, locationPolicy] = await Promise.all([
    hasPublicWeb ? readEffectivePolicy('iam.allowedPolicyMemberDomains') : Promise.resolve<EffectiveOrgPolicy | 'unchecked'>({}),
    readEffectivePolicy('iam.disableServiceAccountKeyCreation'),
    regionsToCheck.size > 0 ? readEffectivePolicy('gcp.resourceLocations') : Promise.resolve<EffectiveOrgPolicy | 'unchecked'>({}),
  ]);

  const domainRestricted = hasPublicWeb && domainPolicy !== 'unchecked' && isDomainRestrictedSharingActive(domainPolicy);
  const iamPermsToTest = [
    ...(needsProjectStateDeny ? ['iam.denypolicies.create'] : []),
    ...(domainRestricted ? ['orgpolicy.policies.create', 'orgpolicy.policies.update'] : []),
  ];
  const grantedPerms = iamPermsToTest.length > 0
    ? await testIamPermissions(targetParent, iamPermsToTest)
    : new Set<string>();

  const memberFlag = params.operatorEmail ? `user:${params.operatorEmail}` : 'user:<YOUR_EMAIL>';

  // 1. Domain Restricted Sharing (blocks public allUsers Cloud Run web services)
  if (hasPublicWeb) {
    if (domainPolicy === 'unchecked') {
      unchecked.push('constraints/iam.allowedPolicyMemberDomains');
    } else {
      checked.push('constraints/iam.allowedPolicyMemberDomains');
      if (isDomainRestrictedSharingActive(domainPolicy)) {
        const canEditOrgPolicy = grantedPerms !== 'unchecked'
          && grantedPerms.has('orgpolicy.policies.create')
          && grantedPerms.has('orgpolicy.policies.update');
        const projectFlag = params.projectId ?? '<PROJECT_ID>';
        const command = !canEditOrgPolicy && params.orgId
          ? `gcloud organizations add-iam-policy-binding ${params.orgId} --member=${memberFlag} --role=roles/orgpolicy.policyAdmin`
          : undefined;
        findings.push({
          code: 'gcp_domain_restricted_sharing',
          provider: 'gcp',
          policy: 'constraints/iam.allowedPolicyMemberDomains',
          severity: 'warning',
          summary: 'Google Cloud "Domain restricted sharing" is active and will block making public Cloud Run web services accessible to allUsers.',
          remediation: canEditOrgPolicy
            ? `Your account already has Organization Policy Administrator permissions. Open Google Cloud Console for project ${projectFlag} (IAM & Admin -> Organization Policies -> Domain restricted sharing) and set "Override parent's policy" -> "Allow all" before deploying public web traffic.`
            : 'Grant your Google account "Organization Policy Administrator" (roles/orgpolicy.policyAdmin) at the organization level, then override "Domain restricted sharing" to "Allow all" on this project in Google Cloud Console.',
          ...(command ? { command } : {}),
          consoleUrl: `https://console.cloud.google.com/iam-admin/orgpolicies/iam-allowedPolicyMemberDomains${params.projectId ? `?project=${params.projectId}` : ''}`,
        });
      }
    }
  }

  // 2. Disable Service Account Key Creation (auto-mitigated when keyless impersonation is active!)
  if (keyCreationPolicy === 'unchecked') {
    unchecked.push('constraints/iam.disableServiceAccountKeyCreation');
  } else {
    checked.push('constraints/iam.disableServiceAccountKeyCreation');
    if (isBooleanPolicyEnforced(keyCreationPolicy)) {
      if (params.useKeylessImpersonation) {
        mitigations.push({
          code: 'gcp_keyless_impersonation_active',
          provider: 'gcp',
          policy: 'constraints/iam.disableServiceAccountKeyCreation',
          summary: `Google Cloud blocks static service-account JSON keys; Hypervibe automatically configured keyless service-account impersonation${params.operatorEmail ? ` for ${params.operatorEmail}` : ''}.`,
        });
      } else {
        findings.push({
          code: 'gcp_disable_sa_key_creation',
          provider: 'gcp',
          policy: 'constraints/iam.disableServiceAccountKeyCreation',
          severity: 'warning',
          summary: 'Google Cloud organization policy blocks creating static service-account JSON keys.',
          remediation: 'Sign in with a personal Google account via Application Default Credentials so Hypervibe uses keyless service-account impersonation automatically.',
          command: 'gcloud auth application-default login',
          consoleUrl: 'https://console.cloud.google.com/iam-admin/orgpolicies/iam-disableServiceAccountKeyCreation',
        });
      }
    }
  }

  // 3. IAM Deny Admin (required when managementState: "project" creates google_iam_deny_policy)
  if (needsProjectStateDeny) {
    if (grantedPerms === 'unchecked') {
      unchecked.push('roles/iam.denyAdmin');
    } else {
      checked.push('roles/iam.denyAdmin');
      if (!grantedPerms.has('iam.denypolicies.create')) {
        const command = params.orgId
          ? `gcloud organizations add-iam-policy-binding ${params.orgId} --member=${memberFlag} --role=roles/iam.denyAdmin`
          : undefined;
        findings.push({
          code: 'gcp_missing_org_deny_admin',
          provider: 'gcp',
          policy: 'roles/iam.denyAdmin',
          severity: 'warning',
          summary: 'Your Google account is missing iam.denypolicies.create (roles/iam.denyAdmin), required for project-scoped infrastructure state protection.',
          remediation: 'Grant "Deny Admin" (roles/iam.denyAdmin) to your Google account at the organization level before creating project-managed state.',
          ...(command ? { command } : {}),
          consoleUrl: 'https://console.cloud.google.com/iam-admin/iam',
        });
      }
    }
  }

  // 4. Resource Location Restrictions (checks hosting.region + GCS bucket regions and reports allowed locations!)
  if (regionsToCheck.size > 0) {
    if (locationPolicy === 'unchecked') {
      unchecked.push('constraints/gcp.resourceLocations');
    } else {
      checked.push('constraints/gcp.resourceLocations');
      const blockedRegions: string[] = [];
      let allowedLocations: string[] = [];
      for (const region of regionsToCheck) {
        const result = isRegionBlockedByLocationPolicy(region, locationPolicy);
        if (result.blocked) {
          blockedRegions.push(region);
          if (result.allowedLocations.length > 0) {
            allowedLocations = result.allowedLocations;
          }
        }
      }
      if (blockedRegions.length > 0) {
        const allowedHint = allowedLocations.length > 0
          ? ` Permitted locations from policy: ${allowedLocations.join(', ')}.`
          : '';
        findings.push({
          code: 'gcp_resource_locations_restricted',
          provider: 'gcp',
          policy: 'constraints/gcp.resourceLocations',
          severity: 'warning',
          summary: `Google Cloud Resource Location Restriction blocks ${blockedRegions.join(', ')}.${allowedHint}`,
          remediation: `Update hosting.region (and any storage bucket region) in .hypervibe/spec.json to an org-permitted region before creating infrastructure.${allowedHint}`,
          ...(allowedLocations.length > 0 ? { allowedLocations } : {}),
          consoleUrl: 'https://console.cloud.google.com/iam-admin/orgpolicies/gcp-resourceLocations',
        });
      }
    }
  }

  return evaluateOrgPolicyPreflight({ provider: 'gcp', checked, findings, mitigations, unchecked });
}
