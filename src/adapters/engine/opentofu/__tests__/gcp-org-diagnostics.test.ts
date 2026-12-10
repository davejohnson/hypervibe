import { describe, expect, it } from 'vitest';
import { enrichGcpOrgPolicyDiagnostics } from '../gcp-org-diagnostics.js';

describe('enrichGcpOrgPolicyDiagnostics (#1214, #1216)', () => {
  it('explains organization-level roles/iam.denyAdmin when google_iam_deny_policy returns 403 (#1214)', () => {
    const raw = ['Error: Error creating DenyPolicy: googleapi: Error 403: Permission "iam.denypolicies.create" denied on resource'];
    const result = enrichGcpOrgPolicyDiagnostics(raw);
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('roles/iam.denyAdmin');
    expect(result[0]).toContain('https://console.cloud.google.com/iam-admin/iam');
    expect(result[1]).toBe(raw[0]);
  });

  it('explains Domain Restricted Sharing override when web_public fails with iam.allowedPolicyMemberDomains (#1216)', () => {
    const raw = [
      'Error: Error applying IAM policy for cloudrunv2 service: googleapi: Error 400: One or more users named in the policy do not belong to a permitted customer, perhaps due to an organization policy (constraints/iam.allowedPolicyMemberDomains).',
    ];
    const result = enrichGcpOrgPolicyDiagnostics(raw);
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('Domain restricted sharing');
    expect(result[0]).toContain('roles/orgpolicy.policyAdmin');
    expect(result[0]).toContain('Allow all');
    expect(result[1]).toBe(raw[0]);
  });

  it('leaves unrelated diagnostics untouched and does not combine separate errors', () => {
    const raw = ['Error: googleapi: Error 409: Resource already exists'];
    expect(enrichGcpOrgPolicyDiagnostics(raw)).toEqual(raw);

    // Separate errors (deny policy 429 + bucket 403) must not synthesize a Deny Admin error.
    const splitErrors = [
      'Error reading google_iam_deny_policy.state: googleapi: Error 429: Rate limit exceeded',
      'Error creating google_storage_bucket.data: googleapi: Error 403: Permission denied',
    ];
    expect(enrichGcpOrgPolicyDiagnostics(splitErrors)).toEqual(splitErrors);

    // Non-Cloud-Run domain restriction errors (e.g. backup observer SA grant) must not recommend project-wide Allow all.
    const nonWebDomainError = [
      'Error applying IAM policy for backup observer service account: constraints/iam.allowedPolicyMemberDomains',
    ];
    expect(enrichGcpOrgPolicyDiagnostics(nonWebDomainError)).toEqual(nonWebDomainError);
  });
});
