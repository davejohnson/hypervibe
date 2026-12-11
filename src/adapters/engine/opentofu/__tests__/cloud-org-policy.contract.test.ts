import { describe, expect, it } from 'vitest';
import { enrichCloudOrgPolicyDiagnostics } from '../gcp-org-diagnostics.js';

describe('cross-cloud organization policy failure diagnostics (#1224)', () => {
  it('enriches GCP organization policy and org-IAM failures without losing underlying errors', () => {
    const denyAdmin = enrichCloudOrgPolicyDiagnostics([
      'Error: google_iam_deny_policy.state: Error 403: Permission iam.denypolicies.create denied on resource',
    ]);
    expect(denyAdmin).toHaveLength(2);
    expect(denyAdmin[0]).toContain('roles/iam.denyAdmin');

    const domainRestricted = enrichCloudOrgPolicyDiagnostics([
      'Error: updating Cloud Run IAM policy for allUsers: One or more users named in the policy do not belong to a permitted customer (constraints/iam.allowedPolicyMemberDomains)',
    ]);
    expect(domainRestricted).toHaveLength(2);
    expect(domainRestricted[0]).toContain('Domain restricted sharing');

    const disableKeyCreation = enrichCloudOrgPolicyDiagnostics([
      'Error: creating service account key: constraints/iam.disableServiceAccountKeyCreation - key creation is not allowed',
    ]);
    expect(disableKeyCreation).toHaveLength(2);
    expect(disableKeyCreation[0]).toContain('keyless service-account impersonation');

    const resourceLocations = enrichCloudOrgPolicyDiagnostics([
      'Error: creating Cloud Run service: location northamerica-northeast2 violates organization policy constraints/gcp.resourceLocations',
    ]);
    expect(resourceLocations).toHaveLength(2);
    expect(resourceLocations[0]).toContain('constraints/gcp.resourceLocations');
  });

  it('enriches AWS Organizations SCP failures and avoids false region advice', () => {
    const awsKeyDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating IAM Access Key (hypervibe-local): operation error IAM: CreateAccessKey, AccessDeniedException: User is not authorized to perform: iam:CreateAccessKey with an explicit deny in a service control policy',
    ]);
    expect(awsKeyDiag).toHaveLength(2);
    expect(awsKeyDiag[0]).toContain('Service Control Policy');
    expect(awsKeyDiag[0]).toContain('iam:CreateAccessKey');

    const awsRegionDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating ECS Cluster: AccessDeniedException: not authorized to perform: ecs:CreateCluster in region eu-north-1 with an explicit deny in a service control policy',
    ]);
    expect(awsRegionDiag).toHaveLength(2);
    expect(awsRegionDiag[0]).toContain('Service Control Policy');
    expect(awsRegionDiag[0]).toMatch(/region/i);

    const awsNonRegionDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating EC2 instance: AccessDeniedException: not authorized to perform: ec2:RunInstances with an explicit deny in a service control policy',
    ]);
    expect(awsNonRegionDiag).toHaveLength(2);
    expect(awsNonRegionDiag[0]).toContain('Service Control Policy');
    expect(awsNonRegionDiag[0]).not.toMatch(/hosting\.region/i);

    const awsBucketDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: putting S3 Bucket Policy: AccessDenied: Access Denied with an explicit deny in a service control policy on s3:PutBucketPolicy',
    ]);
    expect(awsBucketDiag).toHaveLength(2);
    expect(awsBucketDiag[0]).toContain('S3');
  });

  it('enriches Azure Policy and Microsoft Entra ID tenant restriction failures', () => {
    const azurePolicyDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating Resource Group: Code="RequestDisallowedByPolicy" Message="Resource was disallowed by policy. Policy identifiers: Allowed locations"',
    ]);
    expect(azurePolicyDiag).toHaveLength(2);
    expect(azurePolicyDiag[0]).toContain('Azure Policy');
    expect(azurePolicyDiag[0]).toContain('portal.azure.com');

    const azureEntraDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: Microsoft Graph returned Authorization_RequestDenied: Insufficient privileges to complete the operation (Application creation is restricted by tenant policy)',
    ]);
    expect(azureEntraDiag).toHaveLength(2);
    expect(azureEntraDiag[0]).toContain('Entra');
  });

  it('leaves unrelated apply errors unchanged', () => {
    const unrelated = ['Error: timeout waiting for resource creation'];
    expect(enrichCloudOrgPolicyDiagnostics(unrelated)).toEqual(unrelated);
  });
});
