import { describe, expect, it } from 'vitest';
import {
  environmentDeploymentContract,
  environmentDeploymentContractHash,
  legacyEnvironmentDeploymentContract,
} from '../deployment-contract.service.js';

const SPEC = {
  version: 1,
  project: 'contract-app',
  gitRemoteUrl: 'git@github.com:dave/contract-app.git',
  secrets: {
    SHARED_KEY: {
      ownership: 'delegated',
      principal: 'owner',
      environments: ['staging', 'production'],
      required: true,
      driftPolicy: 'preserve',
    },
    PRODUCTION_ONLY_KEY: {
      ownership: 'delegated',
      principal: 'owner',
      environments: ['production'],
      required: true,
      driftPolicy: 'preserve',
    },
  },
  environments: {
    staging: {
      hosting: { provider: 'railway' },
      services: { web: { workloadKind: 'web' } },
      envVars: { APP_NAME: 'Contract Staging' },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
    production: {
      hosting: { provider: 'railway' },
      services: { web: { workloadKind: 'web' } },
      envVars: { APP_NAME: 'Contract' },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
  },
};

describe('environment deployment contract', () => {
  it('includes only the selected environment and its applicable delegated secrets', () => {
    expect(environmentDeploymentContract(SPEC, 'staging')).toEqual({
      version: 1,
      project: 'contract-app',
      gitRemoteUrl: 'git@github.com:dave/contract-app.git',
      environmentName: 'staging',
      environment: SPEC.environments.staging,
      secrets: {
        SHARED_KEY: {
          ...SPEC.secrets.SHARED_KEY,
          environments: ['staging'],
        },
      },
    });
    expect(legacyEnvironmentDeploymentContract(SPEC, 'staging')).toEqual({
      version: 1,
      project: 'contract-app',
      gitRemoteUrl: 'git@github.com:dave/contract-app.git',
      environmentName: 'staging',
      environment: SPEC.environments.staging,
      secrets: {
        SHARED_KEY: SPEC.secrets.SHARED_KEY,
      },
    });
  });

  it('is stable across object-key ordering but changes with selected desired state', () => {
    const reordered = {
      ...SPEC,
      environments: {
        production: SPEC.environments.production,
        staging: {
          ...SPEC.environments.staging,
          envVars: { APP_NAME: 'Contract Staging' },
        },
      },
      secrets: {
        PRODUCTION_ONLY_KEY: SPEC.secrets.PRODUCTION_ONLY_KEY,
        SHARED_KEY: SPEC.secrets.SHARED_KEY,
      },
    };
    expect(environmentDeploymentContractHash(reordered, 'staging'))
      .toBe(environmentDeploymentContractHash(SPEC, 'staging'));

    const productionOnlyChange = {
      ...SPEC,
      environments: {
        ...SPEC.environments,
        production: {
          ...SPEC.environments.production,
          envVars: { APP_NAME: 'Changed Production' },
        },
      },
    };
    expect(environmentDeploymentContractHash(productionOnlyChange, 'staging'))
      .toBe(environmentDeploymentContractHash(SPEC, 'staging'));

    const stagingChange = {
      ...SPEC,
      environments: {
        ...SPEC.environments,
        staging: {
          ...SPEC.environments.staging,
          envVars: { APP_NAME: 'Changed Staging' },
        },
      },
    };
    expect(environmentDeploymentContractHash(stagingChange, 'staging'))
      .not.toBe(environmentDeploymentContractHash(SPEC, 'staging'));
  });

  it('includes an explicit project runtime without changing legacy contract shape', () => {
    const withRuntime = { ...SPEC, runtime: { kind: 'node', version: '22' } };

    expect(environmentDeploymentContract(withRuntime, 'staging')).toMatchObject({
      runtime: { kind: 'node', version: '22' },
    });
    expect(environmentDeploymentContract(SPEC, 'staging')).not.toHaveProperty('runtime');
    expect(environmentDeploymentContractHash(withRuntime, 'staging'))
      .not.toBe(environmentDeploymentContractHash(SPEC, 'staging'));
  });

  it('rejects an unknown environment', () => {
    expect(() => environmentDeploymentContractHash(SPEC, 'preview'))
      .toThrow('Spec has no environment "preview"');
  });

  it('tracks case-insensitive GitHub environment names and iOS signingEnvironment changes in the scoped hash', () => {
    const baseSpec = {
      ...SPEC,
      environments: {
        ...SPEC.environments,
        production: {
          ...SPEC.environments.production,
          ios: { signingEnvironment: 'apple-signing' },
        },
      },
      secrets: {
        SHARED_KEY: { ownership: 'delegated', principal: 'app-owner', environments: ['staging', 'production'] },
      },
    };
    const withCaseInsensitiveGhEnv = {
      ...baseSpec,
      secrets: {
        SHARED_KEY: {
          ...baseSpec.secrets.SHARED_KEY,
          githubActions: { environments: ['Production'] },
        },
      },
    };
    const withIosSigningGhEnv = {
      ...baseSpec,
      secrets: {
        SHARED_KEY: {
          ...baseSpec.secrets.SHARED_KEY,
          githubActions: { environments: ['apple-signing'] },
        },
      },
    };
    expect(environmentDeploymentContractHash(withCaseInsensitiveGhEnv, 'production'))
      .not.toBe(environmentDeploymentContractHash(baseSpec, 'production'));
    expect(environmentDeploymentContractHash(withIosSigningGhEnv, 'production'))
      .not.toBe(environmentDeploymentContractHash(baseSpec, 'production'));
    expect(environmentDeploymentContractHash(withCaseInsensitiveGhEnv, 'staging'))
      .toBe(environmentDeploymentContractHash(baseSpec, 'staging'));
  });
});
