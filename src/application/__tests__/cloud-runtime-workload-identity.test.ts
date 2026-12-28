import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { gcpScopedServices, gcpSecretScopeDescriptor } from '../../domain/services/gcp-secret-scope.js';
import { buildAwsEngineInput } from '../infrastructure-engine-aws.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { awsWorkloadRoleArn } from '../../adapters/providers/aws/aws-secret-scope.js';
import { appBoundaryDocument } from '../../adapters/providers/aws/aws-setup.client.js';
import { buildAzureEngineInput } from '../infrastructure-engine-azure.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { azureEntraOidcIssuer } from '../../adapters/providers/azure/azure-ops.client.js';
import { engineOutsideKeys } from '../engine-secrets.js';
import { checkFederatedSecretConflicts, missingOutsideKeysMessage, planEngineSecrets } from '../engine-shared.js';
import {
  ANTHROPIC_WIF_DEFAULT_AUDIENCE,
  ANTHROPIC_WIF_SETUP_URL,
  GCP_OIDC_ISSUER,
  hasGcpNativeFederatedGemini,
  OPENAI_WIF_DEFAULT_AUDIENCE,
  OPENAI_WIF_SETUP_URL,
} from '../../domain/services/workload-identity-federation.js';
import {
  CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES,
  VERTEX_AI_PREPARE_ADDON,
} from '../../domain/services/cloud-prepare.js';
import { buildGcpPreparationConfiguration } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { readGoogleProjectManagementAccess } from '../../adapters/providers/gcp/gcp-project-management-access.js';

function multiCloudSpec(secrets: Record<string, unknown>, extraEnvs: Record<string, unknown> = {}) {
  return projectSpecSchema.parse({
    version: 1,
    project: 'demo-app',
    secrets,
    environments: {
      gcp: {
        hosting: { provider: 'cloudrun', region: 'us-central1' },
        services: {
          web: { workloadKind: 'web' },
          worker: { workloadKind: 'worker' },
        },
      },
      aws: {
        hosting: { provider: 'aws', region: 'us-east-1' },
        services: {
          web: { workloadKind: 'web' },
          worker: { workloadKind: 'worker' },
        },
      },
      azure: {
        hosting: { provider: 'azure', region: 'eastus' },
        services: {
          web: { workloadKind: 'web' },
          worker: { workloadKind: 'worker' },
        },
      },
      ...extraEnvs,
    },
  });
}

describe('cloud runtime workload OIDC federation (GCP, AWS, Azure -> OpenAI & Anthropic)', () => {
  describe('spec schema rules for cloud runtime environments', () => {
    it('accepts federated OpenAI and Anthropic credentials on GCP, AWS, and Azure including service scoping', () => {
      const spec = multiCloudSpec({
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['gcp', 'aws'],
          federation: {
            identityProviderId: 'wip_cloud_1',
            serviceAccountId: 'sa_cloud_2',
          },
        },
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['gcp', 'aws'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_worker_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
            serviceAccountId: 'svac_worker_1',
            workspaceId: 'wrkspc_prod_1',
          },
        },
        AZURE_OPENAI: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['azure'],
          federation: {
            identityProviderId: 'wip_az_1',
            serviceAccountId: 'sa_az_2',
            audience: 'api://00000000-1111-2222-3333-444444444444',
          },
        },
        AZURE_ANTHROPIC: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['azure'],
          federation: {
            federationRuleId: 'fdrl_az_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
            audience: '00000000-1111-2222-3333-444444444444',
          },
        },
      });
      expect(engineOutsideKeys(spec, 'gcp')).toEqual([]);
      expect(engineOutsideKeys(spec, 'aws')).toEqual([]);
      expect(engineOutsideKeys(spec, 'azure')).toEqual([]);
    });

    it('rejects Azure federated credentials without a valid Entra app registration audience', () => {
      expect(() => multiCloudSpec({
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['azure'],
          federation: {
            federationRuleId: 'fdrl_az_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
          },
        },
      })).toThrow(/Microsoft Entra app registration/i);

      expect(() => multiCloudSpec({
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['azure'],
          federation: {
            identityProviderId: 'wip_az_1',
            serviceAccountId: 'sa_az_2',
          },
        },
      })).toThrow(/Microsoft Entra Application ID URI/i);
    });

    it('rejects declaring a conflicting static secret or colliding envVar in the same runtime environment', () => {
      expect(() => multiCloudSpec({
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['gcp'],
          federation: {
            federationRuleId: 'fdrl_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
          },
        },
        ANTHROPIC_AUTH_TOKEN: {
          principal: 'github:dave',
          environments: ['gcp'],
        },
      })).toThrow(/override workload identity federation/i);

      expect(() => multiCloudSpec(
        {
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            environments: ['gcp'],
            federation: {
              identityProviderId: 'wip_1',
              serviceAccountId: 'sa_2',
            },
          },
        },
        {
          gcp: {
            hosting: { provider: 'cloudrun', region: 'us-central1' },
            envVars: { OPENAI_IDENTITY_PROVIDER_ID: 'manual_dup' },
            services: { web: { workloadKind: 'web' } },
          },
        }
      )).toThrow(/injected automatically by federated credential/i);

      expect(() => multiCloudSpec(
        {
          ANTHROPIC_API_KEY: {
            ownership: 'federated',
            provider: 'anthropic',
            environments: ['gcp'],
            services: ['worker'],
            federation: {
              federationRuleId: 'fdrl_1',
              organizationId: '11111111-1111-1111-1111-111111111111',
            },
          },
        },
        {
          gcp: {
            hosting: { provider: 'cloudrun', region: 'us-central1', gcpRuntimeSecretGrants: 'per-secret' },
            services: { web: { workloadKind: 'web' }, worker: { workloadKind: 'worker' } },
          },
        }
      )).toThrow(/cannot be combined with gcpRuntimeSecretGrants/i);
    });
  });

  describe('GCP Cloud Run engine configuration', () => {
    it('injects non-secret OpenAI/Anthropic federation env vars with service scoping and no Secret Manager refs', () => {
      const spec = multiCloudSpec({
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['gcp'],
          federation: {
            identityProviderId: 'wip_gcp_1',
            serviceAccountId: 'sa_gcp_2',
          },
        },
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['gcp'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_gcp_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
            workspaceId: 'wrkspc_gcp_1',
          },
        },
      });

      const input = buildEngineInput(spec, 'gcp', {
        gcpProjectId: 'demo-gcp-proj',
        region: 'us-central1',
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        resourceNameFor: (svc) => `demo-gcp-${svc}`,
      });
      const config = buildCloudRunConfiguration(input);
      const cloudrun = config.files['cloudrun.tf.json'] as {
        resource: { google_cloud_run_v2_service: Record<string, { template: Array<{ containers: Array<{ env?: Array<{ name: string; value?: string; value_source?: unknown }> }> }> }> };
      };
      const workerpools = config.files['workerpools.tf.json'] as {
        resource: { google_cloud_run_v2_worker_pool: Record<string, { template: Array<{ containers: Array<{ env?: Array<{ name: string; value?: string; value_source?: unknown }> }> }> }> };
      };

      const webEnv = cloudrun.resource.google_cloud_run_v2_service.web!.template[0]!.containers[0]!.env ?? [];
      expect(webEnv).toContainEqual({ name: 'OPENAI_IDENTITY_PROVIDER_ID', value: 'wip_gcp_1' });
      expect(webEnv).toContainEqual({ name: 'OPENAI_SERVICE_ACCOUNT_ID', value: 'sa_gcp_2' });
      expect(webEnv).toContainEqual({ name: 'OPENAI_WIF_AUDIENCE', value: OPENAI_WIF_DEFAULT_AUDIENCE });
      expect(webEnv.some((item) => item.name === 'ANTHROPIC_FEDERATION_RULE_ID')).toBe(false);
      expect(webEnv.some((item) => item.name === 'OPENAI_API_KEY')).toBe(false);

      const workerEnv = workerpools.resource.google_cloud_run_v2_worker_pool.worker!.template[0]!.containers[0]!.env ?? [];
      expect(workerEnv).toContainEqual({ name: 'OPENAI_IDENTITY_PROVIDER_ID', value: 'wip_gcp_1' });
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_FEDERATION_RULE_ID', value: 'fdrl_gcp_1' });
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_ORGANIZATION_ID', value: '11111111-1111-1111-1111-111111111111' });
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_WORKSPACE_ID', value: 'wrkspc_gcp_1' });
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_WIF_AUDIENCE', value: ANTHROPIC_WIF_DEFAULT_AUDIENCE });
      expect(workerEnv.some((item) => item.value_source !== undefined)).toBe(false);
    });
  });

  describe('AWS ECS engine configuration', () => {
    function buildAwsConfigFor(spec: ReturnType<typeof multiCloudSpec>) {
      const input = buildAwsEngineInput(
        spec,
        'aws',
        {
          connection: { accountId: '123456789012', region: 'us-east-1' },
          prefix: 'hv-demo-aws',
          parameterPath: '/hypervibe/env-aws/',
          environment: { id: 'env-aws', platformBindings: {} },
          shared: { clusterArn: '', placement: 'app' },
          database: { name: 'app' },
        } as Parameters<typeof buildAwsEngineInput>[2],
        { secretKeys: [], image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/hv-demo-aws:v1' }
      );
      return buildAwsConfiguration(input);
    }

    it('injects non-secret federation env vars and grants least-privilege sts:GetWebIdentityToken scoped to declared audiences', () => {
      const spec = multiCloudSpec({
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['aws'],
          federation: {
            identityProviderId: 'wip_aws_1',
            serviceAccountId: 'sa_aws_2',
          },
        },
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['aws'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_aws_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
          },
        },
      });
      const config = buildAwsConfigFor(spec);
      const base = config.files['base.tf.json'] as {
        resource: { aws_iam_role_policy: Record<string, { policy: string }> };
      };
      const sharedPolicy = JSON.parse(base.resource.aws_iam_role_policy.runtime!.policy) as {
        Statement: Array<{ Sid?: string; Action?: unknown; Condition?: Record<string, Record<string, unknown>> }>;
      };
      // Shared runtime role receives only the unscoped OpenAI audience (never worker-only Anthropic).
      expect(sharedPolicy.Statement.find((stmt) => stmt.Sid === 'OutboundWebIdentity')).toEqual({
        Sid: 'OutboundWebIdentity',
        Effect: 'Allow',
        Action: 'sts:GetWebIdentityToken',
        Resource: '*',
        Condition: {
          'ForAllValues:StringEquals': {
            'sts:IdentityTokenAudience': [OPENAI_WIF_DEFAULT_AUDIENCE],
          },
          NumericLessThanEquals: { 'sts:DurationSeconds': 900 },
        },
      });
      // Worker gets its own role receiving both the shared OpenAI audience and worker-only Anthropic audience.
      const workerPolicy = JSON.parse(base.resource.aws_iam_role_policy.service_worker!.policy) as {
        Statement: Array<{ Sid?: string; Action?: unknown; Condition?: Record<string, Record<string, unknown>> }>;
      };
      expect(workerPolicy.Statement.find((stmt) => stmt.Sid === 'OutboundWebIdentity')).toEqual({
        Sid: 'OutboundWebIdentity',
        Effect: 'Allow',
        Action: 'sts:GetWebIdentityToken',
        Resource: '*',
        Condition: {
          'ForAllValues:StringEquals': {
            'sts:IdentityTokenAudience': [ANTHROPIC_WIF_DEFAULT_AUDIENCE, OPENAI_WIF_DEFAULT_AUDIENCE],
          },
          NumericLessThanEquals: { 'sts:DurationSeconds': 900 },
        },
      });

      const tasksJson = JSON.stringify(config.files);
      expect(tasksJson).toContain('OPENAI_IDENTITY_PROVIDER_ID');
      expect(tasksJson).toContain('wip_aws_1');
      expect(tasksJson).toContain('ANTHROPIC_FEDERATION_RULE_ID');
      expect(tasksJson).toContain('fdrl_aws_1');
      expect(tasksJson).not.toContain('OPENAI_API_KEY');
      expect(tasksJson).not.toContain('ANTHROPIC_API_KEY');
    });

    it('adds zero sts:GetWebIdentityToken permissions when no federated credential is declared (upgrade safety)', () => {
      const spec = multiCloudSpec({});
      const config = buildAwsConfigFor(spec);
      const base = config.files['base.tf.json'] as {
        resource: { aws_iam_role_policy: { runtime: { policy: string } } };
      };
      expect(base.resource.aws_iam_role_policy.runtime.policy).not.toContain('GetWebIdentityToken');
    });

    it('isolates worker-only federated OIDC to a dedicated role and allows sts:GetWebIdentityToken in both role policy and permissions boundary', () => {
      type IamStatement = { Effect?: string; Action?: string | string[]; Resource?: string | string[]; Condition?: Record<string, Record<string, unknown>> };
      type IamPolicy = { Statement: IamStatement[] };
      const policyAllowsWebIdentityToken = (policy: IamPolicy, audience: string, durationSeconds: number): boolean => {
        const matches = (stmt: IamStatement): boolean => {
          const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
          if (!actions.includes('sts:GetWebIdentityToken') && !actions.includes('sts:*') && !actions.includes('*')) return false;
          const resources = Array.isArray(stmt.Resource) ? stmt.Resource : stmt.Resource ? [stmt.Resource] : [];
          if (!resources.includes('*')) return false;
          const cond = stmt.Condition ?? {};
          const audCond = cond['ForAllValues:StringEquals']?.['sts:IdentityTokenAudience'];
          if (audCond !== undefined) {
            const allowedAudiences = Array.isArray(audCond) ? audCond : [audCond];
            if (!allowedAudiences.includes(audience)) return false;
          }
          const maxDur = cond.NumericLessThanEquals?.['sts:DurationSeconds'];
          if (typeof maxDur === 'number' && durationSeconds > maxDur) return false;
          return true;
        };
        const denied = policy.Statement.some((stmt) => stmt.Effect === 'Deny' && matches(stmt));
        const allowed = policy.Statement.some((stmt) => stmt.Effect === 'Allow' && matches(stmt));
        return allowed && !denied;
      };

      const spec = multiCloudSpec({
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['aws'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_worker_only',
            organizationId: '11111111-1111-1111-1111-111111111111',
          },
        },
      });
      const input = buildAwsEngineInput(
        spec,
        'aws',
        {
          connection: { accountId: '123456789012', region: 'us-east-1' },
          prefix: 'hv-demo-aws',
          parameterPath: '/hypervibe/env-aws/',
          environment: { id: 'env-aws', platformBindings: {} },
          shared: { clusterArn: '', placement: 'app' },
          database: { name: 'app' },
        } as Parameters<typeof buildAwsEngineInput>[2],
        { secretKeys: [], image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/hv-demo-aws:v1' }
      );
      const config = buildAwsConfiguration(input);
      const base = config.files['base.tf.json'] as {
        resource: {
          aws_iam_role: Record<string, { name: string; permissions_boundary: string }>;
          aws_iam_role_policy: Record<string, { policy: string }>;
        };
      };

      // Worker gets its own IAM role while sibling web stays on the shared runtime role.
      expect(base.resource.aws_iam_role.service_worker).toBeDefined();
      expect(base.resource.aws_iam_role.service_worker!.name).toBe('hv-demo-aws-worker-rt');
      expect(base.resource.aws_iam_role.runtime!.name).toBe('hv-demo-aws-runtime');

      const boundary = appBoundaryDocument() as unknown as IamPolicy;
      const workerPolicy = JSON.parse(base.resource.aws_iam_role_policy.service_worker!.policy) as IamPolicy;
      const sharedPolicy = JSON.parse(base.resource.aws_iam_role_policy.runtime!.policy) as IamPolicy;

      // Effective AWS IAM permission requires BOTH the role policy AND the permissions boundary to allow.
      expect(
        policyAllowsWebIdentityToken(workerPolicy, ANTHROPIC_WIF_DEFAULT_AUDIENCE, 300)
        && policyAllowsWebIdentityToken(boundary, ANTHROPIC_WIF_DEFAULT_AUDIENCE, 300)
      ).toBe(true);
      // Sibling web service must NOT be able to mint an Anthropic token.
      expect(policyAllowsWebIdentityToken(sharedPolicy, ANTHROPIC_WIF_DEFAULT_AUDIENCE, 300)).toBe(false);
      // Duration above the 900s ceiling is blocked by both policies.
      expect(policyAllowsWebIdentityToken(boundary, ANTHROPIC_WIF_DEFAULT_AUDIENCE, 3600)).toBe(false);

      // Release/CI paths resolve and allow passing the worker's dedicated role ARN.
      expect(awsWorkloadRoleArn(spec, 'aws', { accountId: '123456789012', prefix: 'hv-demo-aws' }, 'worker', 'hv-demo-aws-worker'))
        .toBe('arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-aws-worker-rt');
      expect(awsWorkloadRoleArn(spec, 'aws', { accountId: '123456789012', prefix: 'hv-demo-aws' }, 'web', 'hv-demo-aws-web'))
        .toBe('arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-aws-runtime');
      const ciConfig = buildAwsConfiguration({
        ...input,
        ci: { repository: 'acme/demo', branch: 'main', environmentName: 'aws' },
      });
      const ciFile = ciConfig.files['ci.tf.json'] as {
        resource: { aws_iam_role_policy: { ci: { policy: string } } };
      };
      const ciStatements = (JSON.parse(ciFile.resource.aws_iam_role_policy.ci.policy) as IamPolicy).Statement;
      const passRoles = ciStatements.find((stmt) => (stmt as { Sid?: string }).Sid === 'PassRuntimeRole');
      expect(passRoles?.Resource).toContain('arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-aws-worker-rt');
      expect(passRoles?.Resource).toContain('arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-aws-runtime');
    });

    it('isolates worker-only federated OIDC into dedicated runtime identities on GCP and Azure as well', () => {
      const spec = multiCloudSpec({
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['gcp', 'azure'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_worker_only',
            organizationId: '11111111-1111-1111-1111-111111111111',
            audience: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          },
        },
      });

      // GCP: worker gets its own service account while sibling web stays on the shared runtime SA.
      expect(gcpScopedServices(spec, 'gcp')).toEqual(['worker']);
      const gcpDescriptor = gcpSecretScopeDescriptor({
        spec,
        gcpProjectId: 'demo-gcp-proj',
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        environments: [{ name: 'gcp', boundWorkloads: ['web', 'worker'], applied: {} }],
      });
      expect(gcpDescriptor.identities.map((id) => `${id.environment}/${id.service}`)).toEqual(['gcp/worker']);
      expect(gcpDescriptor.runtimeExcludedSecretIds).toEqual([]);

      // Azure: worker gets its own User-Assigned Managed Identity while sibling web stays on runtime.
      const azInput = buildAzureEngineInput(
        spec,
        'azure',
        {
          connection: {
            tenantId: '22222222-2222-2222-2222-222222222222',
            subscriptionId: '33333333-3333-3333-3333-333333333333',
            resourceGroup: 'hv-demo',
            location: 'eastus',
            deployPrincipalId: '44444444-4444-4444-4444-444444444444',
          },
          prefix: 'hv-demo-az',
          shared: {
            prefix: 'hv-demo',
            registryId: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.ContainerRegistry/registries/hvdemo',
            registryLoginServer: 'hvdemo.azurecr.io',
            appsEnvironmentId: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.App/managedEnvironments/hvdemo',
          },
          vault: {
            id: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.KeyVault/vaults/hvdemokv',
            uri: 'https://hvdemokv.vault.azure.net/',
          },
          environment: { id: 'env-az', platformBindings: {} },
        } as Parameters<typeof buildAzureEngineInput>[2],
        { secretKeys: [], image: 'hvdemo.azurecr.io/app:v1' }
      );
      const azConfig = buildAzureEnvironmentConfiguration(azInput);
      const azBase = azConfig.files['base.tf.json'] as {
        resource: { azurerm_user_assigned_identity: Record<string, { name: string }> };
      };
      const azApps = azConfig.files['apps.tf.json'] as {
        resource: { azurerm_container_app: Record<string, { identity: Array<{ identity_ids: string[] }> }> };
      };
      expect(azBase.resource.azurerm_user_assigned_identity.app_worker).toBeDefined();
      expect(azApps.resource.azurerm_container_app.worker!.identity[0]!.identity_ids)
        .toEqual(['${azurerm_user_assigned_identity.app_worker.id}']);
      expect(azApps.resource.azurerm_container_app.web!.identity[0]!.identity_ids)
        .toEqual(['${azurerm_user_assigned_identity.runtime.id}']);
    });
  });

  describe('Azure Container Apps engine configuration', () => {
    it('injects non-secret OpenAI/Anthropic federation env vars alongside AZURE_CLIENT_ID with no Key Vault secret refs', () => {
      const spec = multiCloudSpec({
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['azure'],
          federation: {
            identityProviderId: 'wip_az_1',
            serviceAccountId: 'sa_az_2',
            audience: 'api://00000000-1111-2222-3333-444444444444',
          },
        },
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['azure'],
          services: ['worker'],
          federation: {
            federationRuleId: 'fdrl_az_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
            audience: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          },
        },
      });

      const input = buildAzureEngineInput(
        spec,
        'azure',
        {
          connection: {
            tenantId: '22222222-2222-2222-2222-222222222222',
            subscriptionId: '33333333-3333-3333-3333-333333333333',
            resourceGroup: 'hv-demo',
            location: 'eastus',
            deployPrincipalId: '44444444-4444-4444-4444-444444444444',
          },
          prefix: 'hv-demo-az',
          shared: {
            prefix: 'hv-demo',
            registryId: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.ContainerRegistry/registries/hvdemo',
            registryLoginServer: 'hvdemo.azurecr.io',
            appsEnvironmentId: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.App/managedEnvironments/hvdemo',
          },
          vault: {
            id: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/hv-demo/providers/Microsoft.KeyVault/vaults/hvdemokv',
            uri: 'https://hvdemokv.vault.azure.net/',
          },
          environment: { id: 'env-az', platformBindings: {} },
        } as Parameters<typeof buildAzureEngineInput>[2],
        { secretKeys: [], image: 'hvdemo.azurecr.io/app:v1' }
      );

      const config = buildAzureEnvironmentConfiguration(input);
      const apps = config.files['apps.tf.json'] as {
        resource: { azurerm_container_app: Record<string, { template: Array<{ container: Array<{ env: Array<{ name: string; value?: string; secret_name?: string }> }> }> }> };
      };

      const webEnv = apps.resource.azurerm_container_app.web!.template[0]!.container[0]!.env;
      expect(webEnv).toContainEqual({ name: 'OPENAI_IDENTITY_PROVIDER_ID', value: 'wip_az_1' });
      expect(webEnv).toContainEqual({ name: 'OPENAI_WIF_AUDIENCE', value: 'api://00000000-1111-2222-3333-444444444444' });
      expect(webEnv.some((item) => item.name === 'AZURE_CLIENT_ID')).toBe(true);
      expect(webEnv.some((item) => item.name === 'ANTHROPIC_FEDERATION_RULE_ID')).toBe(false);

      const workerEnv = apps.resource.azurerm_container_app.worker!.template[0]!.container[0]!.env;
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_FEDERATION_RULE_ID', value: 'fdrl_az_1' });
      expect(workerEnv).toContainEqual({ name: 'ANTHROPIC_WIF_AUDIENCE', value: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      expect(workerEnv.some((item) => item.secret_name !== undefined)).toBe(false);
    });
  });

  describe('conflict detection and keyless-first guidance across all three clouds', () => {
    it.each(['aws', 'azure'] as const)('reviews the exact imported key after the %s workload switches', async provider => {
      const key = 'OPENAI_API_KEY';
      const spec = multiCloudSpec({ [key]: {
        ownership: 'federated', provider: 'openai', environments: [provider],
        federation: { identityProviderId: 'idp_demo', serviceAccountId: 'sa_demo',
          ...(provider === 'azure' && { audience: 'api://00000000-1111-2222-3333-444444444444' }) },
      } });
      const result = await planEngineSecrets({
        spec, environmentName: provider, storeName: provider, importedSecrets: [key],
        outside: [], generated: [], observe: async () => 'present',
        action: () => { throw new Error('No key generation expected'); },
        retirement: {
          scope: provider === 'aws' ? { accountId: '123456789012' } : { subscriptionId: 'subscription' },
          owned: new Set([key]), destination: name => '/demo/' + name,
          inspect: async () => ({ version: 'reviewed-generation' }),
        },
      });
      expect(result).toMatchObject({ actions: [], retirements: [{
        type: 'destroy', requiresConfirm: true, resource: { provider, name: key },
        metadata: { destination: '/demo/OPENAI_API_KEY', version: 'reviewed-generation' },
      }] });
    });

    it('blocks when a conflicting static secret exists or cannot be observed, and passes when absent', async () => {
      const spec = multiCloudSpec({
        ANTHROPIC_API_KEY: {
          ownership: 'federated',
          provider: 'anthropic',
          environments: ['aws'],
          federation: {
            federationRuleId: 'fdrl_1',
            organizationId: '11111111-1111-1111-1111-111111111111',
          },
        },
      });

      const presentConflict = await checkFederatedSecretConflicts({
        spec,
        environmentName: 'aws',
        storeName: 'AWS Parameter Store',
        observe: async (key) => (key === 'ANTHROPIC_AUTH_TOKEN' ? 'present' : 'absent'),
      });
      expect(presentConflict?.blocked[0]).toContain('ANTHROPIC_AUTH_TOKEN');
      expect(presentConflict?.blocked[0]).toContain('override workload identity federation');

      const unknownConflict = await checkFederatedSecretConflicts({
        spec,
        environmentName: 'aws',
        storeName: 'AWS Parameter Store',
        observe: async () => ({ unknown: 'SSM AccessDenied' }),
      });
      expect(unknownConflict?.blocked[0]).toContain('SSM AccessDenied');

      const clean = await planEngineSecrets({
        spec,
        storeName: 'AWS Parameter Store',
        environmentName: 'aws',
        generated: [],
        outside: [],
        observe: async () => 'absent',
        action: (key) => ({ id: `secret:${key}`, type: 'noop', verified: true, resource: { kind: 'secret', name: key, provider: 'aws' }, reason: 'ok' }),
      });
      expect('blocked' in clean).toBe(false);
    });

    it('directs multi-service Google apps to verified service setup without suggesting shared trust', () => {
      const hint = missingOutsideKeysMessage('prod', ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'], undefined, undefined, {
        hostingProvider: 'cloudrun', gcpServiceAccountEmail: 'shared@my-proj.iam.gserviceaccount.com',
        gcpChooseService: true,
      });
      expect(hint).not.toContain('shared@');
      expect(hint).toContain('provider="openai"');
      expect(hint).toContain('provider="anthropic"');
      expect(hint).toContain('service=');
    });

    it('offers keyless OIDC setup with cloud-specific issuer and claims before static keys on GCP, AWS, and Azure', () => {
      const gcpMsg = missingOutsideKeysMessage('prod', ['OPENAI_API_KEY'], undefined, undefined, {
        hostingProvider: 'cloudrun',
        gcpServiceAccountEmail: 'hv-runtime@my-proj.iam.gserviceaccount.com',
      });
      expect(gcpMsg).toContain(OPENAI_WIF_SETUP_URL);
      expect(gcpMsg).toContain(GCP_OIDC_ISSUER);
      expect(gcpMsg).toContain('hv-runtime@my-proj.iam.gserviceaccount.com');
      expect(gcpMsg).toContain('Fallback:');

      const awsMsg = missingOutsideKeysMessage('prod', ['ANTHROPIC_API_KEY'], undefined, undefined, {
        hostingProvider: 'aws',
        awsRoleArn: 'arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-runtime',
      });
      expect(awsMsg).toContain(ANTHROPIC_WIF_SETUP_URL);
      expect(awsMsg).toContain('tokens.sts.global.api.aws');
      expect(awsMsg).toContain('arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-runtime');
      expect(awsMsg).toContain('sts:GetWebIdentityToken');

      const azureMsg = missingOutsideKeysMessage('prod', ['OPENAI_API_KEY'], undefined, undefined, {
        hostingProvider: 'azure',
        azureTenantId: '22222222-2222-2222-2222-222222222222',
        azureIssuer: azureEntraOidcIssuer('22222222-2222-2222-2222-222222222222'),
      });
      expect(azureMsg).toContain('https://login.microsoftonline.com/22222222-2222-2222-2222-222222222222/v2.0');
      expect(azureMsg).toContain('api://<entra-app-id>');
      expect(azureMsg).toContain('IDENTITY_ENDPOINT');
      for (const message of [gcpMsg, awsMsg, azureMsg]) {
        expect(message).toContain('in one infrastructure plan');
        expect(message).toContain('revoke');
      }
    });
  });

  describe('keyless Gemini (Vertex AI) on GCP Cloud Run', () => {
    it('wires Cloud Run Vertex AI env vars (including alongside GCS storage) and enforces Cloud Run boundaries', () => {
      // Refuses unsupported targets and service scoping on Cloud Run
      expect(() => multiCloudSpec({
        GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['gcp'], services: ['worker'], federation: { location: 'us-central1' } },
      })).toThrow(/cannot isolate it to named services yet/i);
      expect(() => multiCloudSpec({
        GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['aws'], federation: { location: 'global' } },
      })).toThrow(/Google Cloud \(Cloud Run\) runtime environments only/i);
      expect(() => multiCloudSpec({
        GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['gcp'], federation: { location: 'global' } },
        GOOGLE_API_KEY: { principal: 'github:dave', environments: ['gcp'] },
      })).toThrow(/conflict with or override workload identity federation/i);

      const spec = multiCloudSpec(
        {
          GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['gcp'], federation: { location: 'us-central1' } },
          STRIPE_KEY: { principal: 'github:dave', environments: ['gcp'], services: ['worker'] },
        },
        {
          gcp: {
            hosting: { provider: 'cloudrun', region: 'us-central1' },
            storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] } },
            services: { web: { workloadKind: 'web' }, worker: { workloadKind: 'worker' } },
          },
        }
      );
      expect(hasGcpNativeFederatedGemini(spec, 'gcp', 'demo-gcp-proj')).toBe(true);

      // Same-project Gemini + GCS bucket shares GOOGLE_CLOUD_PROJECT cleanly
      const input = buildEngineInput(spec, 'gcp', {
        gcpProjectId: 'demo-gcp-proj',
        region: 'us-central1',
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        resourceNameFor: (svc) => `demo-gcp-${svc}`,
      });
      const config = buildCloudRunConfiguration({
        ...input,
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        storage: [{ name: 'files', bucketName: 'demo-gcp-proj-files', location: 'us-central1', injectInto: ['web'] }],
      });
      const cloudrun = config.files['cloudrun.tf.json'] as {
        resource: { google_cloud_run_v2_service: Record<string, { template: Array<{ containers: Array<{ env?: Array<{ name: string; value?: string }> }> }> }> };
      };
      const webEnv = cloudrun.resource.google_cloud_run_v2_service.web!.template[0]!.containers[0]!.env ?? [];
      expect(webEnv.filter((item) => item.name === 'GOOGLE_CLOUD_PROJECT')).toEqual([{ name: 'GOOGLE_CLOUD_PROJECT', value: 'demo-gcp-proj' }]);
      expect(webEnv).toContainEqual({ name: 'GOOGLE_GENAI_USE_VERTEXAI', value: 'true' });
      expect(webEnv).toContainEqual({ name: 'GOOGLE_CLOUD_LOCATION', value: 'us-central1' });

      // Cross-project Gemini is not treated as local and rejects conflicting GCS project ID
      const crossSpec = multiCloudSpec({
        GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['gcp'], federation: { projectId: 'other-vertex-proj', location: 'global' } },
      });
      expect(hasGcpNativeFederatedGemini(crossSpec, 'gcp', 'demo-gcp-proj')).toBe(false);
      expect(hasGcpNativeFederatedGemini(crossSpec, 'gcp', undefined)).toBe(false);
      const crossInput = buildEngineInput(crossSpec, 'gcp', {
        gcpProjectId: 'demo-gcp-proj',
        region: 'us-central1',
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        resourceNameFor: (svc) => `demo-gcp-${svc}`,
      });
      expect(() => buildCloudRunConfiguration({
        ...crossInput,
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        storage: [{ name: 'files', bucketName: 'demo-gcp-proj-files', location: 'us-central1', injectInto: ['web'] }],
      })).toThrow(/GOOGLE_CLOUD_PROJECT conflicts with storage files/i);
    });

    it('prepares aiplatform.googleapis.com + roles/aiplatform.user on the runtime identity only and offers Cloud Run keyless guidance', async () => {
      const prepConfig = buildGcpPreparationConfiguration({
        gcpProjectId: 'demo-gcp-proj',
        deployServiceAccountEmail: 'hv-deploy@demo-gcp-proj.iam.gserviceaccount.com',
        runtimeServiceAccountEmail: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com',
        enableApis: [...VERTEX_AI_PREPARE_ADDON.requiredApis],
        grantRoles: [],
        runtimeGrantRoles: [...CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES],
        runtimeServiceAccountGrantRoles: [],
      });
      const setupTf = prepConfig.files['project-setup.tf.json'] as {
        resource: {
          google_project_service?: Record<string, { service: string }>;
          google_project_iam_member?: Record<string, { member: string; role: string }>;
        };
      };
      expect(Object.values(setupTf.resource.google_project_service ?? {}).map((s) => s.service)).toEqual(['aiplatform.googleapis.com']);
      expect(Object.values(setupTf.resource.google_project_iam_member ?? {})).toEqual([
        expect.objectContaining({ member: 'serviceAccount:hv-runtime@demo-gcp-proj.iam.gserviceaccount.com', role: 'roles/aiplatform.user' }),
      ]);

      // Readiness requires runtime SA (not deployer) in both local preparation and remote GCP check
      const mockGcpFetch = (memberEmail: string) => async (url: string | URL | Request) => {
        const text = String(url);
        if (text.endsWith('/projects/demo-gcp-proj')) return Response.json({ name: 'projects/123456789012', projectId: 'demo-gcp-proj', state: 'ACTIVE' });
        if (text.endsWith(':getIamPolicy')) return Response.json({ bindings: [{ role: 'roles/aiplatform.user', members: [`serviceAccount:${memberEmail}`] }] });
        if (text.endsWith('/services/aiplatform.googleapis.com')) return Response.json({ name: 'projects/123456789012/services/aiplatform.googleapis.com', state: 'ENABLED' });
        return new Response('', { status: 404 });
      };
      expect((await readGoogleProjectManagementAccess(
        { project: 'demo-gcp-proj', deployment: 'hv-deploy@demo-gcp-proj.iam.gserviceaccount.com', runtime: 'hv-runtime@demo-gcp-proj.iam.gserviceaccount.com', token: 'tok', storage: false, queues: false, vertexAi: true },
        mockGcpFetch('hv-runtime@demo-gcp-proj.iam.gserviceaccount.com')
      )).vertexAi).toBe(true);
      expect((await readGoogleProjectManagementAccess(
        { project: 'demo-gcp-proj', deployment: 'hv-deploy@demo-gcp-proj.iam.gserviceaccount.com', token: 'tok', storage: false, queues: false, vertexAi: true },
        mockGcpFetch('hv-deploy@demo-gcp-proj.iam.gserviceaccount.com')
      )).vertexAi).toBe(false);

      // Cloud Run offers keyless Vertex AI guidance; AWS does not
      const gcpMsg = missingOutsideKeysMessage('prod', ['GEMINI_API_KEY'], undefined, undefined, {
        hostingProvider: 'cloudrun',
        gcpServiceAccountEmail: 'hv-runtime@my-proj.iam.gserviceaccount.com',
      });
      expect(gcpMsg).toContain('vertexAiAccess="user"');
      const awsMsg = missingOutsideKeysMessage('prod', ['GOOGLE_API_KEY'], undefined, undefined, {
        hostingProvider: 'aws',
        awsRoleArn: 'arn:aws:iam::123456789012:role/hypervibe/app/hv-demo-runtime',
      });
      expect(awsMsg).not.toContain('Keyless option');

      // Static GOOGLE_API_KEY secret in Secret Manager blocks keyless Gemini
      const spec = multiCloudSpec({ GEMINI_API_KEY: { ownership: 'federated', provider: 'gemini', environments: ['gcp'], federation: { location: 'global' } } });
      const conflict = await checkFederatedSecretConflicts({
        spec,
        environmentName: 'gcp',
        storeName: 'Google Secret Manager',
        observe: async (key) => (key === 'GOOGLE_API_KEY' ? 'present' : 'absent'),
      });
      expect(conflict?.blocked[0]).toContain('GOOGLE_API_KEY');
    });
  });
});
