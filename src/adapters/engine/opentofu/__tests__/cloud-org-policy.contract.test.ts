import { describe, expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../../../domain/spec/spec.schema.js';
import { enrichCloudOrgPolicyDiagnostics } from '../gcp-org-diagnostics.js';
import { probeGcpOrgPolicies } from '../../../providers/gcp/gcp-org-preflight.js';
import { probeAwsOrgPolicies } from '../../../providers/aws/aws-org-preflight.js';
import { probeAzureOrgPolicies } from '../../../providers/azure/azure-org-preflight.js';

describe('cross-cloud organization policy diagnostics and pre-flight probes (#1224)', () => {
  it('enriches GCP, AWS SCP, and Azure Policy/Entra apply diagnostics without losing underlying errors', () => {
    // AWS SCP blocking IAM key creation
    const awsKeyDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating IAM Access Key (hypervibe-local): operation error IAM: CreateAccessKey, AccessDeniedException: User is not authorized to perform: iam:CreateAccessKey with an explicit deny in a service control policy',
    ]);
    expect(awsKeyDiag.length).toBe(2);
    expect(awsKeyDiag[0]).toContain('Service Control Policy');
    expect(awsKeyDiag[0]).toContain('iam:CreateAccessKey');

    // AWS SCP blocking unapproved region
    const awsRegionDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating ECS Cluster: AccessDeniedException: not authorized to perform: ecs:CreateCluster in region eu-north-1 with an explicit deny in a service control policy',
    ]);
    expect(awsRegionDiag.length).toBe(2);
    expect(awsRegionDiag[0]).toContain('Service Control Policy');
    expect(awsRegionDiag[0]).toMatch(/region/i);

    // Non-region AWS SCP deny (e.g. EC2 instance type) does NOT give wrong "change your region" advice
    const awsNonRegionDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating EC2 instance: AccessDeniedException: not authorized to perform: ec2:RunInstances with an explicit deny in a service control policy',
    ]);
    expect(awsNonRegionDiag.length).toBe(2);
    expect(awsNonRegionDiag[0]).toContain('Service Control Policy');
    expect(awsNonRegionDiag[0]).not.toMatch(/hosting\.region/i);

    // AWS SCP blocking S3 public bucket policy
    const awsBucketDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: putting S3 Bucket Policy: AccessDenied: Access Denied with an explicit deny in a service control policy on s3:PutBucketPolicy',
    ]);
    expect(awsBucketDiag.length).toBe(2);
    expect(awsBucketDiag[0]).toContain('S3');

    // Azure Policy RequestDisallowedByPolicy
    const azurePolicyDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: creating Resource Group: Code="RequestDisallowedByPolicy" Message="Resource was disallowed by policy. Policy identifiers: Allowed locations"',
    ]);
    expect(azurePolicyDiag.length).toBe(2);
    expect(azurePolicyDiag[0]).toContain('Azure Policy');
    expect(azurePolicyDiag[0]).toContain('portal.azure.com');

    // Azure Entra tenant restriction
    const azureEntraDiag = enrichCloudOrgPolicyDiagnostics([
      'Error: Microsoft Graph returned Authorization_RequestDenied: Insufficient privileges to complete the operation (Application creation is restricted by tenant policy)',
    ]);
    expect(azureEntraDiag.length).toBe(2);
    expect(azureEntraDiag[0]).toContain('Entra');
  });

  it('probes GCP organization policies up front for allowedPolicyMemberDomains, disableServiceAccountKeyCreation, denyAdmin, and resourceLocations', async () => {

    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2', managementState: 'project' },
          services: { web: { workloadKind: 'web', public: true } },
        },
      },
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('iam.allowedPolicyMemberDomains:getEffectivePolicy')) {
        return Response.json({
          name: 'organizations/123456/policies/iam.allowedPolicyMemberDomains',
          spec: { rules: [{ values: { allowedValues: ['C01234567'] } }] },
        });
      }
      if (url.includes('iam.disableServiceAccountKeyCreation:getEffectivePolicy')) {
        return Response.json({
          name: 'organizations/123456/policies/iam.disableServiceAccountKeyCreation',
          spec: { rules: [{ enforce: true }] },
        });
      }
      if (url.includes('gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({
          name: 'organizations/123456/policies/gcp.resourceLocations',
          spec: { rules: [{ values: { deniedValues: ['in:northamerica-northeast2-locations'] } }] },
        });
      }
      if (url.includes('organizations/123456:testIamPermissions')) {
        return Response.json({ permissions: [] });
      }
      return new Response('not found', { status: 404 });
    });

    const result = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      orgId: '123456',
      spec,
      environmentName: 'staging',
      useKeylessImpersonation: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const codes = result.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining([
      'gcp_domain_restricted_sharing',
      'gcp_disable_sa_key_creation',
      'gcp_missing_org_deny_admin',
      'gcp_resource_locations_restricted',
    ]));

    // Geographic location group deny (in:us-locations) + folder-owned project (no orgId, uses projectId)
    const usSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-east1', managementState: 'project' },
          services: { web: { workloadKind: 'web', public: false } },
        },
      },
    });
    const folderFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({ spec: { rules: [{ values: { deniedValues: ['in:us-locations'] } }] } });
      }
      if (url.includes('projects/folder-proj:testIamPermissions')) {
        return Response.json({ permissions: [] });
      }
      return new Response('not found', { status: 404 });
    });
    const folderRes = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      projectId: 'folder-proj',
      spec: usSpec,
      environmentName: 'staging',
      fetchImpl: folderFetch as unknown as typeof fetch,
    });
    expect(folderRes.findings.map((f) => f.code)).toEqual(expect.arrayContaining([
      'gcp_missing_org_deny_admin',
      'gcp_resource_locations_restricted',
    ]));
  });

  it('probes AWS Organizations SCP restrictions up front for IAM key creation, region, and S3 bucket policy', async () => {

    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'aws', region: 'ca-central-1' },
          services: { web: { workloadKind: 'web' } },
          storage: { uploads: { provider: 's3', type: 'bucket', region: 'ca-central-1', injectInto: ['web'] } },
        },
      },
    });

    const simulate = vi.fn(async (actions: string[], _region: string) =>
      actions.map((action) => ({
        EvalActionName: action,
        EvalDecision: 'explicitDeny' as const,
        OrganizationsDecisionDetail: { AllowedByOrganizations: false },
      }))
    );

    const result = await probeAwsOrgPolicies({
      identityArn: 'arn:aws:iam::123456789012:user/admin',
      region: 'ca-central-1',
      spec,
      environmentName: 'staging',
      simulateActions: simulate,
    });

    // Verifies IAM key creation is simulated in us-east-1 and regional actions in ca-central-1
    expect(simulate).toHaveBeenCalledWith(['iam:CreateAccessKey'], 'us-east-1');
    expect(simulate).toHaveBeenCalledWith(['ecs:CreateService', 's3:PutBucketPolicy'], 'ca-central-1');

    const codes = result.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining([
      'scp/deny-iam-key-creation',
      'scp/deny-region',
      'scp/deny-s3-bucket-policy',
    ]));

    // Non-SCP explicit IAM deny (AllowedByOrganizations: true) is NOT mislabelled as an org SCP
    const nonOrgResult = await probeAwsOrgPolicies({
      identityArn: 'arn:aws:iam::123456789012:user/admin',
      region: 'ca-central-1',
      spec,
      environmentName: 'staging',
      simulateActions: async (actions) => actions.map((action) => ({
        EvalActionName: action,
        EvalDecision: 'explicitDeny',
        OrganizationsDecisionDetail: { AllowedByOrganizations: true },
      })),
    });
    expect(nonOrgResult.findings).toEqual([]);
  });

  it('probes Azure Policy location restrictions and Entra tenant app-creation restrictions up front', async () => {

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/providers/Microsoft.Authorization/policyAssignments')) {
        expect(url).toContain('%24filter=atScope()');
        return Response.json({
          value: [
            {
              name: 'allowed-locations',
              properties: {
                displayName: 'Allowed locations',
                enforcementMode: 'Default',
                parameters: {
                  listOfAllowedLocations: { value: ['eastus', 'westus2'] },
                },
              },
            },
            {
              name: 'excluded-subscription-policy',
              properties: {
                displayName: 'Excluded policy',
                enforcementMode: 'Default',
                notScopes: ['/subscriptions/00000000-0000-0000-0000-000000000001'],
                parameters: {
                  listOfAllowedLocations: { value: ['westeurope'] },
                },
              },
            },
          ],
        });
      }
      if (url.includes('/policies/authorizationPolicy')) {
        return Response.json({
          defaultUserRolePermissions: {
            allowedToCreateApps: false,
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const result = await probeAzureOrgPolicies({
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      location: 'canadacentral',
      armToken: 'arm-token',
      graphToken: 'graph-token',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const codes = result.findings.map((f) => f.code);
    expect(codes).toEqual([
      'azure_policy_location_restricted',
      'azure_entra_app_creation_restricted',
    ]);
  });

  it('fails soft to unchecked (never false-positive blockers) when org-policy APIs are unpermitted or unreachable across all three clouds', async () => {
    const gcpSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1', managementState: 'project' },
          services: { web: { workloadKind: 'web', public: true } },
        },
      },
    });
    const denyFetch = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    const gcpRes = await probeGcpOrgPolicies({
      accessToken: 'tok',
      orgId: '123456',
      spec: gcpSpec,
      environmentName: 'staging',
      useKeylessImpersonation: false,
      fetchImpl: denyFetch as unknown as typeof fetch,
    });
    expect(gcpRes.findings).toEqual([]);
    expect(gcpRes.unchecked.length).toBeGreaterThan(0);

    const awsRes = await probeAwsOrgPolicies({
      identityArn: 'arn:aws:iam::123456789012:root',
      region: 'us-east-1',
    });
    expect(awsRes.findings).toEqual([]);
    expect(awsRes.unchecked.length).toBeGreaterThan(0);

    const azureRes = await probeAzureOrgPolicies({
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      location: 'eastus2',
      armToken: 'arm',
      graphToken: 'graph',
      fetchImpl: denyFetch as unknown as typeof fetch,
    });
    expect(azureRes.findings).toEqual([]);
    expect(azureRes.unchecked.length).toBeGreaterThan(0);
  });
});
