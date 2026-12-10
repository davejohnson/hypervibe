/**
 * Turns opaque Google Cloud Organization IAM/Policy apply errors into
 * plain-English remediation instructions without hiding the underlying failure.
 */
export function enrichGcpOrgPolicyDiagnostics(diagnostics: string[]): string[] {
  if (diagnostics.length === 0) return diagnostics;
  const guidance: string[] = [];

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

  return guidance.length > 0 ? [...guidance, ...diagnostics] : diagnostics;
}
