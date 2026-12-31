import { z } from 'zod';
import {
  providerRegistry,
  standardDatabaseRuntimeProjection,
} from '../domain/registry/provider.registry.js';
import {
  buildDockerfileStep,
  providerListValueOrVariable,
  providerValueOrVariable,
} from '../domain/services/github-actions-workflow.js';
import {
  registerPluginConnectionGuidance,
  unregisterPluginConnectionGuidance,
} from '../domain/services/connection-guidance.js';
import type { BranchDeployTarget } from '../domain/ports/ci-deploy.port.js';

export interface ImperativeFixtureOptions {
  displayName?: string;
  apiTokenSecretName?: string;
  requiresGitHubPackagePull?: boolean;
  rendererRevision?: number;
  customDomains?: 'managed' | 'unsupported';
  maintenance?: 'managed' | 'unsupported';
}

const DEFAULT_FIXTURE_PROVIDER = 'fixture-hosting';

/**
 * Registers a test-only synthetic imperative hosting/datastore provider in the
 * local test process so generic orchestration tests (PlanService, ConvergeExecutor,
 * managed GitHub Actions workflows, domain handoff, etc.) remain covered without
 * keeping any removed cloud adapter in production.
 */
export function registerImperativeFixtureProvider(
  name = DEFAULT_FIXTURE_PROVIDER,
  options: ImperativeFixtureOptions = {}
): () => void {
  const displayName = options.displayName ?? 'Fixture Hosting';
  const apiTokenSecretName = options.apiTokenSecretName ?? 'FIXTURE_API_TOKEN';
  const requiresGitHubPackagePull = options.requiresGitHubPackagePull ?? true;
  const customDomains = options.customDomains ?? 'managed';
  const maintenance = options.maintenance ?? 'managed';

  providerRegistry.unregister(name);
  providerRegistry.register({
    metadata: {
      name,
      displayName,
      category: 'deployment',
      credentialsSchema: z.object({
        apiToken: z.string().min(1),
        workspaceId: z.string().optional(),
      }),
      credentials: {
        defaultScalarKey: 'apiToken',
      },
      lifecycle: {
        hosting: {
          workloadKinds: ['web', 'worker', 'cron'],
          customDomains,
          customDomainRetarget: 'managed',
          domainTrafficProxy: 'supported',
          maintenance,
          teardownBoundary: 'environment',
          serviceVolumes: {
            retention: 'retain-only',
            workloadKinds: ['web', 'worker', 'cron'],
            attachmentTiming: 'service-update',
          },
          environmentTasks: {
            variableMode: 'references',
            execution: 'temporary-workload',
            status: 'ready-for-live',
          },
          recoveryTasks: {
            variableMode: 'references',
            execution: 'temporary-workload',
            status: 'ready-for-live',
            databaseProviders: [name],
          },
        },
        databaseEngines: ['postgres'],
        databaseTeardownVolume: true,
        databaseConnectivity: {
          compatibleHostingProviders: [name],
        },
        cacheEngines: ['redis'],
        cacheCreation: 'existing-only',
        cacheConnectivity: {
          compatibleHostingProviders: [name],
        },
        queue: {
          backend: 'postgres',
          resources: 'application-managed',
        },
      },
      maturity: {
        lifecycle: {
          hosting: { status: 'ready-for-live' },
          database: { status: 'ready-for-live' },
          cache: { status: 'ready-for-live' },
          storage: { status: 'ready-for-live' },
          queue: { status: 'ready-for-live' },
        },
      },
      orchestration: {
        project: {
          shareAcrossEnvironments: true,
        },
        environment: {
          separateResource: true,
        },
        diff: {
          requiresBranchDeployForCode: true,
          workloadKindObservation: 'cron-only',
          presenceOnlyManagedEnvVar: ({ value }) => value.includes('${{'),
        },
        logs: {
          runtime: true,
          deployments: true,
          build: true,
        },
        nativeBranchDeploy: {
          needsGitHubAppAccess: true,
          githubAppInstallUrl: 'https://fixture.example.test/github-app',
          environmentAutoDeploy: true,
          nonNativeSourcePolicy: 'disconnect',
        },
        ci: {
          displayName,
          ...(options.rendererRevision !== undefined ? { rendererRevision: options.rendererRevision } : {}),
          requiredSecrets: [apiTokenSecretName],
          secretCredentialKeys: { [apiTokenSecretName]: 'apiToken' },
          requiresGitHubPackagePull,
          buildGitHubActionsSteps: (target: BranchDeployTarget) => ({
            permissions: '    permissions:\n      actions: read\n      contents: read\n      packages: write\n',
            steps: [
              buildDockerfileStep(target, "steps.deploy.outputs.operation != 'rollback'"),
              '      - uses: docker/build-push-action@v6',
              '        id: build_image',
              "        if: steps.deploy.outputs.operation != 'rollback'",
              '        with:',
              '          context: .',
              '          file: ${{ steps.dockerfile.outputs.path }}',
              '          push: true',
              '          secrets: |',
              '            npm_token=${{ secrets.NODE_AUTH_TOKEN }}',
              `          tags: ghcr.io/\${{ github.repository }}:${target.environmentName}-\${{ steps.deploy.outputs.sha }}`,
              `      - name: Deploy image to ${displayName}`,
              '        id: deploy_image',
              `        run: echo "deploy ${target.environmentName}"`,
              '        env:',
              `          ${apiTokenSecretName}: \${{ secrets.${apiTokenSecretName} }}`,
              `          FIXTURE_ENVIRONMENT_ID: ${providerValueOrVariable(target.providerEnvironmentId, 'FIXTURE_ENVIRONMENT_ID')}`,
              `          FIXTURE_SERVICE_IDS: ${providerListValueOrVariable(target.providerServiceIds, 'FIXTURE_SERVICE_IDS')}`,
              "          IMAGE_URI: ${{ steps.deploy.outputs.operation == 'rollback' && steps.rollback_evidence.outputs.image_uri || format('ghcr.io/{0}@{1}', github.repository, steps.build_image.outputs.digest) }}",
              '',
            ].join('\n'),
            requiredSecrets: [
              apiTokenSecretName,
              ...(requiresGitHubPackagePull ? ['IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'] : []),
            ],
            requiredVariables: [
              ...(target.providerEnvironmentId ? [] : ['FIXTURE_ENVIRONMENT_ID']),
              ...(target.providerServiceIds.length > 0 ? [] : ['FIXTURE_SERVICE_IDS']),
            ],
            releaseImageUri: "steps.deploy.outputs.operation == 'rollback' && steps.rollback_evidence.outputs.image_uri || format('ghcr.io/{0}@{1}', github.repository, steps.build_image.outputs.digest)",
          }),
        },
      },
    },
    databaseRuntime: {
      project: (component, standard) => {
        const pluginName = typeof component.bindings?.pluginName === 'string' && component.bindings.pluginName.trim()
          ? component.bindings.pluginName.trim()
          : undefined;
        if (!pluginName || standard.envVars.DATABASE_URL) {
          return standardDatabaseRuntimeProjection.project(component, standard);
        }
        const reference = `\${{${pluginName}.DATABASE_URL}}`;
        const privateReference = `\${{${pluginName}.DATABASE_PRIVATE_URL}}`;
        return {
          ...standard,
          connectionUrl: standard.connectionUrl ?? reference,
          envVars: {
            ...standard.envVars,
            DATABASE_URL: reference,
            ...(standard.envVars.DIRECT_URL ? {} : { DIRECT_URL: privateReference }),
          },
        };
      },
    },
    inspection: {
      resources: ['environment', 'database', 'cache', 'storage'],
      defaultResource: 'environment',
      selectors: {
        environment: {
          mode: 'environment-forensics',
          optional: ['project', 'env', 'limit'],
          list: true,
        },
        database: {
          mode: 'provider-resource',
          optional: ['project', 'env', 'scope', 'id', 'name', 'limit'],
          mutuallyExclusive: [['id', 'name']],
          list: true,
          scopeKeys: ['projectId', 'environmentId'],
          collectionKey: 'databases',
        },
        cache: {
          mode: 'provider-resource',
          optional: ['project', 'env', 'scope', 'id', 'name', 'limit'],
          mutuallyExclusive: [['id', 'name']],
          list: true,
          scopeKeys: ['projectId', 'environmentId'],
          collectionKey: 'caches',
        },
        storage: {
          mode: 'provider-resource',
          optional: ['project', 'env', 'scope', 'id', 'name', 'limit'],
          mutuallyExclusive: [['id', 'name']],
          list: true,
          scopeKeys: ['projectId', 'environmentId'],
          collectionKey: 'storage',
        },
      },
      inspect: async (_adapter, request) => ({
        observation: 'absent',
        resource: request.resource ?? 'environment',
        partial: false,
        truncated: false,
      }),
    },
    factory: () => ({
      name,
      capabilities: {
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsObserve: true,
        supportsDeferredSecretUpdates: true,
        credentialUpdateActivation: 'deferred',
        credentialValueEvidence: 'readback',
      },
      connect: async () => {},
      disconnect: async () => {},
      verify: async () => ({ success: true }),
      observe: async () => ({
        provider: name,
        observedAt: new Date().toISOString(),
        projectExists: false,
        services: [],
        databases: [],
        partial: false,
        warnings: [],
      }),
      ensureProject: async () => ({ success: true, message: 'ok' }),
      ensureComponent: async () => ({ success: true, message: 'ok' }),
      deploy: async () => ({ success: true, message: 'ok' }),
      setEnvVars: async () => ({ success: true, message: 'ok' }),
    }),
    derivedAdapters: {
      database: () => ({
        name,
        connect: async () => {},
        verify: async () => ({ success: true }),
        provision: async () => ({ success: true, message: 'ok' }),
        observe: async () => null,
        getConnectionUrl: async () => null,
      }) as never,
      cache: () => ({
        name,
        connect: async () => {},
        verify: async () => ({ success: true }),
        provision: async () => ({ success: true, message: 'ok' }),
        observe: async () => null,
      }) as never,
      storage: () => ({
        name,
        connect: async () => {},
        verify: async () => ({ success: true }),
        ensureBucket: async () => ({ success: true, message: 'ok' }),
        observeBucket: async () => null,
      }) as never,
    },
  });

  registerPluginConnectionGuidance(name, {
    provider: name,
    setupMethod: 'manual',
    displayName,
    tokenType: `${displayName} API token`,
    setupUrl: 'https://fixture.example.test/tokens',
    setupDocsUrl: 'https://fixture.example.test/docs/api',
    permissions: [`Manage projects, services, environments, variables, databases, and deployments in ${displayName}.`],
    credentialExample: `hv_connections provider="${name}" action="connect"`,
  });

  return () => unregisterImperativeFixtureProvider(name);
}

export function unregisterImperativeFixtureProvider(name = DEFAULT_FIXTURE_PROVIDER): void {
  providerRegistry.unregister(name);
  unregisterPluginConnectionGuidance(name);
}
