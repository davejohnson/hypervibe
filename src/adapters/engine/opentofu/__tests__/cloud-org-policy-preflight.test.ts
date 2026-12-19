import { describe, expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../../../domain/spec/spec.schema.js';
import { evaluateOrgPolicyPreflight } from '../../../../domain/ports/org-policy.port.js';
import { probeGcpOrgPolicies } from '../../../providers/gcp/gcp-org-preflight.js';
import { probeAwsOrgPolicies, simulatablePrincipalArn } from '../../../providers/aws/aws-org-preflight.js';
import { probeAzureOrgPolicies } from '../../../providers/azure/azure-org-preflight.js';

describe('cross-cloud org-policy pre-flight state machine and scanners', () => {
  it('enforces deterministic pre-flight state transitions (clear, auto_mitigated, partial, action_required)', () => {
    const clear = evaluateOrgPolicyPreflight({
      provider: 'gcp',
      checked: ['constraints/gcp.resourceLocations'],
      findings: [],
      unchecked: [],
    });
    expect(clear.status).toBe('clear');

    const mitigated = evaluateOrgPolicyPreflight({
      provider: 'gcp',
      checked: ['constraints/iam.disableServiceAccountKeyCreation'],
      findings: [],
      mitigations: [{
        code: 'gcp_keyless_impersonation_active',
        provider: 'gcp',
        policy: 'constraints/iam.disableServiceAccountKeyCreation',
        summary: 'Keyless impersonation active.',
      }],
      unchecked: [],
    });
    expect(mitigated.status).toBe('auto_mitigated');

    const partial = evaluateOrgPolicyPreflight({
      provider: 'gcp',
      checked: ['constraints/iam.disableServiceAccountKeyCreation'],
      findings: [],
      mitigations: mitigated.mitigations,
      unchecked: ['constraints/gcp.resourceLocations'],
    });
    expect(partial.status).toBe('partial');
    expect(partial.mitigations).toHaveLength(1);

    const actionRequired = evaluateOrgPolicyPreflight({
      provider: 'gcp',
      checked: ['constraints/gcp.resourceLocations'],
      findings: [{
        code: 'gcp_resource_locations_restricted',
        provider: 'gcp',
        policy: 'constraints/gcp.resourceLocations',
        severity: 'warning',
        summary: 'Blocked region',
        remediation: 'Pick an allowed region',
      }],
      mitigations: mitigated.mitigations,
      unchecked: ['roles/iam.denyAdmin'],
    });
    expect(actionRequired.status).toBe('action_required');
  });

  it('probes all GCP org policies in one shot, pre-fills commands, extracts allowed regions, and auto-mitigates keyless impersonation', async () => {
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-east1', managementState: 'project' },
          services: { web: { workloadKind: 'web', public: true } },
        },
      },
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('iam.allowedPolicyMemberDomains:getEffectivePolicy')) {
        return Response.json({
          spec: { rules: [{ values: { allowedValues: ['C01234567'] } }] },
        });
      }
      if (url.includes('iam.disableServiceAccountKeyCreation:getEffectivePolicy')) {
        return Response.json({
          spec: { rules: [{ enforce: true }] },
        });
      }
      if (url.includes('gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({
          spec: {
            rules: [
              { values: { allowedValues: ['in:canada-locations'] } },
              { values: { deniedValues: ['in:us-locations'] } },
            ],
          },
        });
      }
      if (url.includes('organizations/123456:testIamPermissions')) {
        return Response.json({ permissions: [] });
      }
      return new Response('not found', { status: 404 });
    });

    // When keyless impersonation is active, disableServiceAccountKeyCreation is auto-mitigated rather than a warning!
    const keylessResult = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      orgId: '123456',
      projectId: 'hls-staging-1',
      operatorEmail: 'dave@example.com',
      spec,
      environmentName: 'staging',
      useKeylessImpersonation: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(keylessResult.status).toBe('action_required');
    expect(keylessResult.mitigations.map((m) => m.code)).toEqual(['gcp_keyless_impersonation_active']);
    expect(keylessResult.findings.map((f) => f.code)).toEqual([
      'gcp_domain_restricted_sharing',
      'gcp_missing_org_deny_admin',
      'gcp_resource_locations_restricted',
    ]);
    const denyAdmin = keylessResult.findings.find((f) => f.code === 'gcp_missing_org_deny_admin');
    expect(denyAdmin?.command).toContain('gcloud organizations add-iam-policy-binding 123456');
    expect(denyAdmin?.command).toContain('user:dave@example.com');
    expect(denyAdmin?.command).toContain('roles/iam.denyAdmin');

    const domainRestricted = keylessResult.findings.find((f) => f.code === 'gcp_domain_restricted_sharing');
    expect(domainRestricted?.command).toContain('roles/orgpolicy.policyAdmin');

    const locationRestricted = keylessResult.findings.find((f) => f.code === 'gcp_resource_locations_restricted');
    expect(locationRestricted?.allowedLocations).toEqual(['in:canada-locations']);

    // When disableServiceAccountKeyCreation is the ONLY enforced policy and keyless is active -> auto_mitigated!
    const cleanCanadaSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: { web: { workloadKind: 'web', public: false } },
        },
      },
    });
    const autoMitigated = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      orgId: '123456',
      operatorEmail: 'dave@example.com',
      spec: cleanCanadaSpec,
      environmentName: 'staging',
      useKeylessImpersonation: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(autoMitigated.status).toBe('auto_mitigated');
    expect(autoMitigated.findings).toEqual([]);
    expect(autoMitigated.mitigations).toHaveLength(1);

    // Folder-owned project fallback (no orgId, queries projects/<projectId>)
    const folderFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('projects/folder-proj/policies/gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({ spec: { rules: [{ values: { deniedValues: ['in:us-locations'] } }] } });
      }
      if (url.includes('projects/folder-proj:testIamPermissions')) {
        return Response.json({ permissions: [] });
      }
      return new Response('not found', { status: 404 });
    });
    const folderResult = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      projectId: 'folder-proj',
      spec,
      environmentName: 'staging',
      useKeylessImpersonation: true,
      fetchImpl: folderFetch as unknown as typeof fetch,
    });
    expect(folderResult.findings.map((f) => f.code)).toEqual(expect.arrayContaining([
      'gcp_missing_org_deny_admin',
      'gcp_resource_locations_restricted',
    ]));

    // Existing project under an org reads effective policy at project scope (clearing org warning after project override!)
    const projectOverrideFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('projects/hls-staging-1/policies/iam.allowedPolicyMemberDomains:getEffectivePolicy')) {
        return Response.json({ spec: { rules: [{ allowAll: true }] } });
      }
      if (url.includes('projects/hls-staging-1/policies/gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({ spec: { rules: [{ values: { allowedValues: ['in:canada-locations', 'is:europe-north2'] } }] } });
      }
      if (url.includes('organizations/123456:testIamPermissions')) {
        return Response.json({ permissions: ['iam.denypolicies.create'] });
      }
      return new Response('not found', { status: 404 });
    });
    const caBucketSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'europe-north2', managementState: 'project' },
          services: { web: { workloadKind: 'web', public: true } },
          storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'CA', injectInto: ['web'] } },
        },
      },
    });
    const overriddenResult = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      orgId: '123456',
      projectId: 'hls-staging-1',
      projectExists: true,
      spec: caBucketSpec,
      environmentName: 'staging',
      useKeylessImpersonation: true,
      fetchImpl: projectOverrideFetch as unknown as typeof fetch,
    });
    expect(overriddenResult.status).toBe('clear');
    expect(overriddenResult.findings).toEqual([]);

    // Unknown in:<group> allowlist fails soft to unchecked instead of false-positive blocking
    const unknownGroupFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('gcp.resourceLocations:getEffectivePolicy')) {
        return Response.json({ spec: { rules: [{ values: { allowedValues: ['in:custom-enterprise-zones'] } }] } });
      }
      return new Response('not found', { status: 404 });
    });
    const unknownGroupRes = await probeGcpOrgPolicies({
      accessToken: 'test-token',
      orgId: '123456',
      spec: cleanCanadaSpec,
      environmentName: 'staging',
      useKeylessImpersonation: true,
      fetchImpl: unknownGroupFetch as unknown as typeof fetch,
    });
    expect(unknownGroupRes.status).toBe('partial');
    expect(unknownGroupRes.findings).toEqual([]);
    expect(unknownGroupRes.unchecked).toContain('constraints/gcp.resourceLocations');
  });

  it('probes AWS Organizations SCPs in us-east-1 (global IAM) and target region, ignoring non-SCP IAM denies', async () => {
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

    expect(simulatablePrincipalArn('arn:aws:sts::123456789012:assumed-role/AdminRole/alice')).toBe('arn:aws:iam::123456789012:role/AdminRole');
    expect(simulatablePrincipalArn('arn:aws:iam::123456789012:root')).toBeUndefined();

    expect(result.status).toBe('action_required');
    expect(simulate).toHaveBeenCalledWith(['iam:CreateAccessKey'], 'us-east-1');
    expect(simulate).toHaveBeenCalledWith(['ecs:CreateExpressGatewayService', 'ecs:CreateService', 's3:PutBucketPolicy'], 'ca-central-1');
    expect(result.findings.map((f) => f.code)).toEqual([
      'scp/deny-iam-key-creation',
      'scp/deny-region',
      'scp/deny-s3-bucket-policy',
    ]);

    // Non-SCP IAM explicit deny (AllowedByOrganizations: true) -> status clear, zero false SCP warnings
    const nonOrg = await probeAwsOrgPolicies({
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
    expect(nonOrg.status).toBe('clear');
    expect(nonOrg.findings).toEqual([]);
  });

  it('probes Azure subscription policyAssignments ($filter=atScope, honoring notScopes) and Entra app creation policy', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('page=2')) {
        return Response.json({
          value: [
            {
              name: 'allowed-locations',
              properties: {
                displayName: 'Allowed locations',
                enforcementMode: 'Default',
                parameters: {
                  effect: { value: 'Deny' },
                  listOfAllowedLocations: { value: ['eastus', 'westus2'] },
                },
              },
            },
          ],
        });
      }
      if (url.includes('/providers/Microsoft.Authorization/policyAssignments')) {
        expect(url).toContain('%24filter=atScope()');
        return Response.json({
          value: [
            {
              name: 'audit-only-locations',
              properties: {
                displayName: 'Audit locations',
                enforcementMode: 'Default',
                parameters: {
                  effect: { value: 'Audit' },
                  listOfAllowedLocations: { value: ['northeurope'] },
                },
              },
            },
            {
              name: 'excluded-sub',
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
          nextLink: 'https://management.azure.com/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/policyAssignments?api-version=2022-06-01&page=2',
        });
      }
      if (url.includes('/policies/authorizationPolicy')) {
        return Response.json({
          defaultUserRolePermissions: { allowedToCreateApps: false },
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

    expect(result.status).toBe('action_required');
    expect(result.findings.map((f) => f.code)).toEqual([
      'azure_entra_app_creation_restricted',
      'azure_policy_location_restricted',
    ]);
    expect(result.findings.find((f) => f.code === 'azure_policy_location_restricted')?.allowedLocations).toEqual(['eastus', 'westus2']);
  });

  it('fails soft to partial/unchecked (never false-positive blockers) when org-policy APIs are unpermitted across all three clouds', async () => {
    const denyFetch = vi.fn(async () => new Response('Forbidden', { status: 403 }));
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

    const gcpRes = await probeGcpOrgPolicies({
      accessToken: 'tok',
      orgId: '123456',
      spec: gcpSpec,
      environmentName: 'staging',
      useKeylessImpersonation: false,
      fetchImpl: denyFetch as unknown as typeof fetch,
    });
    expect(gcpRes.status).toBe('partial');
    expect(gcpRes.findings).toEqual([]);
    expect(gcpRes.unchecked.length).toBeGreaterThan(0);

    const awsRes = await probeAwsOrgPolicies({
      identityArn: 'arn:aws:iam::123456789012:root',
      region: 'us-east-1',
    });
    expect(awsRes.status).toBe('partial');
    expect(awsRes.findings).toEqual([]);
    expect(awsRes.unchecked).toEqual(['aws-organizations-scp']);

    const azureRes = await probeAzureOrgPolicies({
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      location: 'eastus2',
      armToken: 'arm',
      graphToken: 'graph',
      fetchImpl: denyFetch as unknown as typeof fetch,
    });
    expect(azureRes.status).toBe('partial');
    expect(azureRes.findings).toEqual([]);
    expect(azureRes.unchecked).toEqual(['azure-entra-authorization-policy', 'azure-policy-assignments']);
  });

  it('returns clear with zero network calls for a brand-new personal GCP project without an organization', async () => {
    const fetchMock = vi.fn();
    const res = await probeGcpOrgPolicies({
      accessToken: 'tok',
      projectId: 'brand-new-personal-proj',
      projectExists: false,
      region: 'us-central1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.status).toBe('clear');
    expect(res.findings).toEqual([]);
    expect(res.unchecked).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits a runnable project-scoped CLI sign-in command when static keys are blocked without keyless impersonation', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('iam.disableServiceAccountKeyCreation:getEffectivePolicy')) {
        return new Response(JSON.stringify({ spec: { rules: [{ enforce: true }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    const res = await probeGcpOrgPolicies({
      accessToken: 'tok',
      hypervibeProjectName: 'my-app',
      orgId: '123456',
      useKeylessImpersonation: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.findings).toContainEqual(expect.objectContaining({
      code: 'gcp_disable_sa_key_creation',
      command: 'hypervibe connections --project my-app --provider cloudrun --action login',
    }));
  });
});
