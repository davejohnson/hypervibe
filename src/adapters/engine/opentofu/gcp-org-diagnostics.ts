/**
 * Turns opaque GCP, AWS Organizations (SCP), and Azure Policy/Entra apply errors
 * into plain-English remediation instructions without hiding the underlying failure.
 */
export function enrichCloudOrgPolicyDiagnostics(diagnostics: string[]): string[] {
  if (diagnostics.length === 0) return diagnostics;
  const guidance: string[] = [];

  // --- Google Cloud Organization Policies & Org IAM ---
  if (
    diagnostics.some((entry) =>
      /iam\.denypolicies\.create|google_iam_deny_policy/i.test(entry)
      && /\b403\b|permission_denied|permission\b.*denied/i.test(entry)
    )
  ) {
    guidance.push(
      'Google Cloud rejected creating the project-state IAM deny policy because your Google account is missing the organization-level "Deny Admin" role (roles/iam.denyAdmin). Grant "Deny Admin" to your Google account at the organization level (https://console.cloud.google.com/iam-admin/iam — select your organization in the top picker), then retry.'
    );
  }

  if (
    diagnostics.some((entry) =>
      /allowedPolicyMemberDomains|do not belong to a permitted customer|domain restricted sharing/i.test(entry)
      && /cloudrun|cloud_run|web_public|allUsers/i.test(entry)
    )
  ) {
    guidance.push(
      'Google Cloud\'s "Domain restricted sharing" organization policy (constraints/iam.allowedPolicyMemberDomains) blocked making the public web service accessible to allUsers. Grant your Google account "Organization Policy Administrator" (roles/orgpolicy.policyAdmin) at the organization level, then override "Domain restricted sharing" to "Allow all" on this project in Google Cloud Console (IAM & Admin -> Organization Policies -> Domain restricted sharing), and retry.'
    );
  }

  if (
    diagnostics.some((entry) =>
      /iam\.disableServiceAccountKeyCreation|key creation is not allowed/i.test(entry)
    )
  ) {
    guidance.push(
      'Google Cloud\'s organization policy (constraints/iam.disableServiceAccountKeyCreation) blocks static service-account JSON keys. Sign in via Application Default Credentials with a personal Google account so Hypervibe uses keyless service-account impersonation instead.'
    );
  }

  if (
    diagnostics.some((entry) =>
      /gcp\.resourceLocations|location.*violates.*organization policy|constraints\/gcp\.resourceLocations/i.test(entry)
    )
  ) {
    guidance.push(
      'Google Cloud\'s Resource Location Restriction organization policy (constraints/gcp.resourceLocations) blocks deploying to the selected region. Change hosting.region in .hypervibe/spec.json to an org-permitted region or ask an Organization Policy Administrator to allow this region, then re-plan.'
    );
  }

  // --- AWS Organizations Service Control Policies (SCPs) ---
  const hasAwsScpDeny = diagnostics.some((entry) =>
    /explicit deny in a (?:service|resource) control policy/i.test(entry)
  );
  if (hasAwsScpDeny) {
    if (diagnostics.some((entry) => /iam:CreateAccessKey|CreateAccessKey/i.test(entry))) {
      guidance.push(
        'An AWS Organizations Service Control Policy (SCP) explicitly denied iam:CreateAccessKey. Ask your AWS Organizations administrator to permit iam:CreateAccessKey for the hypervibe-local user (or grant an SCP exception for this account), then retry.'
      );
    }
    if (diagnostics.some((entry) => /\bin region\b|aws:RequestedRegion|not authorized to perform:.*(?:ecs:|rds:|ec2:|ecr:|s3:)/i.test(entry) && !/iam:CreateAccessKey|s3:PutBucketPolicy/i.test(entry))) {
      guidance.push(
        'An AWS Organizations Service Control Policy (SCP) explicitly denied creating resources in the selected AWS region. Choose an org-approved hosting.region in .hypervibe/spec.json or ask your AWS Organizations administrator to allow this region, then re-plan.'
      );
    }
    if (diagnostics.some((entry) => /s3:PutBucketPolicy|PutBucketPolicy|BlockPublicPolicy|PublicAccessBlock/i.test(entry))) {
      guidance.push(
        'An AWS Organizations Service Control Policy (SCP) or S3 Public Access Block explicitly denied updating the S3 bucket policy. Ask your AWS Organizations administrator to review the bucket policy restriction for this account, then retry.'
      );
    }
    if (guidance.length === 0) {
      guidance.push(
        'An AWS Organizations Service Control Policy (SCP) explicitly denied this operation. Review the active SCPs attached to this AWS account or OU with your AWS Organizations administrator, then retry.'
      );
    }
  }

  // --- Azure Policy & Microsoft Entra ID Tenant Restrictions ---
  if (
    diagnostics.some((entry) =>
      /RequestDisallowedByPolicy|PolicyViolation|disallowed by policy/i.test(entry)
    )
  ) {
    guidance.push(
      'An Azure Policy assignment blocked this deployment (for example, an Allowed locations, SKU, or required-tag restriction). Review the blocking assignment in Azure Portal (https://portal.azure.com/#view/Microsoft_Azure_Policy/PolicyMenuBlade/~/Assignments), adjust hosting.region / spec settings or request a policy exemption, and retry.'
    );
  }

  if (
    diagnostics.some((entry) =>
      /Authorization_RequestDenied|AADSTS53003|application creation is restricted|conditional access|tenant restriction/i.test(entry)
    )
  ) {
    guidance.push(
      'Microsoft Entra ID tenant restrictions blocked creating or configuring the Hypervibe application identity. Ask a Microsoft Entra administrator to grant you Cloud Application Administrator / Application Developer (or allow app registrations for this tenant) and retry.'
    );
  }

  return guidance.length > 0 ? [...guidance, ...diagnostics] : diagnostics;
}

export function enrichGcpOrgPolicyDiagnostics(diagnostics: string[]): string[] {
  return enrichCloudOrgPolicyDiagnostics(diagnostics);
}
