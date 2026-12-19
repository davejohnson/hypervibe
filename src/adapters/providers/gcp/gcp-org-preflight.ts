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
  hypervibeProjectName?: string;
  orgId?: string;
  projectId?: string;
  /** True when the GCP project already exists so effective policies are read at project scope (merging org + folder + project overrides). */
  projectExists?: boolean;
  operatorEmail?: string | null;
  spec?: ProjectSpec;
  environmentName?: string;
  region?: string;
  useKeylessImpersonation?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Matches a concrete GCP region or multi-region (e.g. "northamerica-northeast2", "us-east1", "CA", "US")
 * against Org Policy location values such as exact names, `is:<region>`, `in:<region>-locations`,
 * or geographic location groups like `in:us-locations`, `in:canada-locations`, `in:eu-locations`.
 */
const GEO_LOCATION_PREFIXES: Record<string, RegExp> = {
  'us-locations': /^(?:us(?:-[a-z0-9]+)?|nam4)$/i,
  'canada-locations': /^(?:ca|northamerica-northeast\d+)$/i,
  'northamerica-locations': /^(?:us|ca|nam4|(?:us|northamerica)-)/i,
  'southamerica-locations': /^southamerica-/i,
  'europe-locations': /^(?:eu|eur4|europe-)/i,
  'eu-locations': /^(?:eu|eur4|europe-(?:west1|west3|west4|west8|west9|west10|west12|north1|north2|central2|southwest1))$/i,
  'asia-locations': /^(?:asia|asia-)/i,
  'australia-locations': /^australia-/i,
  'middleeast-locations': /^me-/i,
  'africa-locations': /^africa-/i,
};

function matchesLocationEntry(region: string, rawEntry: string): 'match' | 'no_match' | 'unknown_group' {
  const normalized = region.trim().toLowerCase();
  const entry = rawEntry.trim().toLowerCase();
  if (entry === normalized || entry === `is:${normalized}` || entry === `in:${normalized}-locations`) {
    return 'match';
  }
  if (!entry.startsWith('in:')) return 'no_match';
  const group = entry.slice(3);
  const pattern = GEO_LOCATION_PREFIXES[group];
  if (pattern) return pattern.test(normalized) ? 'match' : 'no_match';
  // Explicit single-region group `in:<region>-locations` that did not match our region is a known non-match.
  if (/^[a-z]+-[a-z]+\d+-locations$/.test(group)) return 'no_match';
  return 'unknown_group';
}

function evaluateRegionAgainstLocationPolicy(
  region: string,
  policy: EffectiveOrgPolicy
): { outcome: 'allowed' | 'blocked' | 'unknown'; allowedLocations: string[] } {
  const rules = policy.spec?.rules ?? [];
  if (rules.length === 0) return { outcome: 'allowed', allowedLocations: [] };

  const allAllowed = [...new Set(rules.flatMap((rule) => rule.values?.allowedValues ?? []))];
  let hasExplicitAllowList = false;
  let explicitlyAllowed = false;
  let sawUnknownAllowedGroup = false;

  for (const rule of rules) {
    if (rule.denyAll) return { outcome: 'blocked', allowedLocations: allAllowed };
    if (rule.allowAll) return { outcome: 'allowed', allowedLocations: allAllowed };

    const denied = rule.values?.deniedValues ?? [];
    if (denied.some((entry) => matchesLocationEntry(region, entry) === 'match')) {
      return { outcome: 'blocked', allowedLocations: allAllowed };
    }

    const allowed = rule.values?.allowedValues ?? [];
    if (allowed.length > 0) {
      hasExplicitAllowList = true;
      for (const entry of allowed) {
        const res = matchesLocationEntry(region, entry);
        if (res === 'match') explicitlyAllowed = true;
        else if (res === 'unknown_group') sawUnknownAllowedGroup = true;
      }
    }
  }

  if (!hasExplicitAllowList || explicitlyAllowed) {
    return { outcome: 'allowed', allowedLocations: allAllowed };
  }
  if (sawUnknownAllowedGroup) {
    return { outcome: 'unknown', allowedLocations: allAllowed };
  }
  return { outcome: 'blocked', allowedLocations: allAllowed };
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

  // For an existing project, query effective org policies at project scope so project-level
  // overrides (and stricter project policies) are accurately observed; for brand-new projects
  // (projectExists === false), query the target organization (or skip when no org exists).
  const policyParent = params.projectExists && params.projectId
    ? `projects/${params.projectId}`
    : params.orgId
      ? `organizations/${params.orgId}`
      : params.projectExists !== false && params.projectId
        ? `projects/${params.projectId}`
        : undefined;
  // Deny Admin is evaluated at organization scope when orgId is known, or on an existing project.
  const denyAdminParent = params.orgId
    ? `organizations/${params.orgId}`
    : params.projectExists !== false && params.projectId
      ? `projects/${params.projectId}`
      : undefined;

  if (!policyParent) {
    return evaluateOrgPolicyPreflight({ provider: 'gcp', checked, findings, mitigations, unchecked });
  }

  const headers = {
    Authorization: `Bearer ${params.accessToken}`,
    'Content-Type': 'application/json',
  };

  const readEffectivePolicy = async (constraint: string): Promise<EffectiveOrgPolicy | 'unchecked'> => {
    try {
      const url = `https://orgpolicy.googleapis.com/v2/${policyParent}/policies/${constraint}:getEffectivePolicy`;
      const response = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(5_000) });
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
        signal: AbortSignal.timeout(5_000),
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
  const [denyAdminPerms, orgPolicyPerms] = await Promise.all([
    needsProjectStateDeny && denyAdminParent
      ? testIamPermissions(denyAdminParent, ['iam.denypolicies.create'])
      : Promise.resolve<Set<string> | 'unchecked'>(new Set()),
    domainRestricted
      ? testIamPermissions(policyParent, ['orgpolicy.policies.create', 'orgpolicy.policies.update'])
      : Promise.resolve<Set<string> | 'unchecked'>(new Set()),
  ]);

  const memberFlag = params.operatorEmail ? `user:${params.operatorEmail}` : 'user:<YOUR_EMAIL>';

  // 1. Domain Restricted Sharing (blocks public allUsers Cloud Run web services)
  if (hasPublicWeb) {
    if (domainPolicy === 'unchecked') {
      unchecked.push('constraints/iam.allowedPolicyMemberDomains');
    } else {
      checked.push('constraints/iam.allowedPolicyMemberDomains');
      if (domainRestricted) {
        const canEditOrgPolicy = orgPolicyPerms !== 'unchecked'
          && orgPolicyPerms.has('orgpolicy.policies.create')
          && orgPolicyPerms.has('orgpolicy.policies.update');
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
          remediation: 'Sign in with a personal Google account for this project through Hypervibe so it uses keyless service-account impersonation automatically.',
          command: `hypervibe connections --project ${params.hypervibeProjectName ?? '<PROJECT>'} --provider cloudrun --action login`,
          consoleUrl: 'https://console.cloud.google.com/iam-admin/orgpolicies/iam-disableServiceAccountKeyCreation',
        });
      }
    }
  }

  // 3. IAM Deny Admin (required when managementState: "project" creates google_iam_deny_policy)
  if (needsProjectStateDeny) {
    if (denyAdminPerms === 'unchecked') {
      unchecked.push('roles/iam.denyAdmin');
    } else {
      checked.push('roles/iam.denyAdmin');
      if (!denyAdminPerms.has('iam.denypolicies.create')) {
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
      const blockedRegions: string[] = [];
      let sawUnknownGroup = false;
      let allowedLocations: string[] = [];
      for (const region of regionsToCheck) {
        const result = evaluateRegionAgainstLocationPolicy(region, locationPolicy);
        if (result.outcome === 'blocked') {
          blockedRegions.push(region);
          if (result.allowedLocations.length > 0) {
            allowedLocations = result.allowedLocations;
          }
        } else if (result.outcome === 'unknown') {
          sawUnknownGroup = true;
        }
      }
      if (blockedRegions.length > 0) {
        checked.push('constraints/gcp.resourceLocations');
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
      } else if (sawUnknownGroup) {
        unchecked.push('constraints/gcp.resourceLocations');
      } else {
        checked.push('constraints/gcp.resourceLocations');
      }
    }
  }

  return evaluateOrgPolicyPreflight({ provider: 'gcp', checked, findings, mitigations, unchecked });
}
