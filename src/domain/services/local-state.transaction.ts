import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import type { Environment } from '../entities/environment.entity.js';
import { InfraTransaction } from './infra.transaction.js';

function cloneRecord<T extends Record<string, unknown>>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function captureEnvironmentSnapshot(environment: Environment): Environment {
  return {
    ...environment,
    platformBindings: cloneRecord(environment.platformBindings ?? {}),
  };
}

export function restoreEnvironmentSnapshot(
  envRepo: EnvironmentRepository,
  snapshot: Environment
): { success: boolean; message?: string; error?: string } {
  const current = envRepo.findById(snapshot.id);
  if (!current) {
    return {
      success: true,
      message: `Environment ${snapshot.id} already removed`,
    };
  }

  const restored = envRepo.update(snapshot.id, {
    name: current.name,
    platformBindings: snapshot.platformBindings,
  });
  return restored
    ? {
        success: true,
        message: `Restored local environment bindings for ${snapshot.id}`,
      }
    : {
        success: false,
        error: `Failed to restore local environment bindings for ${snapshot.id}`,
      };
}

export function snapshotEnvironmentBindings(params: {
  tx: InfraTransaction;
  envRepo: EnvironmentRepository;
  environmentId: string;
  label: string;
}): void {
  const environment = params.envRepo.findById(params.environmentId);
  if (!environment) return;

  const snapshot = captureEnvironmentSnapshot(environment);
  params.tx.addStep({
    id: `restore-environment-bindings:${params.environmentId}:${params.label}`,
    label: params.label,
    resource: {
      provider: 'hypervibe',
      type: 'environment_bindings',
      id: params.environmentId,
      name: environment.name,
    },
    compensate: async () => {
      return restoreEnvironmentSnapshot(params.envRepo, snapshot);
    },
  });
}
