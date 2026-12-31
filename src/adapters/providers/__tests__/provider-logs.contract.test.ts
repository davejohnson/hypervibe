import { AwsEngineAdapter } from '../aws/aws-engine.adapter.js';
import { AzureEngineAdapter } from '../azure/azure-engine.adapter.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../application/providers.js';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import {
  isProviderBuildLogsAdapter,
  isProviderDeploymentsAdapter,
  isProviderRuntimeLogsAdapter,
} from '../../../domain/ports/provider-logs.port.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { CloudRunAdapter } from '../gcp/cloudrun.adapter.js';
import { GitHubAdapter } from '../github/github.adapter.js';

const deploymentAdapterPrototypes = new Map<string, unknown>([
  ['aws', AwsEngineAdapter.prototype],
  ['azure', AzureEngineAdapter.prototype],
  ['cloudrun', CloudRunAdapter.prototype],
  ['github', GitHubAdapter.prototype],
]);

function environment(platformBindings: Record<string, unknown>): Environment {
  const now = new Date('2026-09-04T00:00:00.000Z');
  return {
    id: 'environment-1',
    projectId: 'project-1',
    name: 'staging',
    platformBindings,
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider log ports', () => {
  it('keeps every registered provider log advertisement consistent with its implemented port', () => {
    const registeredHostingProviders = providerRegistry.getByCategory('deployment')
      .map((provider) => provider.metadata.name)
      .sort();
    expect([...deploymentAdapterPrototypes.keys()].sort()).toEqual(registeredHostingProviders);

    for (const provider of providerRegistry.all()) {
      const adapter = deploymentAdapterPrototypes.get(provider.metadata.name);
      const advertised = provider.metadata.orchestration?.logs;
      expect({
        runtime: isProviderRuntimeLogsAdapter(adapter),
        deployments: isProviderDeploymentsAdapter(adapter),
        build: isProviderBuildLogsAdapter(adapter),
      }, provider.metadata.name).toEqual({
        runtime: advertised?.runtime === true,
        deployments: advertised?.deployments === true,
        build: advertised?.build === true,
      });
    }
  });

  it('adapts Cloud Run runtime logs and status through the same port', async () => {
    const adapter = new CloudRunAdapter();
    const getLogs = vi.spyOn(adapter, 'getLogs').mockResolvedValue([{
      timestamp: new Date('2026-09-04T00:00:01.000Z'),
      severity: 'warn',
      message: 'retrying',
      raw: 'retrying',
    }]);
    const getDeployStatus = vi.spyOn(adapter, 'getDeployStatus').mockResolvedValue({ status: 'deployed' });
    const target = environment({
      provider: 'cloudrun',
      projectId: 'cloudrun-project',
      environmentId: 'us-central1',
      services: { web: { serviceId: 'cloudrun-service' } },
    });

    await expect(adapter.readProviderLogs({
      environment: target,
      serviceName: 'web',
      limit: 23,
      errorsOnly: true,
    })).resolves.toEqual({
      deploymentId: 'cloudrun-service',
      deploymentStatus: 'deployed',
      logs: [{
        timestamp: '2026-09-04T00:00:01.000Z',
        severity: 'warn',
        message: 'retrying',
      }],
    });
    expect(getLogs).toHaveBeenCalledWith(target, 'web', { limit: 23, errorsOnly: true });
    expect(getDeployStatus).toHaveBeenCalledWith(target, 'cloudrun-service');
  });
});
