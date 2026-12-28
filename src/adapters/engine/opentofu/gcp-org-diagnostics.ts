import {
  failureDiagnostic,
  type FailureDiagnostic,
} from '../../../domain/errors/failure-diagnostic.js';

interface OrgPolicyRule {
  provider: 'gcp' | 'aws' | 'azure';
  providerCode: string;
  httpStatus?: number;
  matches: (diagnostics: string[]) => boolean;
  guidance: string;
}

const ORG_POLICY_RULES: readonly OrgPolicyRule[] = [
  // --- Google Cloud Organization Policies & Org IAM ---
  {
    provider: 'gcp',
    providerCode: 'roles/iam.denyAdmin',
    httpStatus: 403,
    matches: (diagnostics) => diagnostics.some((entry) =>
      /iam\.denypolicies\.create|google_iam_deny_policy/i.test(entry)
      && /\b403\b|permission_denied|permission\b.*denied/i.test(entry)
    ),
    guidance:
      'Google Cloud rejected creating the project-state IAM deny policy because your Google account is missing the organization-level "Deny Admin" role (roles/iam.denyAdmin). Grant "Deny Admin" to your Google account at the organization level (https://console.cloud.google.com/iam-admin/iam — select your organization in the top picker), then retry.',
  },
  {
    provider: 'gcp',
    providerCode: 'constraints/iam.allowedPolicyMemberDomains',
    matches: (diagnostics) => diagnostics.some((entry) =>
      /allowedPolicyMemberDomains|do not belong to a permitted customer|domain restricted sharing/i.test(entry)
      && /cloudrun|cloud_run|web_public|allUsers/i.test(entry)
    ),
    guidance:
      'Google Cloud\'s "Domain restricted sharing" organization policy (constraints/iam.allowedPolicyMemberDomains) blocked making the public web service accessible to allUsers. Grant your Google account "Organization Policy Administrator" (roles/orgpolicy.policyAdmin) at the organization level, then override "Domain restricted sharing" to "Allow all" on this project in Google Cloud Console (IAM & Admin -> Organization Policies -> Domain restricted sharing), and retry.',
  },
  {
    provider: 'gcp',
    providerCode: 'constraints/iam.disableServiceAccountKeyCreation',
    matches: (diagnostics) => diagnostics.some((entry) =>
      /iam\.disableServiceAccountKeyCreation|key creation is not allowed/i.test(entry)
    ),
    guidance:
      'Google Cloud\'s organization policy (constraints/iam.disableServiceAccountKeyCreation) blocks static service-account JSON keys. Sign in via Application Default Credentials with a personal Google account so Hypervibe uses keyless service-account impersonation instead.',
  },
  {
    provider: 'gcp',
    providerCode: 'constraints/gcp.resourceLocations',
    matches: (diagnostics) => diagnostics.some((entry) =>
      /gcp\.resourceLocations|location.*violates.*organization policy|constraints\/gcp\.resourceLocations/i.test(entry)
    ),
    guidance:
      'Google Cloud\'s Resource Location Restriction organization policy (constraints/gcp.resourceLocations) blocks deploying to the selected region. Change hosting.region in .hypervibe/spec.json to an org-permitted region or ask an Organization Policy Administrator to allow this region, then re-plan.',
  },
  // --- AWS Organizations Service Control Policies (SCPs) ---
  {
    provider: 'aws',
    providerCode: 'SCP:iam:CreateAccessKey',
    httpStatus: 403,
    matches: (diagnostics) =>
      diagnostics.some((entry) => /explicit deny in a (?:service|resource) control policy/i.test(entry))
      && diagnostics.some((entry) => /iam:CreateAccessKey|CreateAccessKey/i.test(entry)),
    guidance:
      'An AWS Organizations Service Control Policy (SCP) explicitly denied iam:CreateAccessKey. Ask your AWS Organizations administrator to permit iam:CreateAccessKey for the hypervibe-local user (or grant an SCP exception for this account), then retry.',
  },
  {
    provider: 'aws',
    providerCode: 'SCP:aws:RequestedRegion',
    httpStatus: 403,
    matches: (diagnostics) =>
      diagnostics.some((entry) => /explicit deny in a (?:service|resource) control policy/i.test(entry))
      && diagnostics.some((entry) => /\bin region\b|aws:RequestedRegion|\bregion\s+[a-z]{2}(?:-gov)?-[a-z]+-\d\b/i.test(entry) && !/iam:CreateAccessKey|s3:PutBucketPolicy/i.test(entry)),
    guidance:
      'An AWS Organizations Service Control Policy (SCP) explicitly denied creating resources in the selected AWS region. Choose an org-approved hosting.region in .hypervibe/spec.json or ask your AWS Organizations administrator to allow this region, then re-plan.',
  },
  {
    provider: 'aws',
    providerCode: 'SCP:s3:PutBucketPolicy',
    httpStatus: 403,
    matches: (diagnostics) =>
      diagnostics.some((entry) => /explicit deny in a (?:service|resource) control policy/i.test(entry))
      && diagnostics.some((entry) => /s3:PutBucketPolicy|PutBucketPolicy|BlockPublicPolicy|PublicAccessBlock/i.test(entry)),
    guidance:
      'An AWS Organizations Service Control Policy (SCP) or S3 Public Access Block explicitly denied updating the S3 bucket policy. Ask your AWS Organizations administrator to review the bucket policy restriction for this account, then retry.',
  },
  // --- Azure Policy & Microsoft Entra ID Tenant Restrictions ---
  {
    provider: 'azure',
    providerCode: 'RequestDisallowedByPolicy',
    httpStatus: 403,
    matches: (diagnostics) => diagnostics.some((entry) =>
      /RequestDisallowedByPolicy|PolicyViolation|disallowed by policy/i.test(entry)
    ),
    guidance:
      'An Azure Policy assignment blocked this deployment (for example, an Allowed locations, SKU, or required-tag restriction). Review the blocking assignment in Azure Portal (https://portal.azure.com/#view/Microsoft_Azure_Policy/PolicyMenuBlade/~/Assignments), adjust hosting.region / spec settings or request a policy exemption, and retry.',
  },
  {
    provider: 'azure',
    providerCode: 'Entra:TenantRestriction',
    httpStatus: 403,
    matches: (diagnostics) => diagnostics.some((entry) =>
      /Authorization_RequestDenied|AADSTS53003|application creation is restricted|conditional access|tenant restriction/i.test(entry)
    ),
    guidance:
      'Microsoft Entra ID tenant restrictions blocked creating or configuring the Hypervibe application identity. Ask a Microsoft Entra administrator to grant you Cloud Application Administrator / Application Developer (or allow app registrations for this tenant) and retry.',
  },
];

const AWS_SCP_GENERIC_GUIDANCE =
  'An AWS Organizations Service Control Policy (SCP) explicitly denied this operation. Review the active SCPs attached to this AWS account or OU with your AWS Organizations administrator, then retry.';

function matchOrgPolicyRules(diagnostics: string[]): Array<{
  provider: 'gcp' | 'aws' | 'azure';
  providerCode: string;
  httpStatus?: number;
  guidance: string;
}> {
  if (diagnostics.length === 0) return [];
  const matched = ORG_POLICY_RULES.filter((rule) => rule.matches(diagnostics));
  const hasAwsScpDeny = diagnostics.some((entry) =>
    /explicit deny in a (?:service|resource) control policy/i.test(entry)
  );
  if (hasAwsScpDeny && matched.length === 0) {
    return [{
      provider: 'aws',
      providerCode: 'SCP:ExplicitDeny',
      httpStatus: 403,
      guidance: AWS_SCP_GENERIC_GUIDANCE,
    }];
  }
  return matched;
}

/**
 * Turns opaque GCP, AWS Organizations (SCP), and Azure Policy/Entra apply errors
 * into plain-English remediation instructions without hiding the underlying failure.
 */
export function enrichCloudOrgPolicyDiagnostics(diagnostics: string[]): string[] {
  if (diagnostics.length === 0) return diagnostics;
  const matched = matchOrgPolicyRules(diagnostics);
  return matched.length > 0 ? [...matched.map((rule) => rule.guidance), ...diagnostics] : diagnostics;
}

/**
 * Classify recognized cloud organization policy / SCP / Azure Policy errors into
 * strict, bounded FailureDiagnostic records sharing the exact same rules as
 * {@link enrichCloudOrgPolicyDiagnostics}.
 */
export function classifyCloudOrgPolicyDiagnostics(
  diagnostics: string[],
  operation = 'apply'
): FailureDiagnostic[] {
  return matchOrgPolicyRules(diagnostics).map((rule) => failureDiagnostic({
    category: 'policy',
    provider: rule.provider,
    operation,
    providerCode: rule.providerCode,
    ...(rule.httpStatus !== undefined ? { httpStatus: rule.httpStatus } : {}),
  }));
}

export function enrichGcpOrgPolicyDiagnostics(diagnostics: string[]): string[] {
  return enrichCloudOrgPolicyDiagnostics(diagnostics);
}
