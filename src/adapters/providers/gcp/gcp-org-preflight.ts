import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import type { OrgPolicyFinding, OrgPolicyPreflightResult } from '../../../domain/ports/org-policy.port.js';
export type { OrgPolicyFinding, OrgPolicyPreflightResult };

interface EffectivePolicyRule {
  enforce?: boolean;
  allowAll?: boolean;
  denyAll?: boolean;
  values?: {
    allowedValues?: string[];
    deniedValues?: string[];
  };
}

interface EffectivePolicyResponse {
  spec?: {
    rules?: EffectivePolicyRule[];
  };
}

function targetEnvs(spec: ProjectSpec | null | undefined, environmentName?: string) {
  if (!spec) return [];
  if (environmentName && spec.environments[environmentName]) {
    const env = spec.environments[environmentName]!;
    return env.hosting.provider === 'cloudrun' ? [env] : [];
  }
  return Object.values(spec.environments).filter((env) => env.hosting.provider === 'cloudrun');
}

async function fetchEffectivePolicy(
  parent: string,
  constraint: string,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<{ status: 'known'; policy: EffectivePolicyResponse } | { status: 'absent' } | { status: 'unknown' }> {
  const url = `https://orgpolicy.googleapis.com/v2/${parent}/policies/${constraint}:getEffectivePolicy`;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return { status: 'absent' };
    if (!response.ok) return { status: 'unknown' };
    const policy = await response.json() as EffectivePolicyResponse;
    return { status: 'known', policy };
  } catch {
    return { status: 'unknown' };
  }
}

function isDomainRestrictedSharingActive(policy: EffectivePolicyResponse): boolean {
  const rules = policy.spec?.rules ?? [];
  if (rules.length === 0) return false;
  if (rules.some((rule) => rule.allowAll === true)) return false;
  return rules.some((rule) =>
    rule.denyAll === true
    || (Array.isArray(rule.values?.allowedValues) && rule.values.allowedValues.length > 0)
  );
}

function isBooleanConstraintEnforced(policy: EffectivePolicyResponse): boolean {
  const rules = policy.spec?.rules ?? [];
  return rules.some((rule) => rule.enforce === true);
}

function regionMatchesGroup(region: string, token: string): boolean {
  if (token === region || token === `in:${region}-locations`) return true;
  const groups: Array<[string, RegExp]> = [
    ['in:us-locations', /^us-/],
    ['in:canada-locations', /^northamerica-northeast/],
    ['in:northamerica-locations', /^(us|northamerica)-/],
    ['in:europe-locations', /^europe-/],
    ['in:eu-locations', /^europe-(west1|west3|west4|west8|west9|west10|west12|north1|central2|southwest1)$/],
    ['in:asia-locations', /^asia-/],
    ['in:australia-locations', /^australia-/],
    ['in:southamerica-locations', /^southamerica-/],
    ['in:me-locations', /^me-/],
    ['in:africa-locations', /^africa-/],
  ];
  return groups.some(([group, pattern]) => token === group && pattern.test(region));
}

function isRegionDisallowed(policy: EffectivePolicyResponse, region: string): boolean {
  const rules = policy.spec?.rules ?? [];
  if (rules.length === 0 || rules.some((rule) => rule.allowAll === true)) return false;
  const normalized = region.toLowerCase();
  for (const rule of rules) {
    if (rule.denyAll === true) return true;
    const denied = (rule.values?.deniedValues ?? []).map((v) => v.toLowerCase());
    if (denied.some((token) => regionMatchesGroup(normalized, token))) return true;
    const allowed = (rule.values?.allowedValues ?? []).map((v) => v.toLowerCase());
    if (allowed.length > 0 && !allowed.some((entry) => regionMatchesGroup(normalized, entry))) {
      // Only flag when every allowlist entry is a recognized region or geographic group.
      const knownGroup = /^in:(us|canada|northamerica|europe|eu|asia|australia|southamerica|me|africa)-locations$/;
      if (allowed.every((entry) => knownGroup.test(entry) || /^in:[a-z]+-[a-z0-9]+-locations$/.test(entry) || /^[a-z]+-[a-z]+\d+$/.test(entry))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Up-front read-only GCP Organization Policy pre-flight probe (#1224).
 * Fails soft to `unchecked` when org-policy APIs are unpermitted or unreachable.
 */
export async function probeGcpOrgPolicies(params: {
  accessToken: string;
  orgId?: string;
  projectId?: string;
  spec?: ProjectSpec | null;
  environmentName?: string;
  region?: string;
  useKeylessImpersonation?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<OrgPolicyPreflightResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const findings: OrgPolicyFinding[] = [];
  const unchecked: string[] = [];
  const parent = params.projectId
    ? `projects/${params.projectId}`
    : params.orgId
      ? `organizations/${params.orgId}`
      : undefined;
  if (!parent) return { findings, unchecked };

  const envs = targetEnvs(params.spec, params.environmentName);
  const needsPublicWeb = envs.some((env) =>
    Object.values(env.services).some((service) => (service.workloadKind ?? 'web') === 'web' && service.public !== false)
  );
  const needsProjectStateDenyPolicy = envs.some((env) => env.hosting.managementState === 'project');
  const regions = [...new Set([
    ...(params.region ? [params.region] : []),
    ...envs.map((env) => env.hosting.region).filter((r): r is string => Boolean(r)),
  ])];

  if (needsPublicWeb) {
    const res = await fetchEffectivePolicy(parent, 'iam.allowedPolicyMemberDomains', params.accessToken, fetchImpl);
    if (res.status === 'unknown') unchecked.push('constraints/iam.allowedPolicyMemberDomains');
    else if (res.status === 'known' && isDomainRestrictedSharingActive(res.policy)) {
      findings.push({
        cloud: 'gcp',
        code: 'gcp_domain_restricted_sharing',
        constraint: 'constraints/iam.allowedPolicyMemberDomains',
        severity: 'warning',
        message: 'Google Cloud "Domain restricted sharing" (constraints/iam.allowedPolicyMemberDomains) is active and will block making public web services accessible to allUsers. Grant your Google account "Organization Policy Administrator" (roles/orgpolicy.policyAdmin) at the organization level and override "Domain restricted sharing" to "Allow all" on the target project before applying.',
      });
    }
  }

  if (params.useKeylessImpersonation === false) {
    const res = await fetchEffectivePolicy(parent, 'iam.disableServiceAccountKeyCreation', params.accessToken, fetchImpl);
    if (res.status === 'unknown') unchecked.push('constraints/iam.disableServiceAccountKeyCreation');
    else if (res.status === 'known' && isBooleanConstraintEnforced(res.policy)) {
      findings.push({
        cloud: 'gcp',
        code: 'gcp_disable_sa_key_creation',
        constraint: 'constraints/iam.disableServiceAccountKeyCreation',
        severity: 'warning',
        message: 'Google Cloud organization policy constraints/iam.disableServiceAccountKeyCreation is enforced and blocks static service-account keys. Sign in with a personal Google account via "gcloud auth application-default login" so Hypervibe uses keyless service-account impersonation instead.',
      });
    }
  }

  if (needsProjectStateDenyPolicy && (params.orgId || params.projectId)) {
    const permTarget = params.orgId ? `organizations/${params.orgId}` : `projects/${params.projectId}`;
    try {
      const response = await fetchImpl(
        `https://cloudresourcemanager.googleapis.com/v3/${permTarget}:testIamPermissions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ permissions: ['iam.denypolicies.create'] }),
          signal: AbortSignal.timeout(10_000),
        }
      );
      if (!response.ok) {
        unchecked.push(`${permTarget}:testIamPermissions(iam.denypolicies.create)`);
      } else {
        const body = await response.json() as { permissions?: string[] };
        if (!(body.permissions ?? []).includes('iam.denypolicies.create')) {
          findings.push({
            cloud: 'gcp',
            code: 'gcp_missing_org_deny_admin',
            constraint: 'roles/iam.denyAdmin',
            severity: 'warning',
            message: `Your Google account lacks "Deny Admin" (roles/iam.denyAdmin) on ${permTarget}, which is required for managementState: "project" IAM deny policies. Grant roles/iam.denyAdmin at the organization level (https://console.cloud.google.com/iam-admin/iam) before applying.`,
          });
        }
      }
    } catch {
      unchecked.push(`${permTarget}:testIamPermissions(iam.denypolicies.create)`);
    }
  }

  if (regions.length > 0) {
    const res = await fetchEffectivePolicy(parent, 'gcp.resourceLocations', params.accessToken, fetchImpl);
    if (res.status === 'unknown') unchecked.push('constraints/gcp.resourceLocations');
    else if (res.status === 'known') {
      for (const region of regions) {
        if (isRegionDisallowed(res.policy, region)) {
          findings.push({
            cloud: 'gcp',
            code: 'gcp_resource_locations_restricted',
            constraint: 'constraints/gcp.resourceLocations',
            severity: 'warning',
            message: `Google Cloud organization policy constraints/gcp.resourceLocations restricts deploying in "${region}". Choose an org-permitted hosting.region in .hypervibe/spec.json or request an organization policy exception.`,
          });
        }
      }
    }
  }

  return { findings, unchecked };
}
