import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { environmentDeploymentContractHash } from '../deployment-contract.service.js';
import { MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE } from '../managed-ci-evidence.js';

function evalWorkflowFingerprint(spec: unknown, environmentName: string): string {
  const fn = new Function(
    'createHash',
    `${MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE}\nreturn deploymentContractFingerprint;`
  )(createHash) as (doc: unknown, env: string) => string;
  return fn(spec, environmentName);
}

describe('environmentDeploymentContractHash scoping (#1226)', () => {
  const baseSpec = {
    version: 1,
    project: 'hls-property-care',
    gitRemoteUrl: 'git@github.com:davejohnson/hls-property-care.git',
    runtime: { kind: 'node', version: '24' },
    secrets: {
      RECAPTCHA_SITE_KEY: {
        ownership: 'delegated',
        principal: 'github:davejohnson',
        environments: ['staging', 'production'],
        required: true,
        driftPolicy: 'preserve',
      },
      RAILWAY_API_TOKEN: {
        ownership: 'delegated',
        principal: 'github:davejohnson',
        environments: ['production'],
        githubActions: { repository: false, environments: ['staging', 'production'] },
        required: true,
        driftPolicy: 'preserve',
      },
    },
    environments: {
      production: { hosting: { provider: 'railway' }, services: { web: {} } },
      staging: { hosting: { provider: 'railway' }, services: { web: {} } },
    },
  };

  it('does not change production contract hash when a sibling environment is added to shared secrets', () => {
    const withStagingGcp = {
      ...baseSpec,
      secrets: {
        ...baseSpec.secrets,
        RECAPTCHA_SITE_KEY: {
          ...baseSpec.secrets.RECAPTCHA_SITE_KEY,
          environments: ['staging', 'production', 'staging-gcp'],
        },
        RAILWAY_API_TOKEN: {
          ...baseSpec.secrets.RAILWAY_API_TOKEN,
          githubActions: { repository: false, environments: ['production', 'staging-gcp'] },
        },
      },
      environments: {
        ...baseSpec.environments,
        'staging-gcp': { hosting: { provider: 'cloudrun' }, services: { web: {} } },
      },
    };

    const beforeLocal = environmentDeploymentContractHash(baseSpec, 'production');
    const afterLocal = environmentDeploymentContractHash(withStagingGcp, 'production');
    const beforeWorkflow = evalWorkflowFingerprint(baseSpec, 'production');
    const afterWorkflow = evalWorkflowFingerprint(withStagingGcp, 'production');

    expect(afterLocal).toBe(beforeLocal);
    expect(beforeWorkflow).toBe(beforeLocal);
    expect(afterWorkflow).toBe(afterLocal);
  });

  it('still changes production contract hash when production secret policy itself changes', () => {
    const changedPolicy = {
      ...baseSpec,
      secrets: {
        ...baseSpec.secrets,
        RECAPTCHA_SITE_KEY: {
          ...baseSpec.secrets.RECAPTCHA_SITE_KEY,
          required: false,
        },
      },
    };

    expect(environmentDeploymentContractHash(changedPolicy, 'production'))
      .not.toBe(environmentDeploymentContractHash(baseSpec, 'production'));
  });
});
