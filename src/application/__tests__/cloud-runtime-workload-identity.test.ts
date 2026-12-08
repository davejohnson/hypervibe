import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { buildAwsEngineInput } from '../infrastructure-engine-aws.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEngineInput } from '../infrastructure-engine-azure.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { azureEntraOidcIssuer } from '../../adapters/providers/azure/azure-ops.client.js';
import { engineOutsideKeys } from '../engine-secrets.js';
import { checkFederatedSecretConflicts, missingOutsideKeysMessage, planEngineSecrets } from '../engine-shared.js';
import {
  ANTHROPIC_WIF_DEFAULT_AUDIENCE,
  ANTHROPIC_WIF_SETUP_URL,
  GCP_OIDC_ISSUER,
  OPENAI_WIF_DEFAULT_AUDIENCE,
  OPENAI_WIF_SETUP_URL,
} from '../../domain/services/workload-identity-federation.js';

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
        resource: { aws_iam_role_policy: { runtime: { policy: string } } };
      };
      const policy = JSON.parse(base.resource.aws_iam_role_policy.runtime.policy) as {
        Statement: Array<{ Sid?: string; Action?: unknown; Condition?: Record<string, Record<string, unknown>> }>;
      };
      const wifStmt = policy.Statement.find((stmt) => stmt.Sid === 'OutboundWebIdentity');
      expect(wifStmt).toEqual({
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
    });
  });
});
